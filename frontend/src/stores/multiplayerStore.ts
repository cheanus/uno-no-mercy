import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { Card, CardColor } from '../types/card'
import { getDrawValue } from '../utils/gameRules'
import { DEFAULT_STACKING_MODE, type StackingMode } from '@engine'
import { supabase, type GameRow, type GamePlayerRow } from '../lib/supabase'
import { track } from '../utils/analytics'
import { getEquippedId } from '../utils/cosmetics'
import { useAuthStore } from './authStore'
import { useVoiceStore } from './voiceStore'
import type { ClientMsg, IntentAction, PersonalView, PresencePlayer, ServerMsg } from '@protocol'
import { quickChatPhrase } from '@quickChat'

// The authoritative game server (Cloudflare Worker + one Durable Object per
// room). The client is a thin mirror: it sends intents and renders the
// personalized snapshots the room answers with. All rules run server-side —
// opponents' hands never reach this client.
const GAME_SERVER = (import.meta.env.VITE_GAME_SERVER_URL as string | undefined) || 'https://uno-game-server.shekhaliul44.workers.dev'
const STORED_ROOM_KEY = 'uno_mp_room'

// Receiver-UNO grace timers: a 7-swap / 0-rotate hands a player to 1 card, and
// only THEY may call UNO during the grace window. The timer flips the target
// catchable; keys are dynamic player ids inserted/removed at runtime.
const unoGraceTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearUnoGrace(playerId: string) {
    const tm = unoGraceTimers.get(playerId)
    if (tm) {
        clearTimeout(tm)
        unoGraceTimers.delete(playerId)
    }
}

function clearAllUnoGrace() {
    for (const id of [...unoGraceTimers.keys()]) clearUnoGrace(id)
}

/**
 * How long a stored room code is worth trying to rejoin.
 *
 * The code used to be stored bare, with no expiry, so a tab closed mid-game left
 * it behind forever and every later visit tried to rejoin a room that had been
 * garbage-collected days earlier. Those attempts were silent and self-healing,
 * but they were 156 of 365 recorded join failures — 43% of the number was the app
 * chasing its own ghost rather than a player failing to get in.
 *
 * Two hours comfortably covers a refresh, a dropped connection, or a phone
 * locking mid-game. Past that the room is gone unless others kept it alive, and
 * a failed restore tells us nothing.
 */
const STORED_ROOM_TTL_MS = 2 * 60 * 60 * 1000

interface StoredRoom {
    code: string
    at: number
}

function storeRoom(code: string): void {
    try {
        localStorage.setItem(STORED_ROOM_KEY, JSON.stringify({ code, at: Date.now() } satisfies StoredRoom))
    } catch { /* noop */ }
}

/** The stored code if it's still plausibly live, else null (clearing as it goes). */
function storedRoom(): string | null {
    let raw: string | null = null
    try { raw = localStorage.getItem(STORED_ROOM_KEY) } catch { return null }
    if (!raw) return null

    let entry: StoredRoom | null = null
    try {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && 'code' in parsed) entry = parsed as StoredRoom
    } catch {
        // Written by a build that stored the bare code. Nothing to date it by, so
        // drop it rather than chase a room of unknown age.
    }
    if (!entry || typeof entry.code !== 'string' || typeof entry.at !== 'number') {
        try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
        return null
    }
    if (Date.now() - entry.at > STORED_ROOM_TTL_MS) {
        try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
        return null
    }
    return entry.code
}

export const useMultiplayerStore = defineStore('multiplayer', () => {
    const authStore = useAuthStore()

    // --- Server state mirrors ---
    const view = ref<PersonalView | null>(null)
    const presence = ref<PresencePlayer[]>([])
    const roomCodeRef = ref<string | null>(null)
    // Legacy contract: always a string ('' when not in a room).
    const roomCode = computed(() => roomCodeRef.value ?? '')
    const myUserId = ref<string | null>(null)
    const hostUserId = ref<string | null>(null)
    let lastSeq = 0

    // --- Connection ---
    const realtimeStatus = ref<'CONNECTING' | 'SUBSCRIBED' | 'CLOSED'>('CLOSED')
    let ws: WebSocket | null = null
    let closedByUs = false
    let reconnectAttempts = 0
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    // Why the last connect() failed when the server never said (for mp_join_failed).
    let connectFailReason: string | null = null
    const CONNECT_TIMEOUT_MS = 10_000
    const JOIN_RETRY_BACKOFF_MS = 2_000
    /** The server's verdict for a room that no longer exists. */
    const ROOM_GONE = 'Room not found'

    // --- Host/UI concerns ---
    const loading = ref(false)
    const error = ref<string | null>(null)
    const actionInProgress = ref(false)
    const suppressDiscardSlam = ref(false)
    const opponentLeft = ref(false)
    // Catch windows are a phase-5 server feature; until then nobody is catchable.
    // One entry per obligated player; `ready` flips true once a receiver's
    // grace period elapses (only the obligated player may call before that).
    const catchableTargets = ref<{ id: string; ready: boolean }[]>([])
    // First target id regardless of grace state — legacy consumers (MCP) treat
    // it as "an exposed player exists right now".
    const catchableUserId = computed(() => catchableTargets.value[0]?.id ?? null)
    // Receiver-UNO call-to-action: a 7-swap / 0-rotate just handed ME the last
    // card. The ticker feed can be preempted by the turn banner, so the view
    // renders a dedicated chip off this flag.
    const receiverUnoPrompt = ref(false)
    // --- Spectating: you're out, the round plays on ---
    // Knock-out order this game, client-observed from ELIMINATED events.
    const eliminationOrder = ref<string[]>([])
    // Bumps once when WE get knocked out — the view keys the KO stinger off it.
    const selfEliminated = ref<{ n: number } | null>(null)
    // The clock times watch duration; the flag survives GAME_OVER so a
    // rematch still knows this seat sat the round out.
    let spectateStartedAt = 0
    let spectatedThisGame = false
    let koN = 0
    // The most recent wire game event, so pull-based consumers (the MCP layer)
    // can tell WHAT just happened (a hand swap, a roulette draw, an
    // elimination, …) without diffing snapshots. `n` increments per event;
    // compare it across get_state calls to detect new events.
    const lastEvent = ref<{ t: string; n: number } | null>(null)
    let eventN = 0
    // The most recent chain (multi_play) by ANY seat, with the FULL card
    // list. The snapshot only ever carries the chain's top card, so without
    // this a viewer cannot tell a 2-card chain from a 5-card one. A Discard
    // All with same-color riders also lands here (kind: 'discard') so the
    // whole batch reveals the same way. The UI shows it briefly over the
    // discard area; the MCP reads it via last_event.
    const lastMultiPlay = ref<{ by: string; cards: Card[]; n: number; kind?: 'chain' | 'discard' } | null>(null)
    let multiPlayN = 0
    let stackEatenN = 0
    let mercyCallN = 0
    const lastAction = ref<{ text: string; n: number } | null>(null)
    const lastRemotePlay = ref<{ userId: string; card: Card; n: number } | null>(null)
    // One-shot FX signals from the server: who ate a +N stack, who called Mercy.
    // The monotonic `n` makes the view's watcher fire even on identical repeats.
    const lastStackEaten = ref<{ playerId: string; amount: number; n: number } | null>(null)
    const lastMercyCall = ref<{ playerId: string; n: number } | null>(null)
    // Another seat crossed into a new badge — drives the in-room banner.
    const lastBadgeUp = ref<{ name: string; tier: number; n: number } | null>(null)
    // Public-lobby auto-start countdown, mirrored from presence frames. The
    // server sends a duration; anchoring it to the local clock here makes the
    // deadline immune to client clock skew.
    const autoStart = ref<{ deadline: number; paused: boolean } | null>(null)
    // Quick chat: newest frame (drives bubbles) + a capped per-match log.
    // Mutes are client-side and room-scoped — a muted sender's frames are
    // dropped at receive, instantly and without a server round trip.
    const lastChat = ref<{ userId: string; name: string; text: string; n: number } | null>(null)
    const chatLog = ref<{ userId: string; name: string; text: string; n: number }[]>([])
    const mutedChatIds = ref<Set<string>>(new Set())
    let chatN = 0
    let badgeUpN = 0
    let actionN = 0
    let playN = 0
    let intentN = 0

    const mpStats = ref({
        peakCards: 0,
        drawCardsPlayed: 0,
        wildCardsPlayed: 0,
        cardsPlayedTotal: 0,
        skipsDealt: 0,
        swapsMade: 0,
        drawsTaken: 0,
        biggestStackSurvived: 0,
        unoCalls: 0,
        unoPenalties: 0,
    })

    // One in-flight optimistic intent: remember the pre-mutation view so a
    // server rejection can roll the render back. `sentSeq` guards the rollback
    // against newer snapshots that landed while the intent was in flight.
    let pendingIntent: { id: string; prevView: PersonalView | null; sentSeq: number } | null = null

    // The most recent intent rejection (code + label). Cleared by the next
    // snapshot. The MCP layer reads this after awaiting settlement so a
    // rejected move surfaces to the agent instead of silently no-opping.
    const lastIntentError = ref<{ code: string; text: string } | null>(null)

    // --- Analytics clocks (never affect gameplay) ---
    // STARTED only fires on a real deal (never a reconnect); the player count
    // lives in the snapshot that follows, so the event arms and the snapshot fires.
    let pendingStartTrack = false
    let trackedGameId: string | null = null
    let gameStartedAt = 0
    let roomJoinedAt = 0

    // --- Adapters: legacy row shapes the views already consume ---

    function hiddenHand(userId: string, count: number): Card[] {
        return Array.from({ length: count }, (_, i) => ({
            id: `hidden-${userId}-${i}`, color: 'red' as CardColor, type: 'number' as const, value: 0,
        }))
    }

    // A joiner with no seat in a finished game (a stale invite link, or a
    // directory race serving a room right as its game ended) must not stare
    // at someone else's game-over. Treat the room as its waiting room — the
    // next deal seats everyone connected, this joiner included.
    const ghostInFinishedGame = computed(() => {
        const v = view.value
        const me = myUserId.value
        return !!v && v.status === 'finished' && !!me && !v.players.some(p => p.userId === me)
    })

    const currentGame = computed<GameRow | null>(() => {
        const v = view.value
        if (!v || !roomCodeRef.value) return null
        return {
            id: v.gameId ?? roomCode.value,
            room_code: roomCode.value,
            status: v.status === 'lobby' || ghostInFinishedGame.value ? 'waiting' : v.status,
            host_id: v.hostUserId ?? hostUserId.value ?? '',
            current_player_id: v.currentPlayerId,
            direction: v.direction,
            draw_stack: v.drawStack,
            current_color: v.currentColor,
            deck: Array.from({ length: v.deckCount }),
            discard_pile: v.discardTop ? [v.discardTop] : [],
            winner_id: v.winnerId,
            turn_state: v.turnState,
            roulette_target_color: v.rouletteTargetColor,
            eliminated_user_ids: v.players.filter(p => p.isEliminated).map(p => p.userId),
            is_public: false,
            version: lastSeq,
            created_at: '',
            updated_at: '',
        }
    })

    const gamePlayers = computed<GamePlayerRow[]>(() => {
        const v = view.value
        if (v && v.status !== 'lobby' && !ghostInFinishedGame.value) {
            return v.players.map(p => ({
                id: p.userId,
                game_id: roomCodeRef.value ?? '',
                user_id: p.userId,
                name: p.name,
                hand: p.userId === myUserId.value ? (v.you?.hand ?? []) : hiddenHand(p.userId, p.handCount),
                seat_order: p.seat,
                is_eliminated: p.isEliminated,
                has_called_uno: p.calledUno,
                score: 0,
                joined_at: '',
            }))
        }
        // Waiting room: live presence is the roster.
        return presence.value.map((p, i) => ({
            id: p.userId, game_id: roomCodeRef.value ?? '', user_id: p.userId, name: p.name,
            hand: [], seat_order: i, is_eliminated: false, has_called_uno: false, score: 0, joined_at: '',
        }))
    })

    // Why each eliminated seat left (mercy bust vs host kick), straight from
    // the snapshot. Settlements and the MCP layer use this to tell "won by
    // emptying the hand" apart from "busted at 25 cards".
    const eliminatedReasons = computed<Record<string, 'mercy' | 'kicked'>>(() => {
        const out: Record<string, 'mercy' | 'kicked'> = {}
        for (const p of view.value?.players ?? []) {
            if (p.isEliminated && p.eliminatedReason) out[p.userId] = p.eliminatedReason
        }
        return out
    })

    const myPlayer = computed(() => gamePlayers.value.find(p => p.user_id === myUserId.value) ?? null)
    const opponents = computed(() => gamePlayers.value.filter(p => p.user_id !== myUserId.value))
    const opponent = computed(() => opponents.value[0] ?? null)
    const eliminatedIds = computed(() => new Set((view.value?.players ?? []).filter(p => p.isEliminated).map(p => p.userId)))
    const playersLeft = computed(() => (view.value?.players ?? []).filter(p => !p.isEliminated).length)
    // First knocked out of N places Nth; only meaningful once I'm out.
    const myPlacement = computed(() => {
        const me = myUserId.value
        const total = view.value?.players.length ?? 0
        const idx = me ? eliminationOrder.value.indexOf(me) : -1
        return idx === -1 || total === 0 ? null : total - idx
    })
    const isHost = computed(() => !!myUserId.value && (view.value?.hostUserId ?? hostUserId.value) === myUserId.value)
    const isMyTurn = computed(() => view.value?.status === 'playing' && view.value.currentPlayerId === myUserId.value)
    const gameStatus = computed(() => currentGame.value?.status ?? null)
    // Arrays, not Sets — the views call .includes()/.length on these.
    const presentUserIds = computed(() => presence.value.filter(p => p.connected).map(p => p.userId))
    const disconnectedUserIds = computed(() => {
        const connected = new Set(presentUserIds.value)
        return (view.value?.players ?? []).map(p => p.userId).filter(id => !connected.has(id))
    })
    // A just-drawn playable card (wild or not): the owner may play it (only
    // that card) or pass. Present only while the drawn card awaits a decision.
    const pendingDrawnPlayableCard = computed(() => view.value?.pendingDrawnPlayableCard ?? null)
    // House rule: skips stacked against the current player (0 outside STACKING_SKIP).
    const skipStack = computed(() => view.value?.skipStack ?? 0)

    // House rule: roulette draws are revealed face-up — every player sees the
    // cards the victim draws while seeking the target color. The server sends
    // the whole spin as one burst; we pace the reveal one card per beat here.
    const rouletteReveal = ref<Card[]>([])
    const rouletteRevealQueue = ref<Card[]>([])
    // DOM setTimeout returns a number; vitest runs the same app TS project.
    let rouletteRevealTimer: number | null = null
    let rouletteRevealDraining = false
    // Slow, readable spin: one card per beat, then the tray lingers so the
    // whole table can absorb the drawn cards before play moves on.
    const ROULETTE_REVEAL_STEP_MS = 750
    const ROULETTE_REVEAL_HOLD_MS = 5000

    function pumpRouletteReveal() {
        const card = rouletteRevealQueue.value.shift()
        if (card) {
            rouletteReveal.value.push(card)
            // Pace EVERY card, not just queue backlogs: the server sends the
            // whole spin as back-to-back messages and each one drains the
            // queue synchronously, so the old code only waited when events
            // piled up first — in the field the tray filled at network speed
            // in one frame, and the 750ms beat never happened. Always take a
            // beat after a reveal; the next pump either drains the next card
            // or (queue empty) hands over to the drain hold.
            rouletteRevealTimer = setTimeout(pumpRouletteReveal, ROULETTE_REVEAL_STEP_MS)
            return
        }
        rouletteRevealTimer = null
        if (rouletteRevealDraining) {
            // Queue drained — hold the final cards readable, then clear the tray.
            rouletteRevealDraining = false
            rouletteRevealTimer = setTimeout(() => {
                rouletteReveal.value = []
                rouletteRevealTimer = null
            }, ROULETTE_REVEAL_HOLD_MS)
        }
    }

    // --- Wire handling ---

    function playerName(userId: string): string {
        return view.value?.players.find(p => p.userId === userId)?.name
            ?? presence.value.find(p => p.userId === userId)?.name
            ?? 'PLAYER'
    }

    function shout(text: string) {
        lastAction.value = { text, n: ++actionN }
    }

    function handleServerMsg(msg: ServerMsg) {
        switch (msg.t) {
            case 'hello':
                myUserId.value = msg.userId
                hostUserId.value = msg.hostUserId
                realtimeStatus.value = 'SUBSCRIBED'
                reconnectAttempts = 0
                break

            case 'presence':
                presence.value = msg.players
                autoStart.value = typeof msg.autoStartInMs === 'number'
                    ? { deadline: Date.now() + msg.autoStartInMs, paused: !!msg.autoStartPaused }
                    : null
                break

            case 'badge-up': {
                const name = view.value?.players.find(p => p.userId === msg.userId)?.name
                    ?? presence.value.find(p => p.userId === msg.userId)?.name
                    ?? 'A player'
                lastBadgeUp.value = { name, tier: msg.tier, n: ++badgeUpN }
                break
            }

            case 'chat': {
                if (mutedChatIds.value.has(msg.userId)) break
                const phrase = quickChatPhrase(msg.phraseId)
                if (!phrase) break
                const entry = { userId: msg.userId, name: playerName(msg.userId), text: phrase.text, n: ++chatN }
                chatLog.value = [...chatLog.value.slice(-49), entry]
                lastChat.value = entry
                break
            }

            case 'snapshot':
                if (msg.seq < lastSeq) break
                lastSeq = msg.seq
                view.value = msg.game
                pendingIntent = null
                actionInProgress.value = false
                lastIntentError.value = null
                if (msg.game.you && msg.game.you.hand.length > mpStats.value.peakCards) {
                    mpStats.value.peakCards = msg.game.you.hand.length
                }
                if (pendingStartTrack && msg.game.status === 'playing') {
                    pendingStartTrack = false
                    track('mp_game_started', {
                        players: msg.game.players.length,
                        rematch: trackedGameId !== null,
                    })
                    trackedGameId = msg.game.gameId
                    gameStartedAt = Date.now()
                }
                break

            case 'event': {
                const ev = msg.ev
                lastEvent.value = { t: ev.t, n: ++eventN }
                switch (ev.t) {
                    case 'STARTED':
                        autoStart.value = null
                        // Fresh deal (first game or a rematch) — stats are per game.
                        mpStats.value = {
                            peakCards: 0, drawCardsPlayed: 0, wildCardsPlayed: 0, cardsPlayedTotal: 0,
                            skipsDealt: 0, swapsMade: 0, drawsTaken: 0, biggestStackSurvived: 0,
                            unoCalls: 0, unoPenalties: 0,
                        }
                        catchableTargets.value = []
                        clearAllUnoGrace()
                        receiverUnoPrompt.value = false
                        // Rematch re-seats spectating ex-players automatically.
                        if (spectatedThisGame) track('mp_spectate_rematch_joined')
                        eliminationOrder.value = []
                        selfEliminated.value = null
                        spectateStartedAt = 0
                        spectatedThisGame = false
                        pendingStartTrack = true
                        break

                    case 'GAME_OVER':
                        receiverUnoPrompt.value = false
                        track('mp_game_finished', {
                            players: view.value?.players.length,
                            result: ev.winnerId === myUserId.value ? 'won' : 'lost',
                            duration_seconds: gameStartedAt ? Math.round((Date.now() - gameStartedAt) / 1000) : undefined,
                        })
                        if (spectateStartedAt) {
                            track('mp_spectate_end', {
                                via: 'game_over',
                                seconds: Math.round((Date.now() - spectateStartedAt) / 1000),
                            })
                            spectateStartedAt = 0
                        }
                        break
                    case 'CARD_PLAYED':
                        if (ev.dumpedCards && ev.dumpedCards.length > 0) {
                            // Discard All with same-color riders: reveal the
                            // whole batch like a chain — the pile only shows
                            // the DA on top, so the riders would vanish.
                            lastMultiPlay.value = {
                                by: ev.by, cards: [ev.card, ...ev.dumpedCards], n: ++multiPlayN, kind: 'discard',
                            }
                        }
                        if (ev.by !== myUserId.value) {
                            lastRemotePlay.value = { userId: ev.by, card: ev.card, n: ++playN }
                        } else {
                            const played = ev.dumpedCards?.length ? [ev.card, ...ev.dumpedCards] : [ev.card]
                            mpStats.value.cardsPlayedTotal += played.length
                            mpStats.value.wildCardsPlayed += played.filter(c => c.color === 'wild').length
                            mpStats.value.drawCardsPlayed += played.filter(c => getDrawValue(c) > 0).length
                            mpStats.value.skipsDealt += played.filter(c => c.type === 'skip' || c.type === 'skipEveryone').length
                        }
                        break
                    case 'MULTI_CARD_PLAYED':
                        lastMultiPlay.value = { by: ev.by, cards: ev.cards, n: ++multiPlayN }
                        if (ev.by !== myUserId.value) {
                            // The top card of the chain lands on the pile — that's
                            // what the seat-to-pile throw animates.
                            const top = ev.cards.find(c => c.id === ev.topCardId) ?? ev.cards[ev.cards.length - 1]!
                            lastRemotePlay.value = { userId: ev.by, card: top, n: ++playN }
                        } else {
                            mpStats.value.cardsPlayedTotal += ev.cards.length
                            mpStats.value.wildCardsPlayed += ev.cards.filter(c => c.color === 'wild').length
                            mpStats.value.drawCardsPlayed += ev.cards.filter(c => getDrawValue(c) > 0).length
                            mpStats.value.skipsDealt += ev.cards.filter(c => c.type === 'skip' || c.type === 'skipEveryone').length
                        }
                        break
                    case 'SKIP_STACK_ACCEPTED':
                        shout(`${playerName(ev.by)} took ${ev.skippedBy} skip(s)`)
                        break
                    case 'HANDS_SWAPPED':
                        // A 7-swap hands each side the other's entire hand —
                        // name both seats so nobody mistakes the sudden hand
                        // change for a draw or a glitch.
                        if (ev.by === myUserId.value) {
                            shout(`你与 ${playerName(ev.target)} 交换了手牌`)
                        } else if (ev.target === myUserId.value) {
                            shout(`${playerName(ev.by)} 与你交换了手牌`)
                        } else {
                            shout(`${playerName(ev.by)} swapped hands with ${playerName(ev.target)}`)
                        }
                        break
                    case 'YOU_DREW':
                        mpStats.value.drawsTaken++
                        // Drawing a card clears the MERCY call server-side
                        // (hasCalledUno resets with the hand) — say so, or a
                        // player who called then ate a penalty thinks they're
                        // still protected.
                        if (view.value?.players.some(p => p.userId === myUserId.value && p.calledUno)) {
                            shout('MERCY call reset — drawing cards clears it')
                        }
                        break
                    case 'ROULETTE_DRAW':
                        // House rule: revealed face-up for the whole table — pace
                        // one card at a time so everyone can read the spin.
                        if (ev.playerId === myUserId.value) mpStats.value.drawsTaken++
                        // A fresh spin interrupts any hold left over from the
                        // previous one (a roulette can be re-played within the
                        // 5s hold window) — otherwise the first card would sit
                        // queued behind the stale hold's clear timer.
                        if (rouletteRevealDraining) {
                            rouletteRevealDraining = false
                            if (rouletteRevealTimer !== null) {
                                clearTimeout(rouletteRevealTimer)
                                rouletteRevealTimer = null
                            }
                        }
                        rouletteRevealQueue.value.push(ev.card)
                        if (rouletteRevealTimer === null) pumpRouletteReveal()
                        break
                    case 'ROULETTE_ENDED':
                        // Queue drained → hold the tray readable, then clear it.
                        rouletteRevealDraining = true
                        if (rouletteRevealTimer === null) pumpRouletteReveal()
                        break
                    case 'STACK_EATEN':
                        lastStackEaten.value = { playerId: ev.playerId, amount: ev.amount, n: ++stackEatenN }
                        break
                    case 'ELIMINATED':
                        if (!eliminationOrder.value.includes(ev.playerId)) eliminationOrder.value.push(ev.playerId)
                        shout(`${playerName(ev.playerId)} is ELIMINATED`)
                        catchableTargets.value = catchableTargets.value.filter(x => x.id !== ev.playerId)
                        clearUnoGrace(ev.playerId)
                        if (ev.playerId === myUserId.value && !selfEliminated.value) {
                            selfEliminated.value = { n: ++koN }
                            spectateStartedAt = Date.now()
                            spectatedThisGame = true
                            // The event outruns its snapshot, so the view still counts me as alive.
                            track('mp_spectate_start', { players_left: Math.max(0, playersLeft.value - 1) })
                        }
                        break
                    case 'UNO_CALLED':
                        if (ev.playerId === myUserId.value) {
                            mpStats.value.unoCalls++
                            receiverUnoPrompt.value = false
                        }
                        shout(`${playerName(ev.playerId)} called MERCY`)
                        lastMercyCall.value = { playerId: ev.playerId, n: ++mercyCallN }
                        catchableTargets.value = catchableTargets.value.filter(x => x.id !== ev.playerId)
                        clearUnoGrace(ev.playerId)
                        break
                    case 'UNO_WINDOW_OPEN': {
                        if (!catchableTargets.value.some(x => x.id === ev.playerId)) {
                            catchableTargets.value.push({ id: ev.playerId, ready: !ev.graceMs })
                        }
                        if (ev.graceMs) {
                            // Receiver grace: only the obligated player may call
                            // UNO during this window; the timer opens the catch.
                            clearUnoGrace(ev.playerId)
                            unoGraceTimers.set(ev.playerId, setTimeout(() => {
                                unoGraceTimers.delete(ev.playerId)
                                const t = catchableTargets.value.find(x => x.id === ev.playerId)
                                if (t) t.ready = true
                            }, ev.graceMs))
                            if (ev.playerId === myUserId.value) {
                                shout('你收到最后一张牌了——快喊 MERCY！')
                                receiverUnoPrompt.value = true
                            }
                        }
                        break
                    }
                    case 'UNO_WINDOW_CLOSED':
                        catchableTargets.value = catchableTargets.value.filter(x => x.id !== ev.playerId)
                        clearUnoGrace(ev.playerId)
                        if (ev.playerId === myUserId.value) receiverUnoPrompt.value = false
                        break
                    case 'UNO_PENALTY':
                        if (ev.playerId === myUserId.value) mpStats.value.unoPenalties++
                        shout(`${playerName(ev.playerId)} got caught — draw 2`)
                        break
                    case 'TURN_AUTO_RESOLVED':
                        shout(`${playerName(ev.playerId)} was away — turn resolved`)
                        break
                }
                break
            }

            case 'voice-token':
                useVoiceStore().onVoiceToken(msg.token)
                break

            case 'error':
                if (msg.code === 'voice-unavailable') {
                    useVoiceStore().onVoiceUnavailable()
                    break
                }
                if (msg.code === 'need-players') {
                    error.value = 'Need at least 2 connected players to start'
                }
                if (msg.intentId) {
                    // ANY rejection settles the in-flight intent — the action
                    // guard must release even when the intent carried no
                    // optimistic echo (DRAW / PASS_TURN / CALL_UNO / …),
                    // otherwise the client wedges and every later action
                    // silently no-ops (a real stuck-state in the wild).
                    actionInProgress.value = false
                    lastIntentError.value = {
                        code: msg.code,
                        text: msg.code === 'invalid-intent' ? 'The server rejected the move — the local state was stale' : msg.code,
                    }
                    if (pendingIntent?.id === msg.intentId) {
                        // Roll the optimistic echo back ONLY if no newer
                        // snapshot landed meanwhile — otherwise the view is
                        // already the fresher truth and restoring prevView
                        // would resurrect a stale one (the source of
                        // "my turn" ghosts that the server had moved past).
                        if (lastSeq === pendingIntent.sentSeq && pendingIntent.prevView) {
                            view.value = pendingIntent.prevView
                        }
                        pendingIntent = null
                    }
                }
                if (msg.code === 'room-not-found') {
                    try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
                }
                break

            case 'pong':
                break
        }
    }

    function wsUrl(code: string): string {
        return GAME_SERVER.replace(/^http/, 'ws') + `/room/${code}/ws`
    }

    async function accessToken(): Promise<string | null> {
        const { data } = await supabase.auth.getSession()
        return data.session?.access_token ?? null
    }

    function myNickname(): string {
        return authStore.username || 'PLAYER'
    }

    /** Open + authenticate a socket to a room. Resolves true on the first
     *  snapshot, false on refusal/transport failure, and 'superseded' when a
     *  newer connect() replaced this attempt mid-flight (callers must treat
     *  that as "stand down", never as a failure to clean up after). */
    async function connect(code: string): Promise<boolean | 'superseded'> {
        const token = await accessToken()
        if (!token) { error.value = 'You must be logged in to play online'; return false }

        closedByUs = false
        connectFailReason = null
        realtimeStatus.value = 'CONNECTING'
        // Supersede any previous socket. Null the ref first so its close
        // handler sees itself replaced and neither reconnects nor touches
        // shared state — a late restore socket racing a quick match used to
        // overwrite the new room's state with the old room's game-over.
        const prev = ws
        ws = null
        try { prev?.close() } catch { /* noop */ }
        return new Promise<boolean | 'superseded'>((resolve) => {
            const socket = new WebSocket(wsUrl(code))
            ws = socket
            let settled = false
            const timer = setTimeout(() => {
                // Same guard as onclose: a superseded socket whose closing
                // handshake stalls must not resolve its old caller as failed.
                if (ws !== socket) { settle('superseded'); return }
                connectFailReason ??= 'timeout'
                try { socket.close() } catch { /* noop */ }
                settle(false)
            }, CONNECT_TIMEOUT_MS)
            const settle = (result: boolean | 'superseded') => { if (!settled) { settled = true; clearTimeout(timer); resolve(result) } }

            socket.onopen = () => {
                socket.send(JSON.stringify({ t: 'auth', token, name: myNickname(), skin: getEquippedId() } satisfies ClientMsg))
            }
            socket.onmessage = (e) => {
                // Only the current socket may drive the store.
                if (ws !== socket) return
                const msg = JSON.parse(e.data) as ServerMsg
                if (msg.t === 'hello') {
                    roomCodeRef.value = code
                    storeRoom(code)
                }
                if (msg.t === 'error' && (msg.code === 'unauthorized' || msg.code === 'room-not-found' || msg.code === 'room-full')) {
                    error.value = msg.code === 'room-not-found' ? ROOM_GONE
                        : msg.code === 'room-full' ? 'Game is full (max 20 players)'
                        : 'Could not authenticate'
                    settle(false)
                }
                handleServerMsg(msg)
                // Settle on the first snapshot, not hello — callers read
                // currentGame off the result, and the view fills in here.
                if (msg.t === 'snapshot') settle(true)
            }
            // No settle on error: the close event that always follows carries the code,
            // and settling early would read the failure before the code arrives.
            socket.onclose = (e) => {
                if (ws !== socket) {
                    // A newer connect() took over mid-flight. This attempt is
                    // void, not failed — its caller must not run failure
                    // cleanup against the room that superseded it, and it must
                    // not pollute connectFailReason for the newer attempt.
                    settle('superseded')
                    return
                }
                if (!settled && !error.value) connectFailReason ??= `ws_closed_${e?.code ?? 'unknown'}`
                settle(false)
                realtimeStatus.value = 'CLOSED'
                if (e?.reason === 'kicked') {
                    // Being removed ends the whole session — voice included.
                    closedByUs = true
                    void useVoiceStore().leaveVoice()
                    try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
                    resetState()
                    error.value = 'You were removed from the room'
                    return
                }
                if (!closedByUs && roomCodeRef.value) scheduleReconnect()
            }
        })
    }

    function scheduleReconnect() {
        if (reconnectTimer) return
        const delay = Math.min(1000 * 2 ** reconnectAttempts, 10_000)
        reconnectAttempts++
        realtimeStatus.value = 'CONNECTING'
        reconnectTimer = setTimeout(async () => {
            reconnectTimer = null
            if (closedByUs || !roomCodeRef.value) return
            const ok = await connect(roomCodeRef.value)
            if (ok === false && !closedByUs && roomCodeRef.value) scheduleReconnect()
        }, delay)
    }

    function sendMsg(msg: ClientMsg) {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    }

    /** Drop the socket and forget the room, without the leave ceremony —
     *  for backing out of a room we should never have sat down in. */
    function quietDisconnect() {
        closedByUs = true
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
        const prev = ws
        ws = null
        try { prev?.close() } catch { /* noop */ }
        realtimeStatus.value = 'CLOSED'
        try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
        resetState()
    }

    function sendBadgeUp(tier: number) {
        sendMsg({ t: 'badge-up', tier })
    }

    function sendChat(phraseId: string) {
        sendMsg({ t: 'chat', phraseId })
    }

    function toggleChatMute(userId: string) {
        const next = new Set(mutedChatIds.value)
        if (next.has(userId)) next.delete(userId)
        else next.add(userId)
        mutedChatIds.value = next
    }

    function sendIntent(action: IntentAction, opts: { optimistic?: (v: PersonalView) => void } = {}) {
        const id = `i${++intentN}`
        if (opts.optimistic && view.value) {
            pendingIntent = { id, prevView: JSON.parse(JSON.stringify(view.value)), sentSeq: lastSeq }
            opts.optimistic(view.value)
        }
        sendMsg({ t: 'intent', id, action })
    }

    // --- Lobby actions ---

    function resetState() {
        pendingStartTrack = false
        trackedGameId = null
        gameStartedAt = 0
        roomJoinedAt = 0
        view.value = null
        presence.value = []
        roomCodeRef.value = null
        hostUserId.value = null
        lastSeq = 0
        pendingIntent = null
        actionInProgress.value = false
        lastIntentError.value = null
        suppressDiscardSlam.value = false
        opponentLeft.value = false
        eliminationOrder.value = []
        selfEliminated.value = null
        spectateStartedAt = 0
        spectatedThisGame = false
        rouletteReveal.value = []
        rouletteRevealQueue.value = []
        rouletteRevealDraining = false
        if (rouletteRevealTimer) { clearTimeout(rouletteRevealTimer); rouletteRevealTimer = null }
        lastEvent.value = null
        lastMultiPlay.value = null
        lastAction.value = null
        lastRemotePlay.value = null
        lastStackEaten.value = null
        lastMercyCall.value = null
        autoStart.value = null
        lastChat.value = null
        chatLog.value = []
        mutedChatIds.value = new Set()
        error.value = null
        mpStats.value = {
            peakCards: 0, drawCardsPlayed: 0, wildCardsPlayed: 0, cardsPlayedTotal: 0,
            skipsDealt: 0, swapsMade: 0, drawsTaken: 0, biggestStackSurvived: 0,
            unoCalls: 0, unoPenalties: 0,
        }
    }

    async function createRoom(isPublic: boolean): Promise<string | null> {
        const token = await accessToken()
        if (!token) { error.value = 'You must be logged in to create a game'; return null }
        try {
            const res = await fetch(`${GAME_SERVER}/rooms`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify({ public: isPublic }),
            })
            if (!res.ok) { error.value = 'Could not create the room'; return null }
            const { code } = await res.json() as { code: string }
            return code
        } catch {
            // Network/CORS failure — surface it instead of dying silently.
            error.value = 'Could not reach the game server'
            return null
        }
    }

    // 'live' is a join from the lobby's live-games entry — kept distinct from
    // 'quick_match' so we can tell whether showing the room actually converts.
    type JoinMethod = 'created' | 'code' | 'link' | 'quick_match' | 'restore' | 'live'

    function trackJoined(method: JoinMethod) {
        roomJoinedAt = Date.now()
        track('mp_room_joined', { method })
    }

    // Every failed connect reports why and via which entry point, so the true
    // join-failure surface is visible — not just the code/link join path.
    // `method` reuses the mp_room_joined dimension so failures slice the same way.
    function trackJoinFailed(method: JoinMethod, attempt: 1 | 2) {
        track('mp_join_failed', { reason: error.value ?? connectFailReason ?? 'unknown', attempt, method })
    }

    /**
     * Connect, retrying once when the failure carried no server verdict — a
     * dropped handshake or a cold Durable Object. A refusal the server spelled
     * out (room gone, room full, unauthorized) is final and retrying it just
     * doubles the wait before the same answer.
     */
    async function connectWithRetry(code: string, method: JoinMethod): Promise<boolean | 'superseded'> {
        const first = await connect(code)
        if (first !== false) return first
        trackJoinFailed(method, 1)
        if (error.value) return false
        await new Promise(r => setTimeout(r, JOIN_RETRY_BACKOFF_MS))
        const second = await connect(code)
        if (second === false) {
            trackJoinFailed(method, 2)
            // Transport failures carry no server message — leave the user an
            // actionable one instead of a silent reset.
            if (!error.value) error.value = 'Could not reach the game server'
        }
        return second
    }

    async function createGame(mode: StackingMode = DEFAULT_STACKING_MODE) {
        loading.value = true
        error.value = null
        resetState()
        try {
            const code = await createRoom(false)
            if (!code) return null
            track('mp_room_created', { rules: mode, visibility: 'private' })
            // Room exists server-side but we couldn't reach it — a host-side
            // failure that was previously invisible to analytics, and until now
            // had no retry either. A superseded attempt is not a failure.
            const res = await connectWithRetry(code, 'created')
            if (res !== true) return null
            trackJoined('created')
            return currentGame.value
        } finally {
            loading.value = false
        }
    }

    async function joinGame(code: string, via: 'code' | 'link' | 'live' = 'code') {
        loading.value = true
        error.value = null
        resetState()
        try {
            const ok = await connectWithRetry(code.trim().toUpperCase(), via)
            if (ok !== true) return null
            trackJoined(via)
            return currentGame.value
        } finally {
            loading.value = false
        }
    }

    async function quickMatch() {
        loading.value = true
        error.value = null
        resetState()
        try {
            const codes = await fetch(`${GAME_SERVER}/public-rooms`)
                .then(res => (res.ok ? (res.json() as Promise<string[]>) : []))
                .catch(() => [] as string[])
            for (const code of codes) {
                // Each candidate is a fresh attempt — a rejected one (full,
                // vanished) must not leave its verdict on screen over the
                // room we do get into.
                error.value = null
                const res = await connect(code)
                // Another flow (a restore, a second tap) took over — stand down.
                if (res === 'superseded') return null
                if (res === true) {
                    // Directory races aside, never sit down in a room whose
                    // game is not in its lobby — a finished room renders
                    // someone else's game-over on arrival.
                    if (view.value?.status === 'lobby') {
                        trackJoined('quick_match')
                        return code
                    }
                    quietDisconnect()
                }
            }
            // Nothing open — host a public room and wait for company.
            error.value = null
            const code = await createRoom(true)
            if (!code) return null
            track('mp_room_created', { visibility: 'public' })
            const hosted = await connectWithRetry(code, 'quick_match')
            if (hosted !== true) return null
            trackJoined('quick_match')
            return currentGame.value
        } finally {
            loading.value = false
        }
    }

    /** Resume the room stored from a previous session (page refresh). */
    async function restoreActiveGame() {
        const code = storedRoom()
        if (!code) return
        const ok = await connect(code)
        // The user out-clicked the restore (quick match, a code join) and a
        // newer connect superseded it: the new room's state must survive.
        if (ok === 'superseded') return
        if (!ok) {
            // Refresh into a room that's since closed — track before resetState
            // wipes the reason.
            //
            // A GC'd room is the normal end of a room's life, not a join the
            // player asked for and lost. Counting it as one made restore the
            // single largest bucket in mp_join_failed (214 of 449 "Room not
            // found" events in the 30 days to 2026-08-14) and hid the real
            // failures behind it. A transport failure here is still genuine.
            if (error.value === ROOM_GONE) track('mp_restore_expired')
            else trackJoinFailed('restore', 1)
            try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
            resetState()
            return
        }
        // A restore that lands in a finished game this user never sat in is
        // the ghost trap, not a resume — forget the room. A finished game
        // they DID sit in keeps its game-over (and the rematch button).
        if (ghostInFinishedGame.value) {
            quietDisconnect()
            return
        }
        // A restored game keeps its identity so a rematch isn't miscounted
        // as a first game, and finish duration isn't nonsense.
        trackedGameId = view.value?.gameId ?? null
        gameStartedAt = 0
        trackJoined('restore')
    }

    async function startGame() {
        sendMsg({ t: 'start' })
    }

    /** The voice store asks for a RealtimeKit token over the game socket. */
    function requestVoiceJoin() {
        sendMsg({ t: 'voice-join' })
    }

    async function leaveGame() {
        track('mp_room_left', {
            phase: view.value?.status,
            seconds_in_room: roomJoinedAt ? Math.round((Date.now() - roomJoinedAt) / 1000) : undefined,
        })
        if (spectateStartedAt) {
            track('mp_spectate_end', {
                via: 'leave',
                seconds: Math.round((Date.now() - spectateStartedAt) / 1000),
            })
            spectateStartedAt = 0
        }
        // Leaving the room leaves its voice channel; rematches keep it.
        void useVoiceStore().leaveVoice()
        closedByUs = true
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
        sendMsg({ t: 'leave' })
        ws?.close()
        ws = null
        realtimeStatus.value = 'CLOSED'
        try { localStorage.removeItem(STORED_ROOM_KEY) } catch { /* noop */ }
        resetState()
    }

    async function kickPlayer(userId: string) {
        sendMsg({ t: 'kick', userId })
        // Eject them from the voice channel too (host permission; no-op otherwise —
        // the kicked client also leaves voice itself when its socket closes).
        void useVoiceStore().kickFromVoice(userId)
    }

    async function updateMyName(name: string) {
        sendMsg({ t: 'rename', name })
    }

    // --- Game intents ---

    async function playCard(card: Card, selectedColor?: CardColor, discardAllDump?: string[]) {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        suppressDiscardSlam.value = true
        // A freshly drawn playable card is the only playable card while it's
        // pending — clearing it lets the honored PLAY_CARD through and tells
        // the view the decision window is over.
        sendIntent({ kind: 'PLAY_CARD', cardId: card.id, chosenColor: selectedColor, discardAllDump }, {
            // Optimistic echo: the card leaves the hand and lands on the pile
            // now; the authoritative snapshot confirms (or the error rolls back).
            optimistic: (v) => {
                if (v.you) v.you.hand = v.you.hand.filter(c => c.id !== card.id && !(discardAllDump?.includes(c.id)))
                v.discardTop = card
                if (card.type !== 'wildColorRoulette') {
                    v.currentColor = card.color === 'wild' ? (selectedColor ?? v.currentColor) : card.color
                }
                if (v.pendingDrawnPlayableCard?.id === card.id) v.pendingDrawnPlayableCard = null
            },
        })
    }

    async function drawCard() {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        const stack = view.value?.drawStack ?? 0
        if (stack > mpStats.value.biggestStackSurvived) mpStats.value.biggestStackSurvived = stack
        sendIntent({ kind: 'DRAW' })
    }

    // House rule: play several chainable cards as one action. A card that was
    // just drawn can never be part of a chain.
    async function multiPlayCardAll(cards: Card[], topCardId: string, selectedColor?: CardColor, useDragon = false) {
        if (!isMyTurn.value || actionInProgress.value || pendingDrawnPlayableCard.value) return
        actionInProgress.value = true
        suppressDiscardSlam.value = true
        sendIntent({ kind: 'MULTI_PLAY_CARD', cardIds: cards.map(c => c.id), topCardId, chosenColor: selectedColor, useDragon }, {
            optimistic: (v) => {
                if (v.you) v.you.hand = v.you.hand.filter(c => !cards.some(sx => sx.id === c.id))
                const top = cards.find(c => c.id === topCardId) ?? cards[cards.length - 1]!
                v.discardTop = top
                if (top.color !== 'wild') v.currentColor = top.color
            },
        })
    }

    // House rule: stop the skip-stack chain — the server consumes one skip
    // token and passes the rest down the line. Gated + flagged like the other
    // intents so callers (UI, MCP) get a uniform settlement signal.
    async function acceptSkipStack(): Promise<void> {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        sendIntent({ kind: 'ACCEPT_SKIP_STACK' })
    }

    async function swapHands(targetUserId: string) {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        mpStats.value.swapsMade++
        sendIntent({ kind: 'SWAP_HANDS', targetUserId })
    }

    async function setRouletteColor(color: CardColor) {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        sendIntent({ kind: 'SET_ROULETTE_COLOR', color })
    }

    // House rule: the dealer names the colour for a wild opening discard.
    async function chooseDealerWildColor(color: CardColor) {
        if (!isMyTurn.value || actionInProgress.value) return
        actionInProgress.value = true
        sendIntent({ kind: 'CHOOSE_DEALER_WILD_COLOR', color })
    }

    // Decline the freshly drawn playable card — the turn passes.
    async function passTurn() {
        if (!pendingDrawnPlayableCard.value || actionInProgress.value) return
        actionInProgress.value = true
        sendIntent({ kind: 'PASS_TURN' })
    }

    // MERCY is callable off-turn (a catch window stays open until the next
    // player starts their turn) — no isMyTurn gate. Still flagged so the MCP
    // can await the server's verdict instead of guessing.
    async function callUno() {
        actionInProgress.value = true
        sendIntent({ kind: 'CALL_UNO' })
    }

    async function catchPlayer(userId: string) {
        const t = catchableTargets.value.find(x => x.id === userId)
        if (!t || !t.ready) return
        sendIntent({ kind: 'CATCH_UNO', targetUserId: userId })
    }

    return {
        currentGame,
        gamePlayers,
        myPlayer,
        opponent,
        opponents,
        eliminatedIds,
        eliminatedReasons,
        playersLeft,
        myPlacement,
        selfEliminated,
        loading,
        error,
        isHost,
        isMyTurn,
        gameStatus,
        roomCode,
        opponentLeft,
        realtimeStatus,
        actionInProgress,
        lastIntentError,
        suppressDiscardSlam,
        pendingDrawnPlayableCard,
        rouletteReveal,
        skipStack,
        presentUserIds,
        presence,
        disconnectedUserIds,
        lastAction,
        lastRemotePlay,
        lastStackEaten,
        lastMercyCall,
        lastBadgeUp,
        autoStart,
        lastChat,
        chatLog,
        mutedChatIds,
        sendChat,
        toggleChatMute,
        sendBadgeUp,
        eliminationOrder,
        ghostInFinishedGame,
        catchableUserId,
        catchableTargets,
        receiverUnoPrompt,
        lastEvent,
        lastMultiPlay,
        catchPlayer,
        mpStats,
        createGame,
        joinGame,
        quickMatch,
        restoreActiveGame,
        startGame,
        playCard,
        multiPlayCardAll,
        acceptSkipStack,
        drawCard,
        swapHands,
        setRouletteColor,
        chooseDealerWildColor,
        passTurn,
        callUno,
        kickPlayer,
        updateMyName,
        requestVoiceJoin,
        leaveGame,
    }
})

import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import type { Card, Player, GameState, TurnState, CardColor } from '../types/card'
import * as engine from '@engine'
import type { EngineEvent, EngineState } from '@engine'
import { canPlayCard, getDrawValue, generateFullDeck, shuffleDeck } from '@engine'
import {
    BOT_LADDER, botById, dailyBot, chooseCard, chooseSwapTarget, chooseWildColor, willCatchMercy,
    type BotProfile,
} from '@engine/bot'
import { seededRng } from '../utils/seededRng'
import { markDailyDone } from '../utils/dailyChallenge'
import { recordBotWin } from '../utils/botLadder'
import type { StackingMode } from '@engine'
import { soundEffects } from '../composables/useSoundEffects'
import { supabase } from '../lib/supabase'
import { track } from '../utils/analytics'

export const useGameStore = defineStore('game', () => {
    // Timings (single tunable block).
    //
    // Two distinct categories — don't blindly cut both:
    //   BOT_DELAYS         pure dead time waiting on the bot. Cut aggressively.
    //   COMPREHENSION_STALLS  time the human needs to absorb what just happened
    //                      (stack landing, roulette spin, mercy elimination).
    //                      These ARE the drama — over-cutting makes the game feel
    //                      anaemic even when "snappier" by the stopwatch.
    const TIMINGS = {
        // --- BOT_DELAYS (pure dead time) ---
        botThink: 1600,                 // turn-start -> bot acts (was 2000 -> 1100)
        botSwapThink: 2800,             // swap card lands -> bot picks a target (needs
                                        // longer: the human must register their own hand
                                        // before it's exchanged)
        botRouletteColorPick: 900,      // bot picks roulette target color (was 1500 -> 600)

        // --- COMPREHENSION_STALLS (human reads the moment) ---
        openingDiscardStall: 1400,      // opening card flipped -> its effect resolves
        drawStaggerPenalty: 200,        // per card when human eats a +N stack (was 250 -> 90 too fast, restored drama)
        drawnPlayableAutoPlay: 1400,    // pause to read the drawn card before it auto-plays (was 1000 -> 400 -> 750)
        rouletteSpin: 800,              // between roulette card reveals — the most dramatic beat (was 800 -> 320 -> 520 -> 600)
        rouletteSafeStall: 4500,        // "Safe!" pause — the tray lingers so the drawn cards stay readable (was 1500 -> 600 -> 1100 -> 1600)
        rouletteEliminatedStall: 4500,  // mercy-elimination during roulette — emotional landing (was 1000 -> 400 -> 1500 -> 2100)
    } as const

    // --- State ---
    const gameState = ref<GameState>('LOBBY')
    const turnState = ref<TurnState>('WAITING_FOR_ACTION')

    // Dealing Animation State
    const isDealing = ref(false)
    const pendingDealCard = ref<{ playerId: string; card: Card } | null>(null)
    // House rule: the dealer — seat 1, the first player's (seat 0) previous seat
    // in the default counter-clockwise order — is a real player whose opening
    // discard resolves as their play (7-swap, Skip Everyone turn, 2p WRD4
    // self-target, …).
    const dealerIndex = ref(1)

    const deck = ref<Card[]>([])
    const discardPile = ref<Card[]>([])

    const players = ref<Player[]>([])
    const currentPlayerIndex = ref(0)
    // House rule: play proceeds counter-clockwise by default (reverse flips it).
    const direction = ref<1 | -1>(-1)

    const drawStack = ref(0)
    // WRD4s in the current unresolved draw chain (2p parity rule: odd chain
    // self-targets, even chain sends the stack to the opponent).
    const wrd4ChainCount = ref(0)
    // The single biggest stack that landed on anyone this game, and who dealt
    // it. Feeds the shareable kill card. Distinct from playerStats
    // .biggestStackSurvived, which is per-player and has no dealer.
    const biggestKill = ref<{ dealer: string; victim: string; amount: number } | null>(null)
    // Who last added to the live draw stack. In a stacked chain the dealer is
    // whoever played last before it landed, not whoever started it.
    let lastStackerName: string | null = null
    // One character per human turn: played / drew / ate a stack. Drives the
    // daily's share grid, and is the substrate a replay would need later.
    const turnLog = ref<string[]>([])
    const currentColor = ref<CardColor>('red')

    // For Roulette logic
    const rouletteTargetColor = ref<CardColor | null>(null)
    // House rule: roulette draws are revealed face-up — everyone sees the cards
    // the victim draws while seeking the target color. Cleared when the turn resolves.
    const rouletteReveal = ref<Card[]>([])

    // A just-drawn playable card (wild or not): the human decides whether to
    // play it (only that card) or pass. Cleared on either choice or a snapshot.
    const pendingDrawnPlayCard = ref<Card | null>(null)

    const winnerId = ref<string | null>(null)
    const swapInitiatorId = ref<string | null>(null)
    // Ambient "who did what" feed for the status ticker (swap notices, mercy
    // resets, …). Mirrors multiplayerStore's lastAction so both views render
    // one pattern.
    const lastAction = ref<{ text: string; n: number } | null>(null)
    let actionN = 0
    function shout(text: string) {
        lastAction.value = { text, n: ++actionN }
    }
    // The most recent engine event (same contract as the multiplayer store's
    // lastEvent): lets the MCP layer tell a hand swap from a draw without
    // diffing snapshots. Engine names (DRAW / ELIMINATED / …) — the wire
    // variant spells them out (YOU_DREW / HANDS_SWAPPED / …).
    const lastEvent = ref<{ t: string; n: number } | null>(null)
    let eventN = 0
    // House rules: skips stacked against the next player (STACKING_SKIP), and
    // the player who initiated a Color Roulette (they draw until a match).
    const skipStack = ref(0)
    const hasCalledUno = ref<Record<string, boolean>>({})
    // A player who hit 1 card without calling UNO — catchable until the window
    // closes. If it's a bot, the human gets a CAUGHT button; if it's the human,
    // a bot may catch them (~70%). Penalty is a draw 2 (house rule).
    const catchableId = ref<string | null>(null)
    let catchTimer: ReturnType<typeof setTimeout> | null = null
    const UNO_PENALTY = 2

    // Re-entrancy guard. Set when a play/draw is in flight so rapid clicks don't queue
    // up actions while bot delays / draw cascades / animations are still resolving.
    const actionInProgress = ref(false)

    // When the human throws their own card, PlayerHand already shows a flying-clone
    // animation arriving on the discard pile. CardPile would otherwise also fire its
    // "slam from above" on the new top card — double animation. Set this true right
    // before player-initiated playCard; CardPile reads + resets it. Bot plays leave
    // it false, so the slam is the ONLY visual (which is correct — there's no clone
    // for bot throws).
    const suppressDiscardSlam = ref(false)

    // Provenance of the most recent play — who threw which card. Drives the
    // seat-to-pile throw animation and special-card payoffs in GameView. The
    // counter retriggers watchers even when consecutive plays look identical.
    // `chain` carries the FULL card list for multi-plays — the pile only shows
    // the top card, so the human needs the chain revealed over the discard. A
    // Discard All with same-color riders also fills `chain` (chainKind:
    // 'discard') so the dump reveals the same way.
    const lastPlay = ref<{ playerId: string; card: Card; n: number; chain?: Card[]; chainKind?: 'chain' | 'discard' } | null>(null)
    let playCounter = 0

    // Engine's single constitution stack rule (value + adjacency); the bridge
    // state still declares it (canPlayCard keeps a deprecated placeholder
    // param), so it lives here as a constant — never surfaced to UI or config.
    // v2 removed the modes.
    const stackingMode = ref<'official'>('official')

    // --- Per-player stat tracking (keyed by player id) ---
    const gameStartTime = ref<number>(0)
    const playerStats = ref<Record<string, {
        peakCards: number
        drawCardsPlayed: number
        wildCardsPlayed: number
        cardsPlayedTotal: number
        skipsDealt: number
        swapsMade: number
        drawsTaken: number
        biggestStackSurvived: number
        unoCalls: number
        unoPenalties: number
    }>>({})

    // --- Getters ---
    const currentPlayer = computed(() => players.value[currentPlayerIndex.value])
    const topCard = computed(() => discardPile.value[discardPile.value.length - 1])

    // Derived, never latched — a stored flag here once stuck visible after the
    // hand grew past 2 (draw penalties), showing a pointless UNO button at 3+
    // cards. Show it only while calling UNO is meaningful: the human's turn at
    // exactly 2 cards (including a drawn playable card awaiting play-or-pass,
    // since playing it counts as going to 1), or while exposed in a catch window.
    const showUnoButton = computed(() => {
        if (gameState.value !== 'PLAYING') return false
        const human = players.value.find(pl => !pl.isBot)
        if (!human || human.isEliminated || hasCalledUno.value[human.id]) return false
        if (catchableId.value === human.id) return true
        return currentPlayer.value?.id === human.id
            && turnState.value === 'WAITING_FOR_ACTION'
            && human.hand.length === 2
    })

    // --- Engine bridge ---

    // The engine works on plain mutable state; here that state lives in the
    // store's refs, bridged through accessors so engine mutations hit the same
    // reactive objects the components render.
    const engineState: EngineState = {
        get players() { return players.value }, set players(v) { players.value = v },
        get deck() { return deck.value }, set deck(v) { deck.value = v },
        get discardPile() { return discardPile.value }, set discardPile(v) { discardPile.value = v },
        get currentPlayerIndex() { return currentPlayerIndex.value }, set currentPlayerIndex(v) { currentPlayerIndex.value = v },
        get dealerIndex() { return dealerIndex.value }, set dealerIndex(v) { dealerIndex.value = v },
        get direction() { return direction.value }, set direction(v) { direction.value = v },
        get drawStack() { return drawStack.value }, set drawStack(v) { drawStack.value = v },
        get wrd4ChainCount() { return wrd4ChainCount.value }, set wrd4ChainCount(v) { wrd4ChainCount.value = v },
        get currentColor() { return currentColor.value }, set currentColor(v) { currentColor.value = v },
        get turnState() { return turnState.value }, set turnState(v) { turnState.value = v },
        get gameState() { return gameState.value }, set gameState(v) { gameState.value = v },
        get winnerId() { return winnerId.value }, set winnerId(v) { winnerId.value = v },
        get rouletteTargetColor() { return rouletteTargetColor.value }, set rouletteTargetColor(v) { rouletteTargetColor.value = v },
        get swapInitiatorId() { return swapInitiatorId.value }, set swapInitiatorId(v) { swapInitiatorId.value = v },
        get skipStack() { return skipStack.value }, set skipStack(v) { skipStack.value = v },
        get hasCalledUno() { return hasCalledUno.value }, set hasCalledUno(v) { hasCalledUno.value = v },
        get stackingMode() { return stackingMode.value }, set stackingMode(v) { stackingMode.value = v },
    }

    // Map engine events onto host concerns: sounds, stats, the action guard,
    // and UNO policy (bot auto-call odds / catch windows are host decisions).
    // One handler for both obligation types: playing to 1 card, or being
    // handed the last one by a 7-swap / 0-rotate (receiver house rule).
    function handleAtOne(playerId: string) {
        const p = players.value.find(x => x.id === playerId)
        if (!p) return
        if (p.isBot && willCatchMercy(profileFor(p), hostRng)) {
            callUno(p.id)
        } else {
            openCatchWindow(p)
        }
    }

    function applyEvents(events: EngineEvent[]) {
        for (const e of events) {
            lastEvent.value = { t: e.t, n: ++eventN }
            switch (e.t) {
                case 'RESHUFFLE':
                    soundEffects.playCardShuffle()
                    break
                case 'DRAW':
                case 'ROULETTE_DRAW': {
                    soundEffects.playCardPick()
                    const p = players.value.find(x => x.id === e.playerId)
                    const s = playerStats.value[e.playerId]
                    if (p && s && p.hand.length > s.peakCards) {
                        s.peakCards = p.hand.length
                    }
                    if (e.t === 'ROULETTE_DRAW') {
                        // House rule: roulette reveals are face-up for the whole table.
                        rouletteReveal.value.push(e.card)
                    }
                    break
                }
                case 'TURN_ADVANCED':
                case 'PLAY_AGAIN':
                    // The previous player's action has fully resolved (or Skip
                    // Everyone kept the turn) — release the action guard.
                    actionInProgress.value = false
                    break
                case 'UNO_PENALTY': {
                    const s = playerStats.value[e.playerId]
                    if (s) s.unoPenalties++
                    break
                }
                case 'AT_ONE_UNCALLED':
                case 'AT_ONE_UNCALLED_RECEIVED':
                    // Same obligation whether you played to 1 card or a 7-swap /
                    // 0-rotate handed you the last one (receiver house rule).
                    handleAtOne(e.playerId)
                    break
                case 'ELIMINATED':
                case 'GAME_OVER':
                    // State carries these; the gameState watcher handles logging.
                    break
            }
        }
    }

    // --- Actions ---

    // Bumped whenever the current deal becomes obsolete (new game, return to
    // lobby). The async deal loop checks it after every await so a deal that
    // outlives its game can't keep mutating the next game's state.
    let dealGeneration = 0
    let spStartedAt = 0

    // The host's randomness source. The daily challenge swaps in a
    // date-seeded PRNG so shuffle, deals, and bot decisions replay
    // identically for every player in the world on the same day.
    let hostRng: () => number = Math.random
    let dailyDate: string | null = null
    /** Personality per bot seat, keyed by player id. */
    const botProfiles = ref<Record<string, BotProfile>>({})
    function profileFor(p: Player): BotProfile {
        return botProfiles.value[p.id] ?? BOT_LADDER[0]!
    }

    function initializeGame(
        playerNames: string[],
        // 村规 v2: single constitution stacking — the mode param is kept for
        // upstream call-site compatibility but never selects another mode.
        _mode?: StackingMode,
        opts?: { dailySeed?: string; botIds?: string[] },
    ) {
        dailyDate = opts?.dailySeed ?? null
        hostRng = dailyDate ? seededRng(`uno-daily-${dailyDate}`) : Math.random
        dealGeneration++
        closeCatchWindow()
        spStartedAt = Date.now()
        track('sp_game_started')
        players.value = playerNames.map((name, index) => ({
            id: `p-${index}`,
            name,
            hand: [],
            isEliminated: false,
            isBot: index > 0,
            score: 0
        }))
        // The daily forces its opponent rather than accepting one, so no
        // caller — and no unlock state — can change who the world plays.
        botProfiles.value = Object.fromEntries(
            players.value.filter(p => p.isBot).map((p, i) => [
                p.id,
                dailyDate ? dailyBot() : botById(opts?.botIds?.[i] ?? BOT_LADDER[0]!.id),
            ]),
        )

        const rawDeck = generateFullDeck()
        deck.value = shuffleDeck(rawDeck, hostRng)
        discardPile.value = []

        // DON'T deal cards here - will be done incrementally via dealInitialCards()

        currentPlayerIndex.value = 0
        // House rule: the dealer is the first player's (seat 0) previous seat —
        // seat 1 in the default counter-clockwise order. A real player: the
        // opening discard is treated as their play.
        dealerIndex.value = 1
        direction.value = -1
        drawStack.value = 0
        wrd4ChainCount.value = 0
        biggestKill.value = null
        lastStackerName = null
        turnLog.value = []
        gameState.value = 'PLAYING'
        winnerId.value = null
        turnState.value = 'DEALING'
        rouletteTargetColor.value = null
        rouletteReveal.value = []
        isDealing.value = true
        hasCalledUno.value = {}
        // GameView persists across rematches, so any in-flight flags from the
        // previous game must be cleared here or they leak into the new one.
        actionInProgress.value = false
        suppressDiscardSlam.value = false
        pendingDealCard.value = null
        pendingDrawnPlayCard.value = null
        swapInitiatorId.value = null
        lastAction.value = null
        lastEvent.value = null
        skipStack.value = 0
        gameStartTime.value = Date.now()

        // Initialize per-player stats
        const stats: typeof playerStats.value = {}
        for (const p of players.value) {
            stats[p.id] = {
                peakCards: 0, drawCardsPlayed: 0, wildCardsPlayed: 0,
                cardsPlayedTotal: 0, skipsDealt: 0, swapsMade: 0,
                drawsTaken: 0, biggestStackSurvived: 0, unoCalls: 0, unoPenalties: 0
            }
        }
        playerStats.value = stats
    }

    // Async function to deal initial cards one-by-one with animation support
    async function dealInitialCards(onCardDealt: (playerId: string, card: Card) => Promise<void>) {
        const CARDS_PER_PLAYER = 7
        const myGen = dealGeneration

        for (let round = 0; round < CARDS_PER_PLAYER; round++) {
            for (const player of players.value) {
                const card = drawCardFromDeck()
                if (!card) continue

                // Set pending card for animation
                pendingDealCard.value = { playerId: player.id, card }

                // Wait for animation callback. Animations are best-effort eye
                // candy — if one throws, the card is dealt instantly rather
                // than aborting the loop and stranding the game in DEALING.
                try {
                    await onCardDealt(player.id, card)
                } catch { /* animation failed — deal without it */ }

                // Deal became obsolete while awaiting (player left mid-deal,
                // rematch re-initialized) — stop before touching fresh state.
                // Clear the pending card so the stale entry can't render into
                // whatever view replaces this game.
                if (myGen !== dealGeneration) {
                    pendingDealCard.value = null
                    return
                }

                // Add card to hand after animation
                player.hand.push(card)
                pendingDealCard.value = null
            }
        }

        if (myGen !== dealGeneration) return

        // Deal the first discard: flip it face-up, then give the table a beat
        // to read the opening card before its effect (stack/skip/swap/roulette)
        // resolves. Previously the flip and the effect landed in the same frame
        // — the first player was already staring at a +4 stack before they'd
        // registered what the opening card was.
        const ev: EngineEvent[] = []
        const firstCard = engine.flipFirstDiscard(engineState, ev, hostRng)
        if (myGen !== dealGeneration) return
        applyEvents(ev)

        // Dealing complete — the opening card sits on the pile; the stall lets
        // it register before any effect fires.
        isDealing.value = false
        await new Promise(resolve => setTimeout(resolve, TIMINGS.openingDiscardStall))
        if (myGen !== dealGeneration) return

        const effectEv: EngineEvent[] = []
        engine.applyFirstDiscardEffect(engineState, firstCard, effectEv)
        if (turnState.value === 'CHOOSING_DEALER_WILD_COLOR') {
            const dealer = players.value[dealerIndex.value]
            if (dealer) {
                engine.resolveDealerWildColor(engineState, chooseBotColor(dealer))
                applyEvents(effectEv)
            }
        } else {
            applyEvents(effectEv)
        }

        // A plain opening (no first-action parked on the dealer or victim)
        // resolves to the human's WAITING_FOR_ACTION turn.
        if (turnState.value === 'DEALING') turnState.value = 'WAITING_FOR_ACTION'

    }

    function drawCardFromDeck(): Card | undefined {
        const ev: EngineEvent[] = []
        const card = engine.drawCardFromDeck(engineState, ev, hostRng)
        applyEvents(ev)
        return card
    }

    function drawCardToHand(player: Player): Card | undefined {
        const ev: EngineEvent[] = []
        const card = engine.drawCardToHand(engineState, player.id, ev, hostRng)
        applyEvents(ev)
        return card
    }

    function advanceTurn() {
        const ev: EngineEvent[] = []
        engine.advanceTurn(engineState, ev)
        applyEvents(ev)
    }

    function callUno(playerId: string) {
        hasCalledUno.value[playerId] = true
        // Calling UNO closes our own catch window — we're safe.
        if (catchableId.value === playerId) closeCatchWindow()
        const s = playerStats.value[playerId]
        if (s) s.unoCalls++
    }

    function clearCatchTimer() {
        if (catchTimer) { clearTimeout(catchTimer); catchTimer = null }
    }

    function closeCatchWindow() {
        catchableId.value = null
        clearCatchTimer()
    }

    // A player ended an action on exactly 1 card without calling UNO — open the
    // catch window. Bots forget ~30% of the time (existing), so this fires for
    // the human's exposure and for a bot that didn't auto-call.
    function openCatchWindow(player: Player) {
        closeCatchWindow()
        catchableId.value = player.id
        if (player.isBot) {
            // Bot forgot UNO — the human can catch it. Window auto-closes if missed.
            catchTimer = setTimeout(() => {
                if (catchableId.value === player.id) closeCatchWindow()
            }, 7000)
        } else {
            // Human is exposed — the UNO button derives from catchableId, and
            // a bot may pounce ~70% of the time before the window closes.
            const willCatch = hostRng() < 0.7
            catchTimer = setTimeout(() => {
                if (catchableId.value !== player.id) return
                if (willCatch) penalizeForgottenUno(player.id)
                else closeCatchWindow()
            }, 1800 + Math.random() * 1600)
        }
    }

    function penalizeForgottenUno(playerId: string) {
        const p = players.value.find(x => x.id === playerId)
        if (!p) { closeCatchWindow(); return }
        closeCatchWindow()
        const s = playerStats.value[p.id]
        if (s) s.unoPenalties++
        // Draw the penalty (mercy elimination is handled inside the engine).
        const ev: EngineEvent[] = []
        engine.penalizeUnoDraws(engineState, p.id, UNO_PENALTY, ev, hostRng)
        applyEvents(ev)
    }

    // Human catches an opponent (bot) who forgot UNO.
    function catchNoUno(targetId: string) {
        if (catchableId.value !== targetId) return
        penalizeForgottenUno(targetId)
    }

    function playCard(playerId: string, card: Card, selectedColor?: CardColor, discardAllDump?: string[]) {
        const player = players.value.find(p => p.id === playerId)
        if (!player) return

        // Discard All riders: the same-colored hand cards that ride along with
        // the DA (undefined dump = the classic all-of-them). Captured BEFORE
        // the engine removes them so the reveal can show the whole batch —
        // the pile only ever shows the DA on top. Mirrors handleDiscardAll
        // (which filters the hand AFTER the DA is already out).
        let dumped: Card[] = []
        if (card.type === 'discardAll') {
            const dumpSet = discardAllDump ? new Set(discardAllDump) : null
            dumped = player.hand.filter(c => c.id !== card.id && c.color === card.color && (!dumpSet || dumpSet.has(c.id)))
        }

        const res = engine.playCard(engineState, playerId, card.id, { selectedColor, rng: hostRng, discardAllDump })
        if (!res.ok) return

        // Roulette carries no draw value, so it never makes anyone the dealer.
        if (getDrawValue(card) > 0 && card.type !== 'wildColorRoulette') {
            lastStackerName = player.name
        }
        if (!player.isBot) turnLog.value.push('p')

        // Apply events before setting lastPlay: its watcher is flush:'sync'
        // (GameView throw animation), so an exception there would unwind this
        // function — the action guard and UNO policy must already be settled.
        applyEvents(res.events)

        // Track card play stats (a DA dump counts its riders, like a chain).
        const s = playerStats.value[playerId]
        if (s) {
            const played = dumped.length > 0 ? [card, ...dumped] : [card]
            s.cardsPlayedTotal += played.length
            s.wildCardsPlayed += played.filter(c => c.color === 'wild').length
            s.drawCardsPlayed += played.filter(c => getDrawValue(c) > 0).length
            s.skipsDealt += played.filter(c => c.type === 'skip' || c.type === 'skipEveryone').length
        }

        playCounter++
        lastPlay.value = dumped.length > 0
            ? { playerId, card, n: playCounter, chain: [card, ...dumped], chainKind: 'discard' }
            : { playerId, card, n: playCounter }

        // Sounds
        soundEffects.playCardLand()
        if (card.color === 'wild' || card.type.includes('draw') || card.type === 'skip' || card.type === 'reverse') {
            soundEffects.playSpecialCard()
        }
    }

    function applyCardEffect(card: Card) {
        const ev: EngineEvent[] = []
        engine.applyCardEffect(engineState, card, ev)
        applyEvents(ev)
    }

    function rotateHands() {
        const ev: EngineEvent[] = []
        engine.rotateActiveHands(engineState, ev)
        applyEvents(ev)
    }

    function drawCardsForCurrentPlayer() {
        const p = currentPlayer.value
        if (!p) return
        actionInProgress.value = true

        if (!p.isBot) turnLog.value.push(drawStack.value > 0 ? 'x' : 'd')

        if (drawStack.value > 0) {
            // Stacking Penalty Draw
            const cardsToDraw = drawStack.value
            const ps = playerStats.value[p.id]
            if (ps) {
                ps.drawsTaken++
                if (cardsToDraw > ps.biggestStackSurvived) {
                    ps.biggestStackSurvived = cardsToDraw
                }
            }
            // A reverse can bounce a stack back onto its own stacker in a
            // two-player game; "X stacked +8 on X" is not a brag.
            if (lastStackerName && lastStackerName !== p.name && cardsToDraw > (biggestKill.value?.amount ?? 0)) {
                biggestKill.value = { dealer: lastStackerName, victim: p.name, amount: cardsToDraw }
            }
            lastStackerName = null
            drawStack.value = 0
            wrd4ChainCount.value = 0
            let drawnCount = 0
            function drawNext() {
                // If this player got eliminated mid-stack (crossed the mercy
                // threshold) or the game ended, stop shoveling cards into an
                // emptied hand and don't advance a finished game.
                if (p?.isEliminated || gameState.value === 'GAME_OVER') {
                    if (gameState.value !== 'GAME_OVER') advanceTurn()
                    return
                }
                if (drawnCount < cardsToDraw) {
                    if (p) drawCardToHand(p)
                    drawnCount++
                    setTimeout(drawNext, TIMINGS.drawStaggerPenalty)
                } else {
                    advanceTurn()
                }
            }
            drawNext()
        } else {
            // Standard Draw: house rule — draw EXACTLY ONE card. If it's
            // playable it MUST be played single (never chained); otherwise
            // the turn passes. No draw-until-playable loop.
            const card = drawCardToHand(p)
            if (!card) { advanceTurn(); return }
            const ps = playerStats.value[p.id]
            if (ps) ps.drawsTaken++

            // Mercy/elimination bail after the draw: a mercy rule can have
            // eliminated the player or ended the game mid-draw.
            if (p?.isEliminated || gameState.value === 'GAME_OVER') {
                if (gameState.value !== 'GAME_OVER') advanceTurn()
                return
            }

            // No discard left to compare against (shouldn't happen mid-game,
            // but a reshuffle can run the pile dry) — pass the turn.
            if (!topCard.value) { advanceTurn(); return }

            if (canPlayCard(card, topCard.value, currentColor.value, 0)) {
                if (card.color === 'wild') {
                    // A drawn wild still needs a color when played, but the draw
                    // is play-or-pass like any other: the human may decline and
                    // keep the card (the color is picked only if actually played).
                    if (!p.isBot) {
                        pendingDrawnPlayCard.value = card
                        return
                    }
                    const colorToPick = chooseBotColor(p)
                    setTimeout(() => {
                        if (p?.isEliminated || gameState.value === 'GAME_OVER') {
                            if (gameState.value !== 'GAME_OVER') advanceTurn()
                            return
                        }
                        playerActionPlayCard(card, colorToPick)
                    }, TIMINGS.drawnPlayableAutoPlay)
                    return
                }
                if (p.isBot) {
                    // Bots always take the play (single card, never chained).
                    setTimeout(() => {
                        if (p?.isEliminated || gameState.value === 'GAME_OVER') {
                            if (gameState.value !== 'GAME_OVER') advanceTurn()
                            return
                        }
                        playerActionPlayCard(card)
                    }, TIMINGS.drawnPlayableAutoPlay)
                    return
                }
                // Human gets to decide: play just this card or pass.
                pendingDrawnPlayCard.value = card
            } else {
                // Not playable — turn passes.
                advanceTurn()
            }
        }
    }

    // House rule: a drawn playable card may be played — only that card, never
    // chained with the hand. A wild needs the chosen color (the view opens the
    // color picker before calling this).
    function playDrawnCard(color?: CardColor) {
        const card = pendingDrawnPlayCard.value
        if (!card) return
        pendingDrawnPlayCard.value = null
        playerActionPlayCard(card, color)
    }

    // Or passed: the turn simply moves on.
    function passDrawnCard() {
        if (!pendingDrawnPlayCard.value) return
        pendingDrawnPlayCard.value = null
        advanceTurn()
    }

    // Execute Roulette Draw Logic — the engine does one draw per step, the
    // store owns the pacing stalls between steps.
    function executeRouletteDraw() {
        const ev: EngineEvent[] = []
        const outcome = engine.rouletteDrawStep(engineState, ev, hostRng)
        applyEvents(ev)

        if (outcome === 'match') {
            // Add a stall so the user can see the final card before turn jumps
            setTimeout(finishRouletteTurn, TIMINGS.rouletteSafeStall)
        } else if (outcome === 'eliminated') {
            // Mercy rule trigger — emotional landing needs to breathe.
            setTimeout(finishRouletteTurn, TIMINGS.rouletteEliminatedStall)
        } else if (outcome === 'continue') {
            setTimeout(executeRouletteDraw, TIMINGS.rouletteSpin)
        }
        // 'exhausted': the engine already ended the turn — nothing to schedule.
    }

    function finishRouletteTurn() {
        const ev: EngineEvent[] = []
        engine.finishRouletteTurn(engineState, ev)
        applyEvents(ev)
        // The reveal tray stays readable through the end-of-spin stall, then clears.
        rouletteReveal.value = []
    }

    function executeBotRouletteChoice() {
        if (!currentPlayer.value?.isBot || turnState.value !== 'CHOOSING_ROULETTE_COLOR') return

        const bot = currentPlayer.value
        const color = chooseBotColor(bot)

        // Small delay for realism
        setTimeout(() => {
            if (turnState.value === 'CHOOSING_ROULETTE_COLOR') {
                setRouletteColor(color)
            }
        }, TIMINGS.botRouletteColorPick)
    }

    function swapHands(targetPlayerId: string) {
        if (turnState.value !== 'CHOOSING_PLAYER_TO_SWAP') return
        const invokerId = swapInitiatorId.value
        const ev: EngineEvent[] = []
        const swapped = engine.swapHands(engineState, targetPlayerId, ev)
        if (swapped) {
            if (invokerId) {
                const s = playerStats.value[invokerId]
                if (s) s.swapsMade++
            }
            // A 7-swap hands each side the other's entire hand — say so, or
            // the sudden hand change reads as a draw or a glitch.
            const invoker = players.value.find(p => p.id === invokerId)
            const targetName = players.value.find(p => p.id === targetPlayerId)?.name ?? 'PLAYER'
            shout(invoker?.isBot ? `${invoker.name} 与你交换了手牌` : `你与 ${targetName} 交换了手牌`)
        }
        applyEvents(ev)
    }

    function returnToLobby() {
        dealGeneration++
        closeCatchWindow()
        gameState.value = 'LOBBY'
        players.value = []
        deck.value = []
        discardPile.value = []
    }

    function playerActionPlayCard(card: Card, selectedColor?: CardColor, discardAllDump?: string[]) {
        if (!currentPlayer.value) return
        actionInProgress.value = true
        playCard(currentPlayer.value.id, card, selectedColor, discardAllDump)
    }

    // House rule: play several chainable cards as one action via the engine.
    // A freshly drawn card is never chainable — declined while pending.
    function playerActionMultiPlay(cards: Card[], topCardId: string, selectedColor?: CardColor, useDragon = false) {
        if (!currentPlayer.value || pendingDrawnPlayCard.value) return
        actionInProgress.value = true
        const res = engine.playCards(
            engineState, currentPlayer.value.id, cards.map(c => c.id), topCardId,
            { selectedColor, rng: hostRng, useDragon },
        )
        if (!res.ok) return

        applyEvents(res.events)

        // Track chain stats (sum over the whole chain).
        const s = playerStats.value[currentPlayer.value.id]
        if (s) {
            s.cardsPlayedTotal += cards.length
            s.wildCardsPlayed += cards.filter(c => c.color === 'wild').length
            s.drawCardsPlayed += cards.filter(c => getDrawValue(c) > 0).length
            s.skipsDealt += cards.filter(c => c.type === 'skip').length
        }

        // Multi has no flying clone — CardPile's slam is the only visual.
        suppressDiscardSlam.value = false
        const top = cards.find(c => c.id === topCardId) ?? cards[cards.length - 1]!
        playCounter++
        lastPlay.value = { playerId: currentPlayer.value.id, card: top, n: playCounter, chain: cards }
        soundEffects.playCardLand()
    }

    // House rule: the player facing a skip stack ends it by accepting — the
    // engine advances the turn skipStack times (TURN_ADVANCED events release
    // the action guard exactly like a normal play).
    function acceptSkipStackStore(): void {
        if (turnState.value !== 'STACKING_SKIP') return
        actionInProgress.value = true
        const ev: EngineEvent[] = []
        engine.acceptSkipStack(engineState, ev)
        applyEvents(ev)
    }

    // --- Bot AI Logic ---

    function executeBotTurn() {
        const bot = currentPlayer.value
        if (!bot || !bot.isBot || gameState.value !== 'PLAYING') return

        // House rule — skip stack: the bot faces N stacked skips. Counter only
        // with a card of the top's own type (skip on a skip, reverse on a 2p
        // reverse token); otherwise accept the stack.
        if (turnState.value === 'STACKING_SKIP') {
            const top = topCard.value
            if (!top) return
            const playableSkips = bot.hand.filter(c =>
                c.type === top.type && canPlayCard(c, top, currentColor.value, 0)
            )
            if (playableSkips.length > 0) playerActionPlayCard(playableSkips[0]!)
            else acceptSkipStackStore()
            return
        }

        if (turnState.value !== 'WAITING_FOR_ACTION') return

        const top = topCard.value
        if (!top) return

        const playableCards = bot.hand.filter(c =>
            canPlayCard(c, top, currentColor.value, drawStack.value)
        )

        const cardToPlay = chooseCard(
            { playable: playableCards, drawStack: drawStack.value, opponents: [] },
            profileFor(bot),
            hostRng,
        )
        if (cardToPlay) {
            const colorToPick = cardToPlay.color === 'wild' ? chooseBotColor(bot) : undefined
            playerActionPlayCard(cardToPlay, colorToPick)
        } else {
            drawCardsForCurrentPlayer()
        }
    }

    function chooseBotColor(bot: Player): CardColor {
        return chooseWildColor(bot.hand, profileFor(bot), hostRng)
    }

    function executeBotSwap() {
        if (!currentPlayer.value?.isBot || turnState.value !== 'CHOOSING_PLAYER_TO_SWAP') return
        const bot = currentPlayer.value
        const otherPlayers = players.value.filter(p => p.id !== bot?.id && !p.isEliminated)
        const target = bot && chooseSwapTarget(
            { playable: [], drawStack: 0, opponents: otherPlayers },
            profileFor(bot),
            hostRng,
        )
        if (target) swapHands(target.id)
    }

    watch([currentPlayerIndex, gameState, turnState, topCard], () => {
        if (gameState.value !== 'PLAYING') return

        const player = currentPlayer.value
        // The roulette spin is SELF-DRIVING: setRouletteColor starts the draw
        // chain and every outcome schedules its own continuation (continue ->
        // next step, match/eliminated -> finishRouletteTurn, exhausted -> the
        // engine already passed the turn). Acting from here too would run a
        // SECOND draw loop alongside the spin: the victim draws cards past a
        // match, and two matches schedule two finishRouletteTurns — each
        // advances the turn, so the victim's seat is skipped and the next
        // player (the bot, in 2p) lands a free play.
        if (player?.isBot && turnState.value === 'ROULETTE_DRAWING') return

        // If it's a bot's turn OR bot is forced to act (Roulette)
        if (player?.isBot) {
            // A bot hand-swap gets a longer, dedicated beat: the human must
            // register their own hand BEFORE it gets exchanged. The status
            // ticker shows "BOT IS CHOOSING SWAP TARGET..." through it.
            if (turnState.value === 'CHOOSING_PLAYER_TO_SWAP') {
                setTimeout(() => {
                    if (gameState.value !== 'PLAYING') return
                    if (turnState.value === 'CHOOSING_PLAYER_TO_SWAP') executeBotSwap()
                }, TIMINGS.botSwapThink)
                return
            }
            // Debounce slightly to prevent rapid-fire on same turn
            setTimeout(() => {
                // Re-check conditions after delay (game might have ended or state changed)
                if (gameState.value !== 'PLAYING') return
                if (currentPlayerIndex.value !== players.value.indexOf(player) &&
                    turnState.value !== 'ROULETTE_DRAWING' &&
                    turnState.value !== 'CHOOSING_ROULETTE_COLOR') return

                if (turnState.value === 'CHOOSING_ROULETTE_COLOR') {
                    executeBotRouletteChoice()
                } else {
                    executeBotTurn()
                }
            }, TIMINGS.botThink)
        } else {
            // Human player logic:
            // The drawing loop is started by setRouletteColor once they choose.
            // No automated action needed here for WAITING_FOR_ACTION.
        }
    }, { immediate: true })

    // Auto-log results when game ends
    watch(gameState, (newState) => {
        if (newState === 'GAME_OVER') {
            const human = players.value.find(p => !p.isBot)
            track('sp_game_finished', {
                result: human && winnerId.value === human.id ? 'won' : 'lost',
                duration_seconds: spStartedAt ? Math.round((Date.now() - spStartedAt) / 1000) : undefined,
            })
            // Ladder progress is solo-only and never from the daily: the daily
            // pins its own opponent, so clearing it would otherwise unlock the
            // hardest rung without ever facing the ones below it.
            if (!dailyDate && human && winnerId.value === human.id) {
                const beaten = players.value.find(pl => pl.isBot)
                if (beaten) {
                    const prof = botProfiles.value[beaten.id]
                    if (prof) {
                        recordBotWin(prof.id)
                        // Rung, not just id: the drop-off per rung is what says
                        // whether the ladder pulls people back or stalls them.
                        track('bot_defeated', {
                            bot_id: prof.id,
                            rung: BOT_LADDER.findIndex(b => b.id === prof.id) + 1,
                        })
                    }
                }
            }
            if (dailyDate) {
                const humanStats = human ? playerStats.value[human.id] : null
                const dailyResult = human && winnerId.value === human.id
                    ? 'won'
                    : (human?.isEliminated ? 'eliminated' : 'lost')
                const dailyTurns = humanStats ? humanStats.cardsPlayedTotal + humanStats.drawsTaken : 0
                markDailyDone({
                    date: dailyDate,
                    result: dailyResult,
                    turns: dailyTurns,
                    log: turnLog.value.join(''),
                })
                // Separate from sp_game_finished, which cannot distinguish the
                // daily from a practice game, and cannot see 'eliminated' at all.
                track('daily_finished', { result: dailyResult, turns: dailyTurns })
            }
            logGameResults()
        }
    })

    async function logGameResults() {
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) return
        // 村规：匿名用户（未 CLAIM ACCOUNT）可以玩，但成绩不持久化——
        // 榜单/日挑战/成就只属于转正用户。
        if (user.is_anonymous) return

        const humanPlayer = players.value.find(p => !p.isBot)
        if (!humanPlayer) return

        const s = playerStats.value[humanPlayer.id]
        if (!s) return

        const duration = Math.round((Date.now() - gameStartTime.value) / 1000)
        let result: 'won' | 'lost' | 'eliminated' = 'lost'
        if (winnerId.value === humanPlayer.id) result = 'won'
        else if (humanPlayer.isEliminated) result = 'eliminated'

        const gameId = dailyDate ? `daily-${dailyDate}` : `bot-${Date.now()}`

        await supabase.from('game_results').insert({
            game_id: gameId,
            user_id: user.id,
            opponent_count: players.value.length - 1,
            result,
            cards_remaining: humanPlayer.hand.length,
            peak_cards: s.peakCards,
            draw_cards_played: s.drawCardsPlayed,
            wild_cards_played: s.wildCardsPlayed,
            cards_played_total: s.cardsPlayedTotal,
            skips_dealt: s.skipsDealt,
            swaps_made: s.swapsMade,
            draws_taken: s.drawsTaken,
            biggest_stack_survived: s.biggestStackSurvived,
            uno_calls: s.unoCalls,
            uno_penalties: s.unoPenalties,
            game_duration_secs: duration,
            is_bot_game: true
        })
    }

    return {
        gameState,
        turnState,
        deck,
        discardPile,
        players,
        currentPlayerIndex,
        direction,
        drawStack,
        biggestKill,
        botProfiles,
        turnLog,
        currentColor,
        winnerId,
        skipStack,
        currentPlayer,
        topCard,
        rouletteTargetColor,
        rouletteReveal,
        pendingDrawnPlayCard,
        showUnoButton,
        catchableId,
        catchNoUno,
        hasCalledUno,
        actionInProgress,
        suppressDiscardSlam,
        lastPlay,
        lastAction,
        lastEvent,
        playerStats,
        initializeGame,
        drawCardFromDeck,
        drawCardToHand,
        playCard,
        applyCardEffect,
        rotateHands,
        drawCardsForCurrentPlayer,
        playDrawnCard,
        passDrawnCard,
        swapHands,
        playerActionPlayCard,
        playerActionMultiPlay,
        acceptSkipStack: acceptSkipStackStore,
        executeRouletteDraw,
        setRouletteColor,
        chooseDealerWildColor,
        callUno,
        isDealing,
        pendingDealCard,
        dealInitialCards,
        returnToLobby
    }

    function setRouletteColor(color: CardColor) {
        if (engine.setRouletteColor(engineState, color)) {
            executeRouletteDraw()
        }
    }

    // House rule: the dealer names the colour for a wild opening discard. In
    // single-player the dealer is always the bot and resolves automatically in
    // dealInitialCards; this stays for API symmetry (and future human dealers).
    function chooseDealerWildColor(color: CardColor) {
        if (engine.resolveDealerWildColor(engineState, color)) {
            const ev: EngineEvent[] = []
            applyEvents(ev)
        }
    }
})

/**
 * WebMCP tool layer for UNO No Mercy.
 *
 * Exposes the live game as MCP tools so a visiting agent can play a real seat
 * through the actual Pinia stores. No game rules are reimplemented here — every
 * move tool is a thin wrapper over `multiplayerStore` (online) or `gameStore`
 * (single-player), which remain the single source of truth. The only logic that
 * lives here is read-shaping, legal-move computation (via the exported
 * `canPlayCard`), and dynamic tool registration that mirrors the current legal
 * actions so the agent can infer what to do at each step.
 *
 * Two surfaces are populated:
 *   - `window.__unoMcp` — always present; the reliable contract for the headless
 *     driver and any non-standard client. `{ version, listTools, callTool }`.
 *   - `navigator.modelContext` — best-effort registration against the emerging
 *     WebMCP standard so a standards-capable agentic browser auto-discovers the
 *     tools just by visiting the site. Absent in most browsers today; guarded.
 */
import type { Pinia } from 'pinia'
import { useMultiplayerStore } from '../stores/multiplayerStore'
import { useGameStore } from '../stores/gameStore'
import { useAuthStore } from '../stores/authStore'
import { canPlayCard } from '../utils/gameRules'
import { canChainCards, getDrawValue } from '@engine'
import type { Card, CardColor } from '../types/card'

type Mode = 'lobby' | 'single' | 'multi'

const COLORS: CardColor[] = ['red', 'blue', 'green', 'yellow']
const HUMAN_ID = 'p-0'

interface JsonSchema {
    type: 'object'
    properties?: Record<string, unknown>
    required?: string[]
}

interface ToolDef {
    name: string
    description: string
    inputSchema: JsonSchema
    handler: (args: Record<string, any>) => Promise<unknown>
}

interface ToolInfo {
    name: string
    description: string
    inputSchema: JsonSchema
}

const HOW_TO_PLAY = `Open Mercy — how to play (you only need this to play *well*; you can play
*legally* just by picking from \`legal_moves\` in get_state).

Goal: be the first to empty your hand. If your hand ever reaches 25 cards you are
ELIMINATED (the mercy rule) — avoid getting buried under draw stacks.

A card is playable if it matches the current color, or matches the top card's
number/symbol, or is a wild. A Wild Reverse Draw 4 carries both the reverse and
the +4 markers, so a reverse or a colored draw4 can follow it regardless of the
live color. When a draw card is on top and a draw stack is active you may only
respond with another draw card of equal-or-higher draw value that also matches
the pile's color or symbol (wild draw cards are exempt from the color/symbol
match). While a skip stack is landing, only the top card's own type answers.

Card types beyond the classic deck:
  - draw2 / draw4 / draw6 / draw10: stack penalties onto the next player.
  - skipEveryone: everyone is skipped, you play again.
  - reverse: flips direction (acts as skip in a 2-player game).
  - discardAll: discard every card of the chosen color at once.
  - number 0: all hands rotate in the direction of play.
  - number 7: swap your entire hand with a chosen opponent (mandatory).
  - wildColorRoulette: the next player draws until they hit the chosen color.

House rules you get via multi_play:
  - Chains: play 2+ same-value numbers (0/7 excluded), same-type skips/reverses/
    skipEveryone, or same-draw-value draw cards in ONE move — effects stack.
  - Dragon: a chain of 4+ number cards may use_dragon — draw up to 24 (one under
    the mercy line) and play again. Risky: 24 is one draw away from elimination.
  - Skip tokens: a skip stack travels one token per card; you may counter with
    skip cards (reverse in 2p) or accept_skip_stack to eat ONE token.

Tactics: dump big draw cards when an opponent is low; hold a 7-swap to offload a
huge hand; keep a wild as an escape; and CALL MERCY the moment you are about to be
left with one card or you take a penalty. Chain cheap same-value numbers before
an opponent goes out; save the Dragon for a hand you can win from 24.

The play loop: call wait_for_turn, then get_state, then choose one of the actions
in \`legal_moves\` (or the chains in required_action.options.chains), then repeat
until the game is finished.`

export function registerMcpTools(pinia: Pinia): void {
    const mp = useMultiplayerStore(pinia)
    const sp = useGameStore(pinia)
    const auth = useAuthStore(pinia)

    // Multiplayer needs a session. A visiting agent never clicks PLAY NOW, so
    // provision the same guest session the button would.
    const ensureSession = async () => {
        if (!auth.user) await auth.signInAnonymously()
    }

    const mode = (): Mode => {
        // Prefer live room membership over currentGame: the derived row is
        // null while connecting/reconnecting and could be stale after a
        // rejected-intent rollback, but the room code is authoritative — a
        // connected agent must never see lobby tools (create/join) mid-game.
        if (mp.currentGame) return 'multi'
        if (mp.roomCode) return 'multi'
        if (sp.gameState !== 'LOBBY') return 'single'
        return 'lobby'
    }

    // ---- read model ----------------------------------------------------------

    const myHand = (): Card[] => {
        if (mode() === 'multi') return (mp.myPlayer?.hand as Card[]) ?? []
        if (mode() === 'single') return (sp.players[0]?.hand as Card[]) ?? []
        return []
    }

    const topCard = (): Card | undefined => {
        if (mode() === 'multi') {
            const pile = (mp.currentGame?.discard_pile as Card[]) ?? []
            return pile[pile.length - 1]
        }
        return sp.topCard as Card | undefined
    }

    const ruleContext = () => {
        if (mode() === 'multi') {
            return {
                color: (mp.currentGame?.current_color as CardColor) ?? 'red',
                drawStack: mp.currentGame?.draw_stack ?? 0,
            }
        }
        return { color: sp.currentColor, drawStack: sp.drawStack }
    }

    const turnStateOf = (): string => {
        if (mode() === 'multi') return mp.currentGame?.turn_state ?? 'WAITING_FOR_ACTION'
        return sp.turnState
    }

    const isMyTurn = (): boolean => {
        if (mode() === 'multi') return mp.isMyTurn
        if (mode() === 'single') return sp.gameState === 'PLAYING' && sp.currentPlayerIndex === 0
        return false
    }

    const pendingDrawnPlayable = (): Card | null => {
        if (mode() === 'multi') return (mp.pendingDrawnPlayableCard as Card | null) ?? null
        return (sp.pendingDrawnPlayCard as Card | null) ?? null
    }

    const legalPlays = (): Card[] => {
        const top = topCard()
        if (!top) return []
        const { color, drawStack } = ruleContext()
        return myHand().filter((c) => canPlayCard(c, top, color, drawStack))
    }

    // Skip-token gate: while STACKING_SKIP the only legal counters are cards
    // of the top's own type (skip on a skip, reverse on a 2p reverse token),
    // plus accepting a token — mirrors the engine gate exactly.
    const inSkipGate = (): boolean => turnStateOf() === 'STACKING_SKIP'

    const counterPlays = (): Card[] => {
        if (!inSkipGate()) return []
        const top = topCard()
        if (!top) return []
        const { color } = ruleContext()
        return myHand().filter((c) => c.type === top.type && canPlayCard(c, top, color, 0))
    }

    // Chain family of a card: number chains group by value; draw cards by their
    // draw value (official single-stack: colored vs wild must also match, which
    // canChainCards validates); skip/reverse/skipEveryone by type.
    const chainFamilyKey = (c: Card): string => {
        if (c.type === 'number') return `n${c.value}`
        const dv = getDrawValue(c)
        if (dv > 0) return `d${dv}`
        return c.type
    }

    // Groups of 2+ chainable cards in hand (used to advertise chain moves to
    // the agent; multi_play itself re-validates with canChainCards).
    const chainGroups = (): Array<{ card_ids: string[]; top_card_id: string; can_dragon: boolean }> => {
        if (!isMyTurn() || ['CHOOSING_PLAYER_TO_SWAP', 'CHOOSING_ROULETTE_COLOR', 'DEALING', 'ROULETTE_DRAWING'].includes(turnStateOf())) return []
        const top = topCard()
        if (!top) return []
        const { color, drawStack } = ruleContext()
        const stack = inSkipGate() ? 0 : drawStack
        const byFamily = new Map<string, Card[]>()
        for (const c of myHand()) {
            const k = chainFamilyKey(c)
            byFamily.set(k, [...(byFamily.get(k) ?? []), c])
        }
        const out: Array<{ card_ids: string[]; top_card_id: string; can_dragon: boolean }> = []
        for (const group of byFamily.values()) {
            if (group.length < 2) continue
            // «村规» skip gate: a travelling skip stack is answered only by
            // counters of the top's own type (skip on a skip, reverse on a 2p
            // reverse token) — EVERY chain card included. Any other chain
            // family advertised here (value chains, draw chains, skipEveryone)
            // is a dead option the engine rejects outright.
            if (inSkipGate()) {
                const counterType = top.type === 'skip' || top.type === 'reverse' ? top.type : null
                if (!counterType || !group.every((c) => c.type === counterType)) continue
            }
            if (!canChainCards(group, top, color, stack)) continue
            const canDragon = group.length >= 4 && group.every((c) => c.type === 'number')
            out.push({
                card_ids: group.map((c) => c.id),
                top_card_id: group[group.length - 1]!.id,
                can_dragon: canDragon,
            })
        }
        return out
    }

    const opponents = (): Array<{ id: string; name: string; card_count: number | null; eliminated: boolean }> => {
        if (mode() === 'multi') {
            const meId = mp.myPlayer?.user_id
            return mp.gamePlayers
                .filter((p) => p.user_id !== meId)
                .map((p) => ({
                    id: p.user_id,
                    name: p.name,
                    card_count: Array.isArray(p.hand) ? (p.hand as Card[]).length : null,
                    eliminated: p.is_eliminated,
                }))
        }
        if (mode() === 'single') {
            return sp.players
                .filter((p) => p.id !== HUMAN_ID)
                .map((p) => ({ id: p.id, name: p.name, card_count: p.hand.length, eliminated: p.isEliminated }))
        }
        return []
    }

    // Mirror legal_moves: what the agent can legally do right now and how.
    const requiredAction = (): { action: string; options: unknown } => {
        const finished =
            (mode() === 'multi' && mp.currentGame?.status === 'finished') ||
            (mode() === 'single' && sp.gameState === 'GAME_OVER')
        if (finished) {
            // No decision is due — the round is over. Never leak a stale
            // "play or draw" prompt from the last snapshot.
            return { action: 'game_over', options: null }
        }
        const ts = turnStateOf()
        if (mode() === 'lobby') {
            return { action: 'start_or_join', options: null }
        }
        if (!isMyTurn()) return { action: 'wait_for_turn', options: null }
        if (pendingDrawnPlayable()) {
            // A drawn playable card (wild or not): play it (only that card,
            // with a color for non-roulette wilds) or pass — a discardAll just
            // drawn goes out alone (no same-colored riders). A roulette's
            // color is chosen by the VICTIM after the play, not the player.
            const card = pendingDrawnPlayable()!
            return {
                action: 'play_or_pass_drawn',
                options: {
                    card: { id: card.id, color: card.color, type: card.type, value: card.value, needs_color: card.color === 'wild' && card.type !== 'wildColorRoulette' },
                },
            }
        }
        switch (ts) {
            case 'STACKING_SKIP':
                return {
                    action: 'accept_skip_or_counter',
                    options: {
                        can_accept: true,
                        counters: counterPlays().map((c) => ({
                            id: c.id,
                            color: c.color,
                            type: c.type,
                            value: c.value,
                            needs_color: false,
                        })),
                        chains: chainGroups().map((g) => ({ ...g, needs_color: false })),
                    },
                }
            case 'CHOOSING_PLAYER_TO_SWAP':
                return { action: 'choose_swap_target', options: { players: opponents() } }
            case 'CHOOSING_ROULETTE_COLOR':
                return { action: 'choose_roulette_color', options: { colors: COLORS } }
            case 'CHOOSING_DEALER_WILD_COLOR':
                // House rule: the dealer names the colour for a wild opening discard.
                return { action: 'choose_dealer_wild_color', options: { colors: COLORS } }
            case 'DEALING':
            case 'ROULETTE_DRAWING':
                return { action: 'wait', options: null }
            default:
                return {
                    action: 'play_or_draw',
                    options: {
                        playable: legalPlays().map((c) => ({
                            id: c.id,
                            color: c.color,
                            type: c.type,
                            value: c.value,
                            needs_color: c.color === 'wild' && c.type !== 'wildColorRoulette',
                        })),
                        chains: chainGroups().map((g) => ({
                            ...g,
                            needs_color: g.top_card_id
                                ? (() => {
                                      const top = myHand().find((c) => c.id === g.top_card_id)
                                      return !!top && top.color === 'wild' && top.type !== 'wildColorRoulette'
                                  })()
                                : false,
                        })),
                        can_draw: true,
                    },
                }
        }
    }

    // Server authority: CALL_UNO is legal whenever the caller holds <= 2 cards
    // (any time — own turn, or exposed in a catch window after playing to 1).
    // "On my turn only" was a client invention that hid the off-turn save.
    const shouldCallUno = (): boolean => {
        if (mode() === 'lobby') return false
        if (myHand().length > 2) return false
        if (mode() === 'multi') {
            if (mp.currentGame?.status === 'finished') return false
            return !(mp.myPlayer?.is_eliminated ?? false)
        }
        if (mode() === 'single') {
            if (sp.gameState === 'GAME_OVER') return false
            return !(sp.players[0]?.isEliminated ?? false)
        }
        return false
    }

    const buildState = () => {
        const m = mode()
        const top = topCard()
        const { color, drawStack } = ruleContext()
        const finished =
            (m === 'multi' && mp.currentGame?.status === 'finished') ||
            (m === 'single' && sp.gameState === 'GAME_OVER')
        const winnerId =
            m === 'multi' ? (mp.currentGame?.winner_id ?? null)
            : m === 'single' ? sp.winnerId
            : null
        const meId = m === 'multi' ? (mp.myPlayer?.user_id ?? null) : m === 'single' ? HUMAN_ID : null
        // Why the agent's OWN seat is out: emptied the hand (won), busted at
        // 25 (mercy), or removed by the host (kicked). Null while playing.
        const eliminationReason = (() => {
            if (!finished || meId === null) return null
            if (winnerId && winnerId === meId) return 'won'
            if (m === 'multi') return mp.eliminatedReasons[meId] ?? null
            if (m === 'single') return sp.players[0]?.isEliminated ? 'mercy' : null
            return null
        })()
        const eliminated = (() => {
            if (!finished) return []
            if (m === 'multi') {
                return mp.gamePlayers
                    .filter((p) => p.is_eliminated)
                    .map((p) => ({ id: p.user_id, name: p.name, reason: mp.eliminatedReasons[p.user_id] ?? null }))
            }
            if (m === 'single') {
                return sp.players
                    .filter((p) => p.isEliminated)
                    .map((p) => ({ id: p.id, name: p.name, reason: 'mercy' as const }))
            }
            return []
        })()
        const whoseTurn = (() => {
            if (m === 'multi') {
                if (mp.isMyTurn) return 'you'
                const cur = mp.gamePlayers.find((p) => p.user_id === mp.currentGame?.current_player_id)
                return cur?.name ?? 'unknown'
            }
            if (m === 'single') {
                if (sp.currentPlayerIndex === 0) return 'you'
                return sp.players[sp.currentPlayerIndex]?.name ?? 'unknown'
            }
            return null
        })()

        return {
            mode: m,
            status:
                m === 'multi'
                    ? mp.currentGame?.status
                    : m === 'single'
                      ? sp.gameState
                      : 'lobby',
            room_code: m === 'multi' ? mp.roomCode : null,
            whose_turn: whoseTurn,
            your_hand: myHand().map((c) => ({ id: c.id, color: c.color, type: c.type, value: c.value })),
            top_card: top ? { color: top.color, type: top.type, value: top.value } : null,
            current_color: m === 'lobby' ? null : color,
            direction: m === 'multi' ? mp.currentGame?.direction : m === 'single' ? sp.direction : null,
            draw_stack: m === 'lobby' ? 0 : drawStack,
            // Skip tokens travelling to the current player (STACKING_SKIP) —
            // decides whether accepting one token is enough vs countering.
            skip_stack: m === 'multi' ? mp.skipStack : m === 'single' ? sp.skipStack : 0,
            // Who the agent is — needed to read opponents (their ids are the
            // server's seat ids) and to target swap_hands sensibly.
            you:
                m === 'multi'
                    ? { id: mp.myPlayer?.user_id ?? null, name: mp.myPlayer?.name ?? null }
                    : m === 'single'
                      ? { id: HUMAN_ID, name: 'You' }
                      : { id: null, name: null },
            // House rule: roulette draws are revealed face-up — public info.
            roulette_reveal: m === 'multi' ? mp.rouletteReveal : m === 'single' ? sp.rouletteReveal : [],
            opponents: opponents(),
            required_action: requiredAction(),
            should_call_uno: shouldCallUno(),
            // What just happened (wire event name + a monotonic counter): a
            // 7-swap / 0-rotate lands as 'HANDS_SWAPPED', a drawn playable as
            // 'YOU_DREW', a knockout as 'ELIMINATED'. Compare `n` across calls
            // to detect new events without diffing your_hand.
            last_event: m === 'multi' ? mp.lastEvent : m === 'single' ? sp.lastEvent : null,
            // Game-over info (present on a finished round): who won, who was
            // eliminated and why, and the agent's own fate. The wire's
            // elimination reason distinguishes a 25-card mercy bust from a
            // host kick — both leave the loser with an empty hand.
            winner_id: winnerId,
            eliminated,
            elimination_reason: eliminationReason,
            has_called_uno:
                m === 'multi' ? (mp.myPlayer?.has_called_uno ?? false)
                : m === 'single' ? (sp.hasCalledUno[HUMAN_ID] ?? false)
                : false,
        }
    }

    // ---- guards & helpers ----------------------------------------------------

    const requireInGame = () => {
        if (mode() === 'lobby') throw new Error('No active game. Start single-player or create/join a multiplayer game first.')
    }

    const requireMyTurn = () => {
        requireInGame()
        if (!isMyTurn()) throw new Error('It is not your turn. Call wait_for_turn first.')
    }

    const findInHand = (cardId: string): Card => {
        const card = myHand().find((c) => c.id === cardId)
        if (!card) throw new Error(`Card "${cardId}" is not in your hand. See get_state.your_hand.`)
        return card
    }

    const requireColor = (color: unknown): CardColor => {
        if (typeof color !== 'string' || !COLORS.includes(color as CardColor)) {
            throw new Error(`color must be one of: ${COLORS.join(', ')}`)
        }
        return color as CardColor
    }

    // Every multiplayer move is optimistic client-side: the intent goes out,
    // the store echoes it, and the authoritative snapshot (or a rejection)
    // lands a round-trip later. A tool that returns buildState() before that
    // settlement hands the agent a pre-acknowledgement view — the source of
    // "I drew but nothing changed" and "my turn vanished" ghosts. Await the
    // store's action guard releasing (set on send, cleared by snapshot or
    // error) and surface a rejection as a thrown error.
    const settle = async (timeoutMs = 8000): Promise<void> => {
        const start = Date.now()
        await new Promise<void>((resolve) => {
            const check = () => {
                if (!mp.actionInProgress || Date.now() - start > timeoutMs) {
                    resolve()
                    return
                }
                setTimeout(check, 40)
            }
            check()
        })
        const err = mp.lastIntentError
        if (err) {
            mp.lastIntentError = null
            throw new Error(`The server rejected the move (${err.code}${err.text !== err.code ? `: ${err.text}` : ''}). Re-read get_state.`)
        }
    }

    // Clear any stale rejection from a previous interaction, then send + await.
    const act = async (send: () => Promise<void>): Promise<void> => {
        mp.lastIntentError = null
        await send()
        await settle()
    }

    // Resolve when the agent has an action to take, or after timeout. Polls
    // the store, deliberately NOT a Vue watch: the watch path depends on the
    // store's reactive graph firing in whatever context the agent drives the
    // page from (CDP evaluate, idle callbacks, backgrounded tabs), and a
    // missed flush turned this tool into a 100% timeout in the field. A
    // 100ms state poll is deterministic, and the reads are plain .value
    // accesses so the freshest snapshot always wins.
    //
    // The promise must ALSO never outlive the transport that carries it:
    // browser-exec kills Runtime.evaluate(awaitPromise) calls past its own
    // IPC timeout (~60s in the field), so a 90-180s wait died with a
    // TimeoutError even though the tool would have returned timed_out at the
    // deadline — every wait on a slow opponent, while own-turn waits (which
    // resolve in seconds) were fine. A 25s ceiling hands back still_waiting
    // well inside any sane transport limit; the caller re-issues to keep
    // waiting, and every call is a clean round trip.
    const WAIT_CEILING_MS = 25_000
    const waitForTurn = (timeoutMs: number): Promise<unknown> => {
        const actionable = () => mode() !== 'lobby' && isMyTurn() && !['DEALING', 'ROULETTE_DRAWING'].includes(turnStateOf())
        if (actionable()) return Promise.resolve(buildState())
        if (mode() === 'lobby') {
            // Not in a game: nothing to wait for — say so and hand back
            // instead of burning the whole timeout.
            return Promise.resolve({
                ...(buildState() as object),
                notice: 'Not in a game yet — start_single_player, create_multiplayer_game, or join_multiplayer_game first.',
            })
        }
        const startedAt = Date.now()
        const deadline = startedAt + Math.max(0, timeoutMs)
        const ceiling = Math.min(deadline, startedAt + WAIT_CEILING_MS)
        return new Promise((resolve) => {
            const tick = () => {
                try {
                    if (actionable()) {
                        resolve(buildState())
                        return
                    }
                    if (Date.now() >= deadline) {
                        resolve({ timed_out: true, ...(buildState() as object) })
                        return
                    }
                    if (Date.now() >= ceiling) {
                        // Caller's deadline is further out than the transport
                        // can hold — hand back a still-waiting snapshot so
                        // the agent can re-issue wait_for_turn. Explicit
                        // timed_out: false keeps the two outcomes distinct.
                        resolve({ still_waiting: true, timed_out: false, ...(buildState() as object) })
                        return
                    }
                } catch (e) {
                    // A state-read error must never strand the promise (a
                    // stranded awaitPromise is exactly the TimeoutError the
                    // field saw) — resolve instead of hanging.
                    resolve({ still_waiting: true, timed_out: false, wait_error: e instanceof Error ? e.message : String(e) })
                    return
                }
                setTimeout(tick, 100)
            }
            setTimeout(tick, 100)
        })
    }

    // ---- tool catalog --------------------------------------------------------

    const noArgs: JsonSchema = { type: 'object', properties: {} }

    const all: ToolDef[] = [
        {
            name: 'how_to_play',
            description: 'Return a primer on Open Mercy rules, card types, and basic tactics.',
            inputSchema: noArgs,
            handler: async () => ({ guide: HOW_TO_PLAY }),
        },
        {
            name: 'get_state',
            description:
                'Snapshot of the current game from your seat: your hand, the public table state, whose turn it is, what action is required of you now, and the exact legal moves. Opponent hands are never revealed. Read this before every move.',
            inputSchema: noArgs,
            handler: async () => buildState(),
        },
        {
            name: 'wait_for_turn',
            description:
                'Block until it is your turn or an action is required of you, then return the fresh state. Use this instead of polling. Resolves immediately if you can already act. A long wait never hangs the call: it returns still_waiting:true (with the current state) about every 25s so the transport can breathe — re-issue wait_for_turn to keep waiting; timed_out:true only appears once the full timeout_ms elapses.',
            inputSchema: {
                type: 'object',
                properties: { timeout_ms: { type: 'number', description: 'Max wait in ms (default 60000).' } },
            },
            handler: async (args) => waitForTurn(typeof args.timeout_ms === 'number' ? args.timeout_ms : 60000),
        },
        {
            name: 'start_single_player',
            description: 'Start an offline game against the bot, exactly like the in-app vs-bot game: you versus one bot ("Terminator"). Deals hands and begins play.',
            inputSchema: noArgs,
            handler: async () => {
                // Mirror startLocalGame (App.vue): you vs one bot, "Terminator".
                // Only initialize — the mounted GameView deals the hands when it
                // sees `isDealing` flip true; dealing here too would double-deal.
                // The agent calls wait_for_turn to wait out the deal.
                sp.initializeGame(['You', 'Terminator'])
                return buildState()
            },
        },
        {
            name: 'create_multiplayer_game',
            description: 'Create an online room and become the host. Returns the room code to share.',
            inputSchema: noArgs,
            handler: async () => {
                await ensureSession()
                const game = await mp.createGame()
                return { room_code: game?.room_code ?? null, ...(buildState() as object) }
            },
        },
        {
            name: 'join_multiplayer_game',
            description: 'Join an online room by its 6-character room code.',
            inputSchema: {
                type: 'object',
                properties: { room_code: { type: 'string' } },
                required: ['room_code'],
            },
            handler: async (args) => {
                if (typeof args.room_code !== 'string') throw new Error('room_code is required.')
                await ensureSession()
                await mp.joinGame(args.room_code)
                return buildState()
            },
        },
        {
            name: 'start_multiplayer_game',
            description: 'Start the multiplayer game you host. Requires at least 2 players.',
            inputSchema: noArgs,
            handler: async () => {
                await mp.startGame()
                return buildState()
            },
        },
        {
            name: 'play_card',
            description:
                'Play a card from your hand by id. For wild cards (EXCEPT a wild Color Roulette, whose color the victim names after the play) you must also pass a color. The move is rejected if it is not in your current legal moves. For a discardAll card you may pass discard_all_dump: the ids of the SAME-COLORED hand cards to discard along with it (any subset; empty list = the discardAll goes out alone; omit it = take every same-colored card). A card you just DREW (required_action play_or_pass_drawn) always goes out alone — discard_all_dump is ignored for it.',
            inputSchema: {
                type: 'object',
                properties: {
                    card_id: { type: 'string' },
                    color: { type: 'string', enum: COLORS, description: 'Required for wild cards (not wildColorRoulette).' },
                    discard_all_dump: { type: 'array', items: { type: 'string' }, description: 'Same-colored hand card ids to dump along with a discardAll (subset, optional).' },
                },
                required: ['card_id'],
            },
            handler: async (args) => {
                requireMyTurn()
                const card = findInHand(String(args.card_id))
                // While a drawn card awaits a decision, ONLY that card may be
                // played — never a hand card, and never as part of a chain.
                const drawn = pendingDrawnPlayable()
                if (drawn && drawn.id !== card.id) {
                    throw new Error('Only the card you just drew can be played now — or pass it. See get_state.required_action.')
                }
                const top = topCard()
                const { color, drawStack } = ruleContext()
                const legalHere = inSkipGate()
                    ? card.type === top!.type && canPlayCard(card, top!, color, 0)
                    : canPlayCard(card, top!, color, drawStack)
                if (!top || !legalHere) {
                    throw new Error('That card is not a legal play right now. See get_state.required_action.')
                }
                let chosen: CardColor | undefined
                // A Color Roulette's color is the VICTIM's call, made after the
                // play — the player never names it (the engine ignores it).
                if (card.color === 'wild' && card.type !== 'wildColorRoulette') chosen = requireColor(args.color)
                let dump: string[] | undefined
                if (drawn) {
                    // The drawn card goes out single: a discardAll just drawn
                    // takes no riders, so discard_all_dump is ignored here.
                    dump = card.type === 'discardAll' ? [] : undefined
                } else if (args.discard_all_dump !== undefined) {
                    if (card.type !== 'discardAll' || !Array.isArray(args.discard_all_dump)) {
                        throw new Error('discard_all_dump applies only to a discardAll card.')
                    }
                    dump = args.discard_all_dump.map((id: unknown) => String(id))
                    const sameColorIds = new Set(myHand().filter(c => c.color === card.color).map(c => c.id))
                    if (dump.some(id => !sameColorIds.has(id))) {
                        throw new Error('discard_all_dump may only contain same-colored cards from your hand.')
                    }
                }
                if (mode() === 'multi') await act(() => mp.playCard(card, chosen, dump))
                else sp.playerActionPlayCard(card, chosen, dump)
                return buildState()
            },
        },
        {
            name: 'multi_play',
            description:
                'Play SEVERAL chainable cards from your hand as one chain action (house rule): same value for number cards (0/7 excluded), same type for skip/reverse/skipEveryone, same draw value for draw cards. Pass top_card_id (one of card_ids — the last card in the chain) and, when the chain top is a wild card (not wildColorRoulette), the color. Set use_dragon=true to turn a chain of 4+ number cards into a Dragon: draw up to 24 cards and keep the turn for one more play (winning immediately still wins; no-op if your hand is already at 24). get_state.required_action lists viable chains under options.chains.',
            inputSchema: {
                type: 'object',
                properties: {
                    card_ids: { type: 'array', items: { type: 'string' }, minItems: 2, description: 'Two or more card ids from your hand, in play order.' },
                    top_card_id: { type: 'string', description: 'The last card of the chain (its effect color/type resolves).' },
                    color: { type: 'string', enum: COLORS, description: 'Required when the chain top is a wild card (not wildColorRoulette).' },
                    use_dragon: { type: 'boolean', description: 'Dragon skill for 4+ number chains: draw to 24 and keep the turn.' },
                },
                required: ['card_ids', 'top_card_id'],
            },
            handler: async (args) => {
                requireMyTurn()
                const drawn = pendingDrawnPlayable()
                if (drawn) throw new Error('A card you just drew can never be part of a chain — play or pass it first.')
                if (!Array.isArray(args.card_ids) || args.card_ids.length < 2) {
                    throw new Error('card_ids must be an array of at least 2 card ids from your hand.')
                }
                const cards = args.card_ids.map((id: unknown) => findInHand(String(id)))
                const top = topCard()
                if (!top) throw new Error('No top card — the game has not started.')
                const { color, drawStack } = ruleContext()
                const stack = inSkipGate() ? 0 : drawStack
                // Gate mirror: while a skip stack is travelling, the engine
                // answers only chains whose EVERY card is a counter of the
                // top's own type (skip on a skip, reverse on a 2p reverse
                // token) — a first-card-only check let mixed chains through
                // the local validation and die on the server.
                const counterType = top.type === 'skip' || top.type === 'reverse' ? top.type : null
                const firstLegal = inSkipGate()
                    ? counterType !== null && cards.every((c) => c.type === counterType) && canPlayCard(cards[0]!, top, color, 0)
                    : canPlayCard(cards[0]!, top, color, drawStack)
                if (!firstLegal) {
                    throw new Error('The first card of the chain is not a legal play right now. See get_state.required_action.')
                }
                if (!canChainCards(cards, top, color, stack)) {
                    throw new Error('Those cards do not form a legal chain in this situation. See get_state.required_action.chains.')
                }
                const topCardId = String(args.top_card_id)
                const chainTop = cards.find((c) => c.id === topCardId)
                if (!chainTop) throw new Error('top_card_id must be one of the card_ids.')
                const useDragon = args.use_dragon === true
                if (useDragon && (cards.length < 4 || cards.some((c) => c.type !== 'number'))) {
                    throw new Error('use_dragon requires a chain of 4+ number cards (0/7 cannot chain).')
                }
                let chosen: CardColor | undefined
                if (chainTop.color === 'wild' && chainTop.type !== 'wildColorRoulette') chosen = requireColor(args.color)
                if (mode() === 'multi') await act(() => mp.multiPlayCardAll(cards, topCardId, chosen, useDragon))
                else sp.playerActionMultiPlay(cards, topCardId, chosen, useDragon)
                return buildState()
            },
        },
        {
            name: 'accept_skip_stack',
            description:
                'Accept ONE skip token when a skip stack is travelling to you (STACKING_SKIP). Your turn passes; remaining tokens keep travelling. The alternative is to counter with a skip card (or a reverse in 2p) via play_card / multi_play.',
            inputSchema: noArgs,
            handler: async () => {
                requireMyTurn()
                if (!inSkipGate()) throw new Error('No skip stack is pending on you right now.')
                if (mode() === 'multi') await act(() => mp.acceptSkipStack())
                else sp.acceptSkipStack()
                return buildState()
            },
        },
        {
            name: 'draw_card',
            description:
                'Draw from the deck. If a draw stack is active you take the penalty; otherwise you draw one card and may play it (only that card) or pass it. Waits for the server snapshot, so the returned state reflects the draw.',
            inputSchema: noArgs,
            handler: async () => {
                requireMyTurn()
                if (mode() === 'multi') await act(() => mp.drawCard())
                else sp.drawCardsForCurrentPlayer()
                return buildState()
            },
        },
        {
            name: 'call_uno',
            description: 'Call MERCY (the last-card call). Do this when you are about to be left with one card to avoid a penalty.',
            inputSchema: noArgs,
            handler: async () => {
                requireInGame()
                // Mirror the server's gate: legal whenever the agent holds
                // <= 2 cards — own turn, or off-turn while exposed in a catch
                // window after playing to 1.
                if (!shouldCallUno()) {
                    throw new Error('Calling MERCY is not available right now.')
                }
                if (mode() === 'multi') await act(() => mp.callUno())
                else sp.callUno(HUMAN_ID)
                return buildState()
            },
        },
        {
            name: 'swap_hands',
            description:
                'After playing a number 7 — a mandatory swap — swap your entire hand with the chosen opponent. The swap is MUTUAL: the target takes your whole hand, so both sides see each other\'s cards. get_state.your_hand reflects the new hand afterwards.',
            inputSchema: {
                type: 'object',
                properties: { target_player_id: { type: 'string' } },
                required: ['target_player_id'],
            },
            handler: async (args) => {
                requireMyTurn()
                if (typeof args.target_player_id !== 'string') throw new Error('target_player_id is required.')
                if (mode() === 'multi') await act(() => mp.swapHands(args.target_player_id))
                else sp.swapHands(args.target_player_id)
                return buildState()
            },
        },
        {
            name: 'set_roulette_color',
            description: 'Choose the target color when you are the victim of a wild color roulette.',
            inputSchema: {
                type: 'object',
                properties: { color: { type: 'string', enum: COLORS } },
                required: ['color'],
            },
            handler: async (args) => {
                requireMyTurn()
                const c = requireColor(args.color)
                if (mode() === 'multi') await act(() => mp.setRouletteColor(c))
                else sp.setRouletteColor(c)
                return buildState()
            },
        },
        {
            name: 'choose_dealer_wild_color',
            description: 'House rule: name the opening color when you are the dealer and the first discard is a wild draw (draw6/draw10/wildReverseDraw4). The opening stack then lands on the player facing it.',
            inputSchema: {
                type: 'object',
                properties: { color: { type: 'string', enum: COLORS } },
                required: ['color'],
            },
            handler: async (args) => {
                requireMyTurn()
                const c = requireColor(args.color)
                if (mode() === 'multi') await act(() => mp.chooseDealerWildColor(c))
                else sp.chooseDealerWildColor(c)
                return buildState()
            },
        },
        {
            name: 'pass_drawn_card',
            description: 'Decline the card you just drew and pass your turn (the drawn card stays in your hand).',
            inputSchema: noArgs,
            handler: async () => {
                requireMyTurn()
                if (mode() === 'multi') await act(() => mp.passTurn())
                else sp.passDrawnCard()
                return buildState()
            },
        },
        {
            name: 'leave_game',
            description: 'Leave the current game and return to the lobby.',
            inputSchema: noArgs,
            handler: async () => {
                requireInGame()
                if (mode() === 'multi') await mp.leaveGame()
                else sp.returnToLobby()
                return buildState()
            },
        },
    ]

    const byName = new Map(all.map((t) => [t.name, t]))

    // Tools available right now, given mode and required action. Always-available
    // tools plus the ones that make sense in the current state.
    const activeToolNames = (): string[] => {
        const m = mode()
        const base = ['how_to_play', 'get_state']
        if (m === 'lobby') {
            return [...base, 'start_single_player', 'create_multiplayer_game', 'join_multiplayer_game']
        }
        const names = [...base, 'wait_for_turn', 'leave_game']
        if (m === 'multi' && mp.currentGame?.status === 'waiting') names.push('start_multiplayer_game')
        // MERCY is callable whenever the server allows (hand <= 2, any time —
        // including while exposed in a catch window on the opponent's turn),
        // so register it with the always-available set, not just under
        // play_or_draw. Missing it while should_call_uno is true stranded the
        // agent's UNO declaration.
        if (shouldCallUno()) names.push('call_uno')
        const { action } = requiredAction()
        switch (action) {
            case 'accept_skip_or_counter':
                names.push('play_card', 'multi_play', 'accept_skip_stack')
                break
            case 'play_or_draw':
                names.push('play_card', 'multi_play', 'draw_card')
                break
            case 'play_or_pass_drawn':
                names.push('play_card', 'pass_drawn_card')
                break
            case 'choose_swap_target':
                names.push('swap_hands')
                break
            case 'choose_roulette_color':
                names.push('set_roulette_color')
                break
            case 'choose_dealer_wild_color':
                names.push('choose_dealer_wild_color')
                break
        }
        return names
    }

    const callTool = async (name: string, args: Record<string, any> = {}) => {
        const tool = byName.get(name)
        if (!tool) throw new Error(`Unknown tool: ${name}`)
        return tool.handler(args ?? {})
    }

    const listTools = (): ToolInfo[] =>
        activeToolNames()
            .map((n) => byName.get(n))
            .filter((t): t is ToolDef => Boolean(t))
            .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

    // ---- surfaces ------------------------------------------------------------

    // Reliable contract for the headless driver and non-standard clients. Always
    // present, no dependencies. `listTools` reflects the currently-legal subset;
    // `callTool` reaches every tool regardless (handlers guard themselves).
    ;(window as any).__unoMcp = { version: 1, listTools, callTool }

    // WebMCP standard surface (navigator.modelContext via the mcp-b polyfill +
    // TabServerTransport) so a visiting agent auto-discovers the tools. Loaded
    // lazily so zod + the MCP SDK code-split out of the main bundle that every
    // human visitor downloads. Best-effort: never block or break the app.
    const catalog: ToolCatalog = {
        serverName: 'open-mercy',
        serverVersion: '1.0.0',
        tools: all.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        callTool,
    }
    // Defer the transport fetch to idle time. It's a separate chunk, but firing
    // the import eagerly still made every human visitor download + parse the MCP
    // SDK while the app was booting. An agent connects via postMessage after the
    // page settles, so idle is soon enough; humans get a lighter first load.
    const loadWebMcp = () => {
        void import('./webmcpServer')
            .then((m) => m.connectWebMcp(catalog))
            .catch((err) => console.warn('[uno-mcp] WebMCP transport unavailable:', err))
    }
    const ric = (window as any).requestIdleCallback as
        | ((cb: () => void, opts?: { timeout: number }) => number)
        | undefined
    if (ric) ric(loadWebMcp, { timeout: 3000 })
    else setTimeout(loadWebMcp, 1200)
}

export interface ToolCatalog {
    serverName: string
    serverVersion: string
    tools: Array<{ name: string; description: string; inputSchema: JsonSchema }>
    callTool: (name: string, args: Record<string, any>) => Promise<unknown>
}

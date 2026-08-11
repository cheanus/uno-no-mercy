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
import { watch } from 'vue'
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
number/symbol, or is a wild. When a draw card is on top and a draw stack is
active you may only respond with another draw card (stacking rules vary by mode).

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
        if (mp.currentGame) return 'multi'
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

    // Skip-token gate: while STACKING_SKIP the only legal counters are skip
    // cards (or reverses in a 2-player game) that still match the top card,
    // plus accepting a token — mirrors the game-server gate exactly.
    const inSkipGate = (): boolean => turnStateOf() === 'STACKING_SKIP'

    const twoPlayers = (): boolean => {
        if (mode() === 'multi') return (mp.gamePlayers ?? []).length === 2
        if (mode() === 'single') return sp.players.filter((p) => !p.isEliminated).length === 2
        return false
    }

    const counterPlays = (): Card[] => {
        if (!inSkipGate()) return []
        const top = topCard()
        if (!top) return []
        const { color } = ruleContext()
        return myHand().filter(
            (c) =>
                (c.type === 'skip' || (twoPlayers() && c.type === 'reverse')) &&
                canPlayCard(c, top, color, 0),
        )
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

    const opponents = (): Array<{ id: string; name: string; card_count: number | null }> => {
        if (mode() === 'multi') {
            const meId = mp.myPlayer?.user_id
            return mp.gamePlayers
                .filter((p) => p.user_id !== meId)
                .map((p) => ({
                    id: p.user_id,
                    name: p.name,
                    card_count: Array.isArray(p.hand) ? (p.hand as Card[]).length : null,
                }))
        }
        if (mode() === 'single') {
            return sp.players
                .filter((p) => p.id !== HUMAN_ID)
                .map((p) => ({ id: p.id, name: p.name, card_count: p.hand.length }))
        }
        return []
    }

    // Mirror legal_moves: what the agent can legally do right now and how.
    const requiredAction = (): { action: string; options: unknown } => {
        const ts = turnStateOf()
        if (mode() === 'lobby') {
            return { action: 'start_or_join', options: null }
        }
        if (!isMyTurn()) return { action: 'wait_for_turn', options: null }
        if (pendingDrawnPlayable()) {
            // A drawn playable card (wild or not): play it (only that card,
            // with a color for wilds) or pass.
            const card = pendingDrawnPlayable()!
            return {
                action: 'play_or_pass_drawn',
                options: {
                    card: { id: card.id, color: card.color, type: card.type, value: card.value, needs_color: card.color === 'wild' },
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
                            needs_color: c.color === 'wild',
                        })),
                        chains: chainGroups().map((g) => ({
                            ...g,
                            needs_color: g.top_card_id
                                ? myHand().find((c) => c.id === g.top_card_id)?.color === 'wild'
                                : false,
                        })),
                        can_draw: true,
                    },
                }
        }
    }

    const shouldCallUno = (): boolean => myHand().length <= 2 && isMyTurn()

    const buildState = () => {
        const m = mode()
        const top = topCard()
        const { color, drawStack } = ruleContext()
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
            // House rule: roulette draws are revealed face-up — public info.
            roulette_reveal: m === 'multi' ? mp.rouletteReveal : m === 'single' ? sp.rouletteReveal : [],
            opponents: opponents(),
            required_action: requiredAction(),
            should_call_uno: shouldCallUno(),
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

    // Resolve when the agent has an action to take, or after timeout.
    const waitForTurn = (timeoutMs: number): Promise<unknown> => {
        const actionable = () => mode() !== 'lobby' && isMyTurn() && !['DEALING', 'ROULETTE_DRAWING'].includes(turnStateOf())
        if (actionable()) return Promise.resolve(buildState())
        return new Promise((resolve) => {
            let settled = false
            const stop = watch(
                () => [mode(), isMyTurn(), turnStateOf(), pendingDrawnPlayable()?.id],
                () => {
                    if (!settled && actionable()) {
                        settled = true
                        stop()
                        resolve(buildState())
                    }
                },
            )
            setTimeout(() => {
                if (!settled) {
                    settled = true
                    stop()
                    resolve({ timed_out: true, ...(buildState() as object) })
                }
            }, timeoutMs)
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
                'Block until it is your turn or an action is required of you, then return the fresh state. Use this instead of polling. Resolves immediately if you can already act.',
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
                'Play a card from your hand by id. For wild cards you must also pass a color. The move is rejected if it is not in your current legal moves. For a discardAll card you may pass discard_all_dump: the ids of the SAME-COLORED hand cards to discard along with it (any subset; empty list = the discardAll goes out alone; omit it = take every same-colored card).',
            inputSchema: {
                type: 'object',
                properties: {
                    card_id: { type: 'string' },
                    color: { type: 'string', enum: COLORS, description: 'Required for wild cards.' },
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
                    ? (card.type === 'skip' || (twoPlayers() && card.type === 'reverse')) && canPlayCard(card, top!, color, 0)
                    : canPlayCard(card, top!, color, drawStack)
                if (!top || !legalHere) {
                    throw new Error('That card is not a legal play right now. See get_state.required_action.')
                }
                let chosen: CardColor | undefined
                if (card.color === 'wild') chosen = requireColor(args.color)
                let dump: string[] | undefined
                if (args.discard_all_dump !== undefined) {
                    if (card.type !== 'discardAll' || !Array.isArray(args.discard_all_dump)) {
                        throw new Error('discard_all_dump applies only to a discardAll card.')
                    }
                    dump = args.discard_all_dump.map((id: unknown) => String(id))
                    const sameColorIds = new Set(myHand().filter(c => c.color === card.color).map(c => c.id))
                    if (dump.some(id => !sameColorIds.has(id))) {
                        throw new Error('discard_all_dump may only contain same-colored cards from your hand.')
                    }
                }
                if (mode() === 'multi') await mp.playCard(card, chosen, dump)
                else sp.playerActionPlayCard(card, chosen, dump)
                return buildState()
            },
        },
        {
            name: 'multi_play',
            description:
                'Play SEVERAL chainable cards from your hand as one chain action (house rule): same value for number cards (0/7 excluded), same type for skip/reverse/skipEveryone, same draw value for draw cards. Pass top_card_id (one of card_ids — the last card in the chain) and, when the chain top is a wild card, the color. Set use_dragon=true to turn a chain of 4+ number cards into a Dragon: draw up to 24 cards and keep the turn for one more play (winning immediately still wins; no-op if your hand is already at 24). get_state.required_action lists viable chains under options.chains.',
            inputSchema: {
                type: 'object',
                properties: {
                    card_ids: { type: 'array', items: { type: 'string' }, minItems: 2, description: 'Two or more card ids from your hand, in play order.' },
                    top_card_id: { type: 'string', description: 'The last card of the chain (its effect color/type resolves).' },
                    color: { type: 'string', enum: COLORS, description: 'Required when the chain top is a wild card.' },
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
                // Gate mirror: while a skip stack is travelling, a chain may only
                // counter with skip cards (or reverses in 2p).
                const firstLegal = inSkipGate()
                    ? (cards[0]!.type === 'skip' || (twoPlayers() && cards[0]!.type === 'reverse')) &&
                      canPlayCard(cards[0]!, top, color, 0)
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
                if (chainTop.color === 'wild') chosen = requireColor(args.color)
                if (mode() === 'multi') await mp.multiPlayCardAll(cards, topCardId, chosen, useDragon)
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
                if (mode() === 'multi') await mp.acceptSkipStack()
                else sp.acceptSkipStack()
                return buildState()
            },
        },
        {
            name: 'draw_card',
            description:
                'Draw from the deck. If a draw stack is active you take the penalty; otherwise you draw one card and may play it (only that card) or pass it.',
            inputSchema: noArgs,
            handler: async () => {
                requireMyTurn()
                if (mode() === 'multi') await mp.drawCard()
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
                // Mirror the UI's gating: callable on your own turn at <=2 cards,
                // or while you're exposed in a catch window. Anything else would
                // let an agent mutate UNO state at arbitrary moments.
                const exposedSelf =
                    (mode() === 'single' && sp.catchableId === HUMAN_ID) ||
                    (mode() === 'multi' && !!mp.catchableUserId && mp.catchableUserId === mp.myPlayer?.user_id)
                if (!shouldCallUno() && !exposedSelf) {
                    throw new Error('Calling MERCY is not available right now.')
                }
                if (mode() === 'multi') await mp.callUno()
                else sp.callUno(HUMAN_ID)
                return buildState()
            },
        },
        {
            name: 'swap_hands',
            description: 'After playing a number 7 — a mandatory swap — swap your entire hand with the chosen opponent.',
            inputSchema: {
                type: 'object',
                properties: { target_player_id: { type: 'string' } },
                required: ['target_player_id'],
            },
            handler: async (args) => {
                requireMyTurn()
                if (typeof args.target_player_id !== 'string') throw new Error('target_player_id is required.')
                if (mode() === 'multi') await mp.swapHands(args.target_player_id)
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
                if (mode() === 'multi') await mp.setRouletteColor(c)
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
                if (mode() === 'multi') await mp.chooseDealerWildColor(c)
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
                if (mode() === 'multi') await mp.passTurn()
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
        const { action } = requiredAction()
        switch (action) {
            case 'accept_skip_or_counter':
                names.push('play_card', 'multi_play', 'accept_skip_stack')
                break
            case 'play_or_draw':
                names.push('play_card', 'multi_play', 'draw_card')
                if (shouldCallUno()) names.push('call_uno')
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

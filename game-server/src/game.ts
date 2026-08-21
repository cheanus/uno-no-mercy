import * as engine from '../../shared/engine'
import type { Card, EngineEvent, EngineState, StackingMode } from '../../shared/engine'
import type { GameEvent, IntentAction, PersonalView, SnapshotPlayer } from './protocol'

export interface PlayerGameStats {
    cardsPlayedTotal: number
    drawCardsPlayed: number
    wildCardsPlayed: number
    skipsDealt: number
    swapsMade: number
    drawsTaken: number
    peakCards: number
    biggestStackSurvived: number
    unoCalls: number
    unoPenalties: number
}

export function emptyStats(): PlayerGameStats {
    return {
        cardsPlayedTotal: 0, drawCardsPlayed: 0, wildCardsPlayed: 0, skipsDealt: 0,
        swapsMade: 0, drawsTaken: 0, peakCards: 0, biggestStackSurvived: 0,
        unoCalls: 0, unoPenalties: 0,
    }
}

export interface GameRecord {
    engine: EngineState
    /** Card drawn via draw-one that is playable (wild or not) — the owner may play it or pass. */
    pendingDrawnPlayableCardId: string | null
    startedAt: number
    /** Per-player stats, persisted to game_results at game end. */
    stats?: Record<string, PlayerGameStats>
    resultsLogged?: boolean
    /**
     * Why each seat left the round, for the settlement screen and the MCP
     * layer. Set by the mercy path (updateStats folding ELIMINATED) and by
     * forceEliminate; `??=` keeps the first cause that fired.
     */
    eliminationReasons?: Record<string, 'mercy' | 'kicked'>
}

export function statsFor(game: GameRecord, userId: string): PlayerGameStats {
    if (!game.stats) game.stats = {}
    return (game.stats[userId] ??= emptyStats())
}

/** Fold a batch of wire events into the per-player stats. */
export function updateStats(game: GameRecord, events: GameEvent[]): void {
    for (const ev of events) {
        switch (ev.t) {
            case 'CARD_PLAYED': {
                const s = statsFor(game, ev.by)
                // A Discard All's same-color riders leave the hand with it —
                // count the whole batch, mirroring MULTI_CARD_PLAYED.
                const played = ev.dumpedCards?.length ? [ev.card, ...ev.dumpedCards] : [ev.card]
                s.cardsPlayedTotal += played.length
                for (const c of played) {
                    if (c.color === 'wild') s.wildCardsPlayed++
                    if (engine.getDrawValue(c) > 0) s.drawCardsPlayed++
                    if (c.type === 'skip' || c.type === 'skipEveryone') s.skipsDealt++
                }
                break
            }
            case 'MULTI_CARD_PLAYED': {
                const s = statsFor(game, ev.by)
                s.cardsPlayedTotal += ev.cards.length
                for (const c of ev.cards) {
                    if (c.color === 'wild') s.wildCardsPlayed++
                    if (engine.getDrawValue(c) > 0) s.drawCardsPlayed++
                    if (c.type === 'skip' || c.type === 'skipEveryone') s.skipsDealt++
                }
                break
            }
            case 'YOU_DREW': {
                const owner = (ev as GameEvent & { _owner?: string })._owner
                if (owner) statsFor(game, owner).drawsTaken += ev.cards.length
                break
            }
            case 'ROULETTE_DRAW':
                statsFor(game, ev.playerId).drawsTaken++
                break
            case 'UNO_CALLED':
                statsFor(game, ev.playerId).unoCalls++
                break
            case 'UNO_PENALTY':
                statsFor(game, ev.playerId).unoPenalties++
                break
            case 'ELIMINATED':
                // Mercy busts and roulette eliminations surface as ELIMINATED;
                // a host kick sets its reason before broadcasting, so `??=`
                // never overwrites the more specific cause.
                (game.eliminationReasons ??= {})[ev.playerId] ??= 'mercy'
                break
        }
    }
    for (const p of game.engine.players) {
        const s = statsFor(game, p.id)
        if (p.hand.length > s.peakCards) s.peakCards = p.hand.length
    }
}

export interface SeatedPlayer {
    userId: string
    name: string
}

export interface IntentResult {
    ok: boolean
    errorCode?: 'invalid-intent'
    /** Engine + synthesized events, in order; personalize with viewEventFor. */
    events: GameEvent[]
    /** Events only the acting player should receive (e.g. their drawn cards). */
    privateEvents?: { userId: string; events: GameEvent[] }[]
}

/** Deal and start a game for the seated players (roster join order = seats). */
export function startGame(players: SeatedPlayer[]): { game: GameRecord; events: GameEvent[] } {
    const s: EngineState = {
        players: players.map(p => ({ id: p.userId, name: p.name, hand: [], isEliminated: false, score: 0 })),
        deck: engine.shuffleDeck(engine.generateFullDeck()),
        discardPile: [],
        currentPlayerIndex: 0,
        // House rule: the dealer is the first player's (seat 0) previous seat —
        // seat 1 in the default counter-clockwise order. A real player: the
        // opening discard is treated as their play.
        dealerIndex: 1,
        // House rule: play proceeds counter-clockwise by default (reverse flips it).
        direction: -1,
        drawStack: 0,
        wrd4ChainCount: 0,
        currentColor: 'red',
        turnState: 'WAITING_FOR_ACTION',
        gameState: 'PLAYING',
        winnerId: null,
        rouletteTargetColor: null,
        skipStack: 0,
        swapInitiatorId: null,
        hasCalledUno: {},
        stackingMode: 'official',
    }

    // Server-side deal: hands never leave this object except to their owner.
    for (let round = 0; round < 7; round++) {
        for (const p of s.players) {
            const card = s.deck.pop()
            if (card) p.hand.push(card)
        }
    }
    const ev: EngineEvent[] = []
    engine.drawFirstDiscard(s, ev)

    const stats: Record<string, PlayerGameStats> = {}
    for (const p of s.players) {
        stats[p.id] = emptyStats()
        stats[p.id]!.peakCards = p.hand.length
    }

    return {
        game: { engine: s, pendingDrawnPlayableCardId: null, startedAt: Date.now(), stats, resultsLogged: false, eliminationReasons: {} },
        events: [{ t: 'STARTED' }, ...translateEngineEvents(ev)],
    }
}

/** Apply one client intent to the authoritative state. Fully synchronous. */
export function applyIntent(game: GameRecord, userId: string, action: IntentAction): IntentResult {
    const s = game.engine
    const invalid: IntentResult = { ok: false, errorCode: 'invalid-intent', events: [] }

    if (s.gameState !== 'PLAYING') return invalid

    // CALL_UNO is the only intent allowed off-turn.
    if (action.kind === 'CALL_UNO') {
        const player = s.players.find(p => p.id === userId)
        if (!player || player.isEliminated || player.hand.length > 2) return invalid
        s.hasCalledUno[userId] = true
        return { ok: true, events: [{ t: 'UNO_CALLED', playerId: userId }] }
    }

    if (engine.currentPlayer(s)?.id !== userId) return invalid

    switch (action.kind) {
        case 'PLAY_CARD': {
            if (s.turnState !== 'WAITING_FOR_ACTION' && s.turnState !== 'STACKING_SKIP') return invalid
            const card = engine.currentPlayer(s)?.hand.find(c => c.id === action.cardId)
            if (!card) return invalid
            // In a skip stack the only cards that can answer are skips — or,
            // in a 2-player game, reverses (which act as skips there). Anything
            // else must go through ACCEPT_SKIP_STACK.
            const twoPlayerReverse = s.players.length === 2 && card.type === 'reverse'
            if (s.turnState === 'STACKING_SKIP' && card.type !== 'skip' && !twoPlayerReverse) return invalid
            // After a draw-one, the only playable card is the one just drawn
            // (play-or-pass): everything else is blocked until PASS_TURN.
            const drawnPlay = !!game.pendingDrawnPlayableCardId
            if (drawnPlay) {
                if (action.cardId !== game.pendingDrawnPlayableCardId) return invalid
                game.pendingDrawnPlayableCardId = null
            }
            // Discard All dump (house rule): a hand play may carry an optional
            // subset of the same-colored hand cards (every id must be in the
            // hand and match the DA's color; anything else is a bad intent;
            // undefined keeps the classic all-of-them dump). A drawn play goes
            // out SINGLE — a discardAll that was just drawn takes no riders,
            // whatever the client sent. The riders are captured BEFORE playCard
            // removes them so the wire event can reveal the whole batch.
            let dump: string[] | undefined = drawnPlay && card.type === 'discardAll' ? [] : undefined
            if (!drawnPlay && action.discardAllDump !== undefined) {
                if (!Array.isArray(action.discardAllDump) || card.type !== 'discardAll') return invalid
                dump = action.discardAllDump
                const handRip = engine.currentPlayer(s)
                if (!handRip) return invalid
                const handIds = new Set(handRip.hand.filter(c => c.color === card.color).map(c => c.id))
                if (dump.some(id => !handIds.has(id))) return invalid
            }
            const dumpedCards = card.type === 'discardAll'
                ? (engine.currentPlayer(s)?.hand.filter(c =>
                    c.id !== card.id && c.color === card.color && (dump === undefined || dump.includes(c.id))) ?? [])
                : []
            const res = engine.playCard(s, userId, action.cardId, { selectedColor: action.chosenColor, discardAllDump: dump })
            if (!res.ok) return invalid
            return {
                ok: true,
                events: [
                    {
                        t: 'CARD_PLAYED', by: userId, card, chosenColor: action.chosenColor,
                        ...(dumpedCards.length > 0 ? { dumpedCards } : {}),
                    },
                    ...translateEngineEvents(res.events),
                ],
            }
        }

        case 'MULTI_PLAY_CARD': {
            if (s.turnState !== 'WAITING_FOR_ACTION' && s.turnState !== 'STACKING_SKIP') return invalid
            // A drawn card can never be part of a chain.
            if (game.pendingDrawnPlayableCardId) return invalid
            const current = engine.currentPlayer(s)
            if (!current) return invalid
            const cards = action.cardIds
                .map(id => current.hand.find(c => c.id === id))
                .filter((c): c is Card => !!c)
            if (cards.length !== action.cardIds.length) return invalid
            // Countering a skip stack requires every card in the chain to be a
            // In a skip stack the only cards that can answer are skips (single
            // or chained) — or reverses in 2-player games, where reverse == skip.
            if (s.turnState === 'STACKING_SKIP'
                && cards[0]?.type !== 'skip'
                && !(s.players.length === 2 && cards[0]?.type === 'reverse')) return invalid
            const res = engine.playCards(s, userId, action.cardIds, action.topCardId, { selectedColor: action.chosenColor, useDragon: action.useDragon })
            if (!res.ok) return invalid
            return {
                ok: true,
                events: [
                    { t: 'MULTI_CARD_PLAYED', by: userId, cards, topCardId: action.topCardId, chosenColor: action.chosenColor },
                    ...translateEngineEvents(res.events),
                ],
            }
        }

        case 'ACCEPT_SKIP_STACK': {
            if (s.turnState !== 'STACKING_SKIP') return invalid
            const ev: EngineEvent[] = []
            if (!engine.acceptSkipStack(s, ev)) return invalid
            const events = translateEngineEvents(ev)
            events.push({ t: 'SKIP_STACK_ACCEPTED', by: userId, skippedBy: 1 })
            return { ok: true, events }
        }

        case 'PASS_TURN': {
            // Only meaningful after a drawn playable card the owner declines.
            if (!game.pendingDrawnPlayableCardId) return invalid
            const ev: EngineEvent[] = []
            game.pendingDrawnPlayableCardId = null
            engine.advanceTurn(s, ev)
            return { ok: true, events: translateEngineEvents(ev) }
        }

        case 'DRAW': {
            if (s.turnState !== 'WAITING_FOR_ACTION') return invalid
            return resolveDraw(game, userId)
        }

        case 'SET_ROULETTE_COLOR': {
            if (!engine.setRouletteColor(s, action.color)) return invalid
            // Resolve the whole spin synchronously; clients pace the reveal
            // from the per-draw events. The next player (current after the
            // roulette advance) named the color and draws until a match.
            const ev: EngineEvent[] = []
            let outcome = engine.rouletteDrawStep(s, ev)
            while (outcome === 'continue') outcome = engine.rouletteDrawStep(s, ev)
            // The match stays in the drawer's hand (last card drawn) — the
            // discard top is still the roulette card itself.
            const victim = engine.currentPlayer(s)
            const matchCard = outcome === 'match' && victim ? victim.hand[victim.hand.length - 1] : undefined
            if (outcome === 'match' || outcome === 'eliminated') {
                engine.finishRouletteTurn(s, ev)
            }
            const events = translateEngineEvents(ev)
            events.push({
                t: 'ROULETTE_ENDED',
                playerId: userId,
                outcome: outcome === 'invalid' ? 'exhausted' : outcome,
                matchCard,
            })
            return { ok: true, events }
        }

        case 'CHOOSE_DEALER_WILD_COLOR': {
            // The dealer names the colour for a wild opening discard; the
            // engine then seats the player facing the stack. applyIntent's
            // current-player check already pins this to the dealer.
            const ev: EngineEvent[] = []
            if (!engine.resolveDealerWildColor(s, action.color)) return invalid
            return { ok: true, events: translateEngineEvents(ev) }
        }

        case 'SWAP_HANDS': {
            const ev: EngineEvent[] = []
            const target = s.players.find(p => p.id === action.targetUserId)
            if (!target || target.id === userId) return invalid
            // House rule: a 7 is a mandatory hand swap — there is no skip/keep.
            const swapped = engine.swapHands(s, action.targetUserId, ev)
            if (!swapped) return invalid
            statsFor(game, userId).swapsMade++
            return {
                ok: true,
                events: [
                    // A 7-swap is mutual knowledge: both sides now hold the
                    // other's hand, so the wire names both seats openly.
                    { t: 'HANDS_SWAPPED', by: userId, target: action.targetUserId },
                    ...translateEngineEvents(ev),
                ],
            }
        }

        default:
            return invalid
    }
}

/**
 * DRAW resolves server-side exactly like single-player:
 *  - facing a stack: draw it all (mercy may fire mid-stack), then pass the turn
 *  - otherwise: draw ONE card; a playable card (wild or not) parks in
 *    pendingDrawnPlayableCardId for the owner's play-or-pass choice (a wild
 *    only needs a color if actually played — PLAY_CARD carries it), and a
 *    non-playable draw passes the turn
 */
function resolveDraw(game: GameRecord, userId: string): IntentResult {
    const s = game.engine
    const ev: EngineEvent[] = []
    const events: GameEvent[] = []
    const player = engine.currentPlayer(s)
    if (!player) return { ok: false, errorCode: 'invalid-intent', events: [] }

    if (s.drawStack > 0) {
        const count = s.drawStack
        s.drawStack = 0
        s.wrd4ChainCount = 0
        const stats = statsFor(game, userId)
        if (count > stats.biggestStackSurvived) stats.biggestStackSurvived = count
        for (let i = 0; i < count; i++) {
            if (player.isEliminated || s.gameState === 'GAME_OVER') break
            engine.drawCardToHand(s, userId, ev)
        }
        if (s.gameState !== 'GAME_OVER') engine.advanceTurn(s, ev)
        return { ok: true, events: [{ t: 'STACK_EATEN', playerId: userId, amount: count }, ...events, ...translateEngineEvents(ev)] }
    }

    // Draw ONE card (house rule — no draw-until-playable). The owner may play
    // it (only that card, never chained) or pass — wild or not. Playable draws
    // park in pendingDrawnPlayableCardId until PLAY_CARD (with a color for
    // wilds) or PASS_TURN; otherwise the turn passes.
    const top = engine.topCard(s)
    if (!top) { engine.advanceTurn(s, ev); return { ok: true, events: [...events, ...translateEngineEvents(ev)] } }
    const card = engine.drawCardToHand(s, userId, ev)
    if (!card) { engine.advanceTurn(s, ev); return { ok: true, events: [...events, ...translateEngineEvents(ev)] } }
    if (player.isEliminated || s.gameState === 'GAME_OVER') {
        return { ok: true, events: [...events, ...translateEngineEvents(ev)] }
    }
    if (engine.canPlayCard(card, top, s.currentColor, 0)) {
        // Playable (wild or not): park it — the owner decides (play or pass).
        game.pendingDrawnPlayableCardId = card.id
        return { ok: true, events: [...events, ...translateEngineEvents(ev)] }
    }
    engine.advanceTurn(s, ev)
    return { ok: true, events: [...events, ...translateEngineEvents(ev)] }
}

/**
 * Resolve the turn of an absent (disconnected past grace) player, minimally:
 * eat a pending stack or draw one card, and resolve any choosing state with
 * the obvious pick. Never auto-plays from WAITING — an absent player drifts
 * toward the mercy threshold instead of playing on autopilot.
 */
export function autoResolveAbsentTurn(game: GameRecord, userId: string): GameEvent[] {
    const s = game.engine
    const out: GameEvent[] = [{ t: 'TURN_AUTO_RESOLVED', playerId: userId }]
    // Engine calls mutate gameState mid-loop; a closure keeps TS from narrowing it away.
    const gameOver = () => s.gameState === 'GAME_OVER'

    for (let sanity = 0; sanity < 5; sanity++) {
        if (gameOver()) break
        const current = engine.currentPlayer(s)
        if (!current || current.id !== userId || current.isEliminated) break
        const hand = current.hand

        if (game.pendingDrawnPlayableCardId) {
            // Absent player draws but doesn't play on autopilot: pass.
            const res = applyIntent(game, userId, { kind: 'PASS_TURN' })
            out.push(...res.events)
            if (!res.ok) break
            continue
        }

        if (s.turnState === 'STACKING_SKIP') {
            // An absent player has no preference — accept the skip stack.
            const res = applyIntent(game, userId, { kind: 'ACCEPT_SKIP_STACK' })
            out.push(...res.events)
            if (!res.ok) break
            continue
        }

        if (s.turnState === 'WAITING_FOR_ACTION') {
            const ev: EngineEvent[] = []
            if (s.drawStack > 0) {
                const count = s.drawStack
                s.drawStack = 0
                out.push({ t: 'STACK_EATEN', playerId: userId, amount: count })
                for (let i = 0; i < count; i++) {
                    if (current.isEliminated || gameOver()) break
                    engine.drawCardToHand(s, userId, ev)
                }
            } else {
                engine.drawCardToHand(s, userId, ev)
            }
            if (!gameOver() && engine.currentPlayer(s)?.id === userId) {
                engine.advanceTurn(s, ev)
            }
            out.push(...translateEngineEvents(ev))
            continue
        }

        if (s.turnState === 'CHOOSING_PLAYER_TO_SWAP') {
            // A 7 is a mandatory swap — an absent player just picks the first
            // eligible opponent (no skip path exists anymore).
            const target = s.players.find(p => p.id !== userId && !p.isEliminated)
            if (!target) break
            const res = applyIntent(game, userId, { kind: 'SWAP_HANDS', targetUserId: target.id })
            out.push(...res.events)
            if (!res.ok) break
            continue
        }
        if (s.turnState === 'CHOOSING_ROULETTE_COLOR') {
            const res = applyIntent(game, userId, { kind: 'SET_ROULETTE_COLOR', color: engine.getWildCardColor(hand) })
            out.push(...res.events)
            if (!res.ok) break
            continue
        }
        if (s.turnState === 'CHOOSING_DEALER_WILD_COLOR') {
            // An absent dealer lets the engine pick the colour for the opener.
            const res = applyIntent(game, userId, { kind: 'CHOOSE_DEALER_WILD_COLOR', color: engine.getWildCardColor(hand) })
            out.push(...res.events)
            if (!res.ok) break
            continue
        }
        break
    }
    return out
}

/** One game_results row per player, in engine seat order. */
export function buildResultRows(
    game: GameRecord,
    gameId: string,
    duration: number,
    /** 村规：匿名玩家可以玩，但成绩不持久化。 */
    anonymousIds?: Set<string>,
): {
    game_id: string
    user_id: string
    opponent_count: number
    result: string
    cards_remaining: number
    peak_cards: number
    draw_cards_played: number
    wild_cards_played: number
    cards_played_total: number
    skips_dealt: number
    swaps_made: number
    draws_taken: number
    biggest_stack_survived: number
    uno_calls: number
    uno_penalties: number
    game_duration_secs: number
    is_bot_game: boolean
}[] {
    const s = game.engine
    return s.players
        .filter(p => !anonymousIds?.has(p.id))
        .map(p => {
            const st = statsFor(game, p.id)
            const result = s.winnerId === p.id ? 'won' : p.isEliminated ? 'eliminated' : 'lost'
            return {
                game_id: gameId,
                user_id: p.id,
                opponent_count: s.players.length - 1,
                result,
                cards_remaining: p.hand.length,
                peak_cards: st.peakCards,
                draw_cards_played: st.drawCardsPlayed,
                wild_cards_played: st.wildCardsPlayed,
                cards_played_total: st.cardsPlayedTotal,
                skips_dealt: st.skipsDealt,
                swaps_made: st.swapsMade,
                draws_taken: st.drawsTaken,
                biggest_stack_survived: st.biggestStackSurvived,
                uno_calls: st.unoCalls,
                uno_penalties: st.unoPenalties,
                game_duration_secs: duration,
                is_bot_game: false,
            }
        })
}

/**
 * Persist one game_results row per player, server-to-server. Requires the
 * service-role key (wrangler secret SUPABASE_SERVICE_KEY); without it this is
 * a no-op so the game itself never depends on stats plumbing.
 */
export async function persistResults(
    game: GameRecord,
    roomCode: string,
    env: { SUPABASE_URL: string; SUPABASE_SERVICE_KEY?: string },
    anonymousIds?: Set<string>,
): Promise<boolean> {
    if (!env.SUPABASE_SERVICE_KEY || game.resultsLogged) return false
    const s = game.engine
    if (s.gameState !== 'GAME_OVER') return false
    game.resultsLogged = true

    const gameId = `do-${roomCode}-${game.startedAt}`
    const duration = Math.max(0, Math.round((Date.now() - game.startedAt) / 1000))
    const rows = buildResultRows(game, gameId, duration, anonymousIds)
    // 全员匿名（如两个游客对局）：无记录可写，游戏本身不受影响。
    if (rows.length === 0) return true

    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/game_results`, {
        method: 'POST',
        headers: {
            apikey: env.SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
            'content-type': 'application/json',
            Prefer: 'return=minimal',
        },
        body: JSON.stringify(rows),
    })
    if (!res.ok) {
        console.log('game_results insert failed', res.status, (await res.text()).slice(0, 200))
        return false
    }
    console.log('game_results insert ok', rows.length, gameId)
    return true
}

/** Draw-2 penalty for a caught UNO miss. Window validation is the room's job. */
export function applyUnoCatch(game: GameRecord, targetUserId: string): GameEvent[] {
    const ev: EngineEvent[] = []
    engine.penalizeUnoDraws(game.engine, targetUserId, 2, ev)
    return [{ t: 'UNO_PENALTY', playerId: targetUserId }, ...translateEngineEvents(ev)]
}

/** Kick / permanent leave: force-eliminate the seat. Returns null if there was nothing to do. */
export function forceEliminate(
    game: GameRecord,
    userId: string,
    reason: 'mercy' | 'kicked' = 'kicked',
): GameEvent[] | null {
    const ev: EngineEvent[] = []
    if (!engine.eliminatePlayer(game.engine, userId, ev)) return null
    ;(game.eliminationReasons ??= {})[userId] = reason
    return translateEngineEvents(ev)
}

/** Engine events → wire events (viewer-neutral; DRAW personalization happens at send time). */
function translateEngineEvents(ev: EngineEvent[]): GameEvent[] {
    const out: GameEvent[] = []
    for (const e of ev) {
        switch (e.t) {
            case 'RESHUFFLE': out.push({ t: 'RESHUFFLED' }); break
            case 'DRAW': out.push({ t: 'YOU_DREW', cards: [e.card], _owner: e.playerId } as GameEvent & { _owner: string }); break
            // Roulette reveals are public: the card goes to every viewer (house rule).
            case 'ROULETTE_DRAW': out.push({ t: 'ROULETTE_DRAW', playerId: e.playerId, card: e.card }); break
            case 'ELIMINATED': out.push({ t: 'ELIMINATED', playerId: e.playerId }); break
            case 'GAME_OVER': out.push({ t: 'GAME_OVER', winnerId: e.winnerId }); break
            case 'UNO_PENALTY': out.push({ t: 'UNO_PENALTY', playerId: e.playerId }); break
            case 'AT_ONE_UNCALLED': out.push({ t: 'AT_ONE', playerId: e.playerId }); break
            case 'AT_ONE_UNCALLED_RECEIVED': out.push({ t: 'AT_ONE_RECEIVED', playerId: e.playerId }); break
            case 'TURN_ADVANCED':
            case 'PLAY_AGAIN':
                // Snapshots carry turn/picker state.
                break
        }
    }
    return out
}

/**
 * Personalize an event for one viewer. Draw events reveal card identities only
 * to their owner; everyone else sees a count.
 */
export function viewEventFor(ev: GameEvent, viewerId: string): GameEvent {
    if (ev.t === 'YOU_DREW') {
        const owner = (ev as GameEvent & { _owner?: string })._owner
        if (owner && owner !== viewerId) {
            return { t: 'PLAYER_DREW', playerId: owner, count: ev.cards.length }
        }
        return { t: 'YOU_DREW', cards: ev.cards }
    }
    return ev
}

export function personalView(
    game: GameRecord | null,
    roomStatus: 'lobby' | 'playing' | 'finished',
    viewerId: string,
    roster: { userId: string; name: string }[],
    connectedIds: Set<string>,
    hostUserId: string | null,
    gameId: string | null = null,
): PersonalView {
    if (!game) {
        return {
            status: 'lobby',
            gameId: null,
            hostUserId,
            players: roster.map((r, seat) => ({
                userId: r.userId, name: r.name, seat,
                handCount: 0, isEliminated: false,
                connected: connectedIds.has(r.userId), calledUno: false,
            })),
            you: null,
            currentPlayerId: null,
            turnState: 'WAITING_FOR_ACTION',
            direction: -1,
            drawStack: 0,
            skipStack: 0,
            currentColor: 'red',
            discardTop: null,
            deckCount: 0,
            discardCount: 0,
            rouletteTargetColor: null,
            pendingDrawnPlayableCard: null,
            winnerId: null,
        }
    }

    const s = game.engine
    const current = engine.currentPlayer(s)
    const me = s.players.find(p => p.id === viewerId) ?? null
    const isChooser = current?.id === viewerId

    const players: SnapshotPlayer[] = s.players.map((p, seat) => ({
        userId: p.id,
        name: p.name,
        seat,
        handCount: p.hand.length,
        isEliminated: p.isEliminated,
        connected: connectedIds.has(p.id),
        calledUno: !!s.hasCalledUno[p.id],
        eliminatedReason: game.eliminationReasons?.[p.id],
    }))

    const pendingPlay = game.pendingDrawnPlayableCardId && isChooser
        ? me?.hand.find(c => c.id === game.pendingDrawnPlayableCardId) ?? null
        : null

    return {
        status: roomStatus,
        gameId,
        hostUserId,
        players,
        you: me ? { userId: me.id, seat: s.players.indexOf(me), hand: me.hand } : null,
        currentPlayerId: current?.id ?? null,
        turnState: s.turnState,
        direction: s.direction,
        drawStack: s.drawStack,
        skipStack: s.skipStack,
        currentColor: s.currentColor,
        discardTop: engine.topCard(s) ?? null,
        deckCount: s.deck.length,
        discardCount: s.discardPile.length,
        rouletteTargetColor: s.rouletteTargetColor,
        pendingDrawnPlayableCard: pendingPlay,
        winnerId: s.winnerId,
    }
}

export type { Card }

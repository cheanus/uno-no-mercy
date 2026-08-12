import type { Card, CardColor, EngineEvent, EngineState, Player, Rng } from './types'
import {
    calculateNextPlayerIndex,
    calculateScore,
    canChainCards,
    canPlayCard,
    checkMercyRule,
    getDrawValue,
    reshuffleDeck,
    rotateHands,
} from './rules'

export function currentPlayer(s: EngineState): Player | undefined {
    return s.players[s.currentPlayerIndex]
}

export function topCard(s: EngineState): Card | undefined {
    return s.discardPile[s.discardPile.length - 1]
}

export function drawCardFromDeck(s: EngineState, ev: EngineEvent[], rng: Rng = Math.random): Card | undefined {
    if (s.deck.length === 0) {
        if (!reshuffleDeck(s.deck, s.discardPile, rng)) return undefined
        ev.push({ t: 'RESHUFFLE' })
    }
    return s.deck.pop()
}

export function drawCardToHand(
    s: EngineState,
    playerId: string,
    ev: EngineEvent[],
    rng: Rng = Math.random,
    /** Roulette draws are revealed face-up to the whole table (house rule). */
    revealPublic = false,
): Card | undefined {
    const player = s.players.find(p => p.id === playerId)
    if (!player) return undefined
    const card = drawCardFromDeck(s, ev, rng)
    if (card) {
        player.hand.push(card)
        s.hasCalledUno[player.id] = false
        ev.push(revealPublic
            ? { t: 'ROULETTE_DRAW', playerId: player.id, card }
            : { t: 'DRAW', playerId: player.id, card })
    }
    checkMercyElimination(s, player, ev)
    return card
}

/** Eliminates the player if they crossed the mercy threshold; ends the game if one player remains. */
export function checkMercyElimination(s: EngineState, player: Player, ev: EngineEvent[]): boolean {
    if (!checkMercyRule(player.hand.length)) return false
    player.isEliminated = true
    s.discardPile.push(...player.hand)
    player.hand = []
    ev.push({ t: 'ELIMINATED', playerId: player.id })

    const activePlayers = s.players.filter(p => !p.isEliminated)
    if (activePlayers.length === 1 && activePlayers[0]) {
        endGame(s, activePlayers[0].id, ev)
    }
    return true
}

/**
 * Forced elimination (host kick, permanent leave). Unlike the mercy path —
 * whose callers own the turn advance — this also unparks the turn if the
 * dead seat was holding it.
 */
export function eliminatePlayer(s: EngineState, playerId: string, ev: EngineEvent[]): boolean {
    const player = s.players.find(p => p.id === playerId)
    if (!player || player.isEliminated) return false
    const hadTurn = currentPlayer(s)?.id === playerId
    player.isEliminated = true
    s.discardPile.push(...player.hand)
    player.hand = []
    ev.push({ t: 'ELIMINATED', playerId: player.id })

    const activePlayers = s.players.filter(p => !p.isEliminated)
    if (activePlayers.length === 1 && activePlayers[0]) {
        endGame(s, activePlayers[0].id, ev)
        return true
    }
    if (s.gameState === 'PLAYING' && hadTurn) {
        s.turnState = 'WAITING_FOR_ACTION'
        s.drawStack = 0
        s.wrd4ChainCount = 0
        advanceTurn(s, ev)
    }
    return true
}

export function endGame(s: EngineState, winnerId: string, ev: EngineEvent[]): void {
    s.winnerId = winnerId
    applyScoresToWinner(s, winnerId)
    s.gameState = 'GAME_OVER'
    ev.push({ t: 'GAME_OVER', winnerId })
}

export function applyScoresToWinner(s: EngineState, winningPlayerId: string): void {
    const winner = s.players.find(p => p.id === winningPlayerId)
    if (!winner) return

    const opponentHands: Card[][] = []
    const eliminatedFlags: boolean[] = []
    s.players.forEach(p => {
        if (p.id === winningPlayerId) return
        opponentHands.push(p.hand)
        eliminatedFlags.push(p.isEliminated)
    })

    const totalPoints = calculateScore(opponentHands, eliminatedFlags)
    if (winner.score !== undefined) {
        winner.score += totalPoints
    } else {
        winner.score = totalPoints
    }
}

export function advanceTurn(s: EngineState, ev: EngineEvent[]): void {
    ev.push({ t: 'TURN_ADVANCED' })
    const count = s.players.length
    s.currentPlayerIndex = calculateNextPlayerIndex(s.currentPlayerIndex, s.direction, count)

    // If coming from Roulette, don't reset the choosing/drawing state
    if (s.turnState !== 'ROULETTE_DRAWING' && s.turnState !== 'CHOOSING_ROULETTE_COLOR') {
        s.turnState = 'WAITING_FOR_ACTION'
    }

    // Skip eliminated players
    let sanity = 0
    while (s.players[s.currentPlayerIndex]?.isEliminated && sanity < 20) {
        s.currentPlayerIndex = calculateNextPlayerIndex(s.currentPlayerIndex, s.direction, count)
        sanity++
    }
}

export interface PlayCardOpts {
    selectedColor?: CardColor
    rng?: Rng
    /** «龙» (house rule): opt into the Dragon skill on a 4+ number card chain. */
    useDragon?: boolean
    /** Discard All (house rule): which same-colored hand cards to take with it. */
    discardAllDump?: string[]
}

export interface PlayResult {
    ok: boolean
    events: EngineEvent[]
}

export function playCard(s: EngineState, playerId: string, cardId: string, opts: PlayCardOpts = {}): PlayResult {
    const ev: EngineEvent[] = []

    const player = s.players.find(p => p.id === playerId)
    if (!player) return { ok: false, events: ev }
    const top = topCard(s)
    if (!top) return { ok: false, events: ev }

    const cardIndex = player.hand.findIndex(c => c.id === cardId)
    if (cardIndex === -1) return { ok: false, events: ev }
    const card = player.hand[cardIndex]!
    if (!canPlayCard(card, top, s.currentColor, s.drawStack, s.stackingMode)) return { ok: false, events: ev }

    // «村规»: while a skip stack is landing (STACKING_SKIP), the only legal
    // play is a counter of the SAME type as the top card — skip on a skip,
    // reverse on a reverse (2p reverse tokens). Tokens always sit on a
    // skip/reverse top; any other top answers nothing. Everything else must
    // ACCEPT.
    if (s.turnState === 'STACKING_SKIP') {
        const counterType = top.type === 'skip' || top.type === 'reverse' ? top.type : null
        if (card.type !== counterType) return { ok: false, events: ev }
    }

    player.hand.splice(cardIndex, 1)
    s.discardPile.push(card)

    // Handle Color Selection (Wilds)
    if (card.type === 'wildColorRoulette') {
        // Roulette: color is chosen by the NEXT player (the victim) — leave as is.
    } else if (card.color === 'wild') {
        s.currentColor = opts.selectedColor ?? 'red'
    } else {
        s.currentColor = card.color
    }

    // Discard All (house rule): pick which SAME-COLORED hand cards ride along
    // with the played card — any subset, or none (empty dump = just the DA
    // itself). Undefined preserves the classic all-of-them dump. Counted after
    // the played card is already out of the hand.
    const daColor = opts.discardAllDump && card.type === 'discardAll' ? new Set(opts.discardAllDump) : null
    const discardAllMatches = card.type === 'discardAll'
        ? player.hand.filter(c => c.color === card.color && (!daColor || daColor.has(c.id))).length
        : 0

    // An empty hand wins immediately — no UNO call required (house rule: 2→0
    // finishes without calling; the catch window only guards ending on ONE card).
    // Checked BEFORE the card effect: a last-card 7/0 must win outright. The
    // rotate would refill the hand (so the win never fires), and the swap
    // would strand a post-game CHOOSING_PLAYER_TO_SWAP for hosts to resolve
    // for nothing after the winner is already decided.
    if (player.hand.length === 0) {
        endGame(s, player.id, ev)
        return { ok: true, events: ev }
    }

    applyCardEffect(s, card, ev, opts.discardAllDump)

    // Discard All: resolution owns the bulk discard. A dump that empties the
    // hand wins right there (no UNO call expected for a pseudo-play dump);
    // otherwise the turn advances normally.
    if (card.type === 'discardAll' && discardAllMatches > 0) {
        if (player.hand.length === 0) {
            endGame(s, player.id, ev)
            return { ok: true, events: ev }
        }
        if (player.hand.length === 1 && !s.hasCalledUno[player.id]) {
            ev.push({ t: 'AT_ONE_UNCALLED', playerId: player.id })
        }
        advanceTurn(s, ev)
        return { ok: true, events: ev }
    }

    // Reached 1 card without calling UNO — host decides what happens
    // (bot auto-call odds / catch window are policy, not rules).
    if (player.hand.length === 1 && !s.hasCalledUno[player.id]) {
        ev.push({ t: 'AT_ONE_UNCALLED', playerId: player.id })
    }

    if (card.type === 'wildColorRoulette') {
        // Turn already advanced to the victim in applyCardEffect.
        return { ok: true, events: ev }
    }

    // wildReverseDraw4 in 2p: the player who played it faces their own stack
    // only on an ODD WRD4 chain (direction flipped) — they can stack out or
    // eat it. handleReverse already flipped direction and counted this play;
    // an even chain returns the direction, so the opponent faces the draw.
    const selfTargets = card.type === 'wildReverseDraw4'
        && s.players.length === 2
        && (s.wrd4ChainCount ?? 0) % 2 === 1

    if (selfTargets) {
        // The turn stays with the current player — report PLAY_AGAIN exactly
        // like Skip Everyone, so hosts release action guards and the player
        // can stack out or eat the stack.
        ev.push({ t: 'PLAY_AGAIN' })
    } else if (card.type !== 'skipEveryone') {
        if (s.turnState === 'WAITING_FOR_ACTION' || s.turnState === 'ROULETTE_DRAWING' || s.turnState === 'CHOOSING_ROULETTE_COLOR') {
            advanceTurn(s, ev)
        }
    } else {
        // Skip Everyone: turn stays with the current player (play again).
        ev.push({ t: 'PLAY_AGAIN' })
    }

    return { ok: true, events: ev }
}

/**
 * House rule: play several chainable cards as one action. The chain must pass
 * `canChainCards` (first card matches the pile, rest share its family). The
 * card named by `topCardId` lands on top; cumulative effects apply to the whole
 * chain (N skips → skipStack N, odd reverses flip direction, draw values sum).
 */
export function playCards(
    s: EngineState,
    playerId: string,
    cardIds: string[],
    topCardId: string,
    opts: PlayCardOpts = {}
): PlayResult {
    const ev: EngineEvent[] = []
    const rng = opts.rng ?? Math.random

    const player = s.players.find(p => p.id === playerId)
    if (!player) return { ok: false, events: ev }
    const top = topCard(s)
    if (!top) return { ok: false, events: ev }
    if (cardIds.length === 0) return { ok: false, events: ev }
    if (new Set(cardIds).size !== cardIds.length) return { ok: false, events: ev }

    const chain: Card[] = cardIds
        .map(id => player.hand.find(c => c.id === id))
        .filter((c): c is Card => !!c)
    if (chain.length !== cardIds.length) return { ok: false, events: ev }
    if (!canChainCards(chain, top, s.currentColor, s.drawStack, s.stackingMode)) return { ok: false, events: ev }

    // «村规»: a skip stack is answered only by same-type counters — every
    // chain card must be the top's own type (skip on a skip, reverse on a
    // 2p reverse token). Anything else must ACCEPT.
    if (s.turnState === 'STACKING_SKIP') {
        const counterType = top.type === 'skip' || top.type === 'reverse' ? top.type : null
        if (chain.some(c => c.type !== counterType)) return { ok: false, events: ev }
    }

    // The chain card that lands on top — drives color + effects like a single play.
    const chainTop = chain.find(c => c.id === topCardId)
    if (!chainTop) return { ok: false, events: ev }

    // All chain cards leave the hand; the last one (the top) sits on the pile.
    for (const c of chain) {
        const idx = player.hand.findIndex(h => h.id === c.id)
        player.hand.splice(idx, 1)
        s.discardPile.push(c)
    }

    // Color selection is driven by the TOP card, like a single play.
    if (chainTop.type === 'wildColorRoulette') {
        // Color comes from the next player (victim) later.
    } else if (chainTop.color === 'wild') {
        s.currentColor = opts.selectedColor ?? 'red'
    } else {
        s.currentColor = chainTop.color
    }

    // Counted before the effect runs, after the played cards are out: a Discard
    // All whose colour is unique in the hand has nothing left to dump, and
    // handleDiscardAll is then a no-op (mirrors playCard).
    const discardAllMatches = chainTop.type === 'discardAll'
        ? player.hand.filter(c => c.color === chainTop.color).length
        : 0

    const n = chain.length
    // Whether an effect already moved the turn (skip / roulette), a self-target
    // that keeps the current player (2p wildReverseDraw4), or a retained turn.
    let effectAdvanced = false
    let retainTurn = false
    let selfTarget = false

    switch (chainTop.type) {
        case 'skipEveryone':
            retainTurn = true
            break
        case 'discardAll':
            // Unchainable (canChainCards rejects it), kept defensively.
            handleDiscardAll(s, chainTop)
            break
        case 'wildColorRoulette':
            s.turnState = 'CHOOSING_ROULETTE_COLOR'
            advanceTurn(s, ev)
            effectAdvanced = true
            break
        case 'skip':
            advanceTurn(s, ev)
            s.skipStack = n
            s.turnState = 'STACKING_SKIP'
            effectAdvanced = true
            break
        case 'reverse':
            if (n % 2 === 1) s.direction = s.direction === 1 ? -1 : 1
            if (s.players.length === 2 && n % 2 === 1) {
                // 2p: reverse acts as a skip — each reverse in an odd chain is
                // one skip token, same serial token flow as a skip chain (the
                // next player may counter skip/reverse or accept).
                advanceTurn(s, ev)
                s.skipStack = n
                s.turnState = 'STACKING_SKIP'
                effectAdvanced = true
            }
            break
        case 'wildReverseDraw4':
            // Reverse parity + summed draw. Every WRD4 in the chain flips the
            // direction; in 2p the player faces the stack only when the TOTAL
            // chain (this play + any WRD4s already on the pile) holds an ODD
            // count — an even count returns the direction, so the opponent
            // faces the draw.
            if (n % 2 === 1) s.direction = s.direction === 1 ? -1 : 1
            s.drawStack += n * 4
            s.wrd4ChainCount = (s.wrd4ChainCount ?? 0) + n
            if (s.players.length === 2 && (s.wrd4ChainCount ?? 0) % 2 === 1) selfTarget = true
            break
        default: {
            // Colored draw cards and plain-number chains: sum the draw, and let
            // the generic advance below pass the turn.
            const total = chain.reduce((sum, c) => sum + getDrawValue(c), 0)
            if (total > 0) s.drawStack += total
            break
        }
    }

    // DiscardAll fully owns its resolution once it had matches (mirror playCard).
    // DiscardAll is unchainable (canChainCards rejects it) — defensive. If it
    // reached here, resolve the batch like a single play.
    if (chainTop.type === 'discardAll' && discardAllMatches > 0) {
        if (player.hand.length === 0) {
            endGame(s, player.id, ev)
            return { ok: true, events: ev }
        }
        if (player.hand.length === 1 && !s.hasCalledUno[player.id]) {
            ev.push({ t: 'AT_ONE_UNCALLED', playerId: player.id })
        }
        advanceTurn(s, ev)
        return { ok: true, events: ev }
    }

    // An empty hand wins immediately — no UNO call required (house rule: a
    // 2-card chain that empties the hand finishes without calling UNO).
    if (player.hand.length === 0) {
        endGame(s, player.id, ev)
        return { ok: true, events: ev }
    }

    // «龙» (house rule): a chain of 4+ number cards can become a Dragon —
    // draw up to 24 cards (one short of the mercy line, no-op if already there)
    // and keep the turn for one more play. Optional: only with opts.useDragon.
    const isDragonChain = opts.useDragon === true
        && chain.length >= 4
        && chainTop.type === 'number'
    if (isDragonChain && s.gameState !== 'GAME_OVER') {
        while (player.hand.length < 24) {
            if (!drawCardToHand(s, player.id, ev, rng)) break
        }
        ev.push({ t: 'PLAY_AGAIN' })
        return { ok: true, events: ev }
    }

    if (player.hand.length === 1 && !s.hasCalledUno[player.id]) {
        ev.push({ t: 'AT_ONE_UNCALLED', playerId: player.id })
    }

    if (retainTurn) {
        ev.push({ t: 'PLAY_AGAIN' })
        return { ok: true, events: ev }
    }

    if (!effectAdvanced && !selfTarget
        && (s.turnState === 'WAITING_FOR_ACTION' || s.turnState === 'ROULETTE_DRAWING' || s.turnState === 'CHOOSING_ROULETTE_COLOR')) {
        advanceTurn(s, ev)
    }

    if (selfTarget) {
        // 2p WRD4 self-target (odd chain): the current player faces their own
        // stack — report PLAY_AGAIN like a single self-target play, so hosts
        // release action guards and the player can stack out or eat.
        ev.push({ t: 'PLAY_AGAIN' })
    }

    return { ok: true, events: ev }
}

export function applyCardEffect(s: EngineState, card: Card, ev: EngineEvent[], discardAllDump?: string[]): void {
    // Apply draw stack (except roulette)
    const drawVal = getDrawValue(card)
    if (drawVal > 0 && card.type !== 'wildColorRoulette') {
        s.drawStack += drawVal
    }

    // Handle special number cards (0 and 7)
    if (card.type === 'number') {
        if (card.value === 0) {
            rotateActiveHands(s, ev)
            return
        }
        if (card.value === 7) {
            s.turnState = 'CHOOSING_PLAYER_TO_SWAP'
            s.swapInitiatorId = currentPlayer(s)?.id ?? null
            return
        }
        return
    }

    switch (card.type) {
        case 'reverse':
        case 'wildReverseDraw4':
            handleReverse(s, card, ev)
            return
        case 'skip':
            // House rule: the next player may counter with their own skips;
            // setting STACKING_SKIP AFTER advanceTurn keeps the state on the
            // next player (advanceTurn resets turnState).
            advanceTurn(s, ev)
            s.skipStack = 1
            s.turnState = 'STACKING_SKIP'
            return
        case 'skipEveryone':
            // Play again — the caller handles turn retention.
            return
        case 'wildColorRoulette':
            s.turnState = 'CHOOSING_ROULETTE_COLOR'
            advanceTurn(s, ev)
            return
        case 'discardAll':
            handleDiscardAll(s, card, discardAllDump)
            return
        default:
            return
    }
}

function handleReverse(s: EngineState, card: Card, ev: EngineEvent[]): void {
    // Every WRD4 flips direction once; count it in the current draw chain so
    // the 2p caller can apply the parity rule (odd chain → the player who
    // played it faces the stack, even chain → the opponent does).
    if (card.type === 'wildReverseDraw4') {
        s.wrd4ChainCount = (s.wrd4ChainCount ?? 0) + 1
    }
    const isTwoPlayer = s.players.length === 2
    if (isTwoPlayer) {
        if (card.type === 'reverse') {
            // 2p: reverse acts as a skip — same serial skip-token flow as a
            // skip card. The next player is skipped but may counter with their
            // own skip/reverse (2p) or accept the token. STACKING_SKIP is set
            // AFTER advanceTurn so the turn state sits on the next player.
            s.direction = s.direction === 1 ? -1 : 1
            advanceTurn(s, ev)
            s.skipStack = 1
            s.turnState = 'STACKING_SKIP'
            return
        }
        // Wild Reverse Draw 4 in 2p: just reverse direction — the caller
        // decides who faces the stack from the chain parity.
        s.direction = s.direction === 1 ? -1 : 1
    } else {
        s.direction = s.direction === 1 ? -1 : 1
    }
}

function handleDiscardAll(s: EngineState, card: Card, dumpIds?: string[]): void {
    const player = currentPlayer(s)
    if (!player) return

    // House rule: a dump picks a SUBSET of the same-colored hand cards (any
    // subset, possibly none). Undefined keeps the classic all-of-them dump.
    let toDiscard = player.hand.filter(c => c.color === card.color)
    if (dumpIds) {
        const set = new Set(dumpIds)
        toDiscard = toDiscard.filter(c => set.has(c.id))
    }
    if (toDiscard.length === 0) return

    // The Discard All card itself stays on top: colour-matching hand cards go
    // under it, and the next player plays onto the Discard All's own colour.
    const played = s.discardPile.pop()
    for (const c of toDiscard) {
        const idx = player.hand.findIndex(h => h.id === c.id)
        if (idx > -1) {
            player.hand.splice(idx, 1)
            s.discardPile.push(c)
        }
    }
    if (played) s.discardPile.push(played)
}

/**
 * After a hand move (swap/rotate), enforce the receiver-UNO house rule.
 * Only players who ARRIVED at 1 card via the move get a fresh obligation
 * (forced flag false so a pre-move CALL_UNO cannot cover it); players who
 * left the 1-card state get their stale flag cleared; players who were
 * already at 1 stay untouched (their own window from the play owns them —
 * official rules settle it when the next player starts their turn).
 */
function notifyUnoAfterHandMove(
    s: EngineState,
    before: Map<string, number>,
    ev: EngineEvent[]
): void {
    for (const p of s.players) {
        if (p.isEliminated) continue
        const n = p.hand.length
        if (n === 1 && before.get(p.id) !== 1) {
            // Arrived at 1 via the move: fresh obligation — force the flag
            // false so a pre-swap CALL_UNO cannot cover it (official: the
            // swap hand-off starts a new at-1 state that must be declared).
            s.hasCalledUno[p.id] = false
            ev.push({ t: 'AT_ONE_UNCALLED_RECEIVED', playerId: p.id })
        } else if (n !== 1) {
            // Left the 1-card state: a stale true must not suppress a later call.
            s.hasCalledUno[p.id] = false
        }
        // n === 1 && before === 1 → 已在 1 张者不重新义务化（官规：A 的忘喊
        // 由服务端窗口在下家行动时了结，不因换牌重开）；flag 原样保留。
    }
}

export function rotateActiveHands(s: EngineState, ev: EngineEvent[]): void {
    // Rotate only among players still in the game. Including eliminated seats
    // (whose hands were dumped to empty) would rotate an active hand into a
    // dead seat and strand an active player on 0 cards.
    const active = s.players.filter(p => !p.isEliminated)
    if (active.length < 2) return
    const before = new Map<string, number>(active.map(p => [p.id, p.hand.length]))
    const hands = active.map(p => [...p.hand])
    const rotated = rotateHands(hands, s.direction)
    active.forEach((p, i) => {
        p.hand = rotated[i] || []
    })
    notifyUnoAfterHandMove(s, before, ev)
}

export function swapHands(s: EngineState, targetPlayerId: string, ev: EngineEvent[]): boolean {
    if (s.turnState !== 'CHOOSING_PLAYER_TO_SWAP') return false
    const initiator = s.players.find(p => p.id === s.swapInitiatorId)
    const target = s.players.find(p => p.id === targetPlayerId)
    let swapped = false
    // Never swap with an eliminated seat — it holds an empty hand, so the swap
    // would hand the initiator a 0-card "win" and revive the dead seat.
    if (initiator && target && !target.isEliminated) {
        const before = new Map<string, number>(
            s.players.filter(p => !p.isEliminated).map(p => [p.id, p.hand.length])
        )
        const temp = [...initiator.hand]
        initiator.hand = [...target.hand]
        target.hand = temp
        swapped = true
        notifyUnoAfterHandMove(s, before, ev)
    }
    s.turnState = 'WAITING_FOR_ACTION'
    advanceTurn(s, ev)
    return swapped
}

export function setRouletteColor(s: EngineState, color: CardColor): boolean {
    if (s.turnState !== 'CHOOSING_ROULETTE_COLOR') return false
    s.rouletteTargetColor = color
    s.turnState = 'ROULETTE_DRAWING'
    // Standard No Mercy: the next player (already the current player after the
    // roulette advance) names the color and then draws until a match.
    return true
}

export type RouletteOutcome = 'match' | 'eliminated' | 'continue' | 'exhausted' | 'invalid'

/**
 * One roulette draw. 'match' and 'eliminated' leave the turn open so the host
 * can stall for drama before calling finishRouletteTurn. 'exhausted' (nothing
 * left to draw) ends the turn immediately.
 */
export function rouletteDrawStep(s: EngineState, ev: EngineEvent[], rng: Rng = Math.random): RouletteOutcome {
    if (s.turnState !== 'ROULETTE_DRAWING') return 'invalid'
    const p = currentPlayer(s)
    if (!p) return 'invalid'

    // Roulette draws are public: every player sees the revealed card (house rule).
    const card = drawCardToHand(s, p.id, ev, rng, true)

    // Deck + discard ran dry mid-roulette — the roulette can never resolve.
    // Victim keeps their hand, turn passes.
    if (!card) {
        s.turnState = 'WAITING_FOR_ACTION'
        advanceTurn(s, ev)
        return 'exhausted'
    }

    // Wild cards revealed do not count as matching — an actual colored card is needed.
    if (s.rouletteTargetColor && card.color === s.rouletteTargetColor) {
        // The match stays in the victim's hand like every other roulette draw
        // (a first-card match must still cost a card — discarding it made the
        // whole spin read as nothing but a color change). The roulette card
        // keeps the top; play continues in the target color.
        s.currentColor = s.rouletteTargetColor
        return 'match'
    }

    if (p.isEliminated) {
        return 'eliminated'
    }

    return 'continue'
}

export function finishRouletteTurn(s: EngineState, ev: EngineEvent[]): void {
    s.rouletteTargetColor = null
    s.turnState = 'WAITING_FOR_ACTION'
    if (s.gameState !== 'GAME_OVER') advanceTurn(s, ev)
}

/**
 * House rule: the player facing a skip stack accepts ONE skip token — they are
 * skipped once and the remaining tokens pass to the next player, who may counter
 * with their own skips or accept the next token. Tokens wrap past the last seat,
 * so with an odd player count the original attacker can end up skipped too.
 * Returns false when not in a stacking-skip state.
 */
export function acceptSkipStack(s: EngineState, ev: EngineEvent[]): boolean {
    if (s.turnState !== 'STACKING_SKIP') return false
    // Consume exactly one token: this player's turn is taken, the rest of the
    // stack travels on (advanceTurn resets turnState, we restore the stack).
    s.skipStack = Math.max(0, s.skipStack - 1)
    advanceTurn(s, ev)
    if (s.skipStack > 0) s.turnState = 'STACKING_SKIP'
    return true
}

/** Draw `count` penalty cards, stopping if the player gets eliminated or the game ends. */
export function penalizeUnoDraws(s: EngineState, playerId: string, count: number, ev: EngineEvent[], rng: Rng = Math.random): void {
    const p = s.players.find(x => x.id === playerId)
    if (!p) return
    for (let i = 0; i < count; i++) {
        if (p.isEliminated || s.gameState === 'GAME_OVER') break
        drawCardToHand(s, p.id, ev, rng)
    }
}

/**
 * Flip the opening discard face-up and set the current colour. The card's
 * effect is deliberately NOT applied here — hosts may stall between the flip
 * and applyFirstDiscardEffect so the table gets a beat to read the opening
 * card before a stack/skip/swap lands on it.
 */
export function flipFirstDiscard(s: EngineState, ev: EngineEvent[], rng: Rng = Math.random): Card | undefined {
    const firstCard = drawCardFromDeck(s, ev, rng)
    if (!firstCard) return undefined

    s.discardPile.push(firstCard)
    if (firstCard.type === 'number') {
        s.currentColor = firstCard.color
    } else if (firstCard.color === 'wild' && firstCard.type !== 'wildColorRoulette') {
        s.currentColor = 'wild'
    } else {
        s.currentColor = firstCard.color
    }
    return firstCard
}

/**
 * Apply the opening discard's effect as the DEALER's play (house rule). The
 * dealer is a real player — seat `dealerIndex`, the first player's
 * (seat 0) previous seat in the default counter-clockwise order — so every card
 * type resolves exactly like a mid-game play, wilds included (no re-flip):
 *  - numbers: 0 rotates every hand; 7 makes the DEALER pick a player and swap
 *    hands (mandatory — they have a real hand); others do nothing;
 *  - skip: the dealer's next player (seat 0) is skipped;
 *  - reverse: 3+ players flip direction and the dealer's next player in the
 *    NEW direction opens (the original first player may no longer be first);
 *    2p acts as a skip token on seat 0;
 *  - draw 2/4 (coloured): seat 0 faces the stack;
 *  - wild draws (draw6/draw10/WRD4): the DEALER names the colour first
 *    (interactive — resolveDealerWildColor picks the seat afterwards);
 *  - skipEveryone: everyone else is skipped and the dealer keeps the turn,
 *    so the dealer (seat 1) plays a real card first;
 *  - discardAll: the dealer may dump same-coloured hand cards — treated as
 *    "no dump" for the opener; seat 0 plays onto its colour;
 *  - wildColorRoulette: seat 0 is the victim — names the colour and draws.
 */
export function applyFirstDiscardEffect(s: EngineState, firstCard: Card | undefined, ev: EngineEvent[]): void {
    if (!firstCard) return

    if (firstCard.type === 'number') {
        if (firstCard.value === 0) {
            // Dealer plays a 0: every real player passes their hand down.
            rotateActiveHands(s, ev)
        } else if (firstCard.value === 7) {
            // Dealer plays a 7: they must swap hands with a chosen player.
            // Turn sits on the dealer until the swap resolves (then advances
            // via swapHands).
            s.currentPlayerIndex = s.dealerIndex
            s.turnState = 'CHOOSING_PLAYER_TO_SWAP'
            s.swapInitiatorId = s.players[s.dealerIndex]?.id ?? null
        }
        return
    }

    if (firstCard.color === 'wild' && firstCard.type !== 'wildColorRoulette') {
        // Dealer names the colour for wild draws (roulette colour is chosen by
        // the victim later). Turn sits on the dealer until the colour resolves
        // (resolveDealerWildColor then seats the player facing the stack).
        s.currentPlayerIndex = s.dealerIndex
        s.turnState = 'CHOOSING_DEALER_WILD_COLOR'
        return
    }

    switch (firstCard.type) {
        case 'skip':
            // The dealer's next player (seat 0) is skipped.
            advanceTurn(s, ev)
            return
        case 'reverse':
            // 2p reverse acts as a skip, same as mid-game: the dealer's next
            // player (seat 0 — already current) faces one skip token, no advance.
            if (s.players.length === 2) {
                s.skipStack = 1
                s.turnState = 'STACKING_SKIP'
            } else {
                s.direction = s.direction === 1 ? -1 : 1
                // The dealer's next player in the NEW direction opens — the
                // original first player is no longer necessarily first.
                s.currentPlayerIndex = calculateNextPlayerIndex(s.dealerIndex, s.direction, s.players.length)
            }
            return
        case 'draw2':
        case 'draw4':
            // The dealer's next player (seat 0) faces the stack.
            s.drawStack += getDrawValue(firstCard)
            return
        case 'wildColorRoulette':
            // The dealer plays the roulette — seat 0 (the victim) names the
            // colour and draws until a match, exactly like a mid-game roulette.
            s.turnState = 'CHOOSING_ROULETTE_COLOR'
            return
        case 'skipEveryone':
            // Everyone else is skipped and the dealer keeps the turn: the
            // dealer (a real player) opens the play from their own hand.
            s.currentPlayerIndex = s.dealerIndex
            return
        case 'discardAll':
            // The dealer has no dump for the opener; the card stays on top and
            // seat 0 plays onto its colour.
        default:
            return
    }
}

/**
 * Draw the opening discard and apply its effect as the DEALER's play (house
 * rule) in one go. Hosts that want a readable beat between the flip and the
 * effect call flipFirstDiscard + applyFirstDiscardEffect separately instead.
 */
export function drawFirstDiscard(s: EngineState, ev: EngineEvent[], rng: Rng = Math.random): Card | undefined {
    const firstCard = flipFirstDiscard(s, ev, rng)
    applyFirstDiscardEffect(s, firstCard, ev)
    return firstCard
}

/**
 * Resolve the dealer's colour choice for a wild opening discard (draw6/draw10/
 * WRD4). The dealer — a real player, currently holding the turn in
 * CHOOSING_DEALER_WILD_COLOR — names the colour; afterwards the seat facing
 * the stack is seated: WRD4 flips direction (3+ players: the dealer's next
 * player in the NEW direction faces the stack; 2p: the dealer faces their own
 * +4 per the house-rule self-target), plain draw6/draw10 leave the direction
 * alone and seat 0 (the dealer's next player).
 */
export function resolveDealerWildColor(s: EngineState, color: CardColor): boolean {
    if (s.turnState !== 'CHOOSING_DEALER_WILD_COLOR') return false
    s.currentColor = color
    const top = topCard(s)
    if (top?.type === 'wildReverseDraw4') {
        s.direction = s.direction === 1 ? -1 : 1
        s.drawStack += getDrawValue(top)
        s.wrd4ChainCount = (s.wrd4ChainCount ?? 0) + 1
        if (s.players.length === 2) {
            // House-rule self-target: the dealer faces their own +4.
            s.currentPlayerIndex = s.dealerIndex
        } else {
            // The dealer's next player in the NEW direction faces the stack.
            s.currentPlayerIndex = calculateNextPlayerIndex(s.dealerIndex, s.direction, s.players.length)
        }
    } else if (top) {
        s.drawStack += getDrawValue(top)
        // The dealer's next player (seat 0) faces the stack.
        s.currentPlayerIndex = 0
    }
    s.turnState = 'WAITING_FOR_ACTION'
    return true
}

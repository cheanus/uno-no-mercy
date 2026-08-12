import { describe, expect, it } from 'vitest'
import type { Card, EngineEvent, EngineState, Player } from '../types'
import { generateFullDeck, getDeckBreakdown } from '../deck'
import { canChainCards, canPlayCard } from '../rules'
import {
    acceptSkipStack,
    drawCardToHand,
    drawFirstDiscard,
    eliminatePlayer,
    finishRouletteTurn,
    playCard,
    playCards,
    resolveDealerWildColor,
    rotateActiveHands,
    rouletteDrawStep,
    setRouletteColor,
    swapHands,
} from '../engine'

function card(id: string, color: Card['color'], type: Card['type'], value?: number): Card {
    return { id, color, type, value }
}

function player(id: string, name: string, hand: Card[] = []): Player {
    return { id, name, hand, isEliminated: false, score: 0 }
}

const red5 = card('c-red-5', 'red', 'number', 5)

function makeState(overrides: Partial<EngineState> = {}): EngineState {
    return {
        players: [],
        deck: [],
        discardPile: [red5],
        currentPlayerIndex: 0,
        dealerIndex: 1,
        direction: 1,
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
        ...overrides,
    }
}

describe('deck composition', () => {
    it('generates the full 168-card No Mercy deck (plain wilds removed, two zeros per color)', () => {
        const deck = generateFullDeck()
        expect(deck.length).toBe(168)
        const breakdown = getDeckBreakdown(deck)
        expect(breakdown['number-0']).toBe(8)
        expect(breakdown['number-5']).toBe(8)
        expect(breakdown['skipEveryone-red']).toBe(3)
        expect(breakdown['discardAll-blue']).toBe(3)
        // v2: the four plain wilds are gone from the game entirely.
        expect(breakdown['wild-wild'] ?? 0).toBe(0)
        expect(breakdown['wildColorRoulette-wild']).toBe(4)
    })
})

describe("drawFirstDiscard (house rule: the opening card is the dealer's play)", () => {
    const dealerSetup = (deck: Card[]) => makeState({
        players: [player('p-0', 'You'), player('p-1', 'Dealer', [card('d-h1', 'blue', 'number', 1)]), player('p-2', 'Friend')],
        deck,
        currentPlayerIndex: 0,
        dealerIndex: 1,
        direction: -1,
        discardPile: [],
    })

    it('a plain number has no effect — seat 0 plays first', () => {
        const s = dealerSetup([card('d-5', 'red', 'number', 5)])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('d-5')
        expect(s.currentColor).toBe('red')
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('a 0 rotates every real hand (dealer included), seat 0 still opens', () => {
        const s = dealerSetup([card('d-0', 'yellow', 'number', 0)])
        s.players[0]!.hand = [card('h0', 'red', 'number', 0)]
        s.players[1]!.hand = [card('h1', 'blue', 'number', 1)]
        s.players[2]!.hand = [card('h2', 'green', 'number', 2)]
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        // Counter-clockwise (direction -1): each player hands to their next
        // (seat i receives from seat i+1).
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['h1'])
        expect(s.players[1]!.hand.map(c => c.id)).toEqual(['h2'])
        expect(s.players[2]!.hand.map(c => c.id)).toEqual(['h0'])
        expect(s.currentPlayerIndex).toBe(0)
    })

    it('a 7 parks the dealer (seat 1) on a mandatory swap, then advances to seat 0', () => {
        const s = dealerSetup([card('d-7', 'red', 'number', 7)])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('CHOOSING_PLAYER_TO_SWAP')
        expect(s.swapInitiatorId).toBe('p-1')
        expect(s.players[0]!.hand.map(c => c.id)).toEqual([])
    })

    it('a skip skips seat 0; the following seat opens', () => {
        const s = dealerSetup([card('d-sk', 'red', 'skip')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.currentPlayerIndex).toBe(2)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('a reverse flips direction (3+ players) — the dealer\'s next in the NEW direction opens', () => {
        const s = dealerSetup([card('d-rv', 'red', 'reverse')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.direction).toBe(1)
        // Dealer is seat 1; new direction (+1) next player is seat 2 — the
        // original first player (seat 0) is no longer first.
        expect(s.currentPlayerIndex).toBe(2)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('a wild draw (draw6) parks the DEALER on the opening colour choice', () => {
        const s = dealerSetup([card('d-6', 'wild', 'draw6')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('d-6')
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('CHOOSING_DEALER_WILD_COLOR')
        expect(s.drawStack).toBe(0)

        expect(resolveDealerWildColor(s, 'blue')).toBe(true)
        expect(s.currentColor).toBe('blue')
        expect(s.drawStack).toBe(6)
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('resolveDealerWildColor: WRD4 (3+ players) flips direction and seats the dealer\'s NEW next on +4', () => {
        const s = dealerSetup([card('d-w4', 'wild', 'wildReverseDraw4')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.turnState).toBe('CHOOSING_DEALER_WILD_COLOR')
        expect(resolveDealerWildColor(s, 'green')).toBe(true)
        expect(s.currentColor).toBe('green')
        expect(s.direction).toBe(1)
        expect(s.drawStack).toBe(4)
        expect(s.currentPlayerIndex).toBe(2)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('resolveDealerWildColor: in 2p a WRD4 self-targets the dealer (house rule)', () => {
        const s = makeState({
            players: [player('p-0', 'You'), player('p-1', 'Dealer', [card('d-h1', 'blue', 'number', 1)])],
            deck: [card('d-w4', 'wild', 'wildReverseDraw4')],
            currentPlayerIndex: 0,
            dealerIndex: 1,
            direction: -1,
            discardPile: [],
        })
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)
        expect(s.turnState).toBe('CHOOSING_DEALER_WILD_COLOR')
        expect(resolveDealerWildColor(s, 'yellow')).toBe(true)

        expect(s.direction).toBe(1)
        expect(s.drawStack).toBe(4)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('resolveDealerWildColor rejects outside the colour-choice state', () => {
        const s = dealerSetup([card('d-5', 'red', 'number', 5)])
        const ev: EngineEvent[] = []
        drawFirstDiscard(s, ev)

        expect(resolveDealerWildColor(s, 'blue')).toBe(false)
    })

    it('in 2p a reverse acts as a skip: seat 0 (the dealer\'s next) faces one token', () => {
        const s = makeState({
            players: [player('p-0', 'You'), player('p-1', 'Dealer', [card('d-h1', 'blue', 'number', 1)])],
            deck: [card('d-rv', 'red', 'reverse')],
            currentPlayerIndex: 0,
            dealerIndex: 1,
            direction: -1,
            discardPile: [],
        })
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.currentPlayerIndex).toBe(0)
        expect(s.skipStack).toBe(1)
        expect(s.turnState).toBe('STACKING_SKIP')
    })

    it('a wildColorRoulette makes seat 0 the victim (names the colour, draws)', () => {
        const s = dealerSetup([card('d-roul', 'wild', 'wildColorRoulette')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.currentPlayerIndex).toBe(0)
        expect(s.turnState).toBe('CHOOSING_ROULETTE_COLOR')
        expect(s.currentColor).toBe('wild')
    })

    it('a skipEveryone lets the dealer (seat 1) open from their hand', () => {
        const s = dealerSetup([card('d-se', 'red', 'skipEveryone')])
        const ev: EngineEvent[] = []

        drawFirstDiscard(s, ev)

        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })
})

describe('canPlayCard stacking value bar', () => {
    const topDraw4 = card('t', 'red', 'draw4')
    it('a draw answers a stack only with equal-or-higher value (necessary, not sufficient)', () => {
        expect(canPlayCard(card('a', 'blue', 'draw2'), topDraw4, 'red', 4)).toBe(false)
        expect(canPlayCard(card('b', 'blue', 'draw4'), topDraw4, 'red', 4)).toBe(true)
        expect(canPlayCard(card('c', 'wild', 'draw6'), topDraw4, 'red', 4)).toBe(true)
        expect(canPlayCard(card('d', 'wild', 'draw10'), topDraw4, 'red', 4)).toBe(true)
    })
    it('stack adjacency: colored draw4 piles onto a WRD4 of any live color (black exempt / +4 marker)', () => {
        const topWRD4 = card('t-w4', 'wild', 'wildReverseDraw4')
        // The WRD4 top is black, so adjacency is exempt whatever the live
        // color — blue/red draw4s answer it (their +4 marker also matches).
        expect(canPlayCard(card('b4', 'blue', 'draw4'), topWRD4, 'green', 4)).toBe(true)
        expect(canPlayCard(card('r4', 'red', 'draw4'), topWRD4, 'green', 4)).toBe(true)
        // A bigger wild draw answers too, whatever the colors.
        expect(canPlayCard(card('g6', 'green', 'draw6'), topWRD4, 'yellow', 4)).toBe(true)
        expect(canPlayCard(card('y2', 'yellow', 'draw2'), topWRD4, 'yellow', 4)).toBe(false)
    })
    it('non-draw cards never answer a stack', () => {
        expect(canPlayCard(red5, topDraw4, 'red', 4)).toBe(false)
    })
})

describe('canPlayCard standard matching on skip/reverse tops', () => {
    const redSkip = card('c-top-rs', 'red', 'skip')
    const redReverse = card('c-top-rr', 'red', 'reverse')

    it('skip/reverse tops match by color or type like any other top', () => {
        // The reported scenario: after a blue Skip, a blue number is playable.
        expect(canPlayCard(card('b3', 'blue', 'number', 3), card('top-bsk', 'blue', 'skip'), 'blue', 0)).toBe(true)
        // A red number follows a red Reverse too.
        expect(canPlayCard(red5, redReverse, 'red', 0)).toBe(true)
        // Any-color same-type action matches by symbol.
        expect(canPlayCard(card('d', 'blue', 'reverse'), redReverse, 'red', 0)).toBe(true)
        expect(canPlayCard(card('c', 'green', 'skip'), redSkip, 'red', 0)).toBe(true)
        // A same-color Skip DOES follow a red Reverse once the token is gone —
        // the same-type restriction lives in the STACKING_SKIP gate only.
        expect(canPlayCard(card('a', 'red', 'skip'), redReverse, 'red', 0)).toBe(true)
        // Wilds are always playable.
        expect(canPlayCard(card('e', 'wild', 'wildColorRoulette'), redSkip, 'red', 0)).toBe(true)
        // Mismatched color+type still rejects.
        expect(canPlayCard(card('f', 'blue', 'number', 9), redReverse, 'red', 0)).toBe(false)
    })
})

describe('playCard STACKING_SKIP same-type counter gate', () => {
    const redSkip = card('c-top-rs', 'red', 'skip')
    const redReverse = card('c-top-rr', 'red', 'reverse')

    it('rejects a same-color number while a skip token is landing', () => {
        const s = makeState({
            players: [player('p-0', 'You', [red5]), player('p-1', 'B1')],
            discardPile: [redSkip],
            turnState: 'STACKING_SKIP',
            skipStack: 2,
        })
        const res = playCard(s, 'p-0', red5.id)
        expect(res.ok).toBe(false)
        expect(s.players[0]!.hand.map(c => c.id)).toEqual([red5.id])
    })

    it('rejects a same-color Skip on a Reverse top (2p) — only Reverse counters', () => {
        const redSkipH = card('c-h-rs', 'red', 'skip')
        const s = makeState({
            players: [player('p-0', 'You', [redSkipH]), player('p-1', 'B1')],
            discardPile: [redReverse],
            turnState: 'STACKING_SKIP',
            skipStack: 1,
        })
        const res = playCard(s, 'p-0', redSkipH.id)
        expect(res.ok).toBe(false)
        expect(s.players[0]!.hand.map(c => c.id)).toEqual([redSkipH.id])
    })

    it('allows a same-type counter (skip on a skip, reverse on a 2p reverse)', () => {
        const blueSkip = card('c-h-bs', 'blue', 'skip')
        const s1 = makeState({
            players: [player('p-0', 'You', [blueSkip]), player('p-1', 'B1')],
            discardPile: [redSkip],
            turnState: 'STACKING_SKIP',
            skipStack: 2,
        })
        expect(playCard(s1, 'p-0', blueSkip.id).ok).toBe(true)

        const blueRev = card('c-h-br', 'blue', 'reverse')
        const s2 = makeState({
            players: [player('p-0', 'You', [blueRev]), player('p-1', 'B1')],
            discardPile: [redReverse],
            turnState: 'STACKING_SKIP',
            skipStack: 1,
        })
        expect(playCard(s2, 'p-0', blueRev.id).ok).toBe(true)
    })

    it('rejects a skip chain on a Reverse top (2p) — only Reverse counters', () => {
        const redSkipH = card('c-h-rs', 'red', 'skip')
        const blueSkipH = card('c-h-bs', 'blue', 'skip')
        const s = makeState({
            players: [player('p-0', 'You', [redSkipH, blueSkipH]), player('p-1', 'B1')],
            discardPile: [redReverse],
            turnState: 'STACKING_SKIP',
            skipStack: 1,
        })
        const res = playCards(s, 'p-0', [redSkipH.id, blueSkipH.id], blueSkipH.id)
        expect(res.ok).toBe(false)
        expect(s.players[0]!.hand.map(c => c.id)).toEqual([redSkipH.id, blueSkipH.id])
    })
})

describe('playCard', () => {
    it('detects a win when wildColorRoulette is played as the last card', () => {
        const roulette = card('c-roul', 'wild', 'wildColorRoulette')
        const s = makeState({
            players: [player('p-0', 'You', [roulette]), player('p-1', 'Bot')],
        })

        const res = playCard(s, 'p-0', 'c-roul')

        expect(res.ok).toBe(true)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
    })

    it('rotates hands only among active players when a 0 is played', () => {
        const zero = card('c-zero', 'red', 'number', 0)
        const cardA = card('c-a', 'blue', 'number', 1)
        const cardB = card('c-b', 'green', 'number', 2)
        const cardC = card('c-c', 'yellow', 'number', 3)
        const elim = player('p-1', 'Elim', [])
        elim.isEliminated = true
        const s = makeState({
            players: [player('p-0', 'You', [zero, cardA]), elim, player('p-2', 'Bot', [cardB, cardC])],
        })

        playCard(s, 'p-0', 'c-zero')

        expect(s.players[1]!.hand).toEqual([])
        expect(s.players[0]!.hand.map(c => c.id).sort()).toEqual(['c-b', 'c-c'])
        expect(s.players[2]!.hand.map(c => c.id)).toEqual(['c-a'])
    })

    it('dumps same-color hand cards but keeps itself on top', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const redReverse = card('c-rr', 'red', 'reverse')
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, redReverse, blue3]), player('p-1', 'B1'), player('p-2', 'B2')],
        })

        playCard(s, 'p-0', 'c-da')

        // Same-colour cards go under the Discard All; it stays the top/colour.
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['c-b3'])
        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('c-da')
        expect(s.currentColor).toBe('red')
        // No reverse effect — the card on top is the discardAll itself.
        expect(s.direction).toBe(1)
        // Turn passes to the next player normally.
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('2p: a single reverse acts as a skip — one token on the opponent, who may counter', () => {
        const rev = card('c-rev', 'red', 'reverse')
        const s = makeState({
            players: [player('p-0', 'You', [rev, red5]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-rev')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(-1)
        // Opponent faces one skip token (reverse == skip in 2p).
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.skipStack).toBe(1)
        expect(s.turnState).toBe('STACKING_SKIP')
    })

    it('3p: a single reverse never stacks — it just flips direction', () => {
        const rev = card('c-rev3', 'red', 'reverse')
        const s = makeState({
            players: [player('p-0', 'You', [rev, red5]), player('p-1', 'B1'), player('p-2', 'B2')],
        })

        const res = playCard(s, 'p-0', 'c-rev3')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(-1)
        expect(s.skipStack).toBe(0)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        // Direction flipped, so play moves to the previous seat (index 2).
        expect(s.currentPlayerIndex).toBe(2)
    })

    it('wins when a Discard All empties the hand', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const r3 = card('c-r3', 'red', 'number', 3)
        const r9 = card('c-r9', 'red', 'number', 9)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, r3, r9]), player('p-1', 'B1')],
        })

        playCard(s, 'p-0', 'c-da')

        // No picker anymore — the dump resolves synchronously and wins.
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
        expect(s.players[0]!.hand).toEqual([])
    })

    it('advances the turn when a Discard All matches nothing else in hand', () => {
        // The played card is already out of the hand when the effect runs, so a
        // Discard All whose colour is unique in the hand has zero cards left to
        // dump. That must still be a normal completed play.
        const discallRed = card('c-da', 'red', 'discardAll')
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, blue3]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da')

        expect(res.ok).toBe(true)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(s.currentPlayerIndex).toBe(1)
        expect(res.events.some(e => e.t === 'TURN_ADVANCED')).toBe(true)
    })

    it('wins when a Discard All that matches nothing else is the last card', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const s = makeState({
            players: [player('p-0', 'You', [discallRed]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da')

        expect(res.ok).toBe(true)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
    })

    it('wins when a 7 is the last card — no swap state, a later swap is a no-op', () => {
        const seven = card('c-7', 'red', 'number', 7)
        const s = makeState({
            players: [player('p-0', 'You', [seven]), player('p-1', 'Bot', [card('c-1', 'blue', 'number', 1)])],
        })

        const res = playCard(s, 'p-0', 'c-7')

        expect(res.ok).toBe(true)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
        // A finished game must never be stranded in the swap flow — the picker
        // would resolve a meaningless hand exchange after the winner is set.
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(s.swapInitiatorId).toBeNull()
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p-1', ev)).toBe(false)
        expect(s.players[1]!.hand.length).toBe(1)
    })

    it('wins when a 0 is the last card — the rotation never runs', () => {
        const zero = card('c-0', 'red', 'number', 0)
        const s = makeState({
            players: [player('p-0', 'You', [zero]), player('p-1', 'Bot', [card('c-1', 'blue', 'number', 1), card('c-2', 'green', 'number', 2)])],
        })

        const res = playCard(s, 'p-0', 'c-0')

        expect(res.ok).toBe(true)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
        // Hands untouched — playing the last card ends the game before any
        // hand movement (the rotate would refill the winner's hand).
        expect(s.players[0]!.hand).toEqual([])
        expect(s.players[1]!.hand.map(c => c.id)).toEqual(['c-1', 'c-2'])
    })

    it('dumps ALL same-colour cards without any picker state', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const r3 = card('c-r3', 'red', 'number', 3)
        const r9 = card('c-r9', 'red', 'number', 9)
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, r3, r9, blue3]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da')

        // No picker state, no CHOOSE event — the dump is synchronous.
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['c-b3'])
        expect(res.events.some(e => e.t === 'CHOOSE_DISCARD_ALL_TOP')).toBe(false)
        // The discardAll card itself stays on top for the next player.
        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('c-da')
        expect(s.currentPlayerIndex).toBe(1)
    })

    it('«discard-all dump»: only the chosen same-colour subset rides along', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const r3 = card('c-r3', 'red', 'number', 3)
        const r9 = card('c-r9', 'red', 'number', 9)
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, r3, r9, blue3]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da', { discardAllDump: ['c-r3'] })

        expect(res.ok).toBe(true)
        // Only the picked red card goes; the other red stays in the hand.
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['c-r9', 'c-b3'])
        // DA still owns the top of the pile and the live color.
        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('c-da')
        expect(s.currentColor).toBe('red')
        expect(s.currentPlayerIndex).toBe(1)
    })

    it('«discard-all dump»: an empty dump sends the DA out alone', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const r3 = card('c-r3', 'red', 'number', 3)
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, r3, blue3]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da', { discardAllDump: [] })

        expect(res.ok).toBe(true)
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['c-r3', 'c-b3'])
        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('c-da')
    })

    it('«discard-all dump»: non-matching or foreign ids are ignored', () => {
        const discallRed = card('c-da', 'red', 'discardAll')
        const r3 = card('c-r3', 'red', 'number', 3)
        const blue3 = card('c-b3', 'blue', 'number', 3)
        const s = makeState({
            players: [player('p-0', 'You', [discallRed, r3, blue3]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-da', { discardAllDump: ['c-r3', 'c-b3', 'ghost'] })

        expect(res.ok).toBe(true)
        // Blue is a different colour: never dumped even when listed; ghost is
        // not in hand; only the red subset counts.
        expect(s.players[0]!.hand.map(c => c.id)).toEqual(['c-b3'])
    })

    it('keeps the turn after Skip Everyone and reports PLAY_AGAIN', () => {
        const skipAll = card('c-se', 'red', 'skipEveryone')
        const s = makeState({
            players: [player('p-0', 'You', [skipAll, red5]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'c-se')

        expect(s.currentPlayerIndex).toBe(0)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
        expect(res.events.some(e => e.t === 'TURN_ADVANCED')).toBe(false)
    })

    it('flags AT_ONE_UNCALLED at 1 card and wins on going out', () => {
        const s = makeState({
            players: [
                player('p-0', 'You', [card('c-play', 'red', 'number', 5), card('c-extra', 'red', 'number', 2)]),
                player('p-1', 'B1', [red5]),
            ],
            deck: Array.from({ length: 10 }, (_, i) => card(`d-${i}`, 'blue', 'number', 3)),
        })

        // 2 → 1 without calling UNO: host is told (it decides catch windows /
        // bot auto-calls); the rules themselves apply no penalty here.
        const res = playCard(s, 'p-0', 'c-play')
        expect(res.events.some(e => e.t === 'AT_ONE_UNCALLED')).toBe(true)
        expect(s.players[0]!.hand.length).toBe(1)

        // Going out from 1 card wins; UNO exposure was the catch window.
        s.currentPlayerIndex = 0
        s.turnState = 'WAITING_FOR_ACTION'
        playCard(s, 'p-0', 'c-extra')
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
    })
})

describe('roulette', () => {
    it('ends the turn instead of spinning forever when nothing can be drawn', () => {
        const s = makeState({
            players: [player('p-0', 'You'), player('p-1', 'Friend')],
            deck: [],
            discardPile: [red5],
            currentPlayerIndex: 1,
            turnState: 'ROULETTE_DRAWING',
            rouletteTargetColor: 'blue',
        })
        const ev: EngineEvent[] = []

        const outcome = rouletteDrawStep(s, ev)

        expect(outcome).toBe('exhausted')
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(s.currentPlayerIndex).toBe(0)
        expect(ev.some(e => e.t === 'TURN_ADVANCED')).toBe(true)
    })

    it('keeps the matching card in the hand and reports match', () => {
        const s = makeState({
            players: [player('p-0', 'You'), player('p-1', 'Victim', [red5])],
            deck: [card('d-blue', 'blue', 'number', 4)],
            discardPile: [card('d-roul', 'wild', 'wildColorRoulette')],
            currentPlayerIndex: 1,
            turnState: 'ROULETTE_DRAWING',
            rouletteTargetColor: 'blue',
        })
        const ev: EngineEvent[] = []

        const outcome = rouletteDrawStep(s, ev)

        // A first-card match must still cost the victim the card they drew —
        // discarding it read as "the roulette did nothing but change color".
        expect(outcome).toBe('match')
        expect(s.players[1]!.hand.map(c => c.id)).toEqual(['c-red-5', 'd-blue'])
        expect(s.discardPile[s.discardPile.length - 1]!.id).toBe('d-roul')
        expect(s.currentColor).toBe('blue')
        // House rule: the reveal is public — a ROULETTE_DRAW event, not a
        // private DRAW, carries the card to every viewer.
        expect(ev.filter(e => e.t === 'ROULETTE_DRAW')).toEqual([
            { t: 'ROULETTE_DRAW', playerId: 'p-1', card: s.players[1]!.hand[s.players[1]!.hand.length - 1] },
        ])
        expect(ev.some(e => e.t === 'DRAW')).toBe(false)
    })

    it('clears the target color once the roulette turn finishes', () => {
        const s = makeState({
            players: [player('p-0', 'You'), player('p-1', 'Victim', [red5])],
            currentPlayerIndex: 1,
            turnState: 'ROULETTE_DRAWING',
            rouletteTargetColor: 'blue',
        })
        const ev: EngineEvent[] = []

        finishRouletteTurn(s, ev)

        expect(s.rouletteTargetColor).toBeNull()
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(s.currentPlayerIndex).toBe(0)
    })
})

describe('forced elimination (kick)', () => {
    it('dumps the hand, unparks the turn, and clears a pending stack', () => {
        const s = makeState({
            players: [player('p-0', 'A', [red5]), player('p-1', 'B', [blueCard('k-1'), blueCard('k-2')]), player('p-2', 'C', [red5])],
            currentPlayerIndex: 1,
            drawStack: 4,
            turnState: 'WAITING_FOR_ACTION',
        })
        const ev: EngineEvent[] = []

        expect(eliminatePlayer(s, 'p-1', ev)).toBe(true)

        expect(s.players[1]!.isEliminated).toBe(true)
        expect(s.players[1]!.hand).toEqual([])
        expect(s.drawStack).toBe(0)
        expect(s.currentPlayerIndex).toBe(2)
        expect(s.gameState).toBe('PLAYING')
        expect(ev.some(e => e.t === 'ELIMINATED')).toBe(true)
    })

    it('ends the game when only one player remains', () => {
        const s = makeState({
            players: [player('p-0', 'A', [red5]), player('p-1', 'B', [red5])],
        })
        const ev: EngineEvent[] = []

        eliminatePlayer(s, 'p-1', ev)

        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
    })
})

function blueCard(id: string): Card {
    return card(id, 'blue', 'number', 3)
}

describe('mercy rule', () => {
    it('eliminates at 25 cards and ends the game when one player remains', () => {
        const bigHand = Array.from({ length: 24 }, (_, i) => card(`h-${i}`, 'green', 'number', 2))
        const s = makeState({
            players: [player('p-0', 'You', bigHand), player('p-1', 'B1', [red5])],
            deck: [card('d-0', 'blue', 'number', 3)],
        })
        const ev: EngineEvent[] = []

        drawCardToHand(s, 'p-0', ev)

        expect(s.players[0]!.isEliminated).toBe(true)
        expect(s.players[0]!.hand).toEqual([])
        expect(s.winnerId).toBe('p-1')
        expect(s.gameState).toBe('GAME_OVER')
        expect(ev.some(e => e.t === 'ELIMINATED')).toBe(true)
        expect(ev.some(e => e.t === 'GAME_OVER')).toBe(true)
    })
})

describe('canChainCards', () => {
    it('chains two same-value numbers of different colors on a matching pile', () => {
        const blue5 = card('c-b5', 'blue', 'number', 5)
        expect(canChainCards([red5, blue5], red5, 'red', 0)).toBe(true)
    })

    it('chains two skips of different colors', () => {
        const redSkip = card('c-rs', 'red', 'skip')
        const blueSkip = card('c-bs', 'blue', 'skip')
        expect(canChainCards([redSkip, blueSkip], redSkip, 'red', 0)).toBe(true)
    })

    it('chains colored draw cards with equal draw values across colors', () => {
        const redD2 = card('c-rd2', 'red', 'draw2')
        const blueD2 = card('c-bd2', 'blue', 'draw2')
        expect(canChainCards([redD2, blueD2], redD2, 'red', 0)).toBe(true)
    })

    it('chains two wildReverseDraw4 cards', () => {
        const a = card('c-wrd4a', 'wild', 'wildReverseDraw4')
        const b = card('c-wrd4b', 'wild', 'wildReverseDraw4')
        expect(canChainCards([a, b], a, 'red', 0)).toBe(true)
    })

    it('rejects a draw2 + draw4 chain (different draw values)', () => {
        const d2 = card('c-d2', 'red', 'draw2')
        const d4 = card('c-d4', 'blue', 'draw4')
        expect(canChainCards([d2, d4], d2, 'red', 0)).toBe(false)
    })

    it('rejects draw4 + wildReverseDraw4 (same value, different wild-ness)', () => {
        const d4 = card('c-d4c', 'red', 'draw4')
        const wrd4 = card('c-wrd4', 'wild', 'wildReverseDraw4')
        expect(canChainCards([d4, wrd4], d4, 'red', 0)).toBe(false)
    })

    it('rejects chains containing a roulette, 0, or 7 anywhere', () => {
        const roulette = card('c-roul', 'wild', 'wildColorRoulette')
        const zero = card('c-zero', 'blue', 'number', 0)
        const seven = card('c-seven', 'blue', 'number', 7)
        expect(canChainCards([roulette], red5, 'red', 0)).toBe(false)
        expect(canChainCards([zero, zero], red5, 'red', 0)).toBe(false)
        expect(canChainCards([red5, zero], red5, 'red', 0)).toBe(false)
        expect(canChainCards([seven, seven], red5, 'red', 0)).toBe(false)
        expect(canChainCards([red5, seven], red5, 'red', 0)).toBe(false)
    })

    it('rejects a discardAll anywhere in a chain (it is not chainable)', () => {
        const da = card('c-da', 'red', 'discardAll')
        expect(canChainCards([da, red5], red5, 'red', 0)).toBe(false)
        expect(canChainCards([red5, da], red5, 'red', 0)).toBe(false)
    })

    it('never mixes skip and reverse in one chain — different types, even in 2p', () => {
        const redSkip = card('c-rs', 'red', 'skip')
        const blueReverse = card('c-br', 'blue', 'reverse')
        // Skip-leading chain with a reverse appended.
        expect(canChainCards([redSkip, blueReverse], redSkip, 'red', 0)).toBe(false)
        // Reverse-leading chain with a skip appended.
        expect(canChainCards([blueReverse, redSkip], blueReverse, 'blue', 0)).toBe(false)
    })

    it('rejects a first card that is not playable on the pile', () => {
        const blue3 = card('c-b3', 'blue', 'number', 3)
        expect(canChainCards([blue3, blue3], red5, 'red', 0)).toBe(false)
    })

    it('rejects an empty chain', () => {
        expect(canChainCards([], red5, 'red', 0)).toBe(false)
    })
})

describe('canPlayCard stacking adjacency (constitution §6)', () => {
    const topD2 = card('c-top-d2', 'yellow', 'draw2')

    it('a bigger colored draw is rejected when not adjacent (blue +4 on yellow +2)', () => {
        expect(canPlayCard(card('a', 'blue', 'draw4'), topD2, 'yellow', 2)).toBe(false)
        expect(canPlayCard(card('b', 'red', 'draw4'), topD2, 'yellow', 2)).toBe(false)
        // Same color clears the adjacency bar.
        expect(canPlayCard(card('c', 'yellow', 'draw4'), topD2, 'yellow', 2)).toBe(true)
    })

    it('same-marker draws stack across colors; wild draws are exempt', () => {
        // draw2 on draw2: shared marker, any colors.
        expect(canPlayCard(card('d', 'blue', 'draw2'), topD2, 'yellow', 2)).toBe(true)
        // Black draw cards answer any colored stack at value 6/10/4.
        expect(canPlayCard(card('e', 'wild', 'draw6'), topD2, 'yellow', 2)).toBe(true)
        expect(canPlayCard(card('f', 'wild', 'wildReverseDraw4'), topD2, 'yellow', 2)).toBe(true)
        // Undersized / non-draw still never answer a stack.
        expect(canPlayCard(card('g', 'yellow', 'number', 4), topD2, 'yellow', 2)).toBe(false)
    })

    it('a chain cannot bypass the stack adjacency (first card must be playable)', () => {
        const b4 = card('h', 'blue', 'draw4')
        const r4 = card('i', 'red', 'draw4')
        expect(canChainCards([b4, r4], topD2, 'yellow', 2)).toBe(false)
    })
})

describe('canPlayCard WRD4 dual markers on non-stacking tops (constitution §1/2)', () => {
    const topWRD4 = card('c-top-w4', 'wild', 'wildReverseDraw4')

    it('a reverse or a colored draw4 answers a WRD4 by its 翻转/+4 markers', () => {
        // Live color is green — neither card matches it, but the markers do.
        expect(canPlayCard(card('a', 'blue', 'reverse'), topWRD4, 'green', 0)).toBe(true)
        expect(canPlayCard(card('b', 'blue', 'draw4'), topWRD4, 'green', 0)).toBe(true)
        expect(canPlayCard(card('c', 'wild', 'wildReverseDraw4'), topWRD4, 'green', 0)).toBe(true)
    })

    it('markers alone never admit unrelated cards on a WRD4 top', () => {
        // Skip shares no marker with {翻转, +4}; numbers match by color only.
        expect(canPlayCard(card('d', 'blue', 'skip'), topWRD4, 'green', 0)).toBe(false)
        expect(canPlayCard(card('e', 'blue', 'number', 5), topWRD4, 'green', 0)).toBe(false)
        // Same color still matches like any top.
        expect(canPlayCard(card('f', 'green', 'skip'), topWRD4, 'green', 0)).toBe(true)
    })

    it('a WRD4 as the played card is always playable (black)', () => {
        expect(canPlayCard(topWRD4, card('t', 'red', 'draw4'), 'red', 0)).toBe(true)
        expect(canPlayCard(topWRD4, card('t2', 'blue', 'reverse'), 'blue', 0)).toBe(true)
    })
})

describe('playCards', () => {
    it('chains 3 skips into a single STACKING_SKIP with skipStack 3', () => {
        const sks = [card('s1', 'red', 'skip'), card('s2', 'blue', 'skip'), card('s3', 'green', 'skip')]
        const s = makeState({
            players: [player('p-0', 'You', [...sks, red5]), player('p-1', 'B1'), player('p-2', 'B2')],
        })

        const res = playCards(s, 'p-0', ['s1', 's2', 's3'], 's3')

        expect(res.ok).toBe(true)
        expect(s.skipStack).toBe(3)
        expect(s.turnState).toBe('STACKING_SKIP')
        expect(s.currentPlayerIndex).toBe(1)
    })

    it('2p: an odd reverse chain acts as a skip — stacking N tokens on the opponent', () => {
        const revs = [card('r1', 'red', 'reverse'), card('r2', 'blue', 'reverse'), card('r3', 'green', 'reverse')]
        const s = makeState({
            players: [player('p-0', 'You', [...revs, red5]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', ['r1', 'r2', 'r3'], 'r3')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(-1)
        // 2p reverse == skip: the opponent faces one token per reverse in the
        // odd chain (serial skip-token flow, same as a skip chain).
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.skipStack).toBe(3)
        expect(s.turnState).toBe('STACKING_SKIP')
    })

    it('2p: an even reverse chain does not stack — just flips direction and passes the turn', () => {
        const revs = [card('r1', 'red', 'reverse'), card('r2', 'blue', 'reverse')]
        const s = makeState({
            players: [player('p-0', 'You', [...revs, red5]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', ['r1', 'r2'], 'r2')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(1)
        expect(s.skipStack).toBe(0)
        // The generic advance hands the turn to the opponent normally.
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('3 reverses in 3 players flip direction and advance to the next player', () => {
        const revs = [card('r-a', 'red', 'reverse'), card('r-b', 'blue', 'reverse'), card('r-c', 'green', 'reverse')]
        const s = makeState({
            players: [player('p-0', 'You', [...revs, red5]), player('p-1', 'B1'), player('p-2', 'B2')],
        })

        const res = playCards(s, 'p-0', ['r-a', 'r-b', 'r-c'], 'r-c')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(-1)
        // Direction flipped, so "next player" is the one behind index 0.
        expect(s.currentPlayerIndex).toBe(2)
    })

    it('sums draw values across a draw2 + draw2 chain', () => {
        const d2s = [card('d2a', 'red', 'draw2'), card('d2b', 'blue', 'draw2')]
        const s = makeState({
            players: [player('p-0', 'You', [...d2s, red5]), player('p-1', 'B1')],
            deck: [card('deckfill', 'green', 'number', 9)],
        })

        const res = playCards(s, 'p-0', ['d2a', 'd2b'], 'd2b')

        expect(res.ok).toBe(true)
        expect(s.drawStack).toBe(4)
        expect(s.currentPlayerIndex).toBe(1)
    })

    it('wins when a chain empties the hand', () => {
        const blue5 = card('c-b5', 'blue', 'number', 5)
        const green5 = card('c-g5', 'green', 'number', 5)
        const s = makeState({
            players: [player('p-0', 'You', [red5, blue5, green5]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', [red5.id, 'c-b5', 'c-g5'], 'c-b5')

        expect(res.ok).toBe(true)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
        expect(s.players[0]!.hand).toEqual([])
    })

    it('a 2-card chain that empties the hand wins outright — no UNO call needed (house rule)', () => {
        const blue5 = card('c-b5', 'blue', 'number', 5)
        const s = makeState({
            players: [player('p-0', 'You', [red5, blue5]), player('p-1', 'B1')],
            deck: [card('d-1', 'blue', 'number', 1), card('d-2', 'green', 'number', 2)],
        })

        const res = playCards(s, 'p-0', [red5.id, 'c-b5'], 'c-b5')

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'UNO_PENALTY')).toBe(false)
        expect(s.winnerId).toBe('p-0')
        expect(s.gameState).toBe('GAME_OVER')
        expect(s.players[0]!.hand).toEqual([])
    })

    it('«龙»: a 4 number chain with useDragon draws to 24 cards and keeps the turn', () => {
        const cards = [
            red5,
            card('c-b5', 'blue', 'number', 5),
            card('c-g5', 'green', 'number', 5),
            card('c-ys', 'yellow', 'number', 5),
        ]
        const deck: Card[] = Array.from({ length: 40 }, (_, i) => card(`d-${i}`, 'green', 'number', (i % 9) + 1))
        const s = makeState({
            players: [player('p-0', 'You', [...cards, card('h-1', 'green', 'number', 1)]), player('p-1', 'B1')],
            deck,
        })

        const res = playCards(s, 'p-0', cards.map(c => c.id), 'c-ys', { useDragon: true })

        expect(res.ok).toBe(true)
        // 1 out + 24 drawn = 24 (one under the mercy line).
        expect(s.players[0]!.hand.length).toBe(24)
        // The Dragon keeps the turn for one more play.
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
    })

    it('«龙»: the same chain without DragonD draws normally and passes the turn', () => {
        const cards = [
            red5,
            card('c-b5', 'blue', 'number', 5),
            card('c-g5', 'green', 'number', 5),
            card('c-ys', 'yellow', 'number', 5),
        ]
        const deck: Card[] = Array.from({ length: 40 }, (_, i) => card(`d-${i}`, 'green', 'number', (i % 9) + 1))
        const s = makeState({
            players: [player('p-0', 'You', [...cards, card('h-1', 'green', 'number', 1)]), player('p-1', 'B1')],
            deck,
        })

        const res = playCards(s, 'p-0', cards.map(c => c.id), 'c-ys')

        expect(res.ok).toBe(true)
        expect(s.players[0]!.hand.length).toBe(1)
        expect(s.currentPlayerIndex).toBe(1)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
    })

    it('«龙»: a 3-card number chain cannot be the Dragon — useDragon is ignored', () => {
        const cards = [red5, card('c-b5', 'blue', 'number', 5), card('c-g5', 'green', 'number', 5)]
        const s = makeState({
            players: [player('p-0', 'You', [...cards, card('h-1', 'green', 'number', 1)]), player('p-1', 'B1')],
            deck: [card('d-1', 'green', 'number', 1)],
        })

        const res = playCards(s, 'p-0', cards.map(c => c.id), 'c-g5', { useDragon: true })

        expect(res.ok).toBe(true)
        expect(s.players[0]!.hand.length).toBe(1)
        expect(s.currentPlayerIndex).toBe(1)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
    })

    it('«龙»: a non-number chain ignores useDragon (skip stack works as always)', () => {
        const skip4 = [
            card('s-a', 'red', 'skip'), card('s-b', 'blue', 'skip'),
            card('s-c', 'green', 'skip'), card('s-d', 'yellow', 'skip'),
        ]
        const s = makeState({
            players: [player('p-0', 'You', [...skip4]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', skip4.map(c => c.id), 's-d', { useDragon: true })

        expect(res.ok).toBe(true)
        expect(s.skipStack).toBe(4)
        expect(s.turnState).toBe('STACKING_SKIP')
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
    })

    it('«龙»: a hand already at 24 draws nothing but still replays', () => {
        const cards = [
            red5,
            card('c-b5', 'blue', 'number', 5),
            card('c-g5', 'green', 'number', 5),
            card('c-ys5', 'yellow', 'number', 5),
        ]
        const others: Card[] = Array.from({ length: 24 }, (_, i) => card(`x-${i}`, 'blue', 'number', (i % 9) + 1))
        const s = makeState({
            players: [player('p-0', 'You', [...cards, ...others]), player('p-1', 'B1')],
            deck: [],
        })

        const res = playCards(s, 'p-0', cards.map(c => c.id), 'c-ys5', { useDragon: true })

        expect(res.ok).toBe(true)
        expect(s.players[0]!.hand.length).toBe(24)
        expect(s.currentPlayerIndex).toBe(0)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
    })
})

describe('wildReverseDraw4 parity in 2 players', () => {
    it('an ODD chain faces the stack itself (self-target) and reports PLAY_AGAIN', () => {
        const s = makeState({
            players: [player('p-0', 'You', [card('w4', 'wild', 'wildReverseDraw4'), red5]), player('p-1', 'B1')],
        })

        const res = playCard(s, 'p-0', 'w4')

        expect(res.ok).toBe(true)
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.drawStack).toBe(4)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        // The turn stays with the player — hosts release action guards on
        // PLAY_AGAIN (a missing event here used to soft-lock single-player).
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
        expect(res.events.some(e => e.t === 'TURN_ADVANCED')).toBe(false)
    })

    it('an ODD chain via multi-play self-targets and reports PLAY_AGAIN', () => {
        const s = makeState({
            players: [player('p-0', 'You', [card('w4', 'wild', 'wildReverseDraw4'), red5]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', ['w4'], 'w4')

        expect(res.ok).toBe(true)
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.drawStack).toBe(4)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
        expect(res.events.some(e => e.t === 'TURN_ADVANCED')).toBe(false)
    })

    it('an EVEN chain returns the direction so the opponent faces the stack', () => {
        const a = card('w4a', 'wild', 'wildReverseDraw4')
        const b = card('w4b', 'wild', 'wildReverseDraw4')
        const s = makeState({
            players: [player('p-0', 'You', [a, b, red5]), player('p-1', 'B1')],
        })

        const res = playCards(s, 'p-0', ['w4a', 'w4b'], 'w4b')

        expect(res.ok).toBe(true)
        expect(s.direction).toBe(1)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.drawStack).toBe(8)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })

    it('«bug»: a SECOND single WRD4 on a self-targeted stack sends +8 to the opponent (even total)', () => {
        // User report: 2p, play WRD4 (self +4), then play another WRD4 — the
        // +8 must aim at the opponent, not boomerang again.
        const a = card('w4a', 'wild', 'wildReverseDraw4')
        const b = card('w4b', 'wild', 'wildReverseDraw4')
        const s = makeState({
            players: [player('p-0', 'You', [a, b, red5]), player('p-1', 'B1')],
        })

        const first = playCard(s, 'p-0', 'w4a')
        expect(first.ok).toBe(true)
        expect(s.currentPlayerIndex).toBe(0)
        expect(s.drawStack).toBe(4)
        expect(s.wrd4ChainCount).toBe(1)

        const second = playCard(s, 'p-0', 'w4b')
        expect(second.ok).toBe(true)
        // Even total (2 WRD4s): direction returned, opponent faces the +8.
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.drawStack).toBe(8)
        expect(s.direction).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
        expect(second.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
        expect(second.events.some(e => e.t === 'TURN_ADVANCED')).toBe(true)
    })

    it('a THIRD WRD4 self-targets the current player again (odd total of 3)', () => {
        const a = card('w4a', 'wild', 'wildReverseDraw4')
        const b = card('w4b', 'wild', 'wildReverseDraw4')
        const c = card('w4c', 'wild', 'wildReverseDraw4')
        const s = makeState({
            players: [player('p-0', 'You', [a, b, red5]), player('p-1', 'B1', [c, card('p1f', 'blue', 'number', 3)])],
        })

        playCard(s, 'p-0', 'w4a')
        playCard(s, 'p-0', 'w4b')
        // After the even chain the turn sits on the opponent facing +8; a
        // third WRD4 from them makes the total odd again → self-target.
        const third = playCard(s, 'p-1', 'w4c')

        expect(third.ok).toBe(true)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.drawStack).toBe(12)
        expect(s.wrd4ChainCount).toBe(3)
        expect(third.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
    })

    it('a single-WRD4 chain onto an existing WRD4 stack lands on the opponent (total of 2)', () => {
        const s = makeState({
            players: [player('p-0', 'You', [card('w4b', 'wild', 'wildReverseDraw4'), red5]), player('p-1', 'B1')],
        })
        // Self-targeted +4 already on the pile (WRD4 #1 done).
        s.discardPile = [card('w4a', 'wild', 'wildReverseDraw4')]
        s.drawStack = 4
        s.wrd4ChainCount = 1
        s.direction = -1

        const res = playCards(s, 'p-0', ['w4b'], 'w4b')

        expect(res.ok).toBe(true)
        expect(s.drawStack).toBe(8)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.wrd4ChainCount).toBe(2)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
    })

    it('eating the stack resets the chain so a fresh WRD4 self-targets again', () => {
        const a = card('w4a', 'wild', 'wildReverseDraw4')
        const b = card('w4b', 'wild', 'wildReverseDraw4')
        const c = card('w4c', 'wild', 'wildReverseDraw4')
        const s = makeState({
            players: [player('p-0', 'You', [a, b, red5]), player('p-1', 'B1', [c, card('p1f', 'blue', 'number', 3)])],
        })

        playCard(s, 'p-0', 'w4a')
        playCard(s, 'p-0', 'w4b')
        expect(s.wrd4ChainCount).toBe(2)

        // Hosts zero the stack when someone eats it (resolveDraw / store).
        s.drawStack = 0
        s.wrd4ChainCount = 0
        s.currentPlayerIndex = 1 // opponent's turn after eating

        const res = playCard(s, 'p-1', 'w4c')
        expect(res.ok).toBe(true)
        // Fresh chain of 1 → odd → the player who played it faces +4.
        expect(s.wrd4ChainCount).toBe(1)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.drawStack).toBe(4)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(true)
    })

    it('3+ players: WRD4 stacking never self-targets; the next player in the new direction faces the stack', () => {
        const s = makeState({
            players: [player('p-0', 'You', [card('w4b', 'wild', 'wildReverseDraw4'), red5]), player('p-1', 'B1'), player('p-2', 'B2')],
        })
        s.discardPile = [card('w4a', 'wild', 'wildReverseDraw4')]
        s.drawStack = 4
        s.wrd4ChainCount = 1

        const res = playCard(s, 'p-0', 'w4b')

        expect(res.ok).toBe(true)
        // Direction flipped (1 → -1); the next player in the NEW direction
        // (seat 2 in counter-clockwise) faces the +8.
        expect(s.direction).toBe(-1)
        expect(s.currentPlayerIndex).toBe(2)
        expect(s.drawStack).toBe(8)
        expect(s.wrd4ChainCount).toBe(2)
        expect(res.events.some(e => e.t === 'PLAY_AGAIN')).toBe(false)
    })

    it('«stacking»: after self-targeting WRD4, colored draw4s answer the stack and chain — opponent eats 12', () => {
        // 2p: playing a single WRD4 flips direction, so the player faces their
        // own +4 (parity rule). With the live color set to green, blue+red
        // draw4s must still answer the stack and chain as one family (the WRD4
        // top is black — adjacency exempt, value bar only; the old color/type
        // gate trapped both cards here and forced a draw).
        const b4 = card('b4', 'blue', 'draw4')
        const r4 = card('r4', 'red', 'draw4')
        const s = makeState({
            players: [player('p-0', 'You', [b4, r4, card('fill', 'green', 'number', 9)]), player('p-1', 'B1')],
            currentColor: 'green',
        })
        // The WRD4 is already on the pile with a live +4 stack (self-target done).
        s.discardPile = [card('w4', 'wild', 'wildReverseDraw4')]
        s.drawStack = 4

        const res = playCards(s, 'p-0', ['b4', 'r4'], 'r4')

        expect(res.ok).toBe(true)
        // 4 (stack) + 4 + 4 = 12, chain is even so the opponent faces it.
        expect(s.drawStack).toBe(12)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')
    })
})

describe('roulette victim rewrite', () => {
    it('the NEXT player names the color and draws until a match', () => {
        const roulette = card('c-roul', 'wild', 'wildColorRoulette')
        const s = makeState({
            players: [player('p-0', 'You', [roulette, red5]), player('p-1', 'Bot')],
            deck: [
                // deck.pop() draws from the end: two non-blue misses, then the match.
                card('d-b9', 'blue', 'number', 9),
                card('d-g2', 'green', 'number', 2),
                card('d-r4', 'red', 'number', 4),
            ],
        })

        const res = playCard(s, 'p-0', 'c-roul')

        expect(res.ok).toBe(true)
        // No initiator tracking anymore — the victim IS the next player.
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('CHOOSING_ROULETTE_COLOR')

        expect(setRouletteColor(s, 'blue')).toBe(true)
        expect(s.rouletteTargetColor).toBe('blue')
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('ROULETTE_DRAWING')

        const ev: EngineEvent[] = []
        expect(rouletteDrawStep(s, ev)).toBe('continue')
        expect(rouletteDrawStep(s, ev)).toBe('continue')
        expect(rouletteDrawStep(s, ev)).toBe('match')
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.currentColor).toBe('blue')
        expect(s.players[1]!.hand.map(c => c.id)).toEqual(['d-r4', 'd-g2', 'd-b9'])
    })
})

describe('acceptSkipStack', () => {
    it('consumes ONE skip token per call — the rest travel on', () => {
        const s = makeState({
            players: [
                player('p-0', 'You'),
                player('p-1', 'B1'),
                player('p-2', 'B2'),
                player('p-3', 'B3'),
            ],
            currentPlayerIndex: 0,
            turnState: 'STACKING_SKIP',
            skipStack: 3,
        })
        const ev: EngineEvent[] = []

        // Token 1: p-0 is skipped, stack (2) travels to p-1.
        expect(acceptSkipStack(s, ev)).toBe(true)
        expect(s.skipStack).toBe(2)
        expect(s.currentPlayerIndex).toBe(1)
        expect(s.turnState).toBe('STACKING_SKIP')

        // Token 2: p-1 is skipped, stack (1) travels to p-2.
        ev.length = 0
        expect(acceptSkipStack(s, ev)).toBe(true)
        expect(s.skipStack).toBe(1)
        expect(s.currentPlayerIndex).toBe(2)
        expect(s.turnState).toBe('STACKING_SKIP')

        // Token 3: last token — p-2 is skipped, turn fully resolves.
        ev.length = 0
        expect(acceptSkipStack(s, ev)).toBe(true)
        expect(s.skipStack).toBe(0)
        expect(s.currentPlayerIndex).toBe(3)
        expect(s.turnState).toBe('WAITING_FOR_ACTION')

        expect(acceptSkipStack(s, [])).toBe(false)
    })

    it('rejects calls outside STACKING_SKIP', () => {
        const s = makeState({ turnState: 'WAITING_FOR_ACTION' })

        expect(acceptSkipStack(s, [])).toBe(false)
        expect(s.skipStack).toBe(0)
    })
})

describe('receiver UNO after hand moves (7-swap / 0-rotate house rule)', () => {
    function findReceived(ev: EngineEvent[]): string[] {
        return ev.filter(e => e.t === 'AT_ONE_UNCALLED_RECEIVED').map(e => e.playerId)
    }

    it('rotate: arriving at 1 card via the rotation emits the obligation and clears flags', () => {
        // direction 1: player i receives hand of player i-1 → p1 ends with p0's 1 card.
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5)]),
                player('p1', 'B', [card('c2', 'red', 'number', 3), card('c3', 'blue', 'number', 4), card('c4', 'green', 'number', 2)]),
            ],
            hasCalledUno: { p0: true, p1: true },
        })
        const ev: EngineEvent[] = []
        rotateActiveHands(s, ev)

        expect(s.players[1]?.hand.length).toBe(1)
        expect(findReceived(ev)).toEqual(['p1'])
        expect(s.hasCalledUno['p1']).toBe(false)
        // Left the 1-card state: stale flag cleared.
        expect(s.players[0]?.hand.length).toBe(3)
        expect(s.hasCalledUno['p0']).toBe(false)
    })

    it('swap: initiator 1-card (called) + target 3 cards (never called) → target gets the obligation', () => {
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5)]),
                player('p1', 'B', [card('c2', 'red', 'number', 3), card('c3', 'blue', 'number', 4), card('c4', 'green', 'number', 2)]),
            ],
            turnState: 'CHOOSING_PLAYER_TO_SWAP',
            swapInitiatorId: 'p0',
            hasCalledUno: { p0: true },
        })
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p1', ev)).toBe(true)

        expect(s.players[1]?.hand.length).toBe(1)
        expect(findReceived(ev)).toEqual(['p1'])
        expect(s.hasCalledUno['p1']).toBe(false)
        expect(s.players[0]?.hand.length).toBe(3)
        expect(s.hasCalledUno['p0']).toBe(false)
    })

    it('swap: target at 3 cards with a stale call → landing on 1 forces flag false + RECEIVED (pre-call loophole fixed)', () => {
        // The target pre-called UNO while at 3 cards (impossible physically,
        // but a hostile client can): arriving at 1 via the swap must NOT be
        // covered by that stale call.
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5)]),
                player('p1', 'B', [card('c2', 'red', 'number', 3), card('c3', 'blue', 'number', 4), card('c4', 'green', 'number', 2)]),
            ],
            turnState: 'CHOOSING_PLAYER_TO_SWAP',
            swapInitiatorId: 'p0',
            hasCalledUno: { p0: true, p1: true },
        })
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p1', ev)).toBe(true)

        expect(s.players[1]?.hand.length).toBe(1)
        expect(findReceived(ev)).toEqual(['p1'])
        expect(s.hasCalledUno['p1']).toBe(false)
        expect(s.players[0]?.hand.length).toBe(3)
        expect(s.hasCalledUno['p0']).toBe(false)
    })

    it('swap: the INITIATOR can be the receiver — handed 1 card by a 1-card target', () => {
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5), card('c5', 'yellow', 'number', 7)]),
                player('p1', 'B', [card('c2', 'red', 'number', 3)]),
            ],
            turnState: 'CHOOSING_PLAYER_TO_SWAP',
            swapInitiatorId: 'p0',
            hasCalledUno: { p0: true, p1: true },
        })
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p1', ev)).toBe(true)

        // p0 arrived at 1 via the swap (was 2) — fresh obligation, stale call
        // does not cover it; p1 left the 1-card state (now 2) — flag cleared.
        expect(s.players[0]?.hand.length).toBe(1)
        expect(findReceived(ev)).toEqual(['p0'])
        expect(s.hasCalledUno['p0']).toBe(false)
        expect(s.players[1]?.hand.length).toBe(2)
        expect(s.hasCalledUno['p1']).toBe(false)
    })

    it('swap: both already at 1 and called → no re-obligation, flags preserved', () => {
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5)]),
                player('p1', 'B', [card('c2', 'blue', 'number', 3)]),
            ],
            turnState: 'CHOOSING_PLAYER_TO_SWAP',
            swapInitiatorId: 'p0',
            hasCalledUno: { p0: true, p1: true },
        })
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p1', ev)).toBe(true)

        expect(s.players[0]?.hand.length).toBe(1)
        expect(s.players[1]?.hand.length).toBe(1)
        expect(findReceived(ev)).toEqual([])
        expect(s.hasCalledUno['p0']).toBe(true)
        expect(s.hasCalledUno['p1']).toBe(true)
    })

    it('rotate: both at 2 with stale flags → no obligation, flags cleared (no dirty flag)', () => {
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5), card('c5', 'yellow', 'number', 7)]),
                player('p1', 'B', [card('c2', 'blue', 'number', 3), card('c6', 'green', 'number', 4)]),
            ],
            hasCalledUno: { p0: true, p1: true },
        })
        const ev: EngineEvent[] = []
        rotateActiveHands(s, ev)

        expect(s.players[0]?.hand.length).toBe(2)
        expect(s.players[1]?.hand.length).toBe(2)
        expect(findReceived(ev)).toEqual([])
        expect(s.hasCalledUno['p0']).toBe(false)
        expect(s.hasCalledUno['p1']).toBe(false)
    })

    it('official rule: a 1-card player who forgot is NOT re-obligated by a swap they receive from', () => {
        const s = makeState({
            players: [
                player('p0', 'A', [card('c1', 'red', 'number', 5)]),
                player('p1', 'B', [card('c2', 'blue', 'number', 3)]),
            ],
            turnState: 'CHOOSING_PLAYER_TO_SWAP',
            swapInitiatorId: 'p0',
            // p0 forgot (false), p1 called (true).
            hasCalledUno: { p0: false, p1: true },
        })
        const ev: EngineEvent[] = []
        expect(swapHands(s, 'p1', ev)).toBe(true)

        // Both stay at 1: no fresh obligation; p0's forgotten call stays with
        // the server-side window from their play (closed when the next player
        // starts their turn), p1's call stays covering.
        expect(findReceived(ev)).toEqual([])
        expect(s.hasCalledUno['p0']).toBe(false)
        expect(s.hasCalledUno['p1']).toBe(true)
    })
})

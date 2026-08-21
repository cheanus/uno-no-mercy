import { describe, expect, it } from 'vitest'
import * as engine from '../../shared/engine'
import type { Card, EngineState } from '../../shared/engine'
import type { GameEvent } from './protocol'
import type { GameRecord, SeatedPlayer } from './game'
import { applyIntent, autoResolveAbsentTurn, buildResultRows, forceEliminate, personalView, startGame, updateStats, viewEventFor } from './game'

function card(id: string, color: Card['color'], type: Card['type'], value?: number): Card {
    return { id, color, type, value }
}

function seat(id: string): SeatedPlayer {
    return { userId: id, name: `P-${id}` }
}

function makeGame(players: SeatedPlayer[]): GameRecord {
    return startGame(players).game
}

/**
 * Deterministic rig for the current player's turn: exact hand, pile top,
 * deck, and turn fields. Keeps the random deal from startGame out of the
 * assertions.
 */
function rig(
    game: GameRecord,
    hand: Card[],
    top: Card,
    currentColor: Card['color'],
    deck: Card[] = [],
    extras: Partial<EngineState> = {},
): void {
    const s = game.engine
    s.players[0]!.hand = hand
    s.deck = deck
    s.discardPile = [top]
    s.currentColor = currentColor
    s.currentPlayerIndex = 0
    s.direction = 1
    s.turnState = 'WAITING_FOR_ACTION'
    s.drawStack = 0
    s.skipStack = 0
    s.hasCalledUno = {}
    Object.assign(s, extras)
}

describe('MULTI_PLAY_CARD', () => {
    it('plays a valid number chain as one action', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        const r5 = card('h-r5', 'red', 'number', 5)
        const b5 = card('h-b5', 'blue', 'number', 5)
        rig(game, [r5, b5, card('fill', 'green', 'number', 9)], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'MULTI_PLAY_CARD', cardIds: ['h-r5', 'h-b5'], topCardId: 'h-b5' })

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'MULTI_CARD_PLAYED')).toBe(true)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['fill'])
        expect(engine.topCard(game.engine)!.id).toBe('h-b5')
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('rejects chains whose cards do not share a family', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('h-r5', 'red', 'number', 5)
        const b6 = card('h-b6', 'blue', 'number', 6)
        rig(game, [r5, b6], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'MULTI_PLAY_CARD', cardIds: ['h-r5', 'h-b6'], topCardId: 'h-b6' })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-r5', 'h-b6'])
    })

    it('rejects the intent outside WAITING_FOR_ACTION', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5), card('b5', 'blue', 'number', 5)], card('top5', 'red', 'number', 5), 'red', [], { turnState: 'ROULETTE_DRAWING' })

        const res = applyIntent(game, 'p-0', { kind: 'MULTI_PLAY_CARD', cardIds: ['r5', 'b5'], topCardId: 'b5' })

        expect(res.ok).toBe(false)
    })

    it('«龙»: a 4+ number chain with useDragon draws to 24 and keeps the turn', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const chain = [
            card('h-r5', 'red', 'number', 5),
            card('h-b5', 'blue', 'number', 5),
            card('h-g5', 'green', 'number', 5),
            card('h-y5', 'yellow', 'number', 5),
        ]
        const deck: Card[] = Array.from({ length: 40 }, (_, i) => card(`d-${i}`, 'blue', 'number', (i % 9) + 1))
        rig(game, [...chain, card('fill', 'green', 'number', 9)], card('top5', 'red', 'number', 5), 'red', deck)

        const res = applyIntent(game, 'p-0', {
            kind: 'MULTI_PLAY_CARD',
            cardIds: chain.map(c => c.id),
            topCardId: 'h-y5',
            useDragon: true,
        })

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'MULTI_CARD_PLAYED')).toBe(true)
        // PLAY_AGAIN is folded into snapshots server-side (translateEngineEvents
        // drops it); the retained turn shows up as the player still being current.
        expect(game.engine.players[0]!.hand.length).toBe(24)
        expect(game.engine.currentPlayerIndex).toBe(0)
        expect(game.engine.turnState).toBe('WAITING_FOR_ACTION')
    })
})

describe('PLAY_CARD discard-all dump', () => {
    it('takes only the chosen same-coloured subset', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const da = card('da', 'red', 'discardAll')
        const r3 = card('r3', 'red', 'number', 3)
        const r9 = card('r9', 'red', 'number', 9)
        rig(game, [da, r3, r9], card('top9', 'red', 'number', 9), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'da', discardAllDump: ['r3'] })

        expect(res.ok).toBe(true)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r9'])
        expect(engine.topCard(game.engine)!.id).toBe('da')
        // The CARD_PLAYED event names the riders so the table can reveal them.
        expect(res.events[0]).toMatchObject({
            t: 'CARD_PLAYED', card: { id: 'da' },
            dumpedCards: [{ id: 'r3' }],
        })
    })

    it('reveals the full same-coloured dump when no subset is named', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const da = card('da', 'red', 'discardAll')
        const r3 = card('r3', 'red', 'number', 3)
        const r9 = card('r9', 'red', 'number', 9)
        rig(game, [da, r3, r9], card('top9', 'red', 'number', 9), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'da' })

        expect(res.ok).toBe(true)
        expect(res.events[0]).toMatchObject({ t: 'CARD_PLAYED', dumpedCards: [{ id: 'r3' }, { id: 'r9' }] })
    })

    it('omits dumpedCards when the DA goes out alone', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('da', 'red', 'discardAll'), card('b3', 'blue', 'number', 3)],
            card('top9', 'red', 'number', 9), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'da', discardAllDump: [] })

        expect(res.ok).toBe(true)
        expect(res.events[0]).toMatchObject({ t: 'CARD_PLAYED' })
        expect((res.events[0] as { dumpedCards?: unknown[] }).dumpedCards).toBeUndefined()
    })

    it('rejects a dump that names cards outside the DA colour', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const da = card('da', 'red', 'discardAll')
        const blue3 = card('b3', 'blue', 'number', 3)
        rig(game, [da, blue3], card('top9', 'red', 'number', 9), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'da', discardAllDump: ['b3'] })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['da', 'b3'])
    })

    it('rejects a dump on a non-discardAll card', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'r5', discardAllDump: [] })

        expect(res.ok).toBe(false)
    })
})

describe('startGame (house-rule defaults)', () => {
    it('starts counter-clockwise (direction -1) — a direction-flipping opening card flips it', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        const top = engine.topCard(game.engine)
        // The opening discard is treated as the dealer's play: reverse/WRD4
        // openers legitimately flip direction before the first turn.
        if (top?.type === 'reverse' || top?.type === 'wildReverseDraw4') {
            expect(game.engine.direction).toBe(1)
        } else {
            expect(game.engine.direction).toBe(-1)
        }
    })

    it('names the dealer: seat 1, the first player\'s (seat 0) clockwise (left) seat', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        expect(game.engine.dealerIndex).toBe(1)
    })

    it('deals the full 168-card deck (two zeros per color)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const s = game.engine
        const inHands = s.players.reduce((sum, p) => sum + p.hand.length, 0)
        expect(s.deck.length + s.discardPile.length + inHands).toBe(168)
    })
})

describe('SET_ROULETTE_COLOR (public reveal)', () => {
    it('broadcasts the victim\'s draws face-up to every viewer (house rule)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top', 'red', 'number', 5), 'red',
            [card('d-b', 'blue', 'number', 3), card('d-y', 'yellow', 'number', 9)],
            { currentPlayerIndex: 1, turnState: 'CHOOSING_ROULETTE_COLOR' })

        const res = applyIntent(game, 'p-1', { kind: 'SET_ROULETTE_COLOR', color: 'blue' })

        expect(res.ok).toBe(true)
        const draws = res.events.filter((e): e is GameEvent & { card: Card } => e.t === 'ROULETTE_DRAW')
        expect(draws.map(d => d.card.id)).toEqual(['d-y', 'd-b'])
        // Public: even a non-owner viewer receives the card identities unchanged.
        for (const d of draws) {
            expect(viewEventFor(d, 'p-0')).toEqual(d)
        }
        // The victim's roulette draws count toward their draws_taken stat.
        updateStats(game, res.events)
        expect(game.stats?.['p-1']?.drawsTaken).toBe(2)
        expect(game.stats?.['p-0']?.drawsTaken ?? 0).toBe(0)
    })
})

describe('ACCEPT_SKIP_STACK', () => {
    it('accepts ONE skip token, reports it, and leaves the rest travelling', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top-sk', 'red', 'skip'), 'red',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'ACCEPT_SKIP_STACK' })

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'SKIP_STACK_ACCEPTED' && e.skippedBy === 1)).toBe(true)
        expect(game.engine.skipStack).toBe(1)
        expect(game.engine.turnState).toBe('STACKING_SKIP')
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('rejects when not facing a stack', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'ACCEPT_SKIP_STACK' })

        expect(res.ok).toBe(false)
    })
})

describe('PLAY_CARD during STACKING_SKIP', () => {
    it('allows a skip answer and keeps the stacking state', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        const skip = card('h-sk', 'red', 'skip')
        rig(game, [skip, card('r5', 'red', 'number', 5)], card('top-sk', 'red', 'skip'), 'red',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-sk' })

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'CARD_PLAYED')).toBe(true)
        expect(game.engine.turnState).toBe('STACKING_SKIP')
        // Single-card path overwrites the stack with 1 (it does not accumulate).
        expect(game.engine.skipStack).toBe(1)
    })

    it('rejects a non-skip while facing a skip stack', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [], { turnState: 'STACKING_SKIP', skipStack: 3 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'r5' })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5'])
    })

    it('2p: a reverse answers a REVERSE stack — same type, any color', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const rev = card('h-rev', 'blue', 'reverse')
        rig(game, [rev, card('b3', 'blue', 'number', 3)], card('top-rv', 'red', 'reverse'), 'red',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-rev' })

        expect(res.ok).toBe(true)
        expect(res.events.some(e => e.t === 'CARD_PLAYED')).toBe(true)
        // The reverse stacks one token (single-card path overwrites the stack).
        expect(game.engine.skipStack).toBe(1)
        expect(game.engine.turnState).toBe('STACKING_SKIP')
    })

    it('3p: a reverse is NOT a legal answer to a skip stack', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        const rev = card('h-rev', 'red', 'reverse')
        rig(game, [rev, card('b3', 'blue', 'number', 3)], card('top-sk', 'red', 'skip'), 'red',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-rev' })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-rev', 'b3'])
    })

    it('2p: a PLAY_CARD of a single reverse enters STACKING_SKIP (reverse == skip)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const rev = card('h-rev', 'red', 'reverse')
        rig(game, [rev, card('b3', 'blue', 'number', 3)], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-rev' })

        expect(res.ok).toBe(true)
        expect(game.engine.currentPlayerIndex).toBe(1)
        expect(game.engine.skipStack).toBe(1)
        expect(game.engine.turnState).toBe('STACKING_SKIP')
    })

    it('2p: matching still applies — a red reverse cannot answer a BLUE skip', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const rev = card('h-rev', 'red', 'reverse')
        // Blue skip on top: red reverse matches neither color nor type.
        rig(game, [rev], card('top-bsk', 'blue', 'skip'), 'blue',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-rev' })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-rev'])
    })

    it('2p: a same-color reverse no longer answers a SKIP stack — 村规: only skips follow a skip', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const rev = card('h-rev', 'blue', 'reverse')
        rig(game, [rev], card('top-bsk', 'blue', 'skip'), 'blue',
            [], { turnState: 'STACKING_SKIP', skipStack: 2 })

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'h-rev' })

        expect(res.ok).toBe(false)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-rev'])
    })
})

describe('DRAW (single-card house rule)', () => {
    it('draws one card and passes the turn when the draw is not playable', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-b3', 'blue', 'number', 3)])

        const res = applyIntent(game, 'p-0', { kind: 'DRAW' })

        expect(res.ok).toBe(true)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5', 'd-b3'])
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('parks a playable non-wild draw for the owner to play or pass', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-r6', 'red', 'number', 6)])

        const res = applyIntent(game, 'p-0', { kind: 'DRAW' })

        expect(res.ok).toBe(true)
        // The card stays in hand, NO auto-play: the owner decides.
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5', 'd-r6'])
        expect(game.pendingDrawnPlayableCardId).toBe('d-r6')
        expect(game.engine.currentPlayerIndex).toBe(0)
    })

    it('a drawn discardAll goes out single — no same-colored riders without a dump', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const da = card('d-da', 'red', 'discardAll')
        rig(game, [card('h-r3', 'red', 'number', 3), card('h-r9', 'red', 'number', 9)],
            card('top5', 'red', 'number', 5), 'red', [da])

        expect(applyIntent(game, 'p-0', { kind: 'DRAW' }).ok).toBe(true)
        expect(game.pendingDrawnPlayableCardId).toBe('d-da')

        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'd-da' })

        expect(res.ok).toBe(true)
        // House rule: a drawn card is played alone — the red hand cards stay.
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-r3', 'h-r9'])
        expect(engine.topCard(game.engine)!.id).toBe('d-da')
        expect(res.events[0]).toMatchObject({ t: 'CARD_PLAYED', card: da })
        expect((res.events[0] as GameEvent & { dumpedCards?: Card[] }).dumpedCards).toBeUndefined()
    })

    it('a drawn discardAll ignores a client-sent dump', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const da = card('d-da', 'red', 'discardAll')
        rig(game, [card('h-r3', 'red', 'number', 3)], card('top5', 'red', 'number', 5), 'red', [da])

        expect(applyIntent(game, 'p-0', { kind: 'DRAW' }).ok).toBe(true)
        const res = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'd-da', discardAllDump: ['h-r3'] })

        expect(res.ok).toBe(true)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-r3'])
    })

    it('PLAY_CARD of the parked drawn card works; of a hand card is rejected', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-r6', 'red', 'number', 6)])
        applyIntent(game, 'p-0', { kind: 'DRAW' })

        const wrong = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'r5' })
        expect(wrong.ok).toBe(false)

        const right = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'd-r6' })
        expect(right.ok).toBe(true)
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5'])
        expect(engine.topCard(game.engine)!.id).toBe('d-r6')
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('PASS_TURN declines the parked draw and moves on', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-r6', 'red', 'number', 6)])
        applyIntent(game, 'p-0', { kind: 'DRAW' })

        const res = applyIntent(game, 'p-0', { kind: 'PASS_TURN' })

        expect(res.ok).toBe(true)
        expect(game.pendingDrawnPlayableCardId).toBeNull()
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5', 'd-r6'])
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('rejects PASS_TURN when nothing is parked', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red')

        const res = applyIntent(game, 'p-0', { kind: 'PASS_TURN' })

        expect(res.ok).toBe(false)
    })

    it('rejects MULTI_PLAY_CARD while a drawn card is parked (never chained)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-r6', 'red', 'number', 6)])
        applyIntent(game, 'p-0', { kind: 'DRAW' })

        const res = applyIntent(game, 'p-0', { kind: 'MULTI_PLAY_CARD', cardIds: ['r5', 'd-r6'], topCardId: 'd-r6' })

        expect(res.ok).toBe(false)
    })

    it('a playable wild draw also parks for play-or-pass (wilds are never forced)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-w6', 'wild', 'draw6')])

        const res = applyIntent(game, 'p-0', { kind: 'DRAW' })

        expect(res.ok).toBe(true)
        // Same play-or-pass parking as a playable non-wild — no forced color state.
        expect(game.pendingDrawnPlayableCardId).toBe('d-w6')
        expect(game.engine.turnState).toBe('WAITING_FOR_ACTION')

        // Playing it needs the chosen color (like any wild) and works.
        const play = applyIntent(game, 'p-0', { kind: 'PLAY_CARD', cardId: 'd-w6', chosenColor: 'blue' })
        expect(play.ok).toBe(true)
        expect(game.pendingDrawnPlayableCardId).toBeNull()
        expect(engine.topCard(game.engine)!.id).toBe('d-w6')
        expect(game.engine.currentColor).toBe('blue')
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5'])
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('PASS_TURN also declines a drawn wild, keeping it in hand', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        const r5 = card('r5', 'red', 'number', 5)
        rig(game, [r5], card('top5', 'red', 'number', 5), 'red', [card('d-w6', 'wild', 'draw6')])
        applyIntent(game, 'p-0', { kind: 'DRAW' })

        const res = applyIntent(game, 'p-0', { kind: 'PASS_TURN' })

        expect(res.ok).toBe(true)
        expect(game.pendingDrawnPlayableCardId).toBeNull()
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['r5', 'd-w6'])
        expect(game.engine.currentPlayerIndex).toBe(1)
    })
})

describe('autoResolveAbsentTurn', () => {
    it('auto-accepts one skip token for an absent player', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red',
            [], { turnState: 'STACKING_SKIP', skipStack: 1 })

        const events = autoResolveAbsentTurn(game, 'p-0')

        expect(events.some(e => e.t === 'TURN_AUTO_RESOLVED')).toBe(true)
        expect(events.some(e => e.t === 'SKIP_STACK_ACCEPTED' && e.skippedBy === 1)).toBe(true)
        expect(game.engine.skipStack).toBe(0)
        expect(game.engine.turnState).toBe('WAITING_FOR_ACTION')
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it('passes a parked drawn playable card instead of auto-playing it', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red',
            [card('d-r6', 'red', 'number', 6)])
        applyIntent(game, 'p-0', { kind: 'DRAW' })

        const events = autoResolveAbsentTurn(game, 'p-0')

        expect(events.some(e => e.t === 'TURN_AUTO_RESOLVED')).toBe(true)
        expect(game.pendingDrawnPlayableCardId).toBeNull()
        expect(game.engine.currentPlayerIndex).toBe(1)
    })

    it("a 7's swap is mandatory: an absent player auto-swaps with the first eligible opponent", () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        const hand0 = [card('h-a', 'red', 'number', 5), card('h-b', 'blue', 'number', 6)]
        const hand1 = [card('h-c', 'green', 'skip')]
        rig(game, hand0, card('top7', 'red', 'number', 7), 'red', [], { swapInitiatorId: 'p-0' })
        game.engine.players[1]!.hand = hand1
        game.engine.turnState = 'CHOOSING_PLAYER_TO_SWAP'
        const p2Hand = game.engine.players[2]!.hand

        const events = autoResolveAbsentTurn(game, 'p-0')

        expect(events.some(e => e.t === 'TURN_AUTO_RESOLVED')).toBe(true)
        // Hands actually swapped: p-0 took p-1's hand, p-2's is untouched.
        expect(game.engine.players[0]!.hand.map(c => c.id).sort()).toEqual(['h-c'])
        expect(game.engine.players[1]!.hand.map(c => c.id).sort()).toEqual(['h-a', 'h-b'])
        // p-2's dealt hand is untouched (still the original array).
        expect(game.engine.players[2]!.hand).toBe(p2Hand)
        // Turn proceeds to the next player.
        expect(game.engine.turnState).toBe('WAITING_FOR_ACTION')
    })
})

describe('buildResultRows — anonymous players are never persisted', () => {
    function finishedGame(ids: string[]): GameRecord {
        const game = makeGame(ids.map(id => seat(id)))
        const s = game.engine
        s.gameState = 'GAME_OVER'
        s.winnerId = ids[0]!
        s.players.forEach(p => {
            p.hand = p.id === ids[0] ? [] : [card('x', 'blue', 'number', 3)]
        })
        return game
    }

    it('drops the rows of anonymous players, keeps everyone else', () => {
        const game = finishedGame(['p-0', 'p-1', 'p-2'])
        const rows = buildResultRows(game, 'do-ROOM-1', 90, new Set(['p-1']))

        expect(rows.map(r => r.user_id)).toEqual(['p-0', 'p-2'])
        expect(rows[0]!.result).toBe('won')
        expect(rows[1]!.result).toBe('lost')
        expect(rows[0]!.opponent_count).toBe(2)
    })

    it('an all-anonymous game writes nothing at all', () => {
        const game = finishedGame(['p-0', 'p-1'])
        const rows = buildResultRows(game, 'do-ROOM-1', 90, new Set(['p-0', 'p-1']))

        expect(rows).toEqual([])
    })

    it('no anonymity set behaves exactly as before', () => {
        const game = finishedGame(['p-0', 'p-1', 'p-2'])
        const rows = buildResultRows(game, 'do-ROOM-1', 90)

        expect(rows.map(r => r.user_id)).toEqual(['p-0', 'p-1', 'p-2'])
    })
})

describe('elimination reasons (mercy vs kick)', () => {
    it('folds a mercy bust into the reasons map from the event stream', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        updateStats(game, [{ t: 'ELIMINATED', playerId: 'p-0' }])
        expect(game.eliminationReasons).toEqual({ 'p-0': 'mercy' })
    })

    it('marks a host kick as kicked and never downgrades it to mercy', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        forceEliminate(game, 'p-1', 'kicked')
        // The kick itself broadcasts an ELIMINATED event; folding it must not
        // overwrite the more specific cause.
        updateStats(game, [{ t: 'ELIMINATED', playerId: 'p-1' }])
        expect(game.eliminationReasons).toEqual({ 'p-1': 'kicked' })
    })

    it('surfaces each seat reason on the personalized snapshot', () => {
        const game = makeGame([seat('p-0'), seat('p-1'), seat('p-2')])
        forceEliminate(game, 'p-1', 'kicked')
        updateStats(game, [{ t: 'ELIMINATED', playerId: 'p-2' }])
        const view = personalView(game, 'playing', 'p-0', [
            { userId: 'p-0', name: 'P-p-0' },
            { userId: 'p-1', name: 'P-p-1' },
            { userId: 'p-2', name: 'P-p-2' },
        ], new Set(['p-0', 'p-1', 'p-2']), 'p-0')

        expect(view.players.find(p => p.userId === 'p-1')?.eliminatedReason).toBe('kicked')
        expect(view.players.find(p => p.userId === 'p-2')?.eliminatedReason).toBe('mercy')
        expect(view.players.find(p => p.userId === 'p-0')?.eliminatedReason).toBeUndefined()
    })
})

describe('HANDS_SWAPPED wire event', () => {
    it('names both seats when a 7 swaps hands and the hands cross', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('h-a', 'red', 'number', 5), card('h-b', 'blue', 'number', 6)], card('top7', 'red', 'number', 7), 'red', [], { swapInitiatorId: 'p-0' })
        game.engine.players[1]!.hand = [card('h-c', 'green', 'skip')]
        game.engine.turnState = 'CHOOSING_PLAYER_TO_SWAP'

        const res = applyIntent(game, 'p-0', { kind: 'SWAP_HANDS', targetUserId: 'p-1' })

        expect(res.ok).toBe(true)
        expect(res.events).toContainEqual({ t: 'HANDS_SWAPPED', by: 'p-0', target: 'p-1' })
        // Hands actually crossed — the swap is mutual and visible.
        expect(game.engine.players[0]!.hand.map(c => c.id)).toEqual(['h-c'])
        expect(game.engine.players[1]!.hand.map(c => c.id).sort()).toEqual(['h-a', 'h-b'])
    })
})
describe('STACK_EATEN signal (upstream)', () => {
    it('fires with the victim and the stack size when a penalty stack is drawn', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red')
        // Current player faces a pending +8 and chooses to draw it.
        game.engine.drawStack = 8
        const victim = game.engine.players[game.engine.currentPlayerIndex]!.id

        const res = applyIntent(game, victim, { kind: 'DRAW' })

        expect(res.ok).toBe(true)
        const eaten = res.events.find((e) => e.t === 'STACK_EATEN')
        expect(eaten).toEqual({ t: 'STACK_EATEN', playerId: victim, amount: 8 })
        // The stack is consumed.
        expect(game.engine.drawStack).toBe(0)
    })

    it('does not fire on an ordinary draw (no stack)', () => {
        const game = makeGame([seat('p-0'), seat('p-1')])
        rig(game, [card('r5', 'red', 'number', 5)], card('top5', 'red', 'number', 5), 'red',
            [card('d-b3', 'blue', 'number', 3)])
        const player = game.engine.players[game.engine.currentPlayerIndex]!.id
        const res = applyIntent(game, player, { kind: 'DRAW' })

        expect(res.ok).toBe(true)
        expect(res.events.some((e) => e.t === 'STACK_EATEN')).toBe(false)
    })
})

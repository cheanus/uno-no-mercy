/**
 * Regression tests for single-player engine soft-locks and rematch leaks.
 * Each test pins a specific bug fixed in the 2026-06 bug sweep so a future
 * refactor can't silently reintroduce it.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

vi.mock('../../lib/supabase', () => ({
    supabase: {
        auth: { getUser: async () => ({ data: { user: null } }) },
        from: () => {
            throw new Error('unexpected supabase call in single-player test')
        },
    },
}))

vi.mock('../../composables/useSoundEffects', () => ({
    soundEffects: new Proxy({}, { get: () => () => undefined }),
}))

const { track } = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../utils/analytics', () => ({ track, trackScreen: vi.fn() }))

import { useGameStore } from '../gameStore'
import { canPlayCard } from '../../utils/gameRules'
import type { Card, Player } from '../../types/card'

function makePlayer(id: string, name: string, hand: Card[] = []): Player {
    return { id, name, hand, isEliminated: false, isBot: false, score: 0 }
}

const red5: Card = { id: 'c-red-5', color: 'red', type: 'number', value: 5 }

beforeEach(() => {
    setActivePinia(createPinia())
    track.mockClear()
})

afterEach(() => {
    vi.useRealTimers()
})

describe('roulette draw with an exhausted deck', () => {
    it('ends the turn instead of spinning forever when nothing can be drawn', () => {
        vi.useFakeTimers()
        const store = useGameStore()
        store.players = [makePlayer('p-0', 'You'), makePlayer('p-1', 'Friend')]
        store.gameState = 'PLAYING'
        // Deck empty + single-card discard means reshuffleDeck refuses, so
        // every draw returns undefined — the pre-fix loop respawned itself
        // via setTimeout forever in ROULETTE_DRAWING.
        store.deck = []
        store.discardPile = [red5]
        store.currentPlayerIndex = 1
        store.turnState = 'ROULETTE_DRAWING'
        store.rouletteTargetColor = 'blue'
        store.actionInProgress = true

        store.executeRouletteDraw()

        expect(store.turnState).toBe('WAITING_FOR_ACTION')
        expect(store.currentPlayerIndex).toBe(0)
        expect(store.actionInProgress).toBe(false)
        // No respawned roulette tick waiting to fire.
        expect(vi.getTimerCount()).toBe(0)
    })
})

describe('roulette turn ownership after a bot victim draws', () => {
    // A stale watcher tick used to drive the spin a second time: the turnState
    // -> ROULETTE_DRAWING change scheduled another executeRouletteDraw while
    // setRouletteColor was already running the draw chain. Two concurrent
    // drivers meant two 'match' outcomes -> two finishRouletteTurns, and each
    // finish advances the turn — the victim's seat got skipped and the next
    // player (the bot again, in 2p) landed a free play right when it should
    // have been the human's turn.
    it('hands the turn back to the human and draws no cards past the match', async () => {
        vi.useFakeTimers()
        const store = useGameStore()

        const roulette: Card = { id: 'c-roul', color: 'wild', type: 'wildColorRoulette' }
        const human = makePlayer('p-0', 'You', [roulette, { ...red5, id: 'c-h1' }])
        // Bot holds two blues -> chooseWildColor names blue as the target.
        const bot = { ...makePlayer('p-1', 'Bot', [
            { id: 'b-1', color: 'blue', type: 'number', value: 5 },
            { id: 'b-2', color: 'blue', type: 'number', value: 6 },
        ]), isBot: true } satisfies Player
        store.players = [human, bot]
        store.gameState = 'PLAYING'
        store.turnState = 'WAITING_FOR_ACTION'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.drawStack = 0
        store.isDealing = false
        // deck.pop() order: red (miss) -> blue (match) -> extra blues a stale
        // second driver would keep drawing after the match.
        store.deck = [
            { id: 'd-1', color: 'blue', type: 'number', value: 1 },
            { id: 'd-2', color: 'blue', type: 'number', value: 2 },
            { id: 'd-3', color: 'red', type: 'number', value: 3 },
        ]

        // The play takes the human to 1 card; declare UNO up front so the
        // ~70% bot-catch window (real Math.random in openCatchWindow) can't
        // interleave penalty draws into the spin and strangle the match card —
        // which left rouletteTargetColor stuck set (pre-existing flake).
        store.hasCalledUno = { 'p-0': true }

        store.playerActionPlayCard(roulette)
        await nextTick() // watcher fires, schedules the bot's think
        // botThink (1100) -> color pick (600) -> spin draws (520 ea) -> match stall (1100)
        await vi.advanceTimersByTimeAsync(30000)
        await nextTick()

        // Turn belongs to the human, spin resolved, nothing pending.
        expect(store.currentPlayerIndex).toBe(0)
        expect(store.turnState).toBe('WAITING_FOR_ACTION')
        expect(store.rouletteTargetColor).toBeNull()
        expect(vi.getTimerCount()).toBe(0)
        // The victim drew exactly until the match (red miss + blue match) and
        // never got to play a card of its own — the two held blues survive.
        expect(store.players[1]!.hand.map(c => c.id).sort()).toEqual(['b-1', 'b-2', 'd-2', 'd-3'])
    })
})

describe('initializeGame', () => {
    it('clears in-flight flags leaked from the previous game', () => {
        const store = useGameStore()
        store.actionInProgress = true
        store.suppressDiscardSlam = true
        store.pendingDealCard = { playerId: 'p-0', card: red5 }
        store.pendingDrawnPlayCard = red5

        store.initializeGame(['You', 'Bot'])

        expect(store.actionInProgress).toBe(false)
        expect(store.suppressDiscardSlam).toBe(false)
        expect(store.pendingDealCard).toBeNull()
        expect(store.pendingDrawnPlayCard).toBeNull()
    })
})

describe('UNO button visibility', () => {
    function setupTable() {
        const store = useGameStore()
        store.players = [
            makePlayer('p-0', 'You', [red5, { ...red5, id: 'c-2' }]),
            { ...makePlayer('p-1', 'Bot', [red5]), isBot: true } satisfies Player,
        ]
        store.gameState = 'PLAYING'
        store.turnState = 'WAITING_FOR_ACTION'
        store.currentPlayerIndex = 0
        // Mutations must go through the store's reactive proxies, not the raw
        // objects, or the computed under test never re-evaluates.
        return { store, human: store.players[0]! }
    }

    it('shows at 2 cards on the human turn and hides again when the hand grows', () => {
        const { store, human } = setupTable()
        expect(store.showUnoButton).toBe(true)

        // Eating a penalty used to leave the latched button visible forever —
        // the bug where a UNO button showed at 3+ cards.
        human.hand.push({ ...red5, id: 'c-3' }, { ...red5, id: 'c-4' })
        expect(store.showUnoButton).toBe(false)
    })

    it('hides after calling UNO', () => {
        const { store } = setupTable()
        expect(store.showUnoButton).toBe(true)
        store.callUno('p-0')
        expect(store.showUnoButton).toBe(false)
    })

    it('shows while the human is exposed in a catch window, even off-turn', () => {
        const { store, human } = setupTable()
        human.hand = [red5]
        store.currentPlayerIndex = 1
        expect(store.showUnoButton).toBe(false)

        store.catchableId = 'p-0'
        expect(store.showUnoButton).toBe(true)

        store.catchableId = null
        expect(store.showUnoButton).toBe(false)
    })

    it('stays hidden when a bot is the one exposed', () => {
        const { store } = setupTable()
        store.currentPlayerIndex = 1
        store.catchableId = 'p-1'
        expect(store.showUnoButton).toBe(false)
    })
})

describe('single-player rule fixes', () => {
    it('detects a win when wildColorRoulette is played as the last card', () => {
        vi.useFakeTimers()
        const store = useGameStore()
        const roulette: Card = { id: 'c-roul', color: 'wild', type: 'wildColorRoulette' }
        const bot = makePlayer('p-1', 'Bot')
        bot.isBot = true
        store.players = [makePlayer('p-0', 'You', [roulette]), bot]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.turnState = 'WAITING_FOR_ACTION'

        store.playCard('p-0', roulette)

        // Pre-fix, the roulette early-return skipped the win check entirely and
        // the game limped on with a 0-card player.
        expect(store.winnerId).toBe('p-0')
        expect(store.gameState).toBe('GAME_OVER')
    })

    it('rotates hands only among active players, skipping eliminated seats', () => {
        vi.useFakeTimers()
        const store = useGameStore()
        const zero: Card = { id: 'c-zero', color: 'red', type: 'number', value: 0 }
        const cardA: Card = { id: 'c-a', color: 'blue', type: 'number', value: 1 }
        const cardB: Card = { id: 'c-b', color: 'green', type: 'number', value: 2 }
        const cardC: Card = { id: 'c-c', color: 'yellow', type: 'number', value: 3 }
        const elim = makePlayer('p-1', 'Elim', [])
        elim.isEliminated = true
        store.players = [
            makePlayer('p-0', 'You', [zero, cardA]),
            elim,
            makePlayer('p-2', 'Bot', [cardB, cardC]),
        ]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.turnState = 'WAITING_FOR_ACTION'

        store.playCard('p-0', zero)

        // The eliminated seat is never dealt into the rotation (pre-fix it would
        // receive an active hand and strand an active player on 0 cards).
        expect(store.players[1]!.hand).toEqual([])
        // The two active players swapped hands (p-0 held [cardA] after playing 0).
        expect(store.players[0]!.hand.map(c => c.id).sort()).toEqual(['c-b', 'c-c'])
        expect(store.players[2]!.hand.map(c => c.id)).toEqual(['c-a'])
    })

    it('dumps same-color hand cards and keeps the Discard All on top', () => {
        vi.useFakeTimers()
        const store = useGameStore()
        const discallRed: Card = { id: 'c-da', color: 'red', type: 'discardAll' }
        const redReverse: Card = { id: 'c-rr', color: 'red', type: 'reverse' }
        const blue3: Card = { id: 'c-b3', color: 'blue', type: 'number', value: 3 }
        store.players = [
            makePlayer('p-0', 'You', [discallRed, redReverse, blue3]),
            makePlayer('p-1', 'B1'),
            makePlayer('p-2', 'B2'),
        ]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.direction = 1
        store.turnState = 'WAITING_FOR_ACTION'

        store.playCard('p-0', discallRed)

        // v2: no top-card pick — the discardAll itself stays on top, so the
        // red reverse is dumped but its effect never fires.
        expect(store.direction).toBe(1)
        expect(store.discardPile[store.discardPile.length - 1]).toEqual(discallRed)
        // Both red cards are gone; only the non-matching blue card remains.
        expect(store.players[0]!.hand.map(c => c.id)).toEqual(['c-b3'])
        // The reveal carries the DA + its riders exactly once (the DA must
        // not appear twice — it is still in the hand at capture time).
        expect(store.lastPlay?.chainKind).toBe('discard')
        expect(store.lastPlay?.chain?.map(c => c.id)).toEqual(['c-da', 'c-rr'])
    })
})

describe('2p wildReverseDraw4 self-target (stack-out window)', () => {
    it('releases the action guard so the human can answer their own stack with a draw10', () => {
        const store = useGameStore()
        const wrd4: Card = { id: 'c-wrd4', color: 'wild', type: 'wildReverseDraw4' }
        const draw10: Card = { id: 'c-d10', color: 'wild', type: 'draw10' }
        const bot = makePlayer('p-1', 'Bot')
        bot.isBot = true
        store.players = [makePlayer('p-0', 'You', [wrd4, draw10, red5]), bot]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.direction = -1
        // The bot led a +4 — the stack sits on the human.
        store.discardPile = [{ id: 'c-b4', color: 'blue', type: 'draw4' }]
        store.currentColor = 'blue'
        store.drawStack = 4
        store.turnState = 'WAITING_FOR_ACTION'

        // The human answers the stack with the WRD4 and names a color.
        store.playerActionPlayCard(wrd4, 'green')

        // 2p WRD4 self-target: the turn stays on the human with a bigger stack…
        expect(store.currentPlayerIndex).toBe(0)
        expect(store.turnState).toBe('WAITING_FOR_ACTION')
        expect(store.drawStack).toBe(8)
        // …and the action guard must release so they can stack out. Pre-fix it
        // stayed latched (the engine emitted no TURN_ADVANCED/PLAY_AGAIN), so
        // GameView blocked every follow-up play — the +10 in the bug report.
        expect(store.actionInProgress).toBe(false)
        expect(canPlayCard(draw10, store.topCard!, store.currentColor, store.drawStack)).toBe(true)
    })

    it('a second WRD4 on the human\'s own stack turns the +8 on the bot (accumulated parity)', () => {
        const store = useGameStore()
        const wrd4a: Card = { id: 'c-w4a', color: 'wild', type: 'wildReverseDraw4' }
        const wrd4b: Card = { id: 'c-w4b', color: 'wild', type: 'wildReverseDraw4' }
        const bot = makePlayer('p-1', 'Bot')
        bot.isBot = true
        store.players = [makePlayer('p-0', 'You', [wrd4a, wrd4b, red5]), bot]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.direction = -1
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.turnState = 'WAITING_FOR_ACTION'

        // First WRD4: self-target — the human faces their own +4.
        store.playerActionPlayCard(wrd4a, 'green')
        expect(store.currentPlayerIndex).toBe(0)
        expect(store.drawStack).toBe(4)

        // Second WRD4: even chain — the +8 must land on the bot, not the human.
        store.playerActionPlayCard(wrd4b, 'green')
        expect(store.currentPlayerIndex).toBe(1)
        expect(store.drawStack).toBe(8)
        expect(store.turnState).toBe('WAITING_FOR_ACTION')
    })
})

describe('dealInitialCards generation guard', () => {
    it('stops an abandoned deal loop from mutating the next game', async () => {
        const store = useGameStore()
        store.initializeGame(['You', 'Friend'])

        let dealt = 0
        await store.dealInitialCards(async () => {
            dealt++
            // Rematch fired while the first card's animation was awaiting —
            // the old loop must bail without touching the new game's state.
            if (dealt === 1) store.initializeGame(['You', 'Friend'])
        })

        expect(dealt).toBe(1)
        expect(store.pendingDealCard).toBeNull()
        expect(store.players.every(p => p.hand.length === 0)).toBe(true)
        // The old loop's tail must not flip the new game out of DEALING.
        expect(store.turnState).toBe('DEALING')
        expect(store.isDealing).toBe(true)
    })
})

describe('daily challenge seeding', () => {
    function deckIds(seed?: string): string[] {
        setActivePinia(createPinia())
        const store = useGameStore()
        store.initializeGame(['You', 'Terminator'], undefined, seed ? { dailySeed: seed } : undefined)
        return store.deck.map(c => c.id)
    }

    it('deals the identical deck for the same daily seed', () => {
        expect(deckIds('2026-07-24')).toEqual(deckIds('2026-07-24'))
    })

    it('deals a different deck on a different day', () => {
        expect(deckIds('2026-07-24')).not.toEqual(deckIds('2026-07-25'))
    })

    it('unseeded games stay random', () => {
        expect(deckIds()).not.toEqual(deckIds())
    })
})

describe('kill card capture', () => {
    const draw2: Card = { id: 'c-d2', color: 'red', type: 'draw2' }
    const draw4: Card = { id: 'c-d4', color: 'wild', type: 'draw4' }

    function twoSeats(hand: Card[]) {
        const store = useGameStore()
        const bot = makePlayer('p-1', 'Vera')
        bot.isBot = true
        store.players = [makePlayer('p-0', 'shekh', hand), bot]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.turnState = 'WAITING_FOR_ACTION'
        store.deck = Array.from({ length: 30 }, (_, i) => ({
            id: `deck-${i}`, color: 'blue', type: 'number', value: (i % 9) + 1,
        })) as Card[]
        return store
    }

    it('records who dealt the stack and who ate it', () => {
        vi.useFakeTimers()
        const store = twoSeats([draw2, red5])

        store.playCard('p-0', draw2)
        store.drawCardsForCurrentPlayer()

        expect(store.biggestKill).toEqual({ dealer: 'shekh', victim: 'Vera', amount: 2 })
    })

    it('credits the last stacker in a chain, not the one who opened it', () => {
        vi.useFakeTimers()
        const store = twoSeats([draw2, red5])
        store.players[1]!.hand = [draw4, red5]

        store.playCard('p-0', draw2)
        store.playCard('p-1', draw4, 'red')
        store.drawCardsForCurrentPlayer()

        expect(store.biggestKill?.dealer).toBe('Vera')
        expect(store.biggestKill?.amount).toBe(6)
    })

    it('keeps the biggest stack of the game, not the most recent', () => {
        vi.useFakeTimers()
        const store = twoSeats([draw2, red5])
        store.players[1]!.hand = [draw4, red5]

        store.playCard('p-0', draw2)
        store.playCard('p-1', draw4, 'red')
        store.drawCardsForCurrentPlayer()
        const big = store.biggestKill?.amount

        store.currentPlayerIndex = 0
        store.turnState = 'WAITING_FOR_ACTION'
        store.players[0]!.hand = [{ ...draw2, id: 'c-d2b' }]
        store.playCard('p-0', { ...draw2, id: 'c-d2b' })
        store.drawCardsForCurrentPlayer()

        expect(store.biggestKill?.amount).toBe(big)
    })

    it('starts each game with no kill on record', () => {
        vi.useFakeTimers()
        const store = twoSeats([draw2, red5])
        store.playCard('p-0', draw2)
        store.drawCardsForCurrentPlayer()
        expect(store.biggestKill).not.toBeNull()

        store.initializeGame(['shekh', 'Vera'])
        expect(store.biggestKill).toBeNull()
    })
})

describe('daily turn log', () => {
    const draw2: Card = { id: 'c-d2', color: 'red', type: 'draw2' }

    function seat(hand: Card[]) {
        const store = useGameStore()
        const bot = makePlayer('p-1', 'Terminator')
        bot.isBot = true
        store.players = [makePlayer('p-0', 'You', hand), bot]
        store.gameState = 'PLAYING'
        store.currentPlayerIndex = 0
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.turnState = 'WAITING_FOR_ACTION'
        store.deck = Array.from({ length: 30 }, (_, i) => ({
            id: `deck-${i}`, color: 'blue', type: 'number', value: (i % 9) + 1,
        })) as Card[]
        return store
    }

    it('records a play for the human but not for the bot', () => {
        vi.useFakeTimers()
        const store = seat([red5, draw2])
        store.playCard('p-0', red5)
        store.players[1]!.hand = [{ id: 'b-1', color: 'red', type: 'number', value: 3 }]
        store.playCard('p-1', store.players[1]!.hand[0]!)
        expect(store.turnLog).toEqual(['p'])
    })

    it('distinguishes a plain draw from eating a stack', () => {
        vi.useFakeTimers()
        const store = seat([red5])
        store.drawCardsForCurrentPlayer()
        expect(store.turnLog).toEqual(['d'])

        store.currentPlayerIndex = 0
        store.turnState = 'WAITING_FOR_ACTION'
        store.drawStack = 6
        store.drawCardsForCurrentPlayer()
        expect(store.turnLog).toEqual(['d', 'x'])
    })

    it('starts empty on a new game', () => {
        vi.useFakeTimers()
        const store = seat([red5])
        store.drawCardsForCurrentPlayer()
        expect(store.turnLog.length).toBeGreaterThan(0)
        store.initializeGame(['You', 'Terminator'])
        expect(store.turnLog).toEqual([])
    })
})

describe('bot personalities', () => {
    it('gives each bot seat a profile', () => {
        const store = useGameStore()
        store.initializeGame(['You', 'A', 'B'], 'official', { botIds: ['vera', 'kobra'] })
        const ids = store.players.filter(p => p.isBot).map(p => store.botProfiles[p.id]?.id)
        expect(ids).toEqual(['vera', 'kobra'])
    })

    it('forces the daily opponent no matter what the caller asks for', () => {
        // Everyone in the world must face the same bot on the same deal, so
        // unlock state must not be able to reach into the daily.
        const store = useGameStore()
        store.initializeGame(['You', 'X'], 'official', { dailySeed: '2026-08-09', botIds: ['scrap'] })
        const bot = store.players.find(p => p.isBot)!
        expect(store.botProfiles[bot.id]?.id).toBe('terminator')
    })

    it('falls back to the first rung for an unknown bot id', () => {
        const store = useGameStore()
        store.initializeGame(['You', 'X'], 'official', { botIds: ['does-not-exist'] })
        const bot = store.players.find(p => p.isBot)!
        expect(store.botProfiles[bot.id]?.id).toBe('scrap')
    })

    it('clears profiles from the previous game on rematch', () => {
        const store = useGameStore()
        store.initializeGame(['You', 'A', 'B'], 'official', { botIds: ['vera', 'kobra'] })
        store.initializeGame(['You', 'A'], 'official', { botIds: ['rook'] })
        expect(Object.keys(store.botProfiles)).toHaveLength(1)
    })
})

/**
 * The daily and the ladder were entirely uninstrumented, so both retention
 * features shipped blind. These pin the events to the real finish path rather
 * than to a hand-built board, so a refactor that moves the watcher cannot
 * quietly stop reporting.
 *
 * The awaits matter: the finish block lives in a Vue watcher, which flushes on
 * the next tick, so asserting straight after playCard sees nothing at all.
 */
describe('daily and ladder analytics', () => {
    const red7: Card = { id: 'c-red-7', color: 'red', type: 'number', value: 7 }

    /** Put the human initializeGame actually created on turn, one card from winning. */
    async function winAsHuman(store: ReturnType<typeof useGameStore>) {
        const human = store.players.find(p => !p.isBot)!
        human.hand = [red7]
        store.discardPile = [red5]
        store.currentColor = 'red'
        store.currentPlayerIndex = store.players.indexOf(human)
        store.gameState = 'PLAYING'
        store.turnState = 'WAITING_FOR_ACTION'
        store.playCard(human.id, red7)
        await nextTick()
        return human
    }

    it('reports a finished daily with its outcome', async () => {
        vi.useFakeTimers()
        const store = useGameStore()
        store.initializeGame(['You', 'Terminator'], 'official', { dailySeed: '2026-08-10' })

        const human = await winAsHuman(store)

        expect(store.winnerId).toBe(human.id)
        expect(track).toHaveBeenCalledWith('daily_finished', expect.objectContaining({ result: 'won' }))
    })

    it('credits no ladder rung for the daily, which pins its own opponent', async () => {
        vi.useFakeTimers()
        const store = useGameStore()
        store.initializeGame(['You', 'Terminator'], 'official', { dailySeed: '2026-08-10' })

        await winAsHuman(store)

        expect(track).not.toHaveBeenCalledWith('bot_defeated', expect.anything())
    })

    it('credits the rung actually beaten in a practice game', async () => {
        vi.useFakeTimers()
        const store = useGameStore()
        store.initializeGame(['You', 'Scrap'], 'official', { botIds: ['scrap'] })

        await winAsHuman(store)

        expect(track).toHaveBeenCalledWith('bot_defeated', { bot_id: 'scrap', rung: 1 })
        expect(track).not.toHaveBeenCalledWith('daily_finished', expect.anything())
    })
})

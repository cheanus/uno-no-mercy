import type { Card, CardColor, Rng } from './types'
import { shuffleDeck } from './deck'

export type { StackingMode } from './types'
import type { StackingMode } from './types'

export const DEFAULT_STACKING_MODE: StackingMode = 'official'

/**
 * Marker identities per the house constitution (docs/UNO村宪法.md §1): every
 * card's marker is its own type, a number's marker is its face value, and a
 * Wild Reverse Draw 4 carries BOTH the reverse and the +4 markers.
 */
function markersOf(card: Card): readonly string[] {
    if (card.type === 'number') return [String(card.value)]
    if (card.type === 'wildReverseDraw4') return ['wildReverseDraw4', 'reverse', 'draw4']
    return [card.type]
}

/** Two cards are adjacent by symbol when marker sets intersect (§2). */
function sharesMarker(a: Card, b: Card): boolean {
    const ma = markersOf(a)
    return ma.some((m) => markersOf(b).includes(m))
}

/** Constitution adjacency: same color, a shared marker, or a black (wild) side (§2–3). */
function isAdjacent(a: Card, b: Card): boolean {
    if (a.color === 'wild' || b.color === 'wild') return true
    if (a.color === b.color) return true
    return sharesMarker(a, b)
}

/**
 * Checks if a card can be played on top of the current top card.
 *
 * Constitution model («UNO村宪法»): adjacency — same color, a shared marker,
 * or either side being a black (wild) card — is the necessary condition for
 * every placement; draw stacking adds the equal-or-higher value bar on top of
 * that. A Wild Reverse Draw 4 answers by either of its two markers (a colored
 * draw4 or a reverse can follow it whatever the live color is), and a colored
 * draw4 can never jump onto an unrelated colored draw2 (blue +4 on a yellow +2
 * is not adjacent). Wild draw cards are exempt from adjacency and held to the
 * draw-value bar only (never stack for free).
 */
export function canPlayCard(
    card: Card,
    topCard: Card,
    currentColor: CardColor,
    drawStack: number,
    _stackingMode: StackingMode = DEFAULT_STACKING_MODE
): boolean {
    // Stacking: equal-or-higher draw value AND adjacency (black exempt).
    if (drawStack > 0) {
        const drawVal = getDrawValue(card)
        if (drawVal <= 0) return false
        return drawVal >= getDrawValue(topCard) && isAdjacent(card, topCard)
    }

    // Standard matching — the constitution's necessary condition.

    // Wilds are always playable (black = universal color toward the pile).
    if (card.color === 'wild') return true

    // Color Match. A Skip/Reverse top follows normal matching — the same-type
    // counter restriction lives only in the STACKING_SKIP turn state (engine
    // playCard), so a blue number can follow a blue Skip once the token is gone.
    if (card.color === currentColor) return true

    // Value/Symbol Match: numbers by face value, actions by marker (WRD4's
    // dual markers count — a reverse or a colored draw4 answers a WRD4 top).
    return sharesMarker(card, topCard)
}

export function getDrawValue(card: Card): number {
    switch (card.type) {
        case 'draw2': return 2
        case 'draw4': return 4
        case 'wildReverseDraw4': return 4
        case 'draw6': return 6
        case 'draw10': return 10
        default: return 0
    }
}

// Chain category of a card: which house-rule multi-play family it belongs to.
// Returns null when the card is unchainable (plain wilds, roulette, 0 and 7).
type ChainCategory = 'number' | 'function' | 'draw'

function chainCategory(card: Card): ChainCategory | null {
    if (card.type === 'number') {
        if (card.value !== 0 && card.value !== 7) return 'number'
        return null
    }
    if (card.type === 'skip' || card.type === 'reverse' || card.type === 'skipEveryone') {
        return 'function'
    }
    if (getDrawValue(card) > 0) return 'draw'
    return null
}

/**
 * Whether a card belongs to the same chain family as the chain's first card.
 *
 * - number chain: same value (colors may differ)
 * - function chain: same type (colors may differ)
 * - draw chain: same draw value AND same wild/non-wild category; any colors
 *   within that category (red draw2 + blue draw2 is valid; draw4 + wildReverseDraw4
 *   is not — different wild-ness; draw2 + draw6 is not — different values).
 */
function matchesChainCard(card: Card, first: Card, category: ChainCategory): boolean {
    switch (category) {
        case 'number':
            return card.type === 'number' && card.value === first.value
        case 'function':
            return card.type === first.type
        case 'draw':
            return getDrawValue(card) === getDrawValue(first)
                && (card.color === 'wild') === (first.color === 'wild')
    }
}

/**
 * House rule: can these cards be played together as one chain?
 *
 * The first card must be playable on the current discard pile like any normal
 * play (`canPlayCard`, stack included). Every card in the chain must then share
 * the first card's family: same number value, same function type, or same draw
 * value + same wild/non-wild category. Chaining is never sequential — the
 * discard match checks only the first card against the pile.
 */
export function canChainCards(
    cards: Card[],
    topCard: Card,
    currentColor: CardColor,
    drawStack: number,
    stackingMode: StackingMode = DEFAULT_STACKING_MODE
): boolean {
    if (cards.length === 0) return false
    const first = cards[0]
    if (!first) return false
    if (!canPlayCard(first, topCard, currentColor, drawStack, stackingMode)) return false

    const category = chainCategory(first)
    if (category === null) return false
    return cards.every(c => matchesChainCard(c, first, category))
}

export function getNextPlayerIndex(
    current: number,
    direction: 1 | -1,
    playerCount: number
): number {
    let next = current + direction
    if (next >= playerCount) next = 0
    if (next < 0) next = playerCount - 1
    return next
}

/**
 * Calculate the next player index based on current position and direction
 */
export function calculateNextPlayerIndex(
    currentIndex: number,
    direction: 1 | -1,
    playerCount: number
): number {
    let nextIdx = currentIndex + direction
    if (nextIdx < 0) nextIdx = playerCount - 1
    if (nextIdx >= playerCount) nextIdx = 0
    return nextIdx
}

/**
 * Calculate score for a winning player based on opponents' remaining hands
 */
export function calculateScore(
    hands: Card[][],
    eliminatedFlags: boolean[]
): number {
    let totalPoints = 0

    hands.forEach((hand, idx) => {
        if (eliminatedFlags[idx]) {
            // Rule: CAUSE a player to be eliminated = 250 bonus points
            totalPoints += 250
        } else {
            hand.forEach(card => {
                if (card.color === 'wild') {
                    totalPoints += 50
                } else if (card.type !== 'number') {
                    totalPoints += 20
                } else {
                    totalPoints += card.value || 0
                }
            })
        }
    })

    return totalPoints
}

/**
 * Reshuffle discard pile into deck when deck is empty.
 * Mutates both arrays in place; returns false if not enough cards.
 */
export function reshuffleDeck(
    deck: Card[],
    discardPile: Card[],
    rng: Rng = Math.random
): boolean {
    if (discardPile.length <= 1) return false

    const top = discardPile.pop()!
    const rest = [...discardPile]

    // Clear and refill deck with shuffled cards
    deck.length = 0
    deck.push(...shuffleDeck(rest, rng))

    // Reset discard pile to just the top card
    discardPile.length = 0
    discardPile.push(top)

    return true
}

/**
 * Check if mercy rule is triggered (25+ cards in hand)
 */
export function checkMercyRule(handLength: number): boolean {
    return handLength >= 25
}

/**
 * Pick the most common color from a hand (used for wild card color selection)
 */
export function getWildCardColor(hand: Card[], rng: Rng = Math.random): CardColor {
    const counts = hand.reduce((acc, card) => {
        if (card.color !== 'wild') {
            acc[card.color] = (acc[card.color] || 0) + 1
        }
        return acc
    }, {} as Record<string, number>)

    const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1])
    const bestColor = sorted[0]?.[0] as CardColor | undefined

    // Fallback to random color if no colored cards in hand
    if (!bestColor) {
        const colors: CardColor[] = ['red', 'blue', 'green', 'yellow']
        return colors[Math.floor(rng() * colors.length)]!
    }

    return bestColor
}

/**
 * Count a hand's cards per pickable color (wilds excluded).
 * Used by the color picker to show what each choice keeps playable.
 */
export function countByColor(hand: Card[]): Record<'red' | 'blue' | 'green' | 'yellow', number> {
    const counts = { red: 0, blue: 0, green: 0, yellow: 0 }
    hand.forEach(card => {
        if (card.color !== 'wild') counts[card.color]++
    })
    return counts
}

/**
 * Rotate hands between players (for 0 card effect)
 */
export function rotateHands(hands: Card[][], direction: 1 | -1): Card[][] {
    const playerCount = hands.length
    if (playerCount < 2) return hands.map(h => [...h])

    const rotated: Card[][] = []
    for (let i = 0; i < playerCount; i++) {
        let sourceIdx = i - direction
        if (sourceIdx < 0) sourceIdx = playerCount - 1
        if (sourceIdx >= playerCount) sourceIdx = 0
        rotated.push([...(hands[sourceIdx] || [])])
    }

    return rotated
}

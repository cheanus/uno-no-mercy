export type CardColor = 'red' | 'blue' | 'green' | 'yellow' | 'wild'

export type CardType =
    | 'number'
    | 'skip'
    | 'reverse'
    | 'draw2'
    | 'skipEveryone'
    | 'discardAll'
    | 'wild'
    | 'draw4'
    | 'draw6'
    | 'draw10'
    | 'wildReverseDraw4'
    | 'wildColorRoulette'

export interface Card {
    id: string
    color: CardColor
    type: CardType
    value?: number // 0-9
    isPlayable?: boolean
}

export interface Player {
    id: string
    name: string
    hand: Card[]
    isEliminated: boolean
    isBot?: boolean
    score?: number
}

export type GameState = 'LOBBY' | 'PLAYING' | 'GAME_OVER'

export type TurnState =
    | 'WAITING_FOR_ACTION'
    | 'CHOOSING_COLOR'
    | 'CHOOSING_PLAYER_TO_SWAP'
    | 'STACKING_RESPONSE'
    | 'STACKING_SKIP'
    | 'ROULETTE_DRAWING'
    | 'CHOOSING_ROULETTE_COLOR'
    | 'CHOOSING_DEALER_WILD_COLOR'
    | 'DEALING'

export type StackingMode = 'official' | 'house' | 'casual'

export type Rng = () => number

/**
 * The complete rules-relevant state of a game. Engine functions mutate it in
 * place; hosts (Pinia store, Durable Object) own where it lives. Anything not
 * here — timers, sounds, animation flags, bot policy — is host concern.
 */
export interface EngineState {
    players: Player[]
    deck: Card[]
    discardPile: Card[]
    currentPlayerIndex: number
    /**
     * House rule: the dealer is a REAL player — the seat one step up from the
     * first player (seat 0) in the default counter-clockwise order, i.e. seat 1.
     * The opening discard is treated as the dealer's play, so its effect (and
     * any first-player actions like the 7-swap or a Skip Everyone turn) lands
     * on/comes from the dealer.
     */
    dealerIndex: number
    direction: 1 | -1
    drawStack: number
    /**
     * House rule: how many Wild Reverse Draw 4 cards sit in the current
     * unresolved draw chain (stack). Each WRD4 flips direction once; in a
     * 2-player game the player who played one faces their own stack only when
     * the chain holds an ODD count — an even chain returns the direction, so
     * the opponent faces the draw. Reset when the stack is eaten.
     */
    wrd4ChainCount: number
    currentColor: CardColor
    turnState: TurnState
    gameState: GameState
    winnerId: string | null
    rouletteTargetColor: CardColor | null
    /** Skips stacked against the current player while in STACKING_SKIP. */
    skipStack: number
    swapInitiatorId: string | null
    hasCalledUno: Record<string, boolean>
    stackingMode: StackingMode
}

/**
 * What happened during a transition, for the host to map onto sounds, stats,
 * announcements, and policy (e.g. whether a bot auto-calls UNO).
 */
export type EngineEvent =
    | { t: 'RESHUFFLE' }
    | { t: 'DRAW'; playerId: string; card: Card }
    | { t: 'ROULETTE_DRAW'; playerId: string; card: Card }
    | { t: 'ELIMINATED'; playerId: string }
    | { t: 'GAME_OVER'; winnerId: string }
    | { t: 'UNO_PENALTY'; playerId: string }
    | { t: 'AT_ONE_UNCALLED'; playerId: string }
    | { t: 'AT_ONE_UNCALLED_RECEIVED'; playerId: string }
    | { t: 'TURN_ADVANCED' }
    | { t: 'PLAY_AGAIN' }

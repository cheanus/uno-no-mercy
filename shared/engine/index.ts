export type {
    Card,
    CardColor,
    CardType,
    Player,
    GameState,
    TurnState,
    StackingMode,
    Rng,
    EngineState,
    EngineEvent,
} from './types'

export {
    generateFullDeck,
    shuffleDeck,
    verifyDeck,
    getDeckBreakdown,
} from './deck'

export {
    DEFAULT_STACKING_MODE,
    canPlayCard,
    canChainCards,
    getDrawValue,
    getNextPlayerIndex,
    calculateNextPlayerIndex,
    calculateScore,
    reshuffleDeck,
    checkMercyRule,
    getWildCardColor,
    countByColor,
    rotateHands,
} from './rules'

export {
    currentPlayer,
    topCard,
    drawCardFromDeck,
    drawCardToHand,
    checkMercyElimination,
    eliminatePlayer,
    endGame,
    applyScoresToWinner,
    advanceTurn,
    playCard,
    playCards,
    acceptSkipStack,
    applyCardEffect,
    rotateActiveHands,
    swapHands,
    setRouletteColor,
    rouletteDrawStep,
    finishRouletteTurn,
    penalizeUnoDraws,
    drawFirstDiscard,
    flipFirstDiscard,
    applyFirstDiscardEffect,
    resolveDealerWildColor,
} from './engine'

export type { PlayCardOpts, PlayResult, RouletteOutcome } from './engine'

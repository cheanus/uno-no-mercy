import type { Card, CardColor, TurnState } from './engine'

export interface PresencePlayer {
    userId: string
    name: string
    connected: boolean
    /** Equipped card-back skin id — cosmetic, client-reported. */
    skin?: string
}

// --- Intents: what a client may ask the authoritative room to do ---

export type IntentAction =
    | { kind: 'PLAY_CARD'; cardId: string; chosenColor?: CardColor; discardAllDump?: string[] }
    | { kind: 'MULTI_PLAY_CARD'; cardIds: string[]; topCardId: string; chosenColor?: CardColor; useDragon?: boolean }
    | { kind: 'DRAW' }
    | { kind: 'ACCEPT_SKIP_STACK' }
    | { kind: 'PASS_TURN' }
    | { kind: 'SET_ROULETTE_COLOR'; color: CardColor }
    | { kind: 'CHOOSE_DEALER_WILD_COLOR'; color: CardColor }
    | { kind: 'SWAP_HANDS'; targetUserId: string }
    | { kind: 'CALL_UNO' }
    | { kind: 'CATCH_UNO'; targetUserId: string }

export type ClientMsg =
    | { t: 'auth'; token: string; name: string; skin?: string }
    | { t: 'ping'; now: number }
    | { t: 'leave' }
    | { t: 'rename'; name: string }
    | { t: 'kick'; userId: string }
    | { t: 'start' }
    | { t: 'voice-join' }
    | { t: 'badge-up'; tier: number }
    // Quick chat is id-only (see shared/quickChat.ts) — no free text crosses
    // the socket, so there is nothing to moderate.
    | { t: 'chat'; phraseId: string }
    | { t: 'intent'; id: string; action: IntentAction }

// --- Game events: animation-grade facts, personalized per viewer ---

export type GameEvent =
    | { t: 'STARTED' }
    | { t: 'CARD_PLAYED'; by: string; card: Card; chosenColor?: CardColor; dumpedCards?: Card[] }
    | { t: 'MULTI_CARD_PLAYED'; by: string; cards: Card[]; topCardId: string; chosenColor?: CardColor }
    | { t: 'SKIP_STACK_ACCEPTED'; by: string; skippedBy: number }
    | { t: 'HANDS_SWAPPED'; by: string; target: string }
    | { t: 'YOU_DREW'; cards: Card[] }
    | { t: 'PLAYER_DREW'; playerId: string; count: number }
    | { t: 'ROULETTE_DRAW'; playerId: string; card: Card }
    | { t: 'STACK_EATEN'; playerId: string; amount: number }
    | { t: 'RESHUFFLED' }
    | { t: 'ELIMINATED'; playerId: string }
    | { t: 'UNO_PENALTY'; playerId: string }
    | { t: 'AT_ONE'; playerId: string }
    | { t: 'AT_ONE_RECEIVED'; playerId: string }
    | { t: 'UNO_CALLED'; playerId: string }
    | { t: 'UNO_WINDOW_OPEN'; playerId: string; graceMs?: number }
    | { t: 'UNO_WINDOW_CLOSED'; playerId: string }
    | { t: 'TURN_AUTO_RESOLVED'; playerId: string }
    | { t: 'ROULETTE_ENDED'; playerId: string; outcome: 'match' | 'eliminated' | 'exhausted'; matchCard?: Card }
    | { t: 'GAME_OVER'; winnerId: string }

// --- Personalized snapshot: everything a client may know ---

export interface SnapshotPlayer {
    userId: string
    name: string
    seat: number
    handCount: number
    isEliminated: boolean
    connected: boolean
    calledUno: boolean
    /** Why the seat left the round: mercy-rule bust (>=25 cards) or a host kick. Present only once eliminated. */
    eliminatedReason?: 'mercy' | 'kicked'
}

export interface PersonalView {
    status: 'lobby' | 'playing' | 'finished'
    /** Distinct per dealt game (rematches in one room get new ids); null in the lobby. */
    gameId: string | null
    hostUserId: string | null
    players: SnapshotPlayer[]
    you: { userId: string; seat: number; hand: Card[] } | null
    currentPlayerId: string | null
    turnState: TurnState
    direction: 1 | -1
    drawStack: number
    /** Skips stacked against the current player (0 outside STACKING_SKIP). */
    skipStack: number
    currentColor: CardColor
    discardTop: Card | null
    deckCount: number
    discardCount: number
    rouletteTargetColor: CardColor | null
    /** Only present for the player who drew a playable card (wild or not) they may play or pass. */
    pendingDrawnPlayableCard: Card | null
    winnerId: string | null
}

export type ServerMsg =
    | { t: 'hello'; roomCode: string; userId: string; hostUserId: string | null }
    // autoStartInMs: countdown remaining for a public lobby, sent as a
    // duration so client clock skew cannot bend it; absent = no countdown.
    // autoStartPaused: the room dipped below the minimum and the clock froze.
    | { t: 'presence'; players: PresencePlayer[]; autoStartInMs?: number; autoStartPaused?: boolean }
    | { t: 'pong'; now: number }
    | { t: 'snapshot'; seq: number; game: PersonalView }
    | { t: 'event'; seq: number; ev: GameEvent; intentId?: string }
    | { t: 'voice-token'; token: string; meetingId: string }
    | { t: 'badge-up'; userId: string; tier: number }
    | { t: 'chat'; userId: string; phraseId: string }
    | { t: 'error'; code: 'unauthorized' | 'bad-message' | 'room-not-found' | 'room-full' | 'not-host' | 'not-started' | 'already-started' | 'need-players' | 'not-in-lobby' | 'invalid-intent' | 'voice-unavailable'; intentId?: string }

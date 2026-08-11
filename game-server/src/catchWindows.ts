/**
 * UNO catch-window bookkeeping, pure and storage-free so it runs under vitest
 * (same pattern as roomGc.ts / seats.ts).
 *
 * One independent window per player: the classic "hit 1 card without calling"
 * window and the receiver-UNO window (7-swap / 0-rotate hands a player to 1
 * card) coexist without overwriting each other.
 *
 * Official-rule timeouts: every window closes when the NEXT player starts
 * their turn (handled by the caller via closeOthers / clearWindows); expiry
 * here is only a hard backstop so a stalled table can't hold a catch open
 * forever.
 */
export const CATCH_WINDOW_MS = 8 * 1000

/** Receiver-UNO grace: only the obligated player may call UNO during this;
 *  challenges are rejected until it elapses (no race against the informed
 *  initiator). */
export const UNO_RECEIVER_GRACE_MS = 3 * 1000

export interface CatchWindow {
    /** Challenges are rejected before this instant; the owner may still call. */
    catchableAt: number
    expiresAt: number
}

export type CatchWindows = Record<string, CatchWindow>

/** Open (or re-arm) a player's catch window. Returns the same map (mutated). */
export function armWindow(w: CatchWindows, playerId: string, now: number, graceMs = 0): CatchWindows {
    w[playerId] = { catchableAt: now + graceMs, expiresAt: now + graceMs + CATCH_WINDOW_MS }
    return w
}

/** True while a challenge against `playerId` is permitted right now. */
export function isCatchable(w: CatchWindows, playerId: string, now: number): boolean {
    const entry = w[playerId]
    return !!entry && now >= entry.catchableAt && now < entry.expiresAt
}

/** Ids whose windows have expired (expiresAt <= now). */
export function expired(w: CatchWindows, now: number): string[] {
    return Object.entries(w)
        .filter(([, win]) => win.expiresAt <= now)
        .map(([id]) => id)
}

/** Delete one window; returns the id if one was open, else null. */
export function removeWindow(w: CatchWindows, playerId: string): string | null {
    if (!w[playerId]) return null
    delete w[playerId]
    return playerId
}

/** Delete every window; returns the closed ids. */
export function clearWindows(w: CatchWindows): string[] {
    const ids = Object.keys(w)
    for (const id of ids) delete w[id]
    return ids
}

/** Delete every window except `keepId` (the acting player's own obligation
 *  survives their own turn action — the official timeout is the NEXT player
 *  starting their turn). Returns the closed ids. */
export function closeOthers(w: CatchWindows, keepId: string): string[] {
    const closed = Object.keys(w).filter(id => id !== keepId)
    for (const id of closed) delete w[id]
    return closed
}

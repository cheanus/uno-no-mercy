import { describe, it, expect } from 'vitest'
import {
    CATCH_WINDOW_MS,
    UNO_RECEIVER_GRACE_MS,
    armWindow,
    closeOthers,
    clearWindows,
    expired,
    isCatchable,
    removeWindow,
    type CatchWindows,
} from './catchWindows'

describe('UNO catch windows', () => {
    it('arms a plain window catchable immediately, expiring after CATCH_WINDOW_MS', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        expect(w['p0']).toEqual({ catchableAt: 1000, expiresAt: 1000 + CATCH_WINDOW_MS })
        expect(isCatchable(w, 'p0', 1000)).toBe(true)
        expect(isCatchable(w, 'p0', 1000 + CATCH_WINDOW_MS - 1)).toBe(true)
        expect(isCatchable(w, 'p0', 1000 + CATCH_WINDOW_MS)).toBe(false)
    })

    it('arms a receiver window with a grace period: not catchable before it elapses', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000, UNO_RECEIVER_GRACE_MS)
        expect(w['p0']).toEqual({
            catchableAt: 1000 + UNO_RECEIVER_GRACE_MS,
            expiresAt: 1000 + UNO_RECEIVER_GRACE_MS + CATCH_WINDOW_MS,
        })
        expect(isCatchable(w, 'p0', 1000)).toBe(false)
        expect(isCatchable(w, 'p0', 1000 + UNO_RECEIVER_GRACE_MS - 1)).toBe(false)
        expect(isCatchable(w, 'p0', 1000 + UNO_RECEIVER_GRACE_MS)).toBe(true)
        expect(isCatchable(w, 'p0', 1000 + UNO_RECEIVER_GRACE_MS + CATCH_WINDOW_MS)).toBe(false)
    })

    it('isCatchable is false for unknown players and after removal', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        expect(isCatchable(w, 'nobody', 1500)).toBe(false)
        removeWindow(w, 'p0')
        expect(isCatchable(w, 'p0', 1500)).toBe(false)
    })

    it('expired lists only windows past their expiresAt, independent of grace', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)                        // expires 1000+8s
        armWindow(w, 'p1', 1000 + CATCH_WINDOW_MS)      // expires 1000+16s
        expect(expired(w, 1000 + CATCH_WINDOW_MS - 1)).toEqual([])
        expect(expired(w, 1000 + CATCH_WINDOW_MS)).toEqual(['p0'])
        expect(expired(w, 1000 + CATCH_WINDOW_MS + 1)).toEqual(['p0'])
        expect(expired(w, 1000 + 2 * CATCH_WINDOW_MS)).toEqual(['p0', 'p1'])
    })

    it('removeWindow returns the id only when a window was open', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        expect(removeWindow(w, 'p0')).toBe('p0')
        expect(removeWindow(w, 'p0')).toBeNull()
        expect(removeWindow(w, 'nobody')).toBeNull()
    })

    it('clearWindows removes every window and returns all ids', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        armWindow(w, 'p1', 1000)
        expect(clearWindows(w)).toEqual(['p0', 'p1'])
        expect(Object.keys(w)).toEqual([])
        expect(clearWindows(w)).toEqual([])
    })

    it('closeOthers keeps the acting player\'s own window, closes everyone else\'s', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        armWindow(w, 'p1', 1000)
        armWindow(w, 'p2', 1000)
        // Player p1 starts their turn → official rule closes p0/p2, keeps p1.
        expect(closeOthers(w, 'p1')).toEqual(['p0', 'p2'])
        expect(isCatchable(w, 'p1', 1500)).toBe(true)
        expect(isCatchable(w, 'p0', 1500)).toBe(false)
        expect(closeOthers(w, 'p1')).toEqual([])
    })

    it('windows coexist per player — arming a second one never overwrites the first', () => {
        const w: CatchWindows = {}
        armWindow(w, 'p0', 1000)
        armWindow(w, 'p1', 2000, UNO_RECEIVER_GRACE_MS)
        expect(isCatchable(w, 'p0', 1500)).toBe(true)
        expect(isCatchable(w, 'p1', 1500)).toBe(false)
        expect(isCatchable(w, 'p1', 2000 + UNO_RECEIVER_GRACE_MS)).toBe(true)
    })
})

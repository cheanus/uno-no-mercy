/**
 * The WebMCP tool layer is the report's main battleground: it reads the same
 * optimistic, snapshot-driven store a human's clicks drive, so its tool list
 * and get_state output must never drift from the server's authority. These
 * tests pin the fixes:
 *   - move tools await the server snapshot (no more "drew but nothing changed")
 *   - get_state reports winner/elimination on a finished round
 *   - the tool list reflects the true state, not a stale currentGame
 *   - skip-gate chains are restricted to engine-legal same-type counters
 *   - a wildColorRoulette never demands a color from the player (victim picks)
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Card } from '../../types/card'
import type { PersonalView, ServerMsg } from '@protocol'

vi.mock('../../lib/supabase', () => ({
    supabase: {
        auth: {
            getSession: async () => ({ data: { session: { access_token: 'test-token' } } }),
            getUser: async () => ({ data: { user: { id: 'me', is_anonymous: false } } }),
        },
    },
}))

vi.mock('../../stores/authStore', () => ({
    useAuthStore: () => ({ user: { id: 'me' }, username: 'TESTER', signInAnonymously: async () => {} }),
}))

const { track } = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../utils/analytics', () => ({ track }))
// The lazy transport import must not pull the MCP SDK into a unit test.
vi.mock('../webmcpServer', () => ({ connectWebMcp: vi.fn() }))

class FakeWebSocket {
    static OPEN = 1
    static instances: FakeWebSocket[] = []
    readyState = 1
    sent: string[] = []
    onopen: (() => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((e?: { code?: number; reason?: string }) => void) | null = null
    url: string
    constructor(url: string) {
        this.url = url
        FakeWebSocket.instances.push(this)
    }
    send(data: string) { this.sent.push(data) }
    close() { this.readyState = 3; this.onclose?.() }
    open() { this.onopen?.() }
    receive(msg: ServerMsg) { this.onmessage?.({ data: JSON.stringify(msg) }) }
    lastSent<T = unknown>(): T { return JSON.parse(this.sent[this.sent.length - 1]!) }
}

vi.stubGlobal('WebSocket', FakeWebSocket)
const fakeStorage = {
    store: {} as Record<string, string>,
    getItem(k: string) { return this.store[k] ?? null },
    setItem(k: string, v: string) { this.store[k] = v },
    removeItem(k: string) { delete this.store[k] },
}
vi.stubGlobal('localStorage', fakeStorage)
vi.stubGlobal('window', {})

import { useMultiplayerStore } from '../../stores/multiplayerStore'
import { registerMcpTools } from '../registerTools'

// The get_state output shape these tests read — callTool returns unknown, so
// name the contract explicitly at the boundary.
interface McpState {
    winner_id: string | null
    elimination_reason: string | null
    eliminated: Array<{ id: string; name: string; reason: string | null }>
    your_hand: Card[]
    skip_stack: number
    you: { id: string | null; name: string | null }
    should_call_uno: boolean
    last_event: { t: string; n: number } | null
    opponents: Array<{ id: string; name: string; card_count: number | null; eliminated: boolean }>
    notice?: string
    required_action: {
        action: string
        options: {
            playable?: Array<{ id: string; needs_color: boolean }>
            chains?: Array<{ card_ids: string[] }>
        }
    }
}

interface UnoMcpBridge {
    listTools: () => Array<{ name: string }>
    callTool: (name: string, args?: Record<string, unknown>) => Promise<unknown>
}

const card = (id: string, color: Card['color'], type: Card['type'], value?: number): Card => ({ id, color, type, value })
const red5 = card('c-r5', 'red', 'number', 5)
const blue3 = card('c-b3', 'blue', 'number', 3)

function playingView(overrides: Partial<PersonalView> = {}): PersonalView {
    return {
        status: 'playing',
        gameId: 'do-AB12CD-1',
        hostUserId: 'me',
        players: [
            { userId: 'me', name: 'TESTER', seat: 0, handCount: 2, isEliminated: false, connected: true, calledUno: false },
            { userId: 'opp', name: 'RIVAL', seat: 1, handCount: 7, isEliminated: false, connected: true, calledUno: false },
        ],
        you: { userId: 'me', seat: 0, hand: [red5, blue3] },
        currentPlayerId: 'me',
        turnState: 'WAITING_FOR_ACTION',
        direction: 1,
        drawStack: 0,
        skipStack: 0,
        currentColor: 'red',
        discardTop: card('c-top', 'red', 'number', 9),
        deckCount: 100,
        discardCount: 12,
        rouletteTargetColor: null,
        pendingDrawnPlayableCard: null,
        winnerId: null,
        ...overrides,
    }
}

async function joinRoom(): Promise<FakeWebSocket> {
    const joining = mp.joinGame('AB12CD')
    for (let i = 0; i < 20 && FakeWebSocket.instances.length === 0; i++) await Promise.resolve()
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
    ws.open()
    ws.receive({ t: 'hello', roomCode: 'AB12CD', userId: 'me', hostUserId: 'me' })
    ws.receive({ t: 'presence', players: [{ userId: 'me', name: 'TESTER', connected: true }] })
    ws.receive({ t: 'snapshot', seq: 0, game: playingView({ status: 'lobby', you: null, currentPlayerId: null, players: [] }) })
    await joining
    return ws
}

let mp: ReturnType<typeof useMultiplayerStore>
let mcp: UnoMcpBridge

beforeEach(async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    FakeWebSocket.instances = []
    fakeStorage.store = {}
    track.mockClear()
    mp = useMultiplayerStore()
    registerMcpTools(pinia)
    mcp = (window as unknown as { __unoMcp: UnoMcpBridge }).__unoMcp
})

describe('tool registration follows the real state', () => {
    it('offers lobby tools before a room, move tools once playing', async () => {
        expect(mcp.listTools().map(t => t.name)).toEqual([
            'how_to_play', 'get_state',
            'start_single_player', 'create_multiplayer_game', 'join_multiplayer_game',
        ])

        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView() })

        const names = mcp.listTools().map(t => t.name)
        expect(names).toContain('play_card')
        expect(names).toContain('draw_card')
        expect(names).toContain('multi_play')
        expect(names).not.toContain('start_multiplayer_game')
        expect(names).not.toContain('create_multiplayer_game')
    })

    it('never degrades to lobby tools while connected, even before the snapshot lands', async () => {
        const joining = mp.joinGame('AB12CD')
        for (let i = 0; i < 20 && FakeWebSocket.instances.length === 0; i++) await Promise.resolve()
        const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
        ws.open()
        ws.receive({ t: 'hello', roomCode: 'AB12CD', userId: 'me', hostUserId: 'me' })

        // Connected but snapshot pending: still multi, never create/join.
        const names = mcp.listTools().map(t => t.name)
        expect(names).not.toContain('create_multiplayer_game')
        expect(names).not.toContain('join_multiplayer_game')

        ws.receive({ t: 'snapshot', seq: 0, game: playingView({ status: 'lobby', you: null, currentPlayerId: null, players: [] }) })
        await joining
    })
})

describe('get_state on a finished round', () => {
    it('reports the winner, the eliminated seats with reasons, and the agent fate', async () => {
        const ws = await joinRoom()
        const finished = playingView({
            status: 'finished',
            currentPlayerId: 'opp',
            winnerId: 'opp',
            you: { userId: 'me', seat: 0, hand: [] },
        })
        finished.players[0]!.isEliminated = true
        finished.players[0]!.eliminatedReason = 'mercy'
        finished.players[0]!.handCount = 0
        ws.receive({ t: 'snapshot', seq: 1, game: finished })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.winner_id).toBe('opp')
        expect(state.elimination_reason).toBe('mercy')
        expect(state.eliminated).toEqual([{ id: 'me', name: 'TESTER', reason: 'mercy' }])
        // The agent must never read a stale "play or draw" prompt here.
        expect(state.required_action.action).toBe('game_over')
    })

    it('marks a win by emptying the hand distinctly from an elimination', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({
            status: 'finished',
            currentPlayerId: 'opp',
            winnerId: 'me',
            you: { userId: 'me', seat: 0, hand: [] },
            players: [
                { userId: 'me', name: 'TESTER', seat: 0, handCount: 0, isEliminated: false, connected: true, calledUno: false },
                { userId: 'opp', name: 'RIVAL', seat: 1, handCount: 9, isEliminated: false, connected: true, calledUno: false },
            ],
        }) })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.winner_id).toBe('me')
        expect(state.elimination_reason).toBe('won')
        expect(state.eliminated).toEqual([])
    })
})

describe('move tools await the server snapshot', () => {
    it('draw_card returns the post-draw hand, not the optimistic pre-ack view', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView() })

        const drawn = card('c-drawn', 'blue', 'number', 4)
        const pending = mcp.callTool('draw_card')
        // The intent went out; the tool is still waiting on the server.
        expect(ws.lastSent()).toMatchObject({ t: 'intent', action: { kind: 'DRAW' } })

        const confirmed = playingView({ currentPlayerId: 'opp' })
        confirmed.you!.hand = [red5, blue3, drawn]
        confirmed.players[0]!.handCount = 3
        ws.receive({ t: 'snapshot', seq: 2, game: confirmed })

        const state = (await pending) as unknown as McpState
        expect(state.your_hand.map((c: Card) => c.id)).toContain('c-drawn')
    })

    it('a rejected draw surfaces as a thrown error instead of a silent no-op', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView() })

        const pending = mcp.callTool('draw_card')
        const intentId = ws.lastSent<{ id: string }>().id
        ws.receive({ t: 'error', code: 'invalid-intent', intentId })

        await expect(pending).rejects.toThrow(/rejected/i)

        // The guard released — the next move actually sends and settles.
        const sentBefore = ws.sent.length
        const playing = mcp.callTool('play_card', { card_id: 'c-r5' })
        expect(ws.sent.length).toBeGreaterThan(sentBefore)
        const confirmed = playingView({ currentPlayerId: 'opp', discardTop: red5 })
        confirmed.you!.hand = [blue3]
        ws.receive({ t: 'snapshot', seq: 2, game: confirmed })
        await playing
    })
})

describe('skip gate chains are engine-legal', () => {
    it('advertises only same-type counter chains while STACKING_SKIP', async () => {
        const ws = await joinRoom()
        const redSkip = card('c-rs', 'red', 'skip')
        const blueSkip = card('c-bs', 'blue', 'skip')
        const five = card('c-5a', 'red', 'number', 5)
        const five2 = card('c-5b', 'blue', 'number', 5)
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({
            turnState: 'STACKING_SKIP',
            skipStack: 2,
            discardTop: card('c-top', 'red', 'skip'),
            you: { userId: 'me', seat: 0, hand: [redSkip, blueSkip, five, five2] },
        }) })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.required_action.action).toBe('accept_skip_or_counter')
        const chains = state.required_action.options.chains ?? []
        // The same-value 5 chain must NOT be offered — the engine rejects it.
        expect(chains.some(c => c.card_ids.includes('c-5a'))).toBe(false)
        // A skip chain IS a legal counter and stays advertised.
        expect(chains.some(c => c.card_ids.includes('c-rs'))).toBe(true)
    })
})

describe('wildColorRoulette color ownership', () => {
    it('never demands a color from the player — the victim names it after the play', async () => {
        const ws = await joinRoom()
        const roulette = card('c-roul', 'wild', 'wildColorRoulette')
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({
            you: { userId: 'me', seat: 0, hand: [roulette, red5] },
        }) })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.required_action.options.playable?.find(p => p.id === 'c-roul')?.needs_color).toBe(false)

        // Playing it without a color passes local validation, sends, and
        // settles on the server's snapshot (victim now names the color).
        const playing = mcp.callTool('play_card', { card_id: 'c-roul' })
        expect(ws.lastSent()).toMatchObject({ t: 'intent', action: { kind: 'PLAY_CARD', cardId: 'c-roul' } })
        ws.receive({ t: 'snapshot', seq: 2, game: playingView({
            turnState: 'CHOOSING_ROULETTE_COLOR',
            currentPlayerId: 'opp',
            discardTop: roulette,
            you: { userId: 'me', seat: 0, hand: [red5] },
        }) })
        await playing
    })
})

describe('drawn discardAll goes out single', () => {
    it('strips discard_all_dump from a drawn play — the DA rides alone', async () => {
        const ws = await joinRoom()
        const da = card('c-da', 'red', 'discardAll')
        const rider = card('c-r3', 'red', 'number', 3)
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({
            you: { userId: 'me', seat: 0, hand: [red5, da, rider] },
            pendingDrawnPlayableCard: da,
        }) })

        const playing = mcp.callTool('play_card', { card_id: 'c-da', discard_all_dump: ['c-r3'] })
        // House rule: the drawn card is played alone — the rider never joins.
        expect(ws.lastSent()).toMatchObject({
            t: 'intent',
            action: { kind: 'PLAY_CARD', cardId: 'c-da', discardAllDump: [] },
        })
        ws.receive({ t: 'snapshot', seq: 2, game: playingView({
            currentPlayerId: 'opp',
            discardTop: da,
            you: { userId: 'me', seat: 0, hand: [red5, rider] },
        }) })
        await playing
    })
})

describe('state humanization', () => {
    it('exposes skip_stack, the agent identity, and opponent elimination', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({ skipStack: 3 }) })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.skip_stack).toBe(3)
        expect(state.you).toEqual({ id: 'me', name: 'TESTER' })
        expect(state.opponents[0]).toMatchObject({ id: 'opp', name: 'RIVAL', card_count: 7, eliminated: false })
    })

    it('marks an eliminated opponent so a 0-card hand reads as a knockout, not a win', async () => {
        const ws = await joinRoom()
        const v = playingView()
        v.players[1]!.isEliminated = true
        v.players[1]!.handCount = 0
        ws.receive({ t: 'snapshot', seq: 1, game: v })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.opponents[0]?.eliminated).toBe(true)
        expect(state.opponents[0]?.card_count).toBe(0)
    })

    it('wait_for_turn answers immediately in the lobby instead of burning the timeout', async () => {
        const state = (await mcp.callTool('wait_for_turn')) as unknown as McpState
        expect(state.notice).toContain('Not in a game yet')
        expect(state.required_action.action).toBe('start_or_join')
    })
})

describe('wait_for_turn round-2 regressions', () => {
    it('resolves when the turn lands on the agent — no 100% timeout', async () => {
        const ws = await joinRoom()
        // Opponent's turn: the wait begins.
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({ currentPlayerId: 'opp' }) })
        const pending = mcp.callTool('wait_for_turn')

        // The next snapshot hands the turn over — the wait must resolve.
        ws.receive({ t: 'snapshot', seq: 2, game: playingView() })
        const state = (await pending) as unknown as McpState & { timed_out?: boolean }
        expect(state.timed_out).toBeUndefined()
        expect(state.required_action.action).toBe('play_or_draw')
    })

    it('times out with a timed_out marker when nothing changes', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({ currentPlayerId: 'opp' }) })

        const state = (await mcp.callTool('wait_for_turn', { timeout_ms: 150 })) as unknown as McpState & { timed_out?: boolean }
        expect(state.timed_out).toBe(true)
    })

    it('hands back still_waiting at the ceiling so the transport never kills a long wait', async () => {
        vi.useFakeTimers()
        try {
            const ws = await joinRoom()
            ws.receive({ t: 'snapshot', seq: 1, game: playingView({ currentPlayerId: 'opp' }) })

            // A 30s wait outlives the 25s ceiling — the promise must resolve
            // with still_waiting (re-issue to keep waiting) instead of
            // hanging the caller's transport until TimeoutError.
            const pending = mcp.callTool('wait_for_turn', { timeout_ms: 30000 })
            await vi.advanceTimersByTimeAsync(25000)
            const state = (await pending) as unknown as McpState & { still_waiting?: boolean; timed_out?: boolean }
            expect(state.still_waiting).toBe(true)
            expect(state.timed_out).toBe(false)
        } finally {
            vi.useRealTimers()
        }
    })

    it('offers call_uno whenever should_call_uno is true, even off-turn', async () => {
        const ws = await joinRoom()
        // Two cards, opponent's turn: MERCY is still callable (exposed/catch
        // windows are off-turn), so the tool must be registered.
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({ currentPlayerId: 'opp' }) })

        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.should_call_uno).toBe(true)
        expect(mcp.listTools().map(t => t.name)).toContain('call_uno')
    })

    it('surfaces the last wire event so a swap is not mistaken for a draw', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView() })

        ws.receive({ t: 'event', seq: 2, ev: { t: 'HANDS_SWAPPED', by: 'opp', target: 'me' } })
        const state = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state.last_event).toEqual({ t: 'HANDS_SWAPPED', n: 1 })

        // A later event bumps the counter — the agent can detect new events.
        ws.receive({ t: 'event', seq: 3, ev: { t: 'CARD_PLAYED', by: 'opp', card: card('c-opp', 'red', 'skip') } })
        const state2 = (await mcp.callTool('get_state')) as unknown as McpState
        expect(state2.last_event).toEqual({ t: 'CARD_PLAYED', n: 2 })
    })

    it('accept_skip_stack sends, settles, and advances the state', async () => {
        const ws = await joinRoom()
        ws.receive({ t: 'snapshot', seq: 1, game: playingView({
            turnState: 'STACKING_SKIP',
            skipStack: 2,
            currentPlayerId: 'me',
            discardTop: card('c-top', 'red', 'skip'),
        }) })

        const pending = mcp.callTool('accept_skip_stack')
        expect(ws.lastSent()).toMatchObject({ t: 'intent', action: { kind: 'ACCEPT_SKIP_STACK' } })

        // Server accepts: token consumed, turn moves on.
        ws.receive({ t: 'snapshot', seq: 2, game: playingView({ currentPlayerId: 'opp', skipStack: 1 }) })
        const state = (await pending) as unknown as McpState
        expect(state.required_action.action).toBe('wait_for_turn')
        expect(state.skip_stack).toBe(1)
    })
})

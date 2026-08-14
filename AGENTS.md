# Repository Guidelines

## Project Overview

Real-time multiplayer "UNO No Mercy" web game: every brutal No Mercy card (Draw 6/10 stacking, Skip Everyone, Discard All, Color Roulette, 7-swap, 0-rotate, 25-card Mercy elimination) in a fast browser game. No login required (Supabase anonymous auth); 2–20 player rooms; VS-Bot single-player; AI agents can play a seat via built-in WebMCP tools.

This is a **personal 村规 (house-rule) fork**. Work happens on `main`; upstream is tracked as the `official/main` remote-tracking ref (refresh with `git fetch official`) — bring upstream in only via `git merge official/main`, never by hand-copying commits. Use pnpm; commit after each coherent change. Upstream conventions (npm/CI) stay untouched.

## Architecture & Data Flow

Three runtime layers:

1. **Frontend SPA** (`frontend/`, Vue 3 + Vite + Pinia). No vue-router: `frontend/src/App.vue` is a hand-rolled screen state machine over the URL shim `frontend/src/utils/routes.ts` (`parseRoute`/`routePath`/`navigate`; routes `/`, `/leaderboard`, `/p/<code>`; `?join=` invite links preserved on pushState).
2. **Authoritative multiplayer server** (`game-server/`, standalone Cloudflare Worker + Durable Objects). One `GameRoomDO` per room code holds the engine; `frontend/src/stores/multiplayerStore.ts` is a **thin mirror** — sends `ClientMsg` intents over WebSocket (`VITE_GAME_SERVER_URL`, `GET /room/<code>/ws`; HTTP `POST /rooms`, `GET /public-rooms`, `GET /health`), renders personalized `ServerMsg` snapshots. Comments mentioning Supabase "broadcast" describe the **retired** flow — ignore them.
3. **Supabase** — auth (anonymous + email), profiles, `game_results` (RLS owner-select-only), leaderboards via `SECURITY DEFINER` reader RPCs.

Single-player: `gameStore` runs the same `shared/engine` in-browser (`seededRng` for the daily challenge). Engine functions mutate `EngineState` in place and return `EngineEvent[]`; hosts (`gameStore`, `GameRoomDO`) map events to UI/animation/sounds or `event` frames.

Wire protocol: `shared/protocol.ts` is canonical (`ClientMsg`: auth/ping/leave/rename/kick/start/voice-join/intent; `ServerMsg`: hello/presence/pong/snapshot/event/voice-token/error; error codes: unauthorized, bad-message, room-not-found, room-full, not-host, not-started, already-started, need-players, not-in-lobby, invalid-intent, voice-unavailable). `game-server/src/protocol.ts` just re-exports it.

WebMCP layer (`frontend/src/mcp/`) wraps the live Pinia stores; lazy-loaded SDK; exposed as `document.modelContext`, mcp-b `TabServerTransport`, and `window.__unoMcp`.

## Key Directories

- `frontend/` — the SPA. `src/stores/` (Pinia), `src/components/` (`game/`, `ui/`), `src/composables/` (`useX`), `src/utils/` (rules, card generator, helpers), `src/mcp/`, `src/lib/supabase.ts`, `src/assets/` (generated card SVGs + webp).
- `shared/` — game engine (`engine/{types,rules,deck,engine,index}.ts`) + `protocol.ts` + `roomCode.ts` (canonical code alphabet — the old duplicated worker/client alphabets are gone) + `quickChat.ts` (id-only phrases, nothing to moderate). No package.json; consumed via TS path aliases `@engine`, `@protocol`, `@quickChat`.
- `game-server/` — Worker: `src/{index,game,auth,seats,roomGc,catchWindows,directory,voice,autoStart,chatLimit}.ts`. `catchWindows.ts` is the per-player UNO catch-window logic (pure, vitest-covered); `autoStart.ts` drives the public-lobby countdown; `directory.ts` powers the landing-page live-tables strip.
- `supabase/` — SQL files run manually in the Supabase SQL Editor (additive, ordered) + `migrations/`. `badges.sql` defines the `player_points` definer read (weights mirror `frontend/src/utils/badges.ts` — keep in sync); `kill-cards.sql` was deleted upstream and the table is dropped in prod.
- `functions/` — Cloudflare **Pages Functions at the repo root** (the Pages project root is the repo root, output `frontend/dist`): `p/[code].js` (OG-tag rewrite), `api/geo.js` (country echo). A `frontend/functions/` dir would be silently ignored.
- `supabase-proxy/` — optional Worker reverse-proxying Supabase traffic (incl. Realtime WS) for blocked regions.
- `promo-video/` — Remotion video project; unrelated to game code, leave alone.
- `cards/`, `cards-svgs/`, `cards-images/` — reference assets; `docs/` — design plans (read before touching those subsystems).

## Development Commands

All from `frontend/` (there is no root package.json):

```bash
cd frontend
pnpm install        # pnpm is the package manager here (pnpm-lock.yaml)
pnpm dev            # vite dev server → http://localhost:5173
pnpm build          # vue-tsc -b && vite build  ← the real gate (typecheck + prod build)
pnpm test           # vitest run (see Testing & QA)
pnpm preview        # serve the production build
```

`game-server/`: `pnpm dev` (`wrangler dev`), `pnpm deploy` (`wrangler deploy`), `pnpm typecheck` (`tsc --noEmit`). `supabase-proxy/`: `pnpm dev` / `pnpm deploy`.

Env: `frontend/.env` (copy `.env.example`): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_GAME_SERVER_URL` (points at the fork's own Worker — see Deploy). Optional `VITE_SUPABASE_PROXY_URL` switches the client to the proxy. `.env` is gitignored — never commit it.

**Project consistency trap:** the frontend signs users into `VITE_SUPABASE_URL`, and the game-server Worker introspects every auth token against ITS configured Supabase project (`game-server/wrangler.toml` `[vars]`, or `.dev.vars` locally). They MUST be the same project or every login is rejected. Never point `VITE_GAME_SERVER_URL` at the upstream worker (`uno-game-server.shekhaliul44.workers.dev`) — besides being someone else's infrastructure, it introspects against a different project than this fork's frontend.

- The Supabase Management API token (`sbp_…`, full project control) is kept **as a comment** in `frontend/.env` for manual ops (e.g. running SQL via `POST https://api.supabase.com/v1/projects/<ref>/database/query`). Keep it out of any `VITE_`-prefixed variable — those ship into the public frontend bundle. Never write the token value into version-controlled files (including this one). Revoke/replace at Dashboard → Account → Access Tokens.

Deploy (fork-specific — nothing is auto-deployed; the repo is hosted at `github.com/cheanus/uno-no-mercy` (`origin`; upstream = `official` remote) but deploys stay manual CLI):
- **Frontend → Pages:** `cd frontend && pnpm build`, then from the repo ROOT (so the root-level `functions/` gets bundled): `npx wrangler pages deploy frontend/dist --project-name uno-no-mercy --branch main`. The Pages project's production branch is `main` — keep the dashboard production-branch setting in sync with the local branch name, or deploying without `--branch` follows the current git branch and lands on a branch alias instead of the production URL. Custom domain: `uno.caveallegory.cn` (CNAME at Tencent DNS → `uno-no-mercy-ecd.pages.dev`; Pages provisions its own certificate, no interaction with the Let's Encrypt wildcard on the Tencent server).
- **Worker → Cloudflare:** `cd game-server && pnpm deploy` (needs `wrangler login` or `CLOUDFLARE_API_TOKEN`), then smoke-check `curl https://uno.workers.cheanus.cn/health`.
- **Every new frontend origin must be added to the worker's `corsOrigin` allowlist** (`game-server/src/index.ts`) and the worker redeployed — browsers reject worker calls with `Failed to fetch` otherwise. The Pages project subdomain carries a random `-ecd` suffix that matches no upstream pattern, and edge propagation means the new `Access-Control-Allow-Origin` header can lag the deploy by a minute.

## Code Conventions & Common Patterns

- TypeScript: strict, `erasableSyntaxOnly` (no TS `enum` — use string union types / const objects), `noUnusedLocals`/`noUnusedParameters`, `@/` → `src/` alias.
- Pinia: setup style `defineStore('x', () => {...})`. Stores are the DI layer — instantiate at the top of components/composables.
- Composables: `use<Domain>.ts`; singleton instances for sound/music, per-instance hooks otherwise.
- Engine (`shared/engine`): pure functions, mutate `EngineState` in place, return `EngineEvent[]`; no classes or framework code. Edit protocol messages in `shared/protocol.ts` only.
- UI: icons from `lucide-vue-next` — never emoji glyphs in UI chrome (country-flag emoji on leaderboards/profiles excepted). Color-zoned: hazard yellow = daily/streak, alert red = primary create, neon cyan = multiplayer, neutral = practice/meta.
- CSS: Tailwind v4 `@theme static` in `frontend/src/style.css` is the single token source. Spacing scale is `--spacing-0..4` then `6, 8, 12, 16, 24` — there is **no** `--spacing-5`/7/9. An undefined CSS var silently invalidates its declaration (e.g. `padding: var(--spacing-4) var(--spacing-5)` → zero padding). After using any unconfirmed token, verify computed style in the browser.
- Supabase errors: feature-detect every `SECURITY DEFINER` RPC (probe once, hide the surface on error) — copy `frontend/src/composables/useRanks.ts` / `useLeaderboard.ts` / `useProfile.ts`. Never widen `game_results` RLS; public reads go through definer functions.
- **匿名不落库 (house rule):** anonymous guests can play but their results are NEVER persisted. TWO write paths must both filter: server-side `persistResults` (multiplayer — the anonymous flag rides the roster from `verifySupabaseToken`'s `isAnonymous`, rows built by the pure, tested `buildResultRows`) and client-side `logGameResults` (single-player/daily — skips when `supabase.auth.getUser()` reports `user.is_anonymous`). Consequence: leaderboards / daily / achievements only ever contain claimed accounts; a guest's pre-CLAIM games vanish once they convert (`linkIdentity` keeps the same user id).
- Async: stores expose async actions; multiplayer intents are optimistic with rollback on server error; reconnect uses exponential backoff.
- Hard-won operational notes (CSS gotchas, Pages/Supabase pitfalls, data-quality gates) also live in `CLAUDE.md` — read it before touching CSS, Supabase SQL, or deploys.

## Important Files

- `frontend/src/App.vue` — screen state machine; boot order: `authStore.initialize()` → `restoreActiveGame()` (room persisted in localStorage under `uno_mp_room`) / `?join=` guest sign-in; heavy views code-split via `defineAsyncComponent`.
- `frontend/src/stores/multiplayerStore.ts` — WebSocket client; `GAME_SERVER` from `VITE_GAME_SERVER_URL`; `sendIntent` (optimistic + rollback), `handleServerMsg`.
- `frontend/src/lib/supabase.ts` — client creation (proxy URL fallback), throws if env missing; exports `GameRow`/`GamePlayerRow`/`UserProfile`.
- `shared/engine/index.ts` — engine public API barrel: `canPlayCard`, `playCard(s, playerId, cardId, opts?)`, `drawCardToHand`, `advanceTurn`, `checkMercyRule`, `rotateHands`, `swapHands`, `setRouletteColor`, `generateFullDeck`, `shuffleDeck`, score/turn helpers. The opening discard splits into `flipFirstDiscard` (face-up reveal + colour set) and `applyFirstDiscardEffect` (dealer-play resolution) so a host can stall between them; `drawFirstDiscard` is the combined one-shot the game-server uses.
- `shared/protocol.ts` — the wire contract (see Architecture).
- `game-server/src/index.ts` — Worker router + `GameRoomDO` (3-candidate room placement lottery, WebSocket auth via Supabase token introspection, single alarm multiplexing UNO-catch window / turn grace / room GC / public-lobby auto-start countdown).
- `game-server/src/roomGc.ts` — GC windows: public rooms 10 min, private invite-link rooms 60 min.
- `frontend/vite.config.ts` — vitest config, aliases (`@`, `@engine`, `@protocol`), and `test.include` that also pulls `../shared/engine/**/*.test.ts` and `../game-server/src/**/*.test.ts`.

## Runtime/Tooling Preferences

- **pnpm** everywhere (`frontend/pnpm-lock.yaml` + `frontend/pnpm-workspace.yaml`). Never `npm install`. Do not commit changes to the upstream `package-lock.json` files, and do not touch `.github/workflows/ci.yml` (CI uses `npm ci` — upstream's flow, works in GitHub).
- Node 18+ (CI runs Node 22). Vite 7, Vitest 4, `vue-tsc`, Tailwind CSS 4, GSAP (plugins CSSPlugin/Flip/MotionPathPlugin registered in `main.ts`; global reduced-motion guard).
- Git: work on `main` (the 村规 fork branch) and push to `origin` (`github.com/cheanus/uno-no-mercy`); upstream is the `official/main` remote-tracking ref — refresh with `git fetch official`. Commit after each coherent change with a descriptive message; `.env` stays untracked. When merging upstream: `git merge official/main` on `main`; `shared/engine/` stays delta-free (house rules are ours alone), but `shared/protocol.ts` and `game-server/src/{game,index}.ts` DO carry upstream deltas (STACK_EATEN, badge-up/chat/auto-start messages) — conflicts concentrate in `multiplayerStore.ts` / `index.ts` / `protocol.ts` plus frontend/branding surfaces. Resolve keeping the fork's pins: `startGame` stays single-arg (stacking mode `'official'` — never take upstream's mode param), the per-player `catchWindows` (receiver grace) coexists with upstream's auto-start clock in the same DO alarm, `persistResults` keeps the 村规 anonymous filter, the WebMCP layer (`frontend/src/mcp/`) is fork-only (upstream has none — never drop it), and the kill-card feature was removed upstream wholesale (do not reintroduce). Branding follows upstream's Open Mercy naming.
- Cloudflare: game-server deploy is manual (`wrangler login` persists to `~/.config/.wrangler/config/default.toml` on this machine); verify with `/health` afterward. `/health` fields: `resultsPersistence` = the `SUPABASE_SERVICE_KEY` wrangler secret (set via `wrangler secret put`, stdin-piped); `voice` = RealtimeKit secrets (unset → `voice:false`, JOIN VOICE answers `voice-unavailable` — harmless).

## Testing & QA

- Vitest, run from `frontend/` with `pnpm test`. `test.include` covers: `frontend/src/**/*.{test,spec}.*`, `../shared/engine/**/*.test.ts`, `../game-server/src/**/*.test.ts` — the game-server has no test runner of its own, so put pure logic in its own module (like `roomGc.ts`, `seats.ts`) and test it here.
- Naming: engine tests `shared/engine/__tests__/engine.test.ts`; store tests `frontend/src/stores/__tests__/*.test.ts`; util specs colocated `*.spec.ts`; WebMCP layer tests `frontend/src/mcp/__tests__/*.test.ts` (node env — stub `window`/`WebSocket`/`localStorage`, mock `lib/supabase` + `webmcpServer`, see `registerTools.test.ts`).
- Before pushing: `pnpm build` (the vue-tsc gate) + `pnpm test`.
- Data-quality gate: multiplayer walkover wins record near-zero cards; speed/efficiency records, achievements, AND badge points filter on `cards_played_total >= 5` — keep that filter consistent between `supabase/` SQL (`public_profile`, `weekly_spotlights`, `badges.sql`'s `player_points`) and `frontend/src/utils/achievements.ts` / `badges.ts` (both have agreement test suites for exactly this).

## Others

- 用中文和用户交流

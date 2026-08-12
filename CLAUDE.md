# CLAUDE.md

Guidance for working in this repo. Hard-won - read before changing CSS, raising PRs, or touching Supabase.

## UI conventions

- Icons come from `lucide-vue-next` (already a dependency) - never emoji glyphs in UI chrome. Country flag emoji on leaderboards/profiles are the one exception.
- Concerns are color-zoned with the deck palette: hazard yellow = daily/streak loop, alert red = primary create action, neon cyan = multiplayer, neutral = practice/meta.

## CSS tokens

- The spacing scale in `frontend/src/style.css` is `--spacing-0..4`, then jumps to `6, 8, 12, 16, 24`. **There is no `--spacing-5`** (or 7, 9-11, etc.).
- An undefined CSS var is silently invalid: `gap: var(--spacing-5)` collapses to 0, and in a shorthand (`padding: var(--spacing-4) var(--spacing-5)`) the whole declaration dies - zero padding.
- The source looking right proves nothing. After using any token you haven't confirmed exists, verify the computed style in a browser (`getComputedStyle` or devtools), not the stylesheet.

## PR workflow

- Feature work goes on a branch with a PR into `main`. Cloudflare Pages auto-deploys `main`.
- **Stacked-PR merge trap**: GitHub only retargets a stacked PR to `main` when its base branch is deleted after the base PR merges. Merging a stack quickly without deleting branches makes each PR merge into its original base branch - `main` gets only the bottom of the stack and the rest strands on feature branches, silently.
  - Prefer PRs based directly on `main`.
  - If you must stack: delete each branch as its PR merges, and verify `git log origin/main` actually contains the work afterward.
- Run `npm run build` (from `frontend/`) and `npx vitest run` before pushing. Build = `vue-tsc -b && vite build`, not just typecheck.

## Cloudflare Pages

- **Do not add `/* /index.html 200` to `_redirects`** - Pages flags it as an infinite loop and ignores it. Deep links (`/leaderboard`, `/p/<code>`) work via Pages' automatic SPA fallback, which applies because the build output has no `404.html`.
- **`_redirects` cannot host-match**: absolute-URL sources (`https://old-domain.com/*`) are rejected with "Only relative URLs are allowed" - and one invalid line reports in the build log while the whole file parses to 0 rules. Host-level redirects (domain bridge, www→apex) live in `functions/_middleware.js`. Check the deploy log's "Parsed N valid redirect rules" line whenever `_redirects` changes.
- **The Pages project's root directory is the REPO ROOT**, not `frontend/` (the project config has `pages_build_output_dir = "frontend/dist"`). Pages Functions therefore live at repo-root `functions/` - a `frontend/functions/` directory is silently ignored (no build error; the routes just serve the SPA shell instead). Verify with `npx wrangler pages download config uno-no-mercy` if in doubt, and delete the downloaded `wrangler.toml` afterward - committing it would switch the project to file-managed config.
- Functions deploy with the normal Pages build - no separate wrangler deploy.
- `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are available to Pages Functions as env bindings.
- Verify function behavior locally with `npx wrangler pages dev frontend/dist` from the repo root; env can be overridden per-run with `--binding KEY=VALUE`. Pass `--compatibility-date=<yesterday>` too: with no date wrangler defaults to *today*, and the bundled runtime only supports dates up to its own release, so the Worker fails to start with "requires compatibility date X, but the newest date supported by this server binary is X-1".
- A function that fails to deploy is indistinguishable from a working page at the HTTP level (200 + HTML via SPA fallback). When consuming a function from the client, check the response content-type, and after deploying a new function, curl its route on the deployment URL and confirm you get its actual output.

## Game server (Cloudflare Worker + Durable Objects)

- Multiplayer runs on the standalone `uno-game-server` Worker (`game-server/`), not the Pages frontend. One `GameRoomDO` per room holds the authoritative engine; the client (`frontend/src/stores/multiplayerStore.ts`) is a thin WebSocket mirror that sends intents and renders personalized snapshots. This supersedes the old Supabase-broadcast path - stale "broadcast" comments in the client describe the retired flow.
- **It is NOT auto-deployed.** Merging to `main` deploys only the Pages frontend; the Worker goes live only when someone runs `cd game-server && npx wrangler deploy`. Use `npx` (wrangler is a project dep, not global) and run it from `game-server/`. Needs `npx wrangler login` first (interactive browser OAuth, persists to `~/.wrangler`); a headless run needs `CLOUDFLARE_API_TOKEN`.
- After deploying, smoke-check: `curl https://uno-game-server.shekhaliul44.workers.dev/health` → `{"ok":true,...}`, and `/public-rooms`.
- The game server has no Cloudflare test runner. Put pure, testable logic in its own module (e.g. `game-server/src/roomGc.ts`) and cover it via the frontend vitest runner - its `include` in `frontend/vite.config.ts` reaches `../game-server/src/**/*.test.ts`. Test files are excluded from the Worker's `tsc` build (`game-server/tsconfig.json`).
- Room GC: an empty room is deleted after a per-visibility window (`game-server/src/roomGc.ts`) - public rooms 10 min (so quick-match never serves a dead room), private invite-link rooms 1 h (so a shared link survives a join-later gap). The DO also unregisters public rooms from the quick-match directory on GC, which is why the two windows differ.

## Supabase

- `game_results` RLS is owner-select-only. Any public read (leaderboards, profiles, opponent stats) goes through a `SECURITY DEFINER` function granted to `anon, authenticated` - never widen RLS.
- Schema changes ship as SQL files in `supabase/` for manual runs in the SQL Editor, additive only. Run order matters when files depend on each other's columns (e.g. `leaderboards-v2.sql` before `profile-pages.sql`).
- Changing a function's return columns requires `drop function` + recreate - `create or replace` can't do it. The drop triggers the SQL Editor's destructive-operation warning; that's expected.
- The frontend feature-detects every definer function (probe once, hide the surface on error), so merging frontend and running SQL can happen in either order without breaking prod.

### OAuth (Google)

- **The authorize hop must bypass the Supabase proxy.** `supabase-proxy` forwards with `redirect: 'follow'`, so a top-level navigation to its `/auth/v1/authorize` makes the worker chase Supabase's 302 to Google and return Google's sign-in HTML from the `workers.dev` origin, where the login can never complete. Mint the URL with `skipBrowserRedirect: true` and swap the origin back (`utils/oauthRedirect.ts`). Only that navigation skips the proxy; the PKCE token exchange still runs on the client's configured URL.
- Guest conversion uses `linkIdentity()`, not a fresh sign-in: attaching an identity to the anonymous user keeps the same user id, which is what keeps the profile row, share code and `game_results` attached. It needs **manual linking** enabled on the project, or it fails with `manual_linking_disabled`.
- `linkIdentity()` navigates away, so its failures never reject at the call site. A collision comes back as `error_code=identity_already_exists` in the return URL and is read once in `authStore.initialize()`. Clear those params surgically - `?join=<code>` carries multiplayer invites and `App.vue` reads it immediately after `initialize()`.
- The Google consent screen must be **published**, not left in Testing. Only `openid email profile` is requested, all non-sensitive, so publishing needs no verification review and carries no user cap; Testing status silently caps or warns instead.

## Tests

- `src/lib/supabase.ts` **throws at import time** when `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are unset, and the CI workflow passes no env. So any spec whose import graph reaches that module must `vi.mock('../../lib/supabase', ...)` — see `stores/__tests__/gameStore.test.ts`. This passes locally either way because `frontend/.env` exists, so it only ever shows up as a red CI on a green local run. Reproduce with `mv .env .env.hidden && npx vitest run` (restore it afterwards).
- MCP-layer specs (`src/mcp/__tests__/registerTools.test.ts`) run in the node environment: besides the supabase/auth/analytics mocks they must stub `window` (the bridge writes `window.__unoMcp`), `WebSocket` (a fake socket drives the multiplayer store), and `localStorage`, and mock the lazy `../webmcpServer` import so the MCP SDK never loads. Use `registerMcpTools(pinia)` with the pinia instance captured from `createPinia()`.
- `npm run build` does **not** catch this: `import.meta.env` compiles to `undefined` and the throw is runtime.

## Data quality

- Multiplayer walkover wins (every opponent left) record near-zero cards played and seconds-long durations. Speed/efficiency records and achievements gate on `cards_played_total >= 5` - keep that filter consistent between SQL (`public_profile`, `weekly_spotlights`) and `frontend/src/utils/achievements.ts`, which has an agreement test suite for exactly this.

## Fork bring-up notes (2026-08, live deployment)

Operational knowledge from taking this fork live (Pages + custom domain + worker + Supabase). The upstream sections above remain valid; these are the fork-specific traps.

### Supabase Management API (token = `sbp_…` in `frontend/.env` comment)

- Run SQL: `POST https://api.supabase.com/v1/projects/<ref>/database/query` with `{"query": "…"}` — DDL returns HTTP 201 + `[]`. Useful for schema checks AND ops (delete rows, auth config).
- Read the service-role key without the dashboard: `GET /v1/projects/<ref>/api-keys` returns `[{name: "anon",…}, {name: "service_role",…}]`. Pipe it straight into `wrangler secret put SUPABASE_SERVICE_KEY` via stdin — never echo it.
- **Auth config field names differ from the docs you'd guess:** redirect allow list is `uri_allow_list` (comma-separated STRING, not an array), manual linking is `security_manual_linking_enabled` — not `redirect_allow_list` / `manual_linking_enabled` (those PATCH silently no-op). `site_url` was still `http://localhost:3000` on a fresh project — must be set to the production URL for OAuth/email links.
- Anonymous users: `auth.users.is_anonymous = true` (also `app_metadata.provider = 'anon'`). The worker's `verifySupabaseToken` reads it from `/auth/v1/user` — keep it in sync if Supabase changes the response shape.

### wrangler / Cloudflare

- OAuth creds live at `~/.config/.wrangler/config/default.toml` (XDG path), NOT `~/.wrangler/`. `wrangler login` in a PTY prints a URL and waits for the localhost:8976 callback — the browser must be on the SAME machine.
- **The fork's game server is `uno-game-server.lin-pyw.workers.dev`, aliased by the custom domain `uno.workers.cheanus.cn` (CNAME at Tencent DNS).** The upstream worker URL (`uno-game-server.shekhaliul44.workers.dev`) in the "Game server" section above is someone else's infrastructure — smoke-check this fork with `curl https://uno.workers.cheanus.cn/health` and never point `VITE_GAME_SERVER_URL` at the upstream one.
- wrangler 4.84 has no `pages project update` subcommand — change the production branch via `PATCH /accounts/<id>/pages/projects/<name>` `{"production_branch": …}`.
- **`wrangler pages deploy` branch semantics:** the production URL serves whichever deployment matches the project's production branch name. Deploy with `--branch <production_branch>` explicitly; without it wrangler uses the current git branch and the deploy lands on `<branch>.<project>.pages.dev` instead.
- Run `wrangler pages deploy frontend/dist` from the REPO ROOT or the root-level `functions/` won't be bundled (a silent SPA-fallback trap — verify function routes by curling them after deploy, e.g. `/api/geo` must return JSON not HTML).
- `wrangler secret put NAME` accepts the value on stdin (`printf '%s' "$KEY" | wrangler secret put NAME`). Proxy-flavored network blips show up as `fetch failed` — retry.
- Pages custom domain on external DNS: just a CNAME at the DNS provider (`uno.caveallegory.cn → uno-no-mercy-ecd.pages.dev`); Pages provisions its own certificate (google CA here), no interaction with a Let's Encrypt wildcard on another server. Check CAA records first (none here).
- The Pages project subdomain is `uno-no-mercy-ecd.pages.dev` — the `-ecd` suffix means it matches NO upstream CORS pattern. Any new frontend origin (custom domain, branch alias) must be added to `corsOrigin()` in `game-server/src/index.ts` and the worker redeployed; the new `Access-Control-Allow-Origin` header can lag the deploy ~1 min at the edge. Symptom: browser `Failed to fetch` while `curl` works.

### Multiplayer E2E in a browser (window.__unoMcp)

- `window.__unoMcp.callTool(name, args)` reaches EVERY tool even when `listTools` filters by the current game state — use it to script rooms.
- **Two tabs on the same origin share the anonymous Supabase session** (localStorage) — the server then sees one unique user and `start` fails `need-players`. Use two different origins: `http://localhost:5173` vs `http://[::1]:5173` (this machine's vite binds IPv6 `::1`; `127.0.0.1` needs `--host`) for local dev, or the Pages root vs a branch alias (`mine.uno-no-mercy-ecd.pages.dev`) for prod. The branch alias is a legit different origin.
- Time-sensitive assertions (receiver-UNO 3s grace, 8s catch backstop) fail if orchestrated across turns with model latency — run both sides' scripts in ONE parallel batch with in-page polling, and measure from the triggering call.
- `listTools` reflects only the currently-legal subset; the full catalog (`play_card`, `swap_hands`, …) still works via `callTool` (handlers self-guard).

### Upstream residue to watch after a merge

- The Open Mercy rebrand hardcodes `open-mercy.com` in `frontend/index.html` (canonical/og/twitter/JSON-LD), the SEO pages (`frontend/public/rules/*`, `privacy/`), share components, `frontend/src/utils/dailyChallenge.ts`, `frontend/scripts/killOgTemplate.html`, and the `/p/` `/k/` Pages Functions. After any upstream merge, re-grep `open-mercy.com` and swap to the fork's domain (`uno.caveallegory.cn`) — share links otherwise unfurl to someone else's site.
- `functions/_middleware.js` is upstream's domain-bridge: it 301s exactly the hosts in `REDIRECT_HOSTS` (upstream's old domains) to `open-mercy.com`. It never fires for this fork's hosts (exact-match only), so leave it alone.
- `supabase/migrations/*` target the RETIRED Supabase-broadcast flow (`games`/`game_players` tables, `commit_move` RPC) — do NOT run them; the authoritative game server replaced that flow.

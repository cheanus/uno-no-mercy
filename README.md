# Open Mercy

A real-time multiplayer card game with a brutal stacking ruleset. Play online with friends or battle a ruthless AI - all from your browser.

**Play now:** [uno.caveallegory.cn](https://uno.caveallegory.cn)

## Why this exists

The ruleset popularized by Mattel's UNO Show 'Em No Mercy® never got a proper digital version. Open Mercy brings every chaotic rule - Draw 6, Draw 10, Skip Everyone, Discard All, Color Roulette, hand swaps on 7, hand rotations on 0 - into a fast, playable web game. No downloads, no app stores.

> Open Mercy is an independent project. It is not affiliated with, endorsed by, or associated with Mattel or the UNO® brand. Card game rules are not copyrightable; the name, art, and trade dress here are our own.

## What it does

- **No login required** - click "Play Now" and you're in a game in seconds. Guest players get full access via anonymous auth.
- **Real-time multiplayer** - create a room, share a code, play with 2-20 players. Works for guests and registered users alike.
- **VS Bot** - single-player mode against an AI opponent
- **Playable by AI agents** - the game exposes [WebMCP](#playing-as-an-ai-agent-webmcp) tools, so an AI agent can discover and play a seat just by visiting the page
- **Full ruleset** - every card type implemented faithfully, including the brutal ones
- **7-card swap is mandatory** - play a 7 and you swap your entire hand with a player of your choice
- **Mobile responsive** - playable on phones (320px+), tablets, and desktops
- **Password reset** - forgot password flow with email recovery
- **Supabase backend** - anonymous/email auth, profiles, and leaderboards
- **Authoritative multiplayer server** - a Cloudflare Worker + one Durable Object per room runs the engine and streams personalized snapshots over WebSocket (multiplayer does NOT use Supabase Realtime)
- **Cloudflare proxy** - optional Cloudflare Worker to bypass regional Supabase blocks

### Cards included

| Card | Effect |
|------|--------|
| Skip Everyone | Skip all other players |
| Draw 6 / Draw 10 | Force massive draws (stackable) |
| Reverse Draw 4 | Reverse direction AND +4 |
| Color Roulette | Victim draws until they hit the chosen color |
| Discard All | Play every card of the matching color at once |
| 7 - Swap | Swap your entire hand with any player (mandatory) |
| 0 - Rotate | All hands rotate in play direction |

## Tech stack

| Layer | Tech |
|-------|------|
| Frontend | Vue 3 + TypeScript + Vite |
| Styling | CSS (custom industrial/cyberpunk theme) |
| State | Pinia |
| Animations | GSAP |
| Cards | Programmatic SVG generation (no image assets needed) |
| Auth + DB | Supabase (anonymous auth, profiles, leaderboards) |
| Multiplayer server | Cloudflare Worker + Durable Objects (WebSocket) |
| Proxy (optional) | Cloudflare Workers |

## Project structure

```
.
├── frontend/                # Vue 3 SPA
│   ├── src/
│   │   ├── components/      # Vue components (game/, auth, lobby, landing)
│   │   ├── composables/     # Shared logic (screen size, sounds, animations)
│   │   ├── stores/          # Pinia stores (game, multiplayer, auth)
│   │   ├── utils/           # Game rules, card generator, helpers
│   │   └── types/           # TypeScript types
│   └── index.html
├── supabase-proxy/          # Cloudflare Worker (optional)
├── cards/                   # Reference card images
├── cards-svgs/              # Reference card SVGs
└── cards-images/            # Reference card renders
```

## Getting started

### Prerequisites

- Node.js 18+
- A [Supabase](https://supabase.com) project (free tier works)

### 1. Clone and install

```bash
git clone https://github.com/alii13/open-mercy.git
cd open-mercy/frontend
pnpm install          # pnpm is the package manager for this fork (pnpm-lock.yaml)
```

### 2. Set up Supabase

1. Create a project at [supabase.com](https://supabase.com)
2. Copy your project URL and anon key from **Settings > API**
3. Enable **anonymous sign-ins** under **Authentication > Settings** (required for guest play)
4. Set the **Site URL** under **Authentication > URL Configuration** to your deploy URL (e.g. `https://open-mercy.com`)
5. Create your env file:

```bash
cp .env.example .env
```

4. Fill in your credentials:

```env
VITE_SUPABASE_URL=https://your-project-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key-here
```

### 3. Run locally

```bash
pnpm dev
```

Open [http://localhost:5173](http://localhost:5173). That's it.

### 4. Build for production

```bash
pnpm build
pnpm preview   # test the production build locally
```

### Deploy

Nothing deploys automatically — the repo is on GitHub (`origin`) but no
CI or deploy automation is wired up, so both artifacts ship by hand from this
machine. There are two pieces, and a
rules/engine change touches **BOTH**: multiplayer runs on the Worker, while
single-player runs the same engine inside the frontend bundle.

**Prerequisites**

- pnpm — the fork's package manager (never `npm install` here).
- Cloudflare auth: `npx wrangler login` (browser OAuth), or export
  `CLOUDFLARE_API_TOKEN` for headless runs. OAuth credentials live in
  `~/.config/.wrangler/config/default.toml` and auto-refresh; in a headless
  shell `wrangler whoami` can hang on the refresh flow — an API token avoids
  that entirely.
- `frontend/.env` configured with `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`
  and `VITE_GAME_SERVER_URL` (see *Set up Supabase* above; `.env` is gitignored).

**1. Frontend → Cloudflare Pages**

```bash
cd frontend
pnpm install        # first time only
pnpm build          # the gate: vue-tsc typecheck + vite build
cd ..               # MUST deploy from the repo root so the root-level functions/ bundle ships
npx wrangler pages deploy frontend/dist --project-name uno-no-mercy --branch main
```

- The Pages production branch is **`main`**. Dropping `--branch` deploys to a
  branch alias and never reaches the production URL (`uno.caveallegory.cn`).
  Keep the dashboard production-branch setting in sync with the local branch
  name.
- Custom domain: `uno.caveallegory.cn` CNAMEs to `uno-no-mercy-ecd.pages.dev`
  at Tencent DNS; Pages provisions its own certificate, nothing to do there.
- Verify: `curl -I https://uno.caveallegory.cn` (edge propagation can lag the
  deploy by a minute).

**2. Game server Worker → Cloudflare**

```bash
cd game-server
pnpm deploy         # wrangler deploy (needs wrangler login / CLOUDFLARE_API_TOKEN)
curl https://uno.workers.cheanus.cn/health
```

`/health` fields: `resultsPersistence` reflects the `SUPABASE_SERVICE_KEY`
secret — set it from `game-server/` with
`echo -n '<service key>' | npx wrangler secret put SUPABASE_SERVICE_KEY`.
`voice` reflects the RealtimeKit secrets; unset means `voice:false` and JOIN
VOICE answers `voice-unavailable`, which is harmless.

**Consistency traps (both have bitten before)**

- The frontend signs users into `VITE_SUPABASE_URL`, and the Worker introspects
  every auth token against ITS OWN Supabase project (`game-server/wrangler.toml`
  `[vars]`, or `.dev.vars` locally). They MUST be the same project or every
  login is rejected. Never point `VITE_GAME_SERVER_URL` at the upstream worker.
- Every new frontend origin must be added to the `corsOrigin` allowlist in
  `game-server/src/index.ts` and the Worker redeployed — browsers reject the
  calls with `Failed to fetch` otherwise. The Pages subdomain carries a random
  `-ecd` suffix, so a fresh origin never matches an upstream pattern, and the
  new `Access-Control-Allow-Origin` header can lag the deploy by a minute.
- After a rules/engine change: deploy BOTH. The Worker holds the authoritative
  multiplayer state; the frontend bundle holds the single-player engine and the
  help pages.

### Supabase proxy (optional)

If Supabase is blocked in your region, the `supabase-proxy/` directory contains a Cloudflare Worker that proxies all traffic through Cloudflare's network.

```bash
cd supabase-proxy
npm install
# Update wrangler.toml with your Supabase project ref
npx wrangler dev       # local dev
npx wrangler deploy    # deploy to Cloudflare
```

Then add to your frontend `.env`:
```env
VITE_SUPABASE_PROXY_URL=https://uno-supabase-proxy.your-subdomain.workers.dev
```

## Playing as an AI agent (WebMCP)

The game exposes itself as [WebMCP](https://github.com/webmachinelearning/webmcp) tools, so an AI agent can discover and play it just by visiting the page - the same way a human would, with the same information and no special access.

### How it works

On load, the app registers a set of tools on the browser's `document.modelContext` (the W3C Web Model Context API, provided by the mcp-b polyfill). A WebMCP-capable agent - an agentic browser or extension - reads these tools automatically. The tools are thin wrappers over the game's existing Pinia stores, so the agent drives exactly the same code your clicks do. There is no separate game engine to keep in sync, and no rules are reimplemented.

The agent plays in a loop:

1. `wait_for_turn` - block until it's the agent's turn or a decision is needed
2. `get_state` - read the table and the legal moves
3. call a move tool (e.g. `play_card`) chosen from `legal_moves`
4. repeat until the game is finished

`wait_for_turn` never hangs the transport: a long wait resolves with `still_waiting: true` (plus the current state) about every 25s so the caller can re-issue it; `timed_out: true` only appears once the full `timeout_ms` elapses. Treat `still_waiting` as "keep waiting", not a decision point.

### What the agent sees

`get_state` returns only what a human player sees - its own hand and the public table. Opponent hands and the draw-pile order are never exposed.

```jsonc
{
  "mode": "single",
  "status": "PLAYING",
  "whose_turn": "you",
  "your_hand": [
    { "id": "card-12", "color": "green", "type": "number", "value": 7 },
    { "id": "card-40", "color": "wild",  "type": "draw4" }
  ],
  "top_card":      { "color": "green", "type": "skip" },
  "current_color": "green",
  "direction": 1,
  "draw_stack": 0,
  "skip_stack": 0,
  "you":           { "id": "p-0", "name": "You" },
  "opponents": [ { "id": "p-1", "name": "Terminator", "card_count": 5, "eliminated": false } ],
  "last_event":    { "t": "HANDS_SWAPPED", "n": 3 },
  "required_action": {
    "action": "play_or_draw",
    "options": {
      "playable": [ { "id": "card-12", "type": "number", "value": 7, "needs_color": false } ],
      "can_draw": true
    }
  },
  "should_call_uno": false
}
```

Because `legal_moves` is precomputed from the real rules, an agent cannot make an illegal move and needs no prior knowledge of the game to play correctly. `required_action` names the decision due now, and a `how_to_play` tool provides the rules and basic tactics for stronger play.

When a round is finished, `get_state` also reports `winner_id`, the `eliminated` seats with their reason (`mercy` = busted at 25 cards, `kicked`), and the agent's own `elimination_reason` (`won` / `mercy` / `kicked`).

Tool arguments are snake_case — `play_card` takes `card_id` (plus `color` for wilds, `discard_all_dump` for a discardAll), `multi_play` takes `card_ids`/`top_card_id`/`use_dragon`, `swap_hands` takes `target_player_id`, and the color pickers take `color`. A `wildColorRoulette` never needs a color from the player — its victim names the target color after the play.

### Tools

| Group | Tools |
|-------|-------|
| Info  | `how_to_play`, `get_state`, `wait_for_turn` |
| Start | `start_single_player`, `create_multiplayer_game`, `join_multiplayer_game`, `start_multiplayer_game` |
| Moves | `play_card`, `multi_play`, `draw_card`, `accept_skip_stack`, `call_uno` (the last-card call, shown as MERCY! in the UI), `swap_hands`, `set_roulette_color`, `choose_dealer_wild_color`, `pass_drawn_card` |
| Exit  | `leave_game` |

### Surfaces

The same tools are exposed three ways:

- **`document.modelContext`** - the native W3C API a standards-capable agent reads on visit (primary).
- **mcp-b `TabServerTransport`** - an in-page MCP server over `postMessage`, for mcp-b clients and browser extensions.
- **`window.__unoMcp`** (name predates the rebrand) - a dependency-free `{ listTools, callTool }` bridge for headless drivers and debugging.

The WebMCP layer lives in `frontend/src/mcp/`, and the MCP SDK is lazily loaded so it does not add to the bundle a normal player downloads.

## Screenshots

### Lobby
Create a game, join with a room code, or play against the AI.

![Lobby](docs/screenshots/lobby.png)

### Waiting room
Share the room code and wait for players to join.

![Waiting room](docs/screenshots/waiting-room.png)

## Contributing

Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

Some areas that could use help:

- **Spectator mode** - watch games in progress
- **Game history / replays** - review past games
- **More AI strategies** - smarter bot opponents
- **Sound design** - better audio effects
- **Accessibility** - screen reader support, keyboard navigation
- **Localization** - translate to other languages

## License

[MIT](LICENSE)

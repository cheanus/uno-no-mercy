-- Initial business schema for the Supabase project. Run once (idempotent —
-- `create table if not exists` / `create index if not exists`), then run
-- rls.sql. The column sets are derived from the actual writers:
--   profiles     authStore (id/username), leaderboards-v2/cosmetics (add-on cols)
--   game_results gameStore.logGameResults + game-server persistResults (same 19 cols)
--   feedback     FeedbackModal payload
-- Public reads flow through the SECURITY DEFINER RPCs in the other supabase/*
-- files, so no table here needs `to anon` grants at the RLS level.

-- profiles -------------------------------------------------------------------
create table if not exists public.profiles (
    id uuid primary key,
    username text not null,
    created_at timestamptz not null default now(),
    -- Shareable, rename-safe identity for /p/<code> profile URLs (leaderboards-v2).
    share_code text unique default substr(md5(random()::text || clock_timestamp()::text), 1, 8),
    -- ISO-3166 alpha-2, captured client-side from the CDN's country lookup.
    country text,
    -- Account-synced card-back equip (cosmetics.sql).
    equipped_card_back text
);

-- game_results ---------------------------------------------------------------
-- One row per player per finished game. Multiplayer rows are written
-- server-to-server with SUPABASE_SERVICE_KEY (service role, RLS bypassed);
-- single-player rows are inserted by the client (RLS own-row check).
create table if not exists public.game_results (
    id uuid primary key default gen_random_uuid(),
    game_id text not null,              -- daily-YYYY-MM-DD | bot-<ts> | do-<CODE>-<startedAt>
    user_id uuid not null,
    opponent_count int not null default 0,
    result text not null,               -- won | lost | eliminated
    cards_remaining int not null default 0,
    peak_cards int not null default 0,
    draw_cards_played int not null default 0,
    wild_cards_played int not null default 0,
    cards_played_total int not null default 0,
    skips_dealt int not null default 0,
    swaps_made int not null default 0,
    draws_taken int not null default 0,
    biggest_stack_survived int not null default 0,
    uno_calls int not null default 0,
    uno_penalties int not null default 0,
    game_duration_secs int not null default 0,
    is_bot_game boolean not null default false,
    played_at timestamptz not null default now()
);

-- Leaderboard reads: daily board scans by game_id, weekly board by played_at.
create index if not exists game_results_game_id_idx on public.game_results (game_id);
create index if not exists game_results_played_at_idx on public.game_results (played_at);
create index if not exists game_results_user_id_idx on public.game_results (user_id);

-- feedback -------------------------------------------------------------------
-- Insert-only (FeedbackModal); email/user_id may be null for guests.
create table if not exists public.feedback (
    id bigserial primary key,
    message text not null,
    email text,
    user_id uuid,
    page text,
    user_agent text,
    created_at timestamptz not null default now()
);
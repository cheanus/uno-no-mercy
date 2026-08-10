-- Row-level security for the anon/authenticated surface. Run once in the
-- Supabase SQL Editor after enabling anonymous sign-ins (or any time the
-- tables drift). Idempotent: drops each policy by name before recreating,
-- and `enable row level security` is a no-op when already on.
--
-- Exposure model (keep in sync with CLAUDE.md):
--   - Every public read goes through SECURITY DEFINER reader RPCs
--     (daily_leaderboard, weekly_spotlights, public_profile, player_ranks,
--     profile_activity, ...) granted to anon, authenticated. The tables
--     themselves are NEVER read by anon/authenticated beyond own-row access
--     below, so no `to anon` table policy exists anywhere on purpose.
--   - Anonymous users hold the `authenticated` role after sign-in, so every
--     policy here applies to both guests and email users.
--
-- If the Dashboard already has equivalent policies under different names
-- they stack rather than conflict — harmless but redundant. Audit with:
--   select tablename, policyname, permissive, roles, cmd, qual, with_check
--   from pg_policies where schemaname = 'public' order by 1, 2;

-- profiles -----------------------------------------------------------------
-- Written by authStore: guest upsert (onConflict id, ignoreDuplicates) and
-- rename upsert (onConflict id), both keyed on the caller's own id. Read by
-- authStore.initialize (own row, maybeSingle) and by the definer RPCs above
-- (owner privileges bypass RLS). No public select: usernames/countries are
-- exposed only through the RPC projections.
alter table public.profiles enable row level security;

drop policy if exists profiles_own_select on public.profiles;
create policy profiles_own_select on public.profiles
    for select to authenticated
    using (auth.uid() = id);

drop policy if exists profiles_own_insert on public.profiles;
create policy profiles_own_insert on public.profiles
    for insert to authenticated
    with check (auth.uid() = id);

-- Rename goes through PostgREST upsert (INSERT ... ON CONFLICT DO UPDATE):
-- needs the UPDATE policy, whose `with check` re-validates the merged row.
drop policy if exists profiles_own_update on public.profiles;
create policy profiles_own_update on public.profiles
    for update to authenticated
    using (auth.uid() = id)
    with check (auth.uid() = id);

-- game_results ------------------------------------------------------------
-- Own-row select (usePlayerStats) + own-row insert (gameStore.logGameResults,
-- always user_id = current user). Multiplayer results are written server-side
-- with SUPABASE_SERVICE_KEY (service role bypasses RLS). Leaderboards and
-- profiles read through the definer RPCs. Inserts claiming another user's id
-- are rejected by the `with check` below.
alter table public.game_results enable row level security;

drop policy if exists game_results_own_select on public.game_results;
create policy game_results_own_select on public.game_results
    for select to authenticated
    using (auth.uid() = user_id);

drop policy if exists game_results_own_insert on public.game_results;
create policy game_results_own_insert on public.game_results
    for insert to authenticated
    with check (auth.uid() = user_id);

-- feedback ----------------------------------------------------------------
-- Insert-only (FeedbackModal). No read path exists, so no select policy —
-- with RLS on, anon/authenticated are denied reads outright.
alter table public.feedback enable row level security;

drop policy if exists feedback_insert on public.feedback;
create policy feedback_insert on public.feedback
    for insert to authenticated
    with check (true);
-- 村规补充：匿名游客账户自动清理。
--
-- Supabase 没有官方「自动清理匿名用户」开关（dashboard 与 Management API 均无），
-- 官方文档推荐的方式就是 SQL 删除。这里用 pg_cron 实现等价的定时清理。
--
-- 删除对象：is_anonymous 的游客「身份外壳」（auth.users 行 + 因此产生的孤儿
-- profiles 行）。匿名用户的对局成绩本就不落库（buildResultRows / logGameResults
-- 双写路径过滤），所以删除不触碰任何游戏数据。
--
-- 保守规则（避免误伤）：
--   * 7 天无登录（last_sign_in_at）
--   * 且 7 天内没有任何会话活动（auth.sessions.updated_at，token 刷新会更新它，
--     保证每天玩的游客即使 last_sign_in_at 不刷新也不会被删）
--   * 且没有待确认的认领邮箱（email_change 非空，保护进行中的 CLAIM ACCOUNT）
--
-- 运行方式：Supabase SQL Editor 或 Management API database/query 整体执行一次。

create extension if not exists pg_cron;

create or replace function public.cleanup_anonymous_users()
returns void
language plpgsql
as $$
begin
    delete from auth.users u
    where u.is_anonymous
      and u.last_sign_in_at < now() - interval '7 days'
      and coalesce(u.email_change, '') = ''
      and not exists (
          select 1 from auth.sessions s
          where s.user_id = u.id
            and s.updated_at > now() - interval '7 days'
      );
    -- profiles 无外键到 auth.users，删除 auth 用户不会级联，需手动清孤儿行
    delete from public.profiles p
    where not exists (select 1 from auth.users u where u.id = p.id);
end;
$$;

-- 幂等：jobname 冲突时 pg_cron 会更新既有任务
select cron.schedule('cleanup-anonymous-users', '0 3 * * *', $$select public.cleanup_anonymous_users()$$);

-- 立即执行一次（幂等：没有过期游客时删除 0 行）
select public.cleanup_anonymous_users();

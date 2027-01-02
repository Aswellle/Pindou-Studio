-- ============================================================
-- submit_work_share_report:举报上限与分类去重改为按 share 串行判定
--
-- 0036 的 5 条/24h 上限与「同 (share, category) 24h 只一条」都是先读后写，
-- 且没有唯一索引或锁支持。并发提交时每个事务都能在别人插入前读到「未超限」，
-- 于是一次并发就能把同一分享刷到 6 条以上、同一分类重复入队。
--
-- 本次修复:计数读之前取事务级 advisory lock（键 = share_id），让同一分享的
-- 判定与插入串行；全局每日 500 条封顶桶仍在锁外（它是全局串行点，
-- 且并发写同一行本身已经串行）。保留原有 5 条上限、分类去重与返回码。
-- 幂等，可重复执行。
-- ============================================================

create or replace function public.submit_work_share_report(
  p_share_id uuid,
  p_category text,
  p_detail text default '',
  p_contact text default ''
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_category text := btrim(coalesce(p_category, ''));
  v_detail text := left(btrim(coalesce(p_detail, '')), 1000);
  v_contact text := left(btrim(coalesce(p_contact, '')), 120);
  v_recent integer;
  v_global integer;
begin
  if v_category not in ('illegal', 'copyright', 'privacy', 'impersonation', 'other') then
    raise exception 'invalid_category';
  end if;

  -- 同一分享的举报判定串行化：先取锁，再读计数与去重
  perform pg_advisory_xact_lock(hashtextextended(p_share_id::text, 0));

  if not exists (
    select 1 from public.work_shares s
    where s.id = p_share_id and s.status = 'published'
  ) then
    raise exception 'share_not_found';
  end if;

  -- 单分享 24h 上限 5
  select count(*) into v_recent
  from public.work_share_reports r
  where r.share_id = p_share_id
    and r.created_at > now() - interval '24 hours';
  if v_recent >= 5 then
    raise exception 'rate_limited';
  end if;

  -- 同 (share, category) 24h 去重:同因举报一条足够，防稀释
  if exists (
    select 1 from public.work_share_reports r
    where r.share_id = p_share_id and r.category = v_category
      and r.created_at > now() - interval '24 hours'
  ) then
    raise exception 'rate_limited';
  end if;

  -- 全局每日封顶(所有 share 合计):阻断跨 share 灌队列
  insert into private.rpc_rate_window (bucket, subject, window_start, count)
  values ('share_report_global', 'daily', date_trunc('day', now()), 1)
  on conflict (bucket, subject) do update
    set count = case
          when private.rpc_rate_window.window_start < date_trunc('day', now()) then 1
          else private.rpc_rate_window.count + 1
        end,
        window_start = date_trunc('day', now())
    returning count into v_global;
  if v_global > 500 then
    raise exception 'rate_limited';
  end if;

  insert into public.work_share_reports (share_id, category, detail, contact)
  values (p_share_id, v_category, v_detail, nullif(v_contact, ''));
end;
$$;

revoke execute on function public.submit_work_share_report(uuid, text, text, text) from public, authenticated;
revoke execute on function public.submit_work_share_report(uuid, text, text, text) from anon;
grant execute on function public.submit_work_share_report(uuid, text, text, text) to anon, authenticated;

comment on function public.submit_work_share_report(uuid, text, text, text) is
  '举报提交:同一分享的 5 条/24h 上限与分类去重在 advisory lock 下串行判定，全局每日 500 条封顶。';

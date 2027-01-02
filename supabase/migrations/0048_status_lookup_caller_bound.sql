-- ============================================================
-- user_account_status:限速改按「调用方」计，并给限流表加保留期
--
-- 0036 把 status_lookup 桶的 subject 设成被探测的 email，于是：
--   · 每个新邮箱都能再查 10 次/分钟，批量枚举不受限；
--   · deleted / 未解析用户名两个分支在写限流行之前就 return，完全不受限；
--   · 每个攻击者自选 email 都在 private.rpc_rate_window 永久落一行。
--
-- 本次修复:
--   1. 函数体最前面加「调用方桶」:登录用 auth.uid()，匿名用请求来源 IP
--      （private.request_ip()，可伪造，仅抬高成本），60 秒 30 次；
--   2. 再加一个全局兜底桶（60 秒 600 次），让伪造来源头也无法无限枚举；
--   3. 保留原每邮箱 10 次/分钟的桶，限制对同一地址的重复探测；
--   4. 每次调用顺手清理三个 status 桶中超过 1 天的行，并补 (bucket,
--      window_start) 索引 —— 表大小不再随攻击者自选 email 无限增长。
-- 超限一律返回 'none'（与既有语义一致：不泄露真实状态）。
-- 幂等，可重复执行。
-- ============================================================

create index if not exists rpc_rate_window_bucket_start_idx
  on private.rpc_rate_window (bucket, window_start);

create or replace function public.user_account_status(p_email text default null, p_username text default null)
returns table (status text, frozen_days int)
language plpgsql security definer
set search_path = public
as $$
declare
  v_email text;
  v_until timestamptz;
  v_bucket text;
  v_window_start timestamptz;
  v_count integer;
  v_caller_count int;
  v_global_count int;
begin
  -- 1) 调用方维度:放在所有提前返回之前，deleted / 未解析用户名分支也被计入
  insert into private.rpc_rate_window (bucket, subject, window_start, count)
  values (
    'status_lookup_caller',
    coalesce(auth.uid()::text, 'ip:' || coalesce(private.request_ip(), 'unknown')),
    now(), 1
  )
  on conflict (bucket, subject) do update
    set count = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then 1
          else private.rpc_rate_window.count + 1
        end,
        window_start = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then now()
          else private.rpc_rate_window.window_start
        end
  returning count into v_caller_count;
  if v_caller_count > 30 then
    return query select 'none'::text, null::int;
    return;
  end if;

  -- 2) 全局兜底:来源头可伪造，总量仍需一个上限
  insert into private.rpc_rate_window (bucket, subject, window_start, count)
  values ('status_lookup_global', 'global', now(), 1)
  on conflict (bucket, subject) do update
    set count = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then 1
          else private.rpc_rate_window.count + 1
        end,
        window_start = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then now()
          else private.rpc_rate_window.window_start
        end
  returning count into v_global_count;
  if v_global_count > 600 then
    return query select 'none'::text, null::int;
    return;
  end if;

  -- 3) 保留期:status 桶的行只对 60 秒窗口有意义，1 天后必可清理
  delete from private.rpc_rate_window
  where bucket in ('status_lookup', 'status_lookup_caller', 'status_lookup_global')
    and window_start < now() - interval '1 day';

  if p_email is null and p_username is not null then
    select email into v_email from auth.users
      where raw_user_meta_data->>'username' = lower(p_username) limit 1;
    if v_email is null then
      if exists(select 1 from public.removed_accounts where username = lower(p_username)) then
        return query select 'deleted'::text, null::int;
        return;
      end if;
      return query select 'none'::text, null::int;
      return;
    end if;
  else
    v_email := p_email;
  end if;

  if v_email is null then
    return query select 'none'::text, null::int;
    return;
  end if;

  -- 4) 原每邮箱限速:同一邮箱 60 秒内最多 10 次
  v_bucket := 'status_lookup';
  insert into private.rpc_rate_window (bucket, subject, window_start, count)
  values (v_bucket, lower(v_email), now(), 1)
  on conflict (bucket, subject) do update
    set count = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then 1
          else private.rpc_rate_window.count + 1
        end,
        window_start = case
          when private.rpc_rate_window.window_start < now() - interval '60 seconds' then now()
          else private.rpc_rate_window.window_start
        end
    returning window_start, count into v_window_start, v_count;
  if v_count > 10 then
    return query select 'none'::text, null::int;
    return;
  end if;

  if exists(select 1 from public.removed_accounts where email = v_email) then
    return query select 'deleted'::text, null::int;
    return;
  end if;

  select banned_until into v_until from auth.users where email = v_email limit 1;
  if v_until is not null and v_until > now() then
    return query select 'banned'::text, greatest(1, ceil(extract(day from (v_until - now()))))::int;
    return;
  end if;

  return query select 'none'::text, null::int;
end;
$$;

revoke execute on function public.user_account_status(text, text) from public;
revoke execute on function public.user_account_status(text, text) from anon;
grant execute on function public.user_account_status(text, text) to anon, authenticated;

comment on function public.user_account_status(text, text) is
  '审核状态查询:调用方(uid/IP)60 秒 30 次 + 全局 60 秒 600 次 + 单邮箱 60 秒 10 次，限流表按 1 天保留。';

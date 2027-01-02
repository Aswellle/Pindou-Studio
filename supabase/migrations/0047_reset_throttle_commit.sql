-- ============================================================
-- 用户名找回密码:失败计数改为「返回值」，不再被自己的 RAISE 回滚
--
-- 0038 在同一个函数调用里先 upsert 失败计数，再 RAISE
-- invalid_security_key / temporarily_locked。PostgreSQL 在未捕获的 RAISE
-- 时回滚整个事务，PostgREST 又是每请求一个事务，所以计数写入永远不落库：
-- 预检始终看不到行、锁定永不触发、正确密钥依然可用 —— 8 次锁定形同虚设。
--
-- 本次修复:
--   1. 函数改为 returns text，用 'ok' / 'invalid_security_key' /
--      'temporarily_locked' / 'weak_password' 表达结果；正常返回即提交，
--      失败计数与 locked_until 真正持久化。客户端 useAuth 把状态映射回
--      错误提示（AuthPage 已接）。
--   2. 先 INSERT ... ON CONFLICT DO NOTHING 建行，再 SELECT ... FOR UPDATE：
--      行不存在时 FOR UPDATE 不会加锁，并发首批尝试会同时通过预检；
--      先建行后锁定，才能让并发猜测也串行计数。
--   3. 成功后仍然删除计数并撤销全部会话（与 0038 一致）。
--   4. 请求来源统一用 private.request_ip()（0039 已存在，行为一致）。
-- 返回类型变更需要先 drop；drop 会连带丢失 grants，所以本文件重放 revoke/grant。
-- ============================================================

drop function if exists public.reset_password_custom(text, text, text);
create function public.reset_password_custom(
  p_username text,
  p_security_key text,
  p_new_password text
) returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_user_id uuid;
  v_key_hash text;
  v_username_key text;
  v_subject text;
  v_failures integer;
  v_locked_until timestamptz;
  v_key_ok boolean := false;
begin
  if p_security_key is null or p_security_key = '' then
    return 'invalid_security_key';
  end if;
  if p_new_password is null or length(p_new_password) < 8 then
    return 'weak_password';
  end if;

  v_username_key := lower(coalesce(p_username, ''));
  -- 失败计数键仍为「用户名 | 请求来源」:IP 头不是强身份，只用于抬高
  -- 远程锁死他人的成本；真正的凭据仍是安全密钥。
  v_subject := v_username_key || '|' || left(coalesce(private.request_ip(), 'unknown'), 64);

  -- 先建行再 FOR UPDATE:行不存在时 FOR UPDATE 不加锁，并发首批猜测
  -- 会在预检阶段全部放行；建行后后续并发在行锁上串行。
  insert into private.rpc_rate_window (bucket, subject, window_start, count)
  values ('reset_attempt', v_subject, now(), 0)
  on conflict (bucket, subject) do nothing;

  select count, locked_until into v_failures, v_locked_until
  from private.rpc_rate_window
  where bucket = 'reset_attempt' and subject = v_subject
  for update;

  v_failures := coalesce(v_failures, 0);
  if coalesce(v_locked_until, to_timestamp(0)) > now() then
    return 'temporarily_locked'; -- 正常返回：本次调用提交，不触发回滚
  end if;

  select id into v_user_id
  from auth.users
  where raw_user_meta_data ->> 'username' = p_username
  limit 1;

  if v_user_id is not null then
    select security_key_hash into v_key_hash
    from public.profiles
    where id = v_user_id;

    v_key_ok := v_key_hash is not null
      and v_key_hash <> ''
      and v_key_hash = crypt(p_security_key, v_key_hash);
  end if;

  if not v_key_ok then
    -- 不区分「用户不存在」与「密钥错误」:两者都计数，都返回同一状态
    update private.rpc_rate_window
       set count = count + 1,
           locked_until = case
             when count + 1 >= 8 then now() + interval '15 minutes'
             else locked_until
           end
     where bucket = 'reset_attempt' and subject = v_subject;
    return 'invalid_security_key';
  end if;

  -- 成功:清零失败计数
  delete from private.rpc_rate_window
  where bucket = 'reset_attempt' and subject = v_subject;

  update auth.users
  set encrypted_password = crypt(p_new_password, gen_salt('bf', 10)),
      updated_at = now()
  where id = v_user_id;

  -- 重置成功即踢掉全部活跃会话（与 0030 admin_lock_user 一致）
  begin
    delete from auth.sessions where user_id = v_user_id;
  exception when undefined_table then
    null;
  end;
  begin
    delete from auth.refresh_tokens where user_id = v_user_id;
  exception when undefined_table then
    null;
  end;

  return 'ok';
end;
$$;

revoke execute on function public.reset_password_custom(text, text, text) from public;
revoke execute on function public.reset_password_custom(text, text, text) from anon;
grant execute on function public.reset_password_custom(text, text, text) to anon, authenticated;

comment on function public.reset_password_custom(text, text, text) is
  '用户名+安全密钥找回密码:失败计数持久化后再返回状态(不再 RAISE 回滚),第 8 次失败锁定 15 分钟,成功后撤销全部会话。';

-- ============================================================
-- 游客昵称分配终止性:修 contact_nickname_internal 的无法退出循环
--
-- 0028 的循环先 INSERT ... ON CONFLICT (participant_id) DO NOTHING,
-- 再用 EXISTS(昵称已写入) 决定是否退出。对「行已存在但 nickname 为 NULL」
-- 的参与者(0036 重写 submit_contact_message 时丢了 nickname 列,新游客
-- 行全是这个状态),INSERT 永远被 ON CONFLICT 吞掉、EXISTS 永远为假,
-- 循环只能靠 statement_timeout 或断开连接终止 —— 管理员每打开一次
-- 联系消息面板就占满一个后端。
--
-- 本次修复:
--   1. 循环内先读后写:INSERT ... ON CONFLICT (participant_id) DO UPDATE
--      SET nickname = excluded.nickname WHERE 既有 nickname IS NULL,
--      既补写历史 NULL 行,也保持并发下不覆盖已分配昵称;
--   2. 昵称唯一索引冲突(unique_violation)换一个候选重试,并设尝试上限
--      作为最终终止保证(超过上限直接报错,不再空转);
--   3. submit_contact_message 新参与者分支恢复昵称分配;因为
--      contact_nickname_internal 会先插入该行,后续 INSERT 必须带
--      ON CONFLICT DO UPDATE,否则新游客的第一条留言会主键冲突;
--   4. 一次性回填 0036 之后产生的 nickname IS NULL 行。
-- 幂等,可重复执行。
-- ============================================================

-- ── 1. 内部实现:可补写既有 NULL 行,且必然终止 ──────────────
create or replace function public.contact_nickname_internal(p_participant_id text)
returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_profile_nick text;
  v_nick text;
  v_attempts integer := 0;
  v_max_attempts constant integer := 12;
begin
  if p_participant_id is null or p_participant_id = '' then
    return null;
  end if;

  -- 注册用户:返回站内昵称(不占用游客昵称空间)
  begin
    select nickname into v_profile_nick from public.profiles
      where id = p_participant_id::uuid and nickname is not null;
    if v_profile_nick is not null then
      return v_profile_nick;
    end if;
  exception when invalid_text_representation then
    null; -- 非 uuid(游客 id),继续走游客昵称
  end;

  loop
    v_attempts := v_attempts + 1;
    if v_attempts > v_max_attempts then
      -- 候选空间 360 万,连续 12 次撞名实际不可达;这里只保证确定性终止
      raise exception 'nickname_allocation_failed';
    end if;

    -- 每轮先读:行已存在且已有昵称(含并发写入)直接返回
    select nickname into v_nick from public.contact_participants
      where participant_id = p_participant_id;
    if v_nick is not null then
      return v_nick;
    end if;

    v_nick := public.anon_nickname_gen();
    begin
      -- 无行则插入;已有 nickname IS NULL 的行补写;已有昵称保持原值
      insert into public.contact_participants as cp (participant_id, nickname)
      values (p_participant_id, v_nick)
      on conflict (participant_id) do update
        set nickname = excluded.nickname
        where cp.nickname is null;
    exception when unique_violation then
      v_nick := null; -- 候选昵称被其他参与者占用,换一个重试
      continue;
    end;

    -- 写入成功或被并发会话抢先写入时,都以库内值为准
    select nickname into v_nick from public.contact_participants
      where participant_id = p_participant_id;
    if v_nick is not null then
      return v_nick;
    end if;
  end loop;
end;
$$;
revoke execute on function public.contact_nickname_internal(text) from public, anon, authenticated, service_role;

-- ── 2. 留言写入:新参与者重新分配昵称 ──────────────────────
create or replace function public.submit_contact_message(
  p_participant_id text,
  p_email text,
  p_message text,
  p_verified_now boolean
)
returns text
language plpgsql security definer
set search_path = public
as $$
declare
  v_rec public.contact_participants%rowtype;
  v_now timestamptz := now();
  v_trust_window interval := interval '24 hours';
  v_rate_window interval := interval '1 hour';
  v_rate_max integer := 30;
  v_min_gap interval := interval '2 seconds';
  v_msg text := nullif(trim(p_message), '');
  v_is_verified boolean;
  v_nick text;
begin
  if p_participant_id is null or p_participant_id = '' then
    raise exception 'invalid_participant';
  end if;
  if v_msg is null or length(v_msg) > 2000 then
    raise exception 'invalid_message';
  end if;

  select * into v_rec from public.contact_participants
    where participant_id = p_participant_id for update;

  -- 验证判定:刚验证通过 OR 信任窗口内曾验证通过
  v_is_verified := p_verified_now
    or (v_rec.verified_at is not null and v_rec.verified_at > v_now - v_trust_window);
  if not v_is_verified then
    return 'captcha_required';
  end if;

  -- 防突发:距上条消息过近
  if v_rec.last_message_at is not null and v_rec.last_message_at > v_now - v_min_gap then
    return 'rate_limited';
  end if;

  if v_rec.participant_id is null then
    -- 新 participant:先分配并持久化昵称(内部实现会插入该行),
    -- 再用 ON CONFLICT 补齐 verified_at/限流字段;verified_at 只记录本次真实验证
    v_nick := public.contact_nickname_internal(p_participant_id);
    insert into public.contact_participants
      (participant_id, nickname, verified_at, window_start, window_count, last_message_at)
    values (p_participant_id, v_nick,
            case when p_verified_now then v_now else null end,
            v_now, 1, v_now)
    on conflict (participant_id) do update
      set nickname = coalesce(public.contact_participants.nickname, excluded.nickname),
          verified_at = coalesce(public.contact_participants.verified_at, excluded.verified_at),
          window_start = excluded.window_start,
          window_count = excluded.window_count,
          last_message_at = excluded.last_message_at;
  else
    -- 限流窗口过期则重置
    if v_rec.window_start < v_now - v_rate_window then
      v_rec.window_start := v_now;
      v_rec.window_count := 0;
    end if;
    if v_rec.window_count >= v_rate_max then
      return 'rate_limited';
    end if;
    -- 变更:verified_at 不再被 p_verified_now 续期 —— 固定 24h 窗口,
    -- 过期必须重新过 Turnstile,防「一次验证长期有效」的凭据化
    update public.contact_participants
      set window_start = v_rec.window_start,
          window_count = v_rec.window_count + 1,
          last_message_at = v_now
      where participant_id = p_participant_id;
  end if;

  insert into public.contact_messages (participant_id, email, message, author)
  values (p_participant_id, p_email, v_msg, 'user');

  return 'ok';
end;
$$;

revoke execute on function public.submit_contact_message(text, text, text, boolean) from public;
revoke execute on function public.submit_contact_message(text, text, text, boolean) from anon, authenticated;
grant execute on function public.submit_contact_message(text, text, text, boolean) to service_role;

-- ── 3. 回填:0036 之后建立的游客行没有昵称 ────────────────
do $$
declare
  v_pid text;
begin
  for v_pid in
    select participant_id from public.contact_participants where nickname is null
  loop
    perform public.contact_nickname_internal(v_pid);
  end loop;
end;
$$;

comment on function public.contact_nickname_internal(text) is
  '游客唯一昵称:无行插入、既有 NULL 行补写,昵称冲突重试有限次后报错(必然终止)。';

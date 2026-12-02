-- ============================================================
-- 「联系我们」未读提醒
--   · contact_thread_reads:每个参与者(登录用户 id / 游客 localStorage UUID)
--     的最后已读时间,只经 SECURITY DEFINER RPC 读写(RLS 无客户端策略)
--   · contact_unread_count:管理员在该时间之后发来的回复条数(上限 99)
--   · mark_contact_thread_read:用户打开会话页并看到内容后写回已读时间
--   · 迁移前已有的回复视为已读,避免上线瞬间给历史参与者弹出一片旧未读
-- 幂等,可重复执行。
-- ============================================================

-- ── 已读游标 ────────────────────────────────────────────────
create table if not exists public.contact_thread_reads (
  participant_id text primary key,
  last_read_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.contact_thread_reads enable row level security;
-- 不设 anon/authenticated 策略:客户端只能通过下面的 RPC 触达

-- 未读计数按 (participant, author) 过滤,补一个只含管理员回复的部分索引
create index if not exists contact_messages_admin_unread_idx
  on public.contact_messages (participant_id, created_at)
  where author = 'admin';

-- 存量线程:以最后一条消息的时间作为已读基线(已发生的对话不补发未读提醒)
insert into public.contact_thread_reads (participant_id, last_read_at, updated_at)
select participant_id, max(created_at), now()
from public.contact_messages
where participant_id is not null and participant_id <> ''
group by participant_id
on conflict (participant_id) do nothing;

-- ── 未读数 ──────────────────────────────────────────────────
-- 权限口径与 get_contact_thread 一致:
--   · 登录用户只能查自己的 participant_id;
--   · 匿名访客凭 participant_id(能力即凭证),但不能借此探测注册用户线程。
create or replace function public.contact_unread_count(p_participant_id text)
returns integer
language plpgsql security definer stable
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_last timestamptz;
  v_count integer;
begin
  if p_participant_id is null or p_participant_id = '' then
    return 0;
  end if;
  if v_uid is not null and p_participant_id <> v_uid::text then
    raise exception 'not authorized';
  end if;
  if v_uid is null then
    begin
      if exists (select 1 from auth.users where id = p_participant_id::uuid) then
        raise exception 'not authorized';
      end if;
    exception when invalid_text_representation then
      null; -- 非 uuid 形态的游客 id,继续
    end;
  end if;

  select last_read_at into v_last
    from public.contact_thread_reads
    where participant_id = p_participant_id;

  select count(*) into v_count
    from public.contact_messages
    where participant_id = p_participant_id
      and author = 'admin'
      and created_at > coalesce(v_last, 'epoch'::timestamptz);

  return least(v_count, 99);
end;
$$;
revoke execute on function public.contact_unread_count(text) from public;
grant execute on function public.contact_unread_count(text) to anon, authenticated;

-- ── 标记已读 ────────────────────────────────────────────────
create or replace function public.mark_contact_thread_read(p_participant_id text)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
begin
  if p_participant_id is null or p_participant_id = '' then
    raise exception 'invalid_participant';
  end if;
  if v_uid is not null and p_participant_id <> v_uid::text then
    raise exception 'not authorized';
  end if;
  if v_uid is null then
    begin
      if exists (select 1 from auth.users where id = p_participant_id::uuid) then
        raise exception 'not authorized';
      end if;
    exception when invalid_text_representation then
      null;
    end;
  end if;

  -- 没有真实线程就不写已读游标:防止匿名调用方用随机 UUID 无限插入空行
  if not exists (select 1 from public.contact_messages where participant_id = p_participant_id) then
    return;
  end if;

  insert into public.contact_thread_reads (participant_id, last_read_at, updated_at)
  values (p_participant_id, v_now, v_now)
  on conflict (participant_id) do update
    set last_read_at = excluded.last_read_at,
        updated_at = excluded.updated_at;
end;
$$;
revoke execute on function public.mark_contact_thread_read(text) from public;
grant execute on function public.mark_contact_thread_read(text) to anon, authenticated;

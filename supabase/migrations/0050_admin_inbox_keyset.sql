-- ============================================================
-- 管理员联系箱:200 条全局窗口 → 键集分页，旧会话不再被游客刷量挤掉
--
-- 0014 的 admin_list_contact_messages 只返回「全局最新 N 条」（N 硬限 200，
-- 无可翻页游标）。游客每个 participant 每小时 30 条，持续刷量就能把真实旧会话
-- 全部挤出窗口，而管理面板除了这 200 条没有任何入口能看到它们。
--
-- 本次修复:
--   1. 改为稳定排序 (created_at desc, id desc) + 键集游标
--      (p_before_created_at, p_before_id)，一页最多 200 条；
--   2. 补 (created_at desc, id desc) 索引支撑游标扫描；
--   3. 前端 ContactMessages 增「加载更早消息」按游标向前翻页，
--      新会话仍默认在首屏。
-- 旧 1 参签名需先 drop（返回类型不能直接改），本文件重放 revoke/grant。
-- ============================================================

create index if not exists contact_messages_created_id_idx
  on public.contact_messages (created_at desc, id desc);

drop function if exists public.admin_list_contact_messages(int);
create function public.admin_list_contact_messages(
  p_limit int default 30,
  p_before_created_at timestamptz default null,
  p_before_id bigint default null
)
returns table (id bigint, participant_id text, email text, author text, message text, created_at timestamptz)
language plpgsql security definer stable
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'not authorized';
  end if;
  return query
    select c.id, c.participant_id, c.email, c.author, c.message, c.created_at
    from public.contact_messages c
    where p_before_created_at is null
       or p_before_id is null
       or (c.created_at, c.id) < (p_before_created_at, p_before_id)
    order by c.created_at desc, c.id desc
    limit least(greatest(p_limit, 1), 200);
end;
$$;

revoke execute on function public.admin_list_contact_messages(int, timestamptz, bigint) from public;
revoke execute on function public.admin_list_contact_messages(int, timestamptz, bigint) from anon;
grant execute on function public.admin_list_contact_messages(int, timestamptz, bigint) to authenticated, service_role;

comment on function public.admin_list_contact_messages(int, timestamptz, bigint) is
  '管理员联系箱:(created_at, id) 键集分页，一页最多 200 条，可向后翻看旧会话。';

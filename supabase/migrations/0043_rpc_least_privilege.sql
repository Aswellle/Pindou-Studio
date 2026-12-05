-- ============================================================
-- RPC 最小权限:把 SECURITY DEFINER 函数的 EXECUTE 收到实际需要的角色
--
-- 背景:Supabase 对 public 下新建的函数默认授予 anon / authenticated /
-- service_role 可执行,所以只写 `revoke ... from public` 拦不住 anon —— 权限不是
-- 经 PUBLIC 来的,anon 持有的是直接授权。此前有 7 个管理函数与「设置安全密钥」
-- 对匿名角色可执行,全靠函数体内的 is_admin() / auth.uid() 判断兜底。
--
--   · 触发器函数(建档 / 注册通知 / 审计)只由触发器调用,不对任何客户端角色开放;
--   · 管理函数与需要登录的函数不再对 anon 开放,数据库层直接拒绝;
--   · 策略里用到的判断函数(is_admin / profile_role)显式授予 anon / authenticated,
--     不再经 PUBLIC 间接获得;
--   · service_role 保持可执行,供服务端脚本与 Edge Function 的受控调用。
--
-- 触发器只在创建时校验函数的 EXECUTE 权限,触发时不再校验,所以收回客户端角色的
-- EXECUTE 不影响触发器本身;函数体内的权限判断一律保留,这里只是多加一层。
-- 只改授权,不改任何函数定义。幂等,可重复执行。
-- ============================================================

-- ── 触发器函数:仅由触发器调用 ───────────────────────────────
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.record_registration() from public, anon, authenticated;
revoke execute on function public.admin_audit_role_change() from public, anon, authenticated;
revoke execute on function public.admin_audit_allowlist_change() from public, anon, authenticated;

-- ── 策略判断函数:显式授予客户端角色,不再经 PUBLIC ───────────
-- is_admin() 被大量策略引用,策略按发起查询的角色求值,anon / authenticated 都必须可执行;
-- profile_role() 出现在 profiles 的 WITH CHECK 里,同理。
revoke execute on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;
revoke execute on function public.profile_role() from public;
grant execute on function public.profile_role() to anon, authenticated;

-- ── 需要登录的函数 ──────────────────────────────────────────
-- 函数体内本就以 auth.uid() 识别用户,匿名调用没有任何合法用途。
revoke execute on function public.set_security_key(text) from public, anon;
grant execute on function public.set_security_key(text) to authenticated;

-- ── 管理函数:仅登录角色可执行,函数体内仍由 is_admin() 判定 ──
revoke execute on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

revoke execute on function public.admin_list_contact_messages(integer) from public, anon;
grant execute on function public.admin_list_contact_messages(integer) to authenticated;

revoke execute on function public.admin_list_registrations(integer) from public, anon;
grant execute on function public.admin_list_registrations(integer) to authenticated;

revoke execute on function public.admin_delete_user(uuid) from public, anon;
grant execute on function public.admin_delete_user(uuid) to authenticated;

revoke execute on function public.admin_lock_user(uuid) from public, anon;
grant execute on function public.admin_lock_user(uuid) to authenticated;

revoke execute on function public.admin_unlock_user(uuid) from public, anon;
grant execute on function public.admin_unlock_user(uuid) to authenticated;

revoke execute on function public.admin_reply_contact(text, text) from public, anon;
grant execute on function public.admin_reply_contact(text, text) to authenticated;

-- ── 内部判断函数:只在其他 SECURITY DEFINER 函数内部调用 ───────
revoke execute on function public.work_share_identity_ok(uuid) from public, anon;

-- ── service_role:服务端受控调用保持可用 ─────────────────────
grant execute on function public.handle_new_user() to service_role;
grant execute on function public.record_registration() to service_role;
grant execute on function public.admin_audit_role_change() to service_role;
grant execute on function public.admin_audit_allowlist_change() to service_role;
grant execute on function public.is_admin() to service_role;
grant execute on function public.profile_role() to service_role;
grant execute on function public.set_security_key(text) to service_role;
grant execute on function public.admin_overview() to service_role;
grant execute on function public.admin_list_contact_messages(integer) to service_role;
grant execute on function public.admin_list_registrations(integer) to service_role;
grant execute on function public.admin_delete_user(uuid) to service_role;
grant execute on function public.admin_lock_user(uuid) to service_role;
grant execute on function public.admin_unlock_user(uuid) to service_role;
grant execute on function public.admin_reply_contact(text, text) to service_role;
grant execute on function public.work_share_identity_ok(uuid) to service_role;

-- 授权变化不改 schema 形状,PostgREST 不会自动刷新其过程缓存;显式通知一次。
notify pgrst, 'reload schema';

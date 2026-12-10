-- ============================================================
-- RPC 最小权限矩阵(pgTAP)—— 对应迁移 0043_rpc_least_privilege.sql
--
-- 运行方式(需要 Supabase 本地栈):
--   supabase start
--   supabase db reset
--   supabase test db
--
-- 两面都断言:「不该有的权限确实没有」与「该有的权限仍然可用」。只断言拒绝的话,
-- 一个把所有函数全关掉的迁移也能通过。
--
-- 写法与 work_shares_rls.test.sql 一致:所有「以 anon / authenticated 身份执行」的
-- 动作都放进 DO 块,在块内 set local role 并把结果写到临时表,断言统一由 postgres
-- 角色完成 —— 这样不依赖 pgTAP 函数对 anon / authenticated 的执行授权。
--
-- 覆盖:
--   1. 15 个 SECURITY DEFINER 函数 × anon / authenticated / service_role 的 EXECUTE 矩阵
--   2. 收回 PUBLIC 授权后,引用 is_admin() 的策略仍能按 anon 身份求值
--   3. anon 调管理函数在权限层就被拒(SQLSTATE 42501),轮不到函数体判断
--   4. 触发器函数收回客户端 EXECUTE 后,触发器照常触发
-- ============================================================

begin;

select plan(47);

-- ── 1. EXECUTE 矩阵 ────────────────────────────────────────
-- 触发器函数:任何客户端角色都不可执行
select ok(not has_function_privilege('anon', 'public.handle_new_user()', 'execute'),
  'anon 不可执行 handle_new_user');
select ok(not has_function_privilege('authenticated', 'public.handle_new_user()', 'execute'),
  'authenticated 不可执行 handle_new_user');
select ok(has_function_privilege('service_role', 'public.handle_new_user()', 'execute'),
  'service_role 可执行 handle_new_user');

select ok(not has_function_privilege('anon', 'public.record_registration()', 'execute'),
  'anon 不可执行 record_registration');
select ok(not has_function_privilege('authenticated', 'public.record_registration()', 'execute'),
  'authenticated 不可执行 record_registration');
select ok(has_function_privilege('service_role', 'public.record_registration()', 'execute'),
  'service_role 可执行 record_registration');

select ok(not has_function_privilege('anon', 'public.admin_audit_role_change()', 'execute'),
  'anon 不可执行 admin_audit_role_change');
select ok(not has_function_privilege('authenticated', 'public.admin_audit_role_change()', 'execute'),
  'authenticated 不可执行 admin_audit_role_change');
select ok(has_function_privilege('service_role', 'public.admin_audit_role_change()', 'execute'),
  'service_role 可执行 admin_audit_role_change');

select ok(not has_function_privilege('anon', 'public.admin_audit_allowlist_change()', 'execute'),
  'anon 不可执行 admin_audit_allowlist_change');
select ok(not has_function_privilege('authenticated', 'public.admin_audit_allowlist_change()', 'execute'),
  'authenticated 不可执行 admin_audit_allowlist_change');
select ok(has_function_privilege('service_role', 'public.admin_audit_allowlist_change()', 'execute'),
  'service_role 可执行 admin_audit_allowlist_change');

-- 策略判断函数:anon / authenticated 都必须可执行,策略按发起查询的角色求值
select ok(has_function_privilege('anon', 'public.is_admin()', 'execute'), 'anon 可执行 is_admin');
select ok(has_function_privilege('authenticated', 'public.is_admin()', 'execute'),
  'authenticated 可执行 is_admin');
select ok(has_function_privilege('service_role', 'public.is_admin()', 'execute'),
  'service_role 可执行 is_admin');

select ok(has_function_privilege('anon', 'public.profile_role()', 'execute'), 'anon 可执行 profile_role');
select ok(has_function_privilege('authenticated', 'public.profile_role()', 'execute'),
  'authenticated 可执行 profile_role');
select ok(has_function_privilege('service_role', 'public.profile_role()', 'execute'),
  'service_role 可执行 profile_role');

-- 需要登录的函数
select ok(not has_function_privilege('anon', 'public.set_security_key(text)', 'execute'),
  'anon 不可执行 set_security_key');
select ok(has_function_privilege('authenticated', 'public.set_security_key(text)', 'execute'),
  'authenticated 可执行 set_security_key');
select ok(has_function_privilege('service_role', 'public.set_security_key(text)', 'execute'),
  'service_role 可执行 set_security_key');

-- 管理函数:仅登录角色可执行
select ok(not has_function_privilege('anon', 'public.admin_overview()', 'execute'),
  'anon 不可执行 admin_overview');
select ok(has_function_privilege('authenticated', 'public.admin_overview()', 'execute'),
  'authenticated 可执行 admin_overview');
select ok(has_function_privilege('service_role', 'public.admin_overview()', 'execute'),
  'service_role 可执行 admin_overview');

select ok(not has_function_privilege('anon', 'public.admin_list_contact_messages(integer)', 'execute'),
  'anon 不可执行 admin_list_contact_messages');
select ok(has_function_privilege('authenticated', 'public.admin_list_contact_messages(integer)', 'execute'),
  'authenticated 可执行 admin_list_contact_messages');
select ok(has_function_privilege('service_role', 'public.admin_list_contact_messages(integer)', 'execute'),
  'service_role 可执行 admin_list_contact_messages');

select ok(not has_function_privilege('anon', 'public.admin_list_registrations(integer)', 'execute'),
  'anon 不可执行 admin_list_registrations');
select ok(has_function_privilege('authenticated', 'public.admin_list_registrations(integer)', 'execute'),
  'authenticated 可执行 admin_list_registrations');
select ok(has_function_privilege('service_role', 'public.admin_list_registrations(integer)', 'execute'),
  'service_role 可执行 admin_list_registrations');

select ok(not has_function_privilege('anon', 'public.admin_delete_user(uuid)', 'execute'),
  'anon 不可执行 admin_delete_user');
select ok(has_function_privilege('authenticated', 'public.admin_delete_user(uuid)', 'execute'),
  'authenticated 可执行 admin_delete_user');
select ok(has_function_privilege('service_role', 'public.admin_delete_user(uuid)', 'execute'),
  'service_role 可执行 admin_delete_user');

select ok(not has_function_privilege('anon', 'public.admin_lock_user(uuid)', 'execute'),
  'anon 不可执行 admin_lock_user');
select ok(has_function_privilege('authenticated', 'public.admin_lock_user(uuid)', 'execute'),
  'authenticated 可执行 admin_lock_user');
select ok(has_function_privilege('service_role', 'public.admin_lock_user(uuid)', 'execute'),
  'service_role 可执行 admin_lock_user');

select ok(not has_function_privilege('anon', 'public.admin_unlock_user(uuid)', 'execute'),
  'anon 不可执行 admin_unlock_user');
select ok(has_function_privilege('authenticated', 'public.admin_unlock_user(uuid)', 'execute'),
  'authenticated 可执行 admin_unlock_user');
select ok(has_function_privilege('service_role', 'public.admin_unlock_user(uuid)', 'execute'),
  'service_role 可执行 admin_unlock_user');

select ok(not has_function_privilege('anon', 'public.admin_reply_contact(text, text)', 'execute'),
  'anon 不可执行 admin_reply_contact');
select ok(has_function_privilege('authenticated', 'public.admin_reply_contact(text, text)', 'execute'),
  'authenticated 可执行 admin_reply_contact');
select ok(has_function_privilege('service_role', 'public.admin_reply_contact(text, text)', 'execute'),
  'service_role 可执行 admin_reply_contact');

-- 内部判断函数:只在其他 SECURITY DEFINER 函数内部调用
select ok(not has_function_privilege('anon', 'public.work_share_identity_ok(uuid)', 'execute'),
  'anon 不可执行 work_share_identity_ok');
select ok(has_function_privilege('service_role', 'public.work_share_identity_ok(uuid)', 'execute'),
  'service_role 可执行 work_share_identity_ok');

-- ── 2–4. 行为:角色身份下的动作放进 DO 块,结果写到临时表 ────
-- 临时表要授权给 public:块内切换成 anon / authenticated 后,写结果的 insert 也以该角色执行
create temporary table t_rpc (k text primary key, v text not null);
grant all on t_rpc to public;

do $$
begin
  set local role anon;
  -- 引用 is_admin() 的策略要能按 anon 身份求值,否则公开图库整页报错
  perform count(*) from public.categories;
  reset role;
  insert into t_rpc values ('anon_policy_eval', 'ok');
exception when others then
  reset role;
  insert into t_rpc values ('anon_policy_eval', sqlstate || ': ' || sqlerrm);
end $$;

-- 表级权限随环境不同:线上项目按旧版默认权限给了 anon 表权限,新版 CLI 的本地栈默认不给。
-- 这里要断言的是失败原因不能是缺少 is_admin() 的执行权 —— 那会让所有引用它的策略求值失败。
select ok(
  (select v from t_rpc where k = 'anon_policy_eval') = 'ok'
  or (select v from t_rpc where k = 'anon_policy_eval') like '42501: permission denied for table categories%',
  'anon 查询引用 is_admin() 的表时策略可求值(表权限缺失属环境差异)'
);

do $$
begin
  set local role anon;
  perform public.admin_overview();
  reset role;
  insert into t_rpc values ('anon_admin_overview', 'no_error');
exception when others then
  reset role;
  insert into t_rpc values ('anon_admin_overview', sqlstate);
end $$;

select is((select v from t_rpc where k = 'anon_admin_overview'), '42501',
  'anon 调 admin_overview 在权限层被拒(insufficient_privilege)');

-- 触发器照常触发:审计触发器挂在 admin_allowlist 上,由 postgres 写入并回读日志条数
-- 先补出 user_id 指向的账号:该表有指向 auth.users 的外键,缺了它触发器根本轮不到执行
insert into auth.users (id, instance_id, aud, role, email, encrypted_password,
                        email_confirmed_at, created_at, updated_at)
values ('33333333-3333-4333-8333-333333333333', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'rpc-test@example.test',
        crypt('x', gen_salt('bf')), now(), now(), now())
on conflict (id) do nothing;

do $$
declare
  v_before integer;
  v_after integer;
begin
  select count(*) into v_before from public.admin_audit_log;
  delete from public.admin_allowlist where user_id = '33333333-3333-4333-8333-333333333333';
  insert into public.admin_allowlist (user_id, email, note)
    values ('33333333-3333-4333-8333-333333333333', 'rpc-test@example.test', 'rpc least privilege test');
  select count(*) into v_after from public.admin_audit_log;
  if v_after > v_before then
    insert into t_rpc values ('audit_trigger_fired', 'fired');
  else
    insert into t_rpc values ('audit_trigger_fired', 'not fired');
  end if;
exception when others then
  insert into t_rpc values ('audit_trigger_fired', sqlstate || ': ' || sqlerrm);
end $$;

select is((select v from t_rpc where k = 'audit_trigger_fired'), 'fired',
  '收回客户端 EXECUTE 后 admin_audit_allowlist_change 触发器照常触发');

select * from finish();
rollback;

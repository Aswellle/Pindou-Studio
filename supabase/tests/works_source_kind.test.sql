-- 在 Supabase 本地栈应用全部迁移后运行：supabase test db
begin;
select plan(3);

-- 复制实际表的 CHECK，不创建账号，也不绕过生产表的 RLS。
create temporary table source_kind_contract (like public.works including constraints including defaults);

select lives_ok($test$
  insert into source_kind_contract (id, user_id, name, canvas_data, grid_size, source_kind)
  select gen_random_uuid(), gen_random_uuid(), 'source-kind-test', '[[null]]'::jsonb, 1, kind
  from unnest(array[
    null, 'blank', 'photo-quantized', 'pixel-art-quantized', 'chart-import',
    'native-file', 'gallery-copy', 'shared-copy'
  ]::text[]) as valid(kind)
$test$, '新旧来源及历史 NULL 均允许写入');

select throws_ok($test$
  update source_kind_contract set source_kind = 'legacy-work'
$test$, '23514', null, '不持久化仅用于读取的 legacy-work');

select throws_ok($test$
  update source_kind_contract set source_kind = 'not-a-source'
$test$, '23514', null, '拒绝未知来源');

select * from finish();
rollback;

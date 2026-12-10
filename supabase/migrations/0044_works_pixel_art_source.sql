-- 只扩展 0033 的 works 来源白名单，不改数据、RLS 或可见性。
-- 旧约束允许的所有行仍合法；NOT VALID 跳过持独占锁的全表扫描，仍检查新写入。
-- 同一条 ALTER 原子替换约束，若短时间内拿不到锁则失败，不长时间阻塞保存。
do $$
declare
  previous_lock_timeout text := current_setting('lock_timeout');
begin
  perform set_config('lock_timeout', '2s', true);
  alter table public.works
    drop constraint if exists works_source_kind_check,
    add constraint works_source_kind_check
      check (source_kind is null or source_kind in (
        'blank', 'photo-quantized', 'pixel-art-quantized', 'chart-import',
        'native-file', 'gallery-copy', 'shared-copy'
      )) not valid;
  comment on column public.works.source_kind is
    '图纸来源：blank/photo-quantized/pixel-art-quantized/chart-import/native-file/gallery-copy/shared-copy；null 表示历史行';
  perform set_config('lock_timeout', previous_lock_timeout, true);
end;
$$;

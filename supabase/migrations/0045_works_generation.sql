-- ============================================================
-- 0045: 作品记录 Q 版生成记录
--
-- 背景:图片转拼豆的 Q 版模式会随结果返回一份质量指标(色差、连通域、
-- 空白格)与生成参数,但此前只存在于当次会话的内存里 —— 应用到画布再保存
-- 之后,重新打开的作品无法说明「这张图纸当初是用哪种风格、哪套参数、哪个
-- 引擎版本生成的」,编辑后也无从对比生成时的指标。
--
-- 设计约束(规格 06 §5「如果扩展 works」,与 0024 一致):
--   · 只新增可空列,不删除/重命名既有列,旧行无需回填;
--   · RLS 不新增策略:works 既有 works_own_all 按 auth.uid() = user_id 隔离整行,
--     新增列自动受同一策略保护;
--   · 不加 check 约束:生成记录是可选的溯源信息,形状由客户端
--     (services/project/generationRecord.js)在读写两端逐字段校验,数据库层不
--     重复一遍 —— 约束写得太细,一次不匹配就会把整件作品挡在库外;
--   · 记录里不含源图、不含逐色用量(可由 canvas_data 现算)、不含任何用户
--     身份信息,体积 < 1KB。
--
-- 加列只改目录(可空、无默认值),但同样需要 ACCESS EXCLUSIVE 锁。沿用 0044
-- 的做法:2 秒内拿不到锁就失败退出,不在高峰期长时间阻塞保存;本迁移幂等,
-- 失败后可直接重试。
-- ============================================================

do $$
declare
  previous_lock_timeout text := current_setting('lock_timeout');
begin
  perform set_config('lock_timeout', '2s', true);
  alter table public.works
    add column if not exists generation jsonb;

  comment on column public.works.generation is
    'Q 版生成记录(溯源信息,非权威统计):引擎/风格版本、生成参数、生成时的色差与连通域指标、背景分离结论;null 表示非生成来源或历史行。形状见 src/services/project/generationRecord.js';

  perform set_config('lock_timeout', previous_lock_timeout, true);
end;
$$;

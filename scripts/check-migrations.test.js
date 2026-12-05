// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GRANDFATHERED_VERSION, checkMigrations, findDefinerGrantViolations } from './check-migrations.js'

/**
 * 迁移文件的 DEFINER 函数授权契约。0043 之前有 7 个管理函数对匿名角色开放,根因是
 * Supabase 默认让 anon 可执行新函数,而迁移只写了 `revoke ... from public`。
 * 这里锁住静态检查的两面:该报的能报出来,合规的与不相干的不被误报。
 */

const compliant = `
create or replace function public.contact_unread_count(p_participant_id text)
returns integer
language plpgsql security definer stable
set search_path = public
as $$
begin
  return 0;
end;
$$;
revoke execute on function public.contact_unread_count(text) from public, anon;
grant execute on function public.contact_unread_count(text) to anon, authenticated;
`

describe('findDefinerGrantViolations', () => {
  it('合规的 DEFINER 函数(固定 search_path + 同文件内点名 anon 的 revoke)没有问题', () => {
    expect(findDefinerGrantViolations(compliant)).toEqual([])
  })

  it('revoke 写在函数定义之前也算配套(重新授权已有函数的迁移)', () => {
    const sql = `
revoke execute on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;
create or replace function public.admin_overview() returns jsonb
language plpgsql security definer set search_path = public as $$ begin null; end $$;
`
    expect(findDefinerGrantViolations(sql)).toEqual([])
  })

  it('没有固定 search_path 会被报出', () => {
    const sql = `
create function public.risky() returns void
language plpgsql security definer
as $$ begin null; end $$;
revoke execute on function public.risky() from public, anon;
`
    expect(findDefinerGrantViolations(sql)).toEqual([
      { name: 'public.risky', line: 2, problem: '没有固定 search_path' },
    ])
  })

  it('没有配套 revoke 会被报出', () => {
    const sql = `
create function public.open_rpc() returns void
language plpgsql security definer
set search_path = public
as $$ begin null; end $$;
`
    expect(findDefinerGrantViolations(sql)).toEqual([
      { name: 'public.open_rpc', line: 2, problem: '同一文件内没有配套的 revoke' },
    ])
  })

  it('revoke 不会跨过语句边界去匹配后面 grant 里的同名函数', () => {
    const sql = compliant.replace(
      /revoke execute on function public\.contact_unread_count\(text\) from public, anon;/,
      'revoke execute on function public.some_other_fn() from public, anon;'
    )
    expect(findDefinerGrantViolations(sql)).toEqual([
      {
        name: 'public.contact_unread_count',
        line: 2,
        problem: '同一文件内没有配套的 revoke',
      },
    ])
  })

  it('只从 public 收回不算数:默认授权在 anon 手上', () => {
    const sql = compliant.replace('from public, anon;', 'from public;')
    expect(findDefinerGrantViolations(sql)).toEqual([
      {
        name: 'public.contact_unread_count',
        line: 2,
        problem: 'revoke 没有点名 anon',
      },
    ])
  })

  it('from anon 单独写、revoke all on function 都算配套', () => {
    expect(findDefinerGrantViolations(compliant.replace('from public, anon;', 'from anon;'))).toEqual([])
    expect(
      findDefinerGrantViolations(
        compliant.replace(
          'revoke execute on function public.contact_unread_count(text)',
          'revoke all on function public.contact_unread_count(text)'
        )
      )
    ).toEqual([])
  })

  it('多个函数各算各的,一个函数的 revoke 不会帮另一个函数蒙混过关', () => {
    const sql = `
create function public.first() returns void language plpgsql security definer
set search_path = public as $$ begin null; end $$;
create function public.second() returns void language plpgsql security definer
set search_path = public as $$ begin null; end $$;
revoke execute on function public.first() from public, anon;
`
    expect(findDefinerGrantViolations(sql)).toEqual([
      { name: 'public.second', line: 4, problem: '同一文件内没有配套的 revoke' },
    ])
  })

  it('INVOKER 函数与纯 revoke 的迁移不产生问题', () => {
    const invoker = `
create function public.helper() returns trigger language plpgsql as $$ begin return new; end $$;
create function public.predicate() returns boolean language sql stable as $$ select true $$;
`
    expect(findDefinerGrantViolations(invoker)).toEqual([])
    expect(findDefinerGrantViolations('revoke execute on function public.is_admin() from public;')).toEqual(
      []
    )
  })

  it('行注释与块注释里的 revoke 不算数', () => {
    const commented = revoke => `
-- 记得 ${revoke}
/* ${revoke} */
create function public.forgot() returns void
language plpgsql security definer
set search_path = public
as $$ begin null; end $$;
`
    expect(
      findDefinerGrantViolations(
        commented('revoke execute on function public.forgot() from public, anon;')
      ).map(v => v.problem)
    ).toEqual(['同一文件内没有配套的 revoke'])
  })

  it('函数体字符串里的 create function 示例不会被当成定义', () => {
    const sql = `
create function public.with_example() returns text
language plpgsql security definer
set search_path = public
as $$
begin
  return 'create function public.fake() returns void security definer';
end;
$$;
revoke execute on function public.with_example() from public, anon;
`
    expect(findDefinerGrantViolations(sql)).toEqual([])
  })

  it('顶层字符串字面量里的 create function 不算定义', () => {
    const sql = `
insert into docs(body) values ('create function public.fake() returns void language plpgsql security definer');
`
    expect(findDefinerGrantViolations(sql)).toEqual([])
  })
})

describe('GRANDFATHERED_VERSION', () => {
  it('只约束 0042 之后的新迁移', () => {
    expect(GRANDFATHERED_VERSION).toBe('0042')
    expect('0043' > GRANDFATHERED_VERSION).toBe(true)
    expect('0042' > GRANDFATHERED_VERSION).toBe(false)
  })
})

describe('checkMigrations', () => {
  const dirs = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const check = files => {
    const dir = mkdtempSync(join(tmpdir(), 'check-migrations-'))
    dirs.push(dir)
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql)
    return checkMigrations(dir).errors
  }

  it('版本号重复、文件名不合规与 $$ 不配对都会报错', () => {
    const errors = check({
      '0043_a.sql': 'select 1;',
      '0043_b.sql': 'select 2;',
      '0044_c.sql': 'select $$;',
      'notes.sql': 'select 3;',
    })
    expect(errors).toHaveLength(3)
    expect(errors[0]).toMatch(/迁移文件名不符合.*notes\.sql/)
    expect(errors[1]).toMatch(/版本号 0043 重复:0043_a\.sql、0043_b\.sql/)
    expect(errors[2]).toMatch(/0044_c\.sql 的 `\$\$` 个数为奇数\(1\)/)
  })

  it('授权契约只约束 0042 之后的新迁移', () => {
    const legacyDefiner = `
create function public.admin_thing() returns void
language plpgsql security definer
as $$ begin null; end $$;
`
    expect(check({ '0042_legacy.sql': legacyDefiner })).toEqual([])
    expect(check({ '0043_new.sql': legacyDefiner })).toEqual([
      expect.stringMatching(/0043_new\.sql:2 SECURITY DEFINER 函数 public\.admin_thing 没有固定 search_path/),
      expect.stringMatching(
        /0043_new\.sql:2 SECURITY DEFINER 函数 public\.admin_thing 同一文件内没有配套的 revoke/
      ),
    ])
  })
})

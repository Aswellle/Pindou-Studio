#!/usr/bin/env node
/**
 * Supabase 迁移文件静态检查:版本号唯一 + $$ 配对 + 新增 DEFINER 函数的授权契约
 *
 * 1) `supabase db push` 把文件名前缀 <version> 作为 supabase_migrations.schema_migrations
 *    的主键写入;两个文件共用同一版本号时,第二条记录的 INSERT 会主键冲突
 *    (SQLSTATE 23505, duplicate key value violates unique constraint "schema_migrations_pkey"),
 *    整个 push 失败。
 * 2) 函数体必须用 `as $$ ... $$;` 包住;缺少开头的 `as $$`(如 0014 曾经的样子)会让
 *    plpgsql 主体被当成裸 SQL 解析,执行时报语法错误 —— $$ 个数为奇数即是这种缺陷。
 * 3) Supabase 对 public 下新建的函数默认把 EXECUTE 授予 anon / authenticated / service_role,
 *    只写 `revoke ... from public` 拦不住 anon(0043 之前有 7 个管理函数因此对匿名角色
 *    开放)。所以 0042 之后的新迁移里,每个 SECURITY DEFINER 函数都必须固定 search_path,
 *    并在同文件内有点名 anon 的 revoke —— 先收回默认授权,再按需 grant。
 *    按函数名匹配,不比对参数类型;函数体内用 execute 动态创建的函数不在检查范围内。
 *
 * 退出码 0 = 通过,1 = 有重复版本号、文件名不合规、$$ 不配对或授权契约不满足。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = resolve(__dirname, '../supabase/migrations')

/** 此版本及之前的迁移按当时的事实处理(授权已由 0043 统一收紧),只检查之后的新文件。 */
export const GRANDFATHERED_VERSION = '0042'

const IDENTIFIER = '(?:"[^"]+"|[\\w.]+)'
const CREATE_FUNCTION_RE = new RegExp(
  `create\\s+(?:or\\s+replace\\s+)?function\\s+(${IDENTIFIER})\\s*\\(`,
  'gi'
)

/** 去掉引号并补上默认 schema:`"Foo"` → `public.foo`,与 revoke 语句里的写法对齐。 */
function qualify(name) {
  const bare = name.replace(/"/g, '').toLowerCase()
  return bare.includes('.') ? bare : `public.${bare}`
}

/**
 * 把注释、单引号字符串和 `$$` 函数体抹成等长空白(保留换行,行号与原文一致),只留
 * `$tag$` 定界符 —— 函数体或字符串里举的 SQL 例子不会被当成语句。双引号标识符原样保留。
 */
function maskCommentsAndBodies(sql) {
  const blank = text => text.replace(/[^\n]/g, ' ')
  let out = ''
  let i = 0
  while (i < sql.length) {
    const dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64))
    let close
    if (sql.startsWith('--', i)) {
      close = sql.indexOf('\n', i)
      close = close === -1 ? sql.length : close
      out += blank(sql.slice(i, close))
    } else if (sql.startsWith('/*', i)) {
      close = sql.indexOf('*/', i + 2)
      close = close === -1 ? sql.length : close + 2
      out += blank(sql.slice(i, close))
    } else if (sql[i] === "'") {
      close = i + 1
      while (close < sql.length) {
        if (sql[close] === "'" && sql[close + 1] !== "'") break
        close += sql[close] === "'" ? 2 : 1
      }
      close = Math.min(close + 1, sql.length)
      out += blank(sql.slice(i, close))
    } else if (dollar) {
      const tag = dollar[0]
      const at = sql.indexOf(tag, i + tag.length)
      const bodyEnd = at === -1 ? sql.length : at
      out += tag + blank(sql.slice(i + tag.length, bodyEnd)) + (at === -1 ? '' : tag)
      close = at === -1 ? sql.length : at + tag.length
    } else if (sql[i] === '"') {
      close = sql.indexOf('"', i + 1)
      while (close !== -1 && sql[close + 1] === '"') close = sql.indexOf('"', close + 2)
      close = close === -1 ? sql.length : close + 1
      out += sql.slice(i, close)
    } else {
      close = i + 1
      out += sql[i]
    }
    i = close
  }
  return out
}

/**
 * 文件里各函数被哪些 revoke 语句覆盖:`any` = 任意 revoke,`withAnon` = `from` 后点名 anon 的。
 * 语句按分号切分 —— 函数体已抹平,剩下的分号都是语句边界,匹配不会跨到相邻语句上。
 */
function findRevokes(code) {
  const any = new Set()
  const withAnon = new Set()
  const onFunctionRe = new RegExp(`\\bon\\s+function\\s+(?:if\\s+exists\\s+)?(${IDENTIFIER})\\s*\\(`, 'i')
  for (const statement of code.split(';')) {
    if (!/^\s*revoke\b/i.test(statement)) continue
    const target = onFunctionRe.exec(statement)
    if (!target) continue
    const key = qualify(target[1])
    any.add(key)
    if (/\bfrom\b[\s\S]*\banon\b/i.test(statement.slice(target.index + target[0].length))) {
      withAnon.add(key)
    }
  }
  return { any, withAnon }
}

/**
 * 找出迁移里 SECURITY DEFINER 函数不符合授权契约的地方:
 *   · 头部没有 `set search_path = ...`(可被临时 schema 劫持对象解析);
 *   · 同一文件里没有点名 anon 的 `revoke ... on function <name>(`(默认授权留在 anon 手上)。
 * INVOKER 函数不检查:它们以调用方权限运行,风险面不同。
 */
export function findDefinerGrantViolations(sql) {
  const code = maskCommentsAndBodies(sql)
  const revokes = findRevokes(code)
  const violations = []
  for (const match of code.matchAll(CREATE_FUNCTION_RE)) {
    const rest = code.slice(match.index)
    // 头部 = 从 create 到函数体开头(as $tag$)或第一个分号,取先出现者
    const bodyOpen = /\bas\s+(\$[A-Za-z_]*\$)/i.exec(rest)
    const semi = rest.indexOf(';') === -1 ? rest.length : rest.indexOf(';')
    const headerEnd = bodyOpen && bodyOpen.index < semi ? bodyOpen.index : semi
    const header = rest.slice(0, headerEnd)
    if (!/security\s+definer/i.test(header)) continue
    const name = match[1].replace(/"/g, '')
    const line = code.slice(0, match.index).split('\n').length
    if (!/set\s+search_path\s*=/i.test(header)) {
      violations.push({ name, line, problem: '没有固定 search_path' })
    }
    const key = qualify(match[1])
    if (revokes.withAnon.has(key)) continue
    violations.push({
      name,
      line,
      problem: revokes.any.has(key) ? 'revoke 没有点名 anon' : '同一文件内没有配套的 revoke',
    })
  }
  return violations
}

/** 检查一个迁移目录,返回文件列表与全部问题的文案(空数组 = 通过)。 */
export function checkMigrations(dir) {
  const files = readdirSync(dir)
    .filter(f => f.endsWith('.sql'))
    .sort()
  const errors = []
  const byVersion = new Map()

  for (const file of files) {
    const match = file.match(/^(\d+)_(.+)\.sql$/)
    if (!match) {
      errors.push(`❌ 迁移文件名不符合 <version>_<name>.sql:${file}`)
      continue
    }
    const [, version] = match
    if (!byVersion.has(version)) byVersion.set(version, [])
    byVersion.get(version).push(file)
  }

  for (const [version, group] of byVersion) {
    if (group.length > 1) {
      errors.push(
        `❌ 版本号 ${version} 重复:${group.join('、')} —— supabase db push 会因 schema_migrations 主键冲突(23505)失败`
      )
    }
  }

  for (const file of files) {
    const sql = readFileSync(resolve(dir, file), 'utf8')
    const dollarQuotes = sql.match(/\$\$/g)?.length ?? 0
    if (dollarQuotes % 2 !== 0) {
      errors.push(
        `❌ ${file} 的 \`$$\` 个数为奇数(${dollarQuotes})—— 函数体缺少 \`as $$\` 开头或 \`$$;\` 结尾,执行会报语法错误`
      )
    }
    const version = file.slice(0, file.indexOf('_'))
    if (Number(version) > Number(GRANDFATHERED_VERSION)) {
      for (const { name, line, problem } of findDefinerGrantViolations(sql)) {
        errors.push(
          `❌ ${file}:${line} SECURITY DEFINER 函数 ${name} ${problem} —— ` +
            'Supabase 默认让 anon / authenticated 可执行新函数,必须点名 anon 显式 revoke 并固定 search_path'
        )
      }
    }
  }
  return { files, errors }
}

function main() {
  const { files, errors } = checkMigrations(MIGRATIONS_DIR)
  for (const error of errors) console.error(error)
  if (errors.length === 0) {
    console.log(
      `✅ ${files.length} 个迁移文件:版本号唯一、\`$$\` 配对完整,${GRANDFATHERED_VERSION} 之后新增的 DEFINER 函数均已固定 search_path 并收回 anon 的执行权限`
    )
  }
  process.exit(errors.length > 0 ? 1 : 0)
}

// 作为命令执行时才跑检查;被测试 import 时只暴露纯函数
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

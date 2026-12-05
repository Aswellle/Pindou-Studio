// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SENTINEL_ENV_NAMES,
  SENTINEL_PREFIX,
  collectSentinels,
  githubEnvBlock,
  readSecretValuesFromEnvFile,
  scanBuild,
} from './check-build-secrets.mjs'

/**
 * 构建产物泄密扫描的单元测试。
 *
 * 全部使用合成数据:哨兵是 SENTINEL_ 假值,JWT 是本地拼的未签名字符串,不涉及任何真实密钥。
 * 除了「能查出」,还锁两件同样重要的事 —— 不误报公开信息(anon key / publishable key /
 * Turnstile 站点密钥),以及输出里绝不出现命中的内容本身。
 */

const SCRIPT = fileURLToPath(new URL('./check-build-secrets.mjs', import.meta.url))

let dist = ''
beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'build-secrets-'))
})
afterEach(() => {
  rmSync(dist, { recursive: true, force: true })
})

function write(rel, content) {
  const full = join(dist, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
}

const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url')
/** 拼一个形态与 PostgREST 一致的未签名 JWT,签名段是 43 个固定字符。 */
const jwtWithRole = role =>
  `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role, iss: 'supabase', iat: 1700000000 })}.${'S'.repeat(43)}`

const fakeEnv = (extra = {}) =>
  Object.fromEntries(
    SENTINEL_ENV_NAMES.map(name => [name, `${SENTINEL_PREFIX}${name}_DO_NOT_SHIP`]).concat(
      Object.entries(extra)
    )
  )

describe('scanBuild · 哨兵值', () => {
  it('产物里出现哨兵值即报出,且只给文件名与变量名', () => {
    write('assets/a.js', 'const u="SENTINEL_SUPABASE_URL_DO_NOT_SHIP";console.log(u)')
    write('assets/b.js', 'const clean=1')
    const { files, findings } = scanBuild({
      distDir: dist,
      sentinels: new Map([['SUPABASE_URL', 'SENTINEL_SUPABASE_URL_DO_NOT_SHIP']]),
    })
    expect(files).toBe(2)
    expect(findings).toEqual([{ file: 'assets/a.js', kind: 'sentinel', id: 'SUPABASE_URL', offset: 9 }])
  })

  it('值里含引号时,按字面量转义后的写法也能查到', () => {
    const value = 'ab"cd\\ef-0123456789'
    write('assets/a.js', `const p=${JSON.stringify(value)}`)
    const { findings } = scanBuild({ distDir: dist, sentinels: new Map([['SUPABASE_SECRET_KEYS', value]]) })
    expect(findings.map(f => f.id)).toEqual(['SUPABASE_SECRET_KEYS'])
  })

  it('二进制文件按字节比对', () => {
    const value = `${SENTINEL_PREFIX}POSTGRES_PASSWORD_DO_NOT_SHIP`
    const buf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
      Buffer.from(value),
      Buffer.from([0x00, 0xff]),
    ])
    write('og/card.png', buf)
    const { findings } = scanBuild({ distDir: dist, sentinels: new Map([['POSTGRES_PASSWORD', value]]) })
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toBe('og/card.png')
  })
})

describe('scanBuild · 密钥特征', () => {
  // 令牌形态的夹具在运行时拼接:源码里一旦出现完整的令牌字面量,GitHub 的 push protection
  // 与密钥扫描就会把它当成真实凭据拦下
  const stitch = (...parts) => parts.join('')
  const cases = [
    ['supabase-secret-key', 'const k="sb_secret_0123456789abcdef0123456789abcdef"'],
    ['supabase-access-token', `token=${stitch('sbp', '_0123456789abcdef0123456789abcdef01234567')}`],
    ['private-key-block', '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'],
    ['aws-access-key', 'accessKeyId=AKIAABCDEFGHIJKLMNOP'],
    ['github-token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['stripe-live-key', 'sk_live_abcdefghijklmnop0123'],
    ['slack-token', stitch('xox', 'b-123456789012-abcdefghijklmnop')],
    ['google-api-key', 'AIzaSyA1234567890abcdefghijklmnopqrstuv'],
    ['url-credentials', 'postgres://postgres:s3cr3t-Passw0rd@db.example.supabase.co:5432/postgres'],
    ['privileged-jwt', `key="${jwtWithRole('service_role')}"`],
    ['privileged-jwt', `key="${jwtWithRole('supabase_admin')}"`],
  ]

  for (const [id, content] of cases) {
    it(`查出 ${id}`, () => {
      write('assets/a.js', `before\n${content}\nafter`)
      const { findings } = scanBuild({ distDir: dist })
      expect(findings.map(f => f.id)).toContain(id)
    })
  }

  it('公开信息不误报:anon key、publishable key、Turnstile 站点密钥、无口令连接串', () => {
    write(
      'assets/index.js',
      [
        `url="https://gccrwnepwtpcsiqowzro.supabase.co"`,
        `anon="${jwtWithRole('anon')}"`,
        `pub="sb_publishable_0123456789abcdef-0123-4567-89ab-0123456789ab"`,
        `turnstile="0x4AAAAAAAabcdefghijklmnopqrstuv"`,
        `pooler="postgres://postgres.gccrwnepwtpcsiqowzro:5432/postgres"`,
        `repo="https://github.com/Aswellle/Pindou-Studio"`,
        `text="私密金钥 private key 与密码 password 是两个词"`,
      ].join('\n')
    )
    const { findings } = scanBuild({ distDir: dist })
    expect(findings).toEqual([])
  })
})

describe('collectSentinels', () => {
  it('严格模式:清单齐全且都是哨兵时没有问题', () => {
    const { sentinels, problems } = collectSentinels({ env: fakeEnv(), requireAll: true })
    expect(problems).toEqual([])
    expect([...sentinels.keys()].sort()).toEqual([...SENTINEL_ENV_NAMES].sort())
  })

  it('严格模式:缺变量或出现真实值都算配置错误', () => {
    const env = fakeEnv()
    delete env.SUPABASE_SECRET_KEY
    env.SUPABASE_SERVICE_ROLE_KEY = 'eyJhbGciOiJIUzI1NiJ9.real-looking-value.abcdefghijklmnopqrstuv'
    const { sentinels, problems } = collectSentinels({ env, requireAll: true })
    expect(problems).toEqual([
      'SUPABASE_SECRET_KEY 未设置:CI 必须先用 --write-github-env 注入哨兵',
      'SUPABASE_SERVICE_ROLE_KEY 的值不是哨兵:CI 里不应出现真实密钥',
    ])
    expect(sentinels.has('SUPABASE_SERVICE_ROLE_KEY')).toBe(false)
    expect(problems.join('\n')).not.toContain('real-looking-value')
  })

  it('非严格模式:只比对名字像机密的变量,URL / anon key 不参与', () => {
    const env = fakeEnv()
    const { sentinels, problems } = collectSentinels({ env })
    expect(problems).toEqual([])
    expect([...sentinels.keys()].sort()).toEqual([
      'POSTGRES_PASSWORD',
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_SECRET_KEY',
      'SUPABASE_SECRET_KEYS',
      'SUPABASE_SERVICE_ROLE_KEY',
      'TURNSTILE_SECRET_KEY',
    ])
  })

  it('--write-github-env 的输出可直接作为 CI 环境块使用', () => {
    const env = Object.fromEntries(
      githubEnvBlock()
        .split('\n')
        .map(line => line.split(/=(.*)/s))
    )
    expect(Object.keys(env).sort()).toEqual([...SENTINEL_ENV_NAMES].sort())
    for (const value of Object.values(env)) expect(value.startsWith(SENTINEL_PREFIX)).toBe(true)
    expect(collectSentinels({ env, requireAll: true }).problems).toEqual([])
  })
})

describe('readSecretValuesFromEnvFile', () => {
  it('只取机密类变量:去掉成对引号、还原转义,跳过占位符并记下名字', () => {
    const content = [
      'VERCEL_ENV="production"',
      'VITE_SUPABASE_URL=https://example.supabase.co',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY=public-value-abcdefghijklmnop',
      'SUPABASE_SECRET_KEY="sb_secret_0123456789-abcdefghijklmnop"',
      'SUPABASE_SECRET_KEYS="{\\"ref\\":\\"sb_secret_0123456789-qrstuvwxyz\\"}"',
      "POSTGRES_PASSWORD='p@ss-0123456789'",
      'export SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.long-enough-value.abc',
      'POSTGRES_PASSWORD="[SENSITIVE]"',
      'SUPABASE_ACCESS_TOKEN="short"',
      // 连接串变量名字不像机密:按名过滤直接忽略;真带了口令时由 url-credentials 特征负责
      'POSTGRES_URL="[SENSITIVE]"',
      '# SUPABASE_SECRET_KEYS=commented-out-0123456789',
    ].join('\n')
    const { values, skipped } = readSecretValuesFromEnvFile(content)
    expect([...values.keys()]).toEqual([
      'SUPABASE_SECRET_KEY',
      'SUPABASE_SECRET_KEYS',
      'POSTGRES_PASSWORD',
      'SUPABASE_SERVICE_ROLE_KEY',
    ])
    expect(values.get('SUPABASE_SECRET_KEYS')).toBe('{"ref":"sb_secret_0123456789-qrstuvwxyz"}')
    expect(values.get('POSTGRES_PASSWORD')).toBe('p@ss-0123456789')
    expect(skipped).toEqual(['POSTGRES_PASSWORD', 'SUPABASE_ACCESS_TOKEN'])
  })
})

describe('命令行', () => {
  const run = (args, env) =>
    spawnSync(process.execPath, [SCRIPT, '--dist', dist, ...args], { encoding: 'utf8', env })

  it('--require-sentinels 未注入哨兵时退出码 2,而不是静默通过', () => {
    write('assets/index.js', 'const clean=1')
    const res = run(['--require-sentinels'])
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('未设置')
  })

  it('注入哨兵后:干净产物通过,泄露产物失败且输出不含机密内容', () => {
    write('assets/index.js', 'const clean=1')
    const ok = run(['--require-sentinels'], fakeEnv(process.env))
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain('通过')

    const secret = `${SENTINEL_PREFIX}SUPABASE_SECRET_KEY_DO_NOT_SHIP`
    write('assets/leak.js', `const s="${secret}"`)
    const bad = run(['--require-sentinels'], fakeEnv(process.env))
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('LEAK  assets/leak.js  sentinel:SUPABASE_SECRET_KEY')
    expect(bad.stdout + bad.stderr).not.toContain(secret)
  })

  it('产物目录不存在时退出码 2', () => {
    rmSync(dist, { recursive: true, force: true })
    const missing = run([])
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('找不到构建产物目录')
  })

  it('--write-github-env 输出 KEY=哨兵 行,不扫描任何文件', () => {
    const res = spawnSync(process.execPath, [SCRIPT, '--write-github-env'], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('SUPABASE_SECRET_KEY=SENTINEL_SUPABASE_SECRET_KEY_DO_NOT_SHIP\n')
    expect(res.stdout).not.toContain('扫描')
  })
})

describe('CI 接线', () => {
  const read = rel =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const CI = read('../.github/workflows/ci.yml')
  const start = CI.indexOf('build-and-test:')
  const end = CI.indexOf('  # ── CSP 审计')
  const job = CI.slice(start, end === -1 ? undefined : end)

  it('构建前注入哨兵、构建后严格扫描,顺序不能颠倒', () => {
    expect(start).toBeGreaterThan(-1)
    const prepare = job.indexOf('--write-github-env >> "$GITHUB_ENV"')
    const build = job.indexOf('run: npm run build')
    const scan = job.indexOf('check:build-secrets -- --require-sentinels')
    expect(prepare).toBeGreaterThan(-1)
    expect(build).toBeGreaterThan(prepare)
    expect(scan).toBeGreaterThan(build)
  })

  it('哨兵来自脚本输出:注入步骤与构建步骤都不引用仓库 Secret', () => {
    const from = job.indexOf('Prepare server-secret sentinels')
    const to = job.indexOf('Scan build output for leaked server secrets')
    expect(from).toBeGreaterThan(-1)
    expect(to).toBeGreaterThan(from)
    expect(job.slice(from, to)).not.toMatch(/\$\{\{\s*secrets\./)
  })

  it('生产依赖的高危公告阻断构建,开发依赖的公告只报告', () => {
    const prod = /- name: Audit production dependencies\n\s+run: (.+)/.exec(job)
    const dev =
      /- name: Audit development dependencies \(report only\)\n\s+run: (.+)\n\s+continue-on-error: (.+)/.exec(
        job
      )
    expect(prod?.[1]).toBe('npm audit --omit=dev --audit-level=high')
    expect(dev?.[1]).toBe('npm audit --audit-level=high')
    expect(dev?.[2]).toBe('true')
  })

  it('Dependabot 同时覆盖 npm 依赖与 GitHub Actions', () => {
    const dependabot = read('../.github/dependabot.yml')
    expect(dependabot).toContain('package-ecosystem: npm')
    expect(dependabot).toContain('package-ecosystem: github-actions')
  })
})

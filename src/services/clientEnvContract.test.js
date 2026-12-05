// @vitest-environment node
// 要导入 vite 本体(loadEnv / vite.config.js),而 esbuild 在 jsdom 全局下无法初始化。
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv } from 'vite'
import viteConfig from '../../vite.config.js'

/**
 * 客户端环境变量契约 —— 浏览器包里只允许出现明确公开的配置。
 *
 * 部署环境里服务端机密与公开配置并存:Secret key、service_role key、数据库口令
 * 都以 SUPABASE_ / POSTGRES_ 命名。Vite 会把 envPrefix 命中的变量全部纳入
 * import.meta.env,所以这里锁三件事:
 *   1. vite.config.js 的 envPrefix 只有 VITE_;
 *   2. 按该前缀解析环境时,服务端命名的变量不在结果里 —— 用哨兵值实测,并反向
 *      验证「加回 SUPABASE_ 前缀就会暴露」,保证断言本身能检出回归;
 *   3. src/ 里每一处 import.meta.env.X 都在公开白名单内,且没有整体读取
 *      import.meta.env 的写法(那会把全部命中变量序列化进包)。
 */

const ROOT = join(process.cwd())
const SRC = join(ROOT, 'src')

/** 允许出现在浏览器代码里的环境变量(其余一律视为服务端配置)。 */
const PUBLIC_CLIENT_ENV = [
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PROXY',
  'VITE_TURNSTILE_SITE_KEY',
]
/** Vite 内置成员,与部署环境变量无关。 */
const VITE_BUILTINS = ['MODE', 'BASE_URL', 'DEV', 'PROD', 'SSR']

/** 部署环境里真实存在的服务端 / 旧命名变量,任何一处都不得进入客户端。 */
const SERVER_ONLY_ENV = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEYS',
  'SUPABASE_ACCESS_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'POSTGRES_PASSWORD',
  'POSTGRES_URL',
  'TURNSTILE_SECRET_KEY',
]

/** 在隔离的 envDir(空目录)下解析:只受 process.env 影响,不读本机 .env.local。 */
function resolveClientEnv(prefixes, names) {
  const dir = mkdtempSync(join(tmpdir(), 'client-env-'))
  const saved = new Map()
  try {
    for (const name of names) {
      saved.set(name, process.env[name])
      process.env[name] = `SENTINEL_${name}`
    }
    return loadEnv('production', dir, prefixes)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

function listSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') listSourceFiles(full, out)
    } else if (/\.(js|jsx|mjs|ts|tsx)$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('客户端环境变量契约', () => {
  it('vite.config.js 的 envPrefix 只放行 VITE_', () => {
    expect(viteConfig.envPrefix).toEqual(['VITE_'])
  })

  it('按 envPrefix 解析时,服务端变量不进入客户端环境', () => {
    const names = [...PUBLIC_CLIENT_ENV, ...SERVER_ONLY_ENV]
    const env = resolveClientEnv(viteConfig.envPrefix, names)

    const exposed = Object.keys(env)
    for (const name of SERVER_ONLY_ENV) {
      expect(exposed, `${name} 不应出现在客户端环境`).not.toContain(name)
    }
    expect(exposed.every(name => name.startsWith('VITE_'))).toBe(true)
    for (const name of PUBLIC_CLIENT_ENV) {
      expect(env[name], `${name} 应照常可用`).toBe(`SENTINEL_${name}`)
    }
  })

  it('反向对照:envPrefix 一旦含 SUPABASE_,Secret key 就会暴露', () => {
    const env = resolveClientEnv([...viteConfig.envPrefix, 'SUPABASE_'], SERVER_ONLY_ENV)
    expect(env.SUPABASE_SECRET_KEY).toBe('SENTINEL_SUPABASE_SECRET_KEY')
  })

  it('src/ 只读取白名单内的环境变量,且不整体读取 import.meta.env', () => {
    const propAccess = /import\.meta\.env\.([A-Za-z_$][\w$]*)/g
    // 后面不是「.标识符」:整体对象 / 动态下标,会把全部命中变量带进包
    const wholeObject = /import\.meta\.env(?![.\w$])/
    const violations = []

    for (const file of listSourceFiles(SRC)) {
      const source = readFileSync(file, 'utf8')
      const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/')
      for (const [, name] of source.matchAll(propAccess)) {
        if (!PUBLIC_CLIENT_ENV.includes(name) && !VITE_BUILTINS.includes(name)) {
          violations.push(`${rel}: import.meta.env.${name} 不在公开白名单内`)
        }
      }
      if (wholeObject.test(source)) violations.push(`${rel}: 整体读取 import.meta.env`)
    }

    expect(violations).toEqual([])
  })
})

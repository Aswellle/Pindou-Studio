// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROUTES,
  MOBILE_ROUTES,
  groupViolations,
  readReportOnlyPolicy,
  sanitizeUri,
} from './csp-audit.mjs'

/**
 * csp-audit 的纯函数部分。真实浏览器那一轮由 `npm run csp:audit -- --base <url>` 完成,
 * 这里只锁输出脱敏(绝不带出查询串)与策略读取。
 */

describe('sanitizeUri', () => {
  it('去掉查询串与片段,只留协议、主机与路径', () => {
    expect(sanitizeUri('https://example.supabase.co/rest/v1/templates?select=*&apikey=public')).toBe(
      'https://example.supabase.co/rest/v1/templates'
    )
    expect(sanitizeUri('wss://example.supabase.co/realtime/v1/websocket?vsn=2.0.0#frag')).toBe(
      'wss://example.supabase.co/realtime/v1/websocket'
    )
    expect(sanitizeUri('https://example.supabase.co')).toBe('https://example.supabase.co/')
  })

  it('CSP 关键字与相对地址:保留关键字,相对地址去掉查询串', () => {
    expect(sanitizeUri('inline')).toBe('inline')
    expect(sanitizeUri('eval')).toBe('eval')
    expect(sanitizeUri('/assets/app.js?v=1')).toBe('/assets/app.js')
    expect(sanitizeUri('')).toBe('')
    expect(sanitizeUri(undefined)).toBe('')
  })

  it('data: / blob: 只留关键字,不带出可能内嵌的内容', () => {
    expect(sanitizeUri('data:text/plain;base64,c2VjcmV0')).toBe('data')
    expect(sanitizeUri('blob:https://example.com/8f3a-uuid')).toBe('blob')
    expect(sanitizeUri('about:blank?x=1')).toBe('about:')
  })
})

describe('readReportOnlyPolicy', () => {
  it('只读全局响应头块里的那条 Report-Only 策略', () => {
    const vercel = {
      headers: [
        {
          source: '/login',
          headers: [{ key: 'Content-Security-Policy-Report-Only', value: 'default-src x' }],
        },
        {
          source: '/(.*)',
          headers: [
            { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
            { key: 'Content-Security-Policy-Report-Only', value: "default-src 'self'" },
          ],
        },
      ],
    }
    expect(readReportOnlyPolicy(vercel)).toBe("default-src 'self'")
  })

  it('没有全局 Report-Only 策略时返回 null,而不是抛错', () => {
    expect(readReportOnlyPolicy({ headers: [{ source: '/(.*)', headers: [] }] })).toBeNull()
    expect(readReportOnlyPolicy({})).toBeNull()
  })
})

describe('groupViolations', () => {
  it('按「指令 + 被拦来源 + 脚本位置」归并,路由去重并排序', () => {
    const groups = groupViolations([
      { directive: 'script-src-attr', blocked: 'inline', source: 'index', line: 326, route: '/faq' },
      { directive: 'connect-src', blocked: 'https://a.example.com', source: 'vendor', line: 7, route: '/' },
      { directive: 'script-src-attr', blocked: 'inline', source: 'index', line: 326, route: '/faq' },
      { directive: 'script-src-attr', blocked: 'inline', source: 'index', line: 326, route: '/colors' },
    ])
    expect(groups.map(group => [group.directive, group.routes])).toEqual([
      ['connect-src', ['/']],
      ['script-src-attr', ['/faq', '/colors']],
    ])
  })

  it('没有事件时返回空数组', () => {
    expect(groupViolations([])).toEqual([])
  })
})

describe('路由清单', () => {
  it('默认路由非空、无重复、都以 / 开头', () => {
    expect(DEFAULT_ROUTES.length).toBeGreaterThan(10)
    expect(new Set(DEFAULT_ROUTES).size).toBe(DEFAULT_ROUTES.length)
    expect(DEFAULT_ROUTES.every(route => route.startsWith('/'))).toBe(true)
  })

  it('移动端复检的路由是默认清单的子集,并覆盖创建主线', () => {
    expect(MOBILE_ROUTES.every(route => DEFAULT_ROUTES.includes(route))).toBe(true)
    expect(MOBILE_ROUTES).toContain('/create/image')
    expect(MOBILE_ROUTES).toContain('/editor')
  })
})

describe('CI 接线', () => {
  const CI = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')
  const start = CI.indexOf('csp-audit:')
  const end = CI.indexOf('  # ── IndexNow')
  const job = CI.slice(start, end === -1 ? undefined : end)

  it('先起本地 preview,再用真实浏览器审计,顺序不能颠倒', () => {
    expect(start).toBeGreaterThan(-1)
    const preview = job.indexOf('npx vite preview --port 4173')
    const audit = job.indexOf('npm run csp:audit -- --base http://localhost:4173')
    expect(preview).toBeGreaterThan(-1)
    expect(audit).toBeGreaterThan(preview)
  })

  it('审计 job 不依赖其他 job,也不引用仓库 Secret', () => {
    expect(job).not.toMatch(/\bneeds:/)
    expect(job).not.toMatch(/\$\{\{\s*secrets\./)
  })
})

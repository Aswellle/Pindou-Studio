import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isKnownPath } from './seoPath'

/**
 * 安全响应头契约(vercel.json 全局响应头)。
 *
 *   · 强制执行的 CSP 只保留四条已被线上验证无副作用的指令;
 *   · Report-Only 的 CSP 是将来要强制执行的那一份,这里把它和代码绑在一起:
 *     内联引导脚本的 sha256 必须等于 index.html 里的原文,两个内联事件属性的哈希
 *     必须等于 index.html / vite.config.js(asyncAppCss)里的原文 —— 改了脚本而没
 *     更新哈希,测试直接失败;外部主机必须是登记过的,且 Supabase 主机与 /sb 反代
 *     的目标保持同源同主机;
 *   · Permissions-Policy 只关掉站点确定用不到的能力。
 *
 * 策略与代码是否真的吻合,由 scripts/csp-audit.mjs 用浏览器实测。
 */

const ROOT = join(process.cwd())
const VERCEL = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8'))
const INDEX = readFileSync(join(ROOT, 'index.html'), 'utf8')
const VITE = readFileSync(join(ROOT, 'vite.config.js'), 'utf8')

function globalHeader(key) {
  const block = VERCEL.headers.find(item => item.source === '/(.*)')
  return block.headers.find(header => header.key.toLowerCase() === key.toLowerCase())?.value ?? null
}

/** "a 'self' x; b 'none'" → Map { a → ['self', 'x'], b → ['none'] } */
function parseDirectives(policy) {
  const map = new Map()
  for (const directive of policy.split(';')) {
    const [name, ...tokens] = directive.trim().split(/\s+/)
    if (name) map.set(name, tokens)
  }
  return map
}

const sha256 = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

/** index.html 里会被执行的内联脚本(JSON-LD 数据块不算)。 */
const inlineScripts = () =>
  [...INDEX.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attrs]) => !/\bsrc=/.test(attrs) && !/application\/ld\+json/.test(attrs))
    .map(([, , body]) => body)

/** index.html 里写成属性的内联事件处理器(onclick 等)。 */
const inlineHandlers = () => [...INDEX.matchAll(/\son[a-z]+="([^"]*)"/g)].map(([, body]) => body)

/** asyncAppCss() 在构建期写到样式表 <link> 上的 onload 处理器。 */
const cssOnloadBody = () => /onload="([^"]+)"/.exec(VITE)?.[1] ?? null

/** 策略里允许出现的外部主机及理由;新增主机必须先在这里登记。 */
const EXTERNAL_HOSTS = new Map([
  ['https://challenges.cloudflare.com', '联系我们页的 Turnstile 人机验证(脚本 / iframe / 接口)'],
  ['https://vitals.vercel-insights.com', 'Vercel Speed Insights 的上报端点'],
])

const sbProxyTarget = VERCEL.rewrites.find(rule => rule.source === '/sb/:path*')?.destination
const sbHost = sbProxyTarget ? new URL(sbProxyTarget).host : null

const enforced = parseDirectives(globalHeader('content-security-policy') ?? '')
const reportOnly = parseDirectives(globalHeader('content-security-policy-report-only') ?? '')

describe('强制执行的 CSP', () => {
  it('保留线上已验证的四条指令,且不含通配或 unsafe-*', () => {
    expect(enforced.get('frame-ancestors')).toEqual(["'none'"])
    expect(enforced.get('object-src')).toEqual(["'none'"])
    expect(enforced.get('base-uri')).toEqual(["'self'"])
    expect(enforced.get('form-action')).toEqual(["'self'"])
    const tokens = [...enforced.values()].flat()
    expect(tokens).not.toContain('*')
    expect(tokens.some(token => /unsafe/.test(token))).toBe(false)
  })

  it('其余基础安全头齐全', () => {
    expect(globalHeader('x-frame-options')).toBe('DENY')
    expect(globalHeader('x-content-type-options')).toBe('nosniff')
    expect(globalHeader('referrer-policy')).toBe('strict-origin-when-cross-origin')
  })
})

describe('Report-Only 的 CSP(将来强制执行的那一份)', () => {
  it('frame-ancestors 只出现在强制执行的头里 —— Report-Only 下它不生效', () => {
    expect(reportOnly.has('frame-ancestors')).toBe(false)
  })

  it('默认同源,并保留强制的基线指令', () => {
    expect(reportOnly.get('default-src')).toEqual(["'self'"])
    expect(reportOnly.get('base-uri')).toEqual(["'self'"])
    expect(reportOnly.get('object-src')).toEqual(["'none'"])
    expect(reportOnly.get('form-action')).toEqual(["'self'"])
  })

  it('script-src:同源 + index.html 内联引导脚本的精确哈希,不放 unsafe-inline / unsafe-eval', () => {
    const tokens = reportOnly.get('script-src')
    expect(tokens).toContain("'self'")
    expect(tokens).not.toContain("'unsafe-inline'")
    expect(tokens).not.toContain("'unsafe-eval'")
    const hashes = tokens.filter(token => token.startsWith("'sha256-")).sort()
    expect(hashes).toEqual(inlineScripts().map(sha256).sort())
    // 改了内联脚本却没更新哈希时,这里直接暴露是哪一段
    expect(inlineScripts().length).toBeGreaterThan(0)
  })

  it('script-src-attr:只用 unsafe-hashes 精确放行两个已知的内联事件属性', () => {
    const tokens = reportOnly.get('script-src-attr')
    expect(tokens[0]).toBe("'unsafe-hashes'")
    expect(tokens).not.toContain("'unsafe-inline'")
    const expected = [...inlineHandlers().map(sha256), sha256(cssOnloadBody() ?? '')].sort()
    expect(tokens.slice(1).sort()).toEqual(expected)
  })

  it('style-src:同源 + unsafe-inline(组件级 <style> 与 React 运行时注入的样式元素),不引入外部主机', () => {
    expect(reportOnly.get('style-src')).toEqual(["'self'", "'unsafe-inline'"])
  })

  it('外部主机都必须登记过,Supabase 主机与 /sb 反代目标一致', () => {
    expect(sbHost, 'vercel.json 需要有 /sb/:path* 反代').toBeTruthy()
    const allowed = new Set([...EXTERNAL_HOSTS.keys(), `https://${sbHost}`, `wss://${sbHost}`])
    const external = [...reportOnly.values()].flat().filter(token => /^(https?|wss):\/\//.test(token))
    expect(external.length).toBeGreaterThan(0)
    for (const host of external) expect(allowed.has(host), `未登记的外部主机 ${host}`).toBe(true)
  })

  it('图片、字体、Worker、iframe、manifest 的许可范围', () => {
    expect(reportOnly.get('img-src')).toEqual(["'self'", 'data:', 'blob:', `https://${sbHost}`])
    expect(reportOnly.get('font-src')).toEqual(["'self'", 'data:'])
    // Worker 与 fetch(blob:) —— 图片转拼豆用 fetch 读取预览图 blob,归 connect-src 管
    expect(reportOnly.get('worker-src')).toEqual(["'self'", 'blob:'])
    expect(reportOnly.get('connect-src')).toContain('blob:')
    expect(reportOnly.get('frame-src')).toEqual(['https://challenges.cloudflare.com'])
    expect(reportOnly.get('manifest-src')).toEqual(["'self'"])
  })
})

describe('Permissions-Policy', () => {
  const policy = Object.fromEntries(
    (globalHeader('permissions-policy') ?? '').split(',').map(part => {
      const [feature, value] = part.trim().split('=')
      return [feature, value]
    })
  )

  it('关闭站点确定用不到的能力', () => {
    expect(policy.geolocation).toBe('()')
    expect(policy.payment).toBe('()')
    expect(policy.usb).toBe('()')
    expect(policy.midi).toBe('()')
    expect(policy['browsing-topics']).toBe('()')
    expect(Object.values(policy)).not.toContain('*')
  })

  it('不碰摄像头、麦克风与剪贴板:拍照取色 / 分享复制属于现在或将来的功能', () => {
    expect(policy.camera).toBeUndefined()
    expect(policy.microphone).toBeUndefined()
    expect(policy['clipboard-write']).toBeUndefined()
  })
})

describe('csp-audit 的路由清单', () => {
  it('审计覆盖的路由都是站点已知路径', async () => {
    const { DEFAULT_ROUTES, MOBILE_ROUTES } = await import('../../scripts/csp-audit.mjs')
    for (const route of DEFAULT_ROUTES) {
      expect(isKnownPath(new URL(route, 'https://tangnotes.site').pathname), `未知路由 ${route}`).toBe(true)
    }
    expect(MOBILE_ROUTES.every(route => DEFAULT_ROUTES.includes(route))).toBe(true)
  })
})

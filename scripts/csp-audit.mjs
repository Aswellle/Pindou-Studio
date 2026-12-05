/**
 * CSP 审计(可重复执行)
 *
 * vercel.json 里有一条 Report-Only 的 Content-Security-Policy:它不拦截任何东西,
 * 只在浏览器控制台报告「如果强制执行会被拦下的资源」。光有它看不到全貌 —— 这里用
 * 真实浏览器逐条路由加载站点,注入同一条策略,收集 securitypolicyviolation 事件,
 * 输出去重后的违规清单:
 *
 *   · 0 条 —— 策略与当前代码一致,可以开始考虑强制执行;
 *   · >0 条 —— 每条都指明指令、被拦来源与脚本位置,按它补白名单或改代码。
 *
 * 这比等真实用户报告可靠得多:每次改动后 1 分钟内就能知道策略还准不准。
 *
 * 每轮 = 桌面端逐条路由 + 一条交互主线(图片转拼豆 → 进入编辑器 → 导出 PNG,
 * Worker / fetch(blob:) / Blob 下载这些运行时资源只有真正操作才会出现)+ 移动端复检。
 *
 * 用法:
 *   npm run preview &                                  # 先让构建产物跑起来
 *   npm run csp:audit -- --base http://localhost:4173  # 也可以指向线上
 * 可选:
 *   --policy "<策略字符串>"   临时替换 vercel.json 里的策略(试新策略时用)
 *   --routes /a,/b           只跑指定路由(Git Bash 会把开头的 / 转成 Windows 路径,
 *                             需要在命令前加 MSYS_NO_PATHCONV=1)
 *   --channel chrome|msedge|chromium   浏览器通道,默认 chrome(也可用环境变量
 *                             PLAYWRIGHT_CHANNEL / PLAYWRIGHT_EXECUTABLE 覆盖)
 *
 * 输出里不包含任何查询串与被拦脚本的内容:document-uri / blocked-uri 只保留
 * 协议、主机与路径。退出码:0 无违规,1 有违规,2 环境问题(无策略/无浏览器/流程没走完)。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(ROOT, 'package.json'))
const HEADER = 'content-security-policy-report-only'

/** 站点全部布局形态的代表路由:预渲染页、SPA 壳、内容详情、独立页、服务端兜底页。 */
export const DEFAULT_ROUTES = [
  '/',
  '/gallery',
  '/gallery/category/animal',
  '/tutorials',
  '/faq',
  '/colors',
  '/colors/coco',
  '/ironing',
  '/bead-calculator',
  '/bead-patterns',
  '/pixel-art',
  '/create/image',
  '/editor',
  '/import',
  '/login',
  '/profile',
  '/my/beads',
  '/contact',
  '/privacy',
  '/terms',
  '/share/00000000-0000-4000-8000-000000000000',
]
/** 移动端单独走一遍的路由:两端是不同的组件实现,加载的资源可能不同。 */
export const MOBILE_ROUTES = ['/', '/gallery', '/create/image', '/editor']

/** 去掉查询串与片段,只留「协议 + 主机 + 路径」;inline/eval/data 等关键字只留关键字本身。 */
export function sanitizeUri(uri) {
  if (typeof uri !== 'string' || uri === '') return ''
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)
  if (!scheme) return uri.split(/[?#]/)[0]
  if (/^(https?|wss?)$/i.test(scheme[1])) {
    try {
      const url = new URL(uri)
      return `${url.protocol}//${url.host}${url.pathname}`
    } catch {
      return uri.split(/[?#]/)[0]
    }
  }
  // data: / blob: 后面可能内嵌内容或带标识,一律只留关键字
  return /^(inline|eval|data|blob)$/i.test(scheme[1])
    ? scheme[1].toLowerCase()
    : `${scheme[1].toLowerCase()}:`
}

/** 从 vercel.json 取全局响应头里的 Report-Only 策略。 */
export function readReportOnlyPolicy(vercelJson) {
  for (const block of vercelJson.headers || []) {
    if (block.source !== '/(.*)') continue
    const header = (block.headers || []).find(h => h.key.toLowerCase() === HEADER)
    if (header) return header.value
  }
  return null
}

export function groupViolations(events) {
  const groups = new Map()
  for (const event of events) {
    const key = `${event.directive}|${event.blocked}|${event.source}:${event.line}`
    const group = groups.get(key) || { ...event, routes: [] }
    if (!group.routes.includes(event.route)) group.routes.push(event.route)
    groups.set(key, group)
  }
  return [...groups.values()].sort(
    (a, b) => a.directive.localeCompare(b.directive) || a.blocked.localeCompare(b.blocked)
  )
}

/** 在页面里登记监听:Report-Only 的违规也会派发同一个事件。 */
function installCollector() {
  window.__cspViolations = []
  const strip = uri => (typeof uri === 'string' ? uri.split(/[?#]/)[0] : uri)
  document.addEventListener('securitypolicyviolation', e => {
    window.__cspViolations.push({
      directive: e.effectiveDirective,
      blocked: strip(e.blockedURI),
      disposition: e.disposition,
      document: strip(e.documentURI),
      source: e.sourceFile ? strip(e.sourceFile).split('/').pop() : '',
      line: e.lineNumber,
    })
  })
}

async function auditRoute(context, base, route) {
  const page = await context.newPage()
  try {
    await page.goto(`${base}${route}`, { waitUntil: 'load', timeout: 45000 })
    // 等网络静下来让懒加载与云端请求都发出;超时不致命(轮询/长连接会让它永不 idle)
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
    await page.waitForTimeout(1500)
    const events = await page.evaluate(() => window.__cspViolations || [])
    return events.map(event => ({ ...event, route }))
  } catch (error) {
    return [{ directive: 'page-error', blocked: '', source: '', line: 0, route, error: error.message }]
  } finally {
    await page.close()
  }
}

/** 取走并清空当前页面累计的违规事件。 */
const takeEvents = page =>
  page.evaluate(() => {
    const events = window.__cspViolations || []
    window.__cspViolations = []
    return events
  })

/** 给量化用的样例图:几个明显色块就够,只求流程能走通。 */
function samplePng() {
  const size = 96
  const { createCanvas } = require('@napi-rs/canvas')
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  const gradient = ctx.createLinearGradient(0, 0, size, size)
  gradient.addColorStop(0, '#e53935')
  gradient.addColorStop(0.5, '#fdd835')
  gradient.addColorStop(1, '#1976d2')
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, size, size)
  ctx.fillStyle = '#ffffff'
  ctx.beginPath()
  ctx.arc(size / 2, size / 2, size / 5, 0, Math.PI * 2)
  ctx.fill()
  return canvas.toBuffer('image/png')
}

/**
 * 交互流程 —— 静态路由覆盖不到的运行时资源都在这条主线上:
 *   图片转拼豆(Web Worker、fetch(blob:) 读预览图)→ 进入编辑器 → 导出 PNG(canvas → Blob 下载)。
 * 文案选择器固定用 zh-CN(?lang=),不依赖运行机器的浏览器语言。
 */
export async function exerciseCreateFlow(context, base) {
  const QUANTIZE = '/create/image → 生成图纸'
  const EXPORT = '/editor → 导出 PNG'
  const page = await context.newPage()
  const events = []
  try {
    await page.goto(`${base}/create/image?lang=zh-CN`, { waitUntil: 'load', timeout: 45000 })
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles(
        { name: 'csp-audit.png', mimeType: 'image/png', buffer: samplePng() },
        { timeout: 20000 }
      )
    await page
      .getByRole('button', { name: /生成图纸|重新生成/ })
      .first()
      .click({ timeout: 20000 })
    await page
      .getByRole('button', { name: /进入编辑器/ })
      .first()
      .waitFor({ timeout: 60000 })
    events.push(...(await takeEvents(page)).map(event => ({ ...event, route: QUANTIZE })))

    await page
      .getByRole('button', { name: /进入编辑器/ })
      .first()
      .click()
    await page.waitForURL(/\/editor/, { timeout: 20000 })
    await page
      .getByRole('button', { name: /^导出$/ })
      .first()
      .click({ timeout: 20000 })
    const download = page.waitForEvent('download', { timeout: 90000 })
    await page
      .getByRole('button', { name: /导出拼豆图纸 PNG/ })
      .first()
      .click({ timeout: 20000 })
    // 部分导出设置会先弹确认框;没有就继续
    await page
      .getByRole('button', { name: /确认导出/ })
      .first()
      .click({ timeout: 3000 })
      .catch(() => {})
    await download
    events.push(...(await takeEvents(page)).map(event => ({ ...event, route: EXPORT })))
    return { ok: true, events, steps: [QUANTIZE, EXPORT] }
  } catch (error) {
    events.push(...(await takeEvents(page).catch(() => [])).map(event => ({ ...event, route: EXPORT })))
    return { ok: false, events, error: String(error.message || error).split('\n')[0] }
  } finally {
    await page.close()
  }
}

function parseArgs(argv) {
  const args = {
    routes: DEFAULT_ROUTES,
    channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome',
    executablePath: process.env.PLAYWRIGHT_EXECUTABLE || undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--base') args.base = argv[++i]
    else if (arg === '--policy') args.policy = argv[++i]
    else if (arg === '--routes') args.routes = argv[++i].split(',').map(route => route.trim())
    else if (arg === '--channel') args.channel = argv[++i]
    else throw new Error(`未知参数: ${arg}`)
  }
  return args
}

export async function runAudit({ base, policy, routes, channel, executablePath }) {
  const { chromium } = require('playwright-core')
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : { channel }),
  })
  try {
    const events = []
    let flowError = null
    for (const [profile, viewport, list] of [
      ['desktop', { width: 1366, height: 900 }, routes],
      ['mobile', { width: 390, height: 844 }, routes.filter(route => MOBILE_ROUTES.includes(route))],
    ]) {
      const context = await browser.newContext({ viewport, acceptDownloads: true })
      await context.addInitScript(installCollector)
      // Report-Only 头只加在文档响应上;子资源原样放行,由浏览器按策略评估
      await context.route('**/*', async route => {
        if (route.request().resourceType() !== 'document') return route.continue()
        const response = await route.fetch()
        const headers = { ...response.headers(), [HEADER]: policy }
        await route.fulfill({ response, headers })
      })
      for (const route of list) {
        const found = await auditRoute(context, base, route)
        events.push(...found)
        console.log(
          `  [${profile}] ${route.padEnd(48)} 违规 ${found.filter(e => e.directive !== 'page-error').length}${
            found.some(e => e.directive === 'page-error') ? '  (页面加载出错)' : ''
          }`
        )
      }
      // 交互流程只走桌面端:两端的资源种类相同,移动端靠上面的路由复检
      if (profile === 'desktop') {
        const flow = await exerciseCreateFlow(context, base)
        events.push(...flow.events)
        for (const step of flow.steps || ['/create/image → 生成图纸', '/editor → 导出 PNG']) {
          const count = flow.events.filter(e => e.route === step && e.directive !== 'page-error').length
          console.log(`  [${profile}] ${step.padEnd(36)} 违规 ${count}${flow.ok ? '' : '  (流程未完成)'}`)
        }
        if (!flow.ok) flowError = flow.error
      }
      await context.close()
    }
    return { events, flowError }
  } finally {
    await browser.close()
  }
}

async function main(argv) {
  const args = parseArgs(argv)
  if (!args.base) {
    console.error('用法: npm run csp:audit -- --base http://localhost:4173')
    return 2
  }
  const policy =
    args.policy || readReportOnlyPolicy(JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')))
  if (!policy) {
    console.error('vercel.json 的全局响应头里没有 Content-Security-Policy-Report-Only')
    return 2
  }

  console.log(`[csp-audit] 目标 ${args.base},路由 ${args.routes.length} 条(另含移动端复检与创建流程)`)
  let result
  try {
    result = await runAudit({ ...args, policy })
  } catch (error) {
    const message = String(error.message || error).split('\n')[0]
    console.error(`[csp-audit] 无法完成审计(${message})`)
    console.error(
      '[csp-audit] 请确认已安装 Chrome,或用 --channel msedge / 环境变量 PLAYWRIGHT_EXECUTABLE 指定浏览器'
    )
    return 2
  }
  const { events, flowError } = result

  const groups = groupViolations(events)
  const pageErrors = groups.filter(group => group.directive === 'page-error')
  const violations = groups.filter(group => group.directive !== 'page-error')
  console.log(`[csp-audit] Report-Only 策略下共 ${violations.length} 类违规:`)
  for (const group of violations) {
    const routes = `${group.routes.slice(0, 4).join(', ')}${group.routes.length > 4 ? '…' : ''}`
    console.log(
      `  ${group.directive.padEnd(18)} ${sanitizeUri(group.blocked).padEnd(50)} ${group.source}:${group.line}  [${group.routes.length}] ${routes}`
    )
  }
  for (const group of pageErrors) console.log(`  页面加载出错  ${group.routes.join(', ')}  ${group.error}`)
  if (flowError) console.log(`  创建流程未走完(选择器失效或超时):${flowError}`)
  // 流程没走完就不能宣称「无违规」:那些运行时资源根本没被触发
  if (pageErrors.length || flowError) return 2
  if (violations.length) {
    console.log('[csp-audit] 策略与代码不一致:强制执行前需要补白名单或改代码')
    return 1
  }
  console.log('[csp-audit] 通过:当前代码在 Report-Only 策略下没有违规')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}

// 本地生产构建 E2E；无需账号、测试照片或远程服务。先执行 npm run build。
// 运行：node e2e/chibi-e2e.mjs（可用 CHROMIUM_PATH 指定已安装的 Chromium）。
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { readReportOnlyPolicy } from '../scripts/csp-audit.mjs'

const policy = readReportOnlyPolicy(JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8')))
  .split(';').filter(directive => !/^\s*report-(?:to|uri)\s/.test(directive)).join(';')
const screenshotDir = process.env.CHIBI_SCREENSHOT_DIR
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })

const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } })
const origin = `http://127.0.0.1:${server.httpServer.address().port}`

function fixture() {
  const canvas = createCanvas(171, 87)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#3B2741'
  ctx.fillRect(27, 12, 117, 63)
  const gradient = ctx.createLinearGradient(31, 0, 140, 0)
  gradient.addColorStop(0, '#CC5A42')
  gradient.addColorStop(1, '#F8C68B')
  ctx.fillStyle = gradient
  ctx.fillRect(31, 16, 109, 54)
  ctx.fillStyle = '#FAE8D0'
  ctx.fillRect(45, 43, 80, 22)
  ctx.fillStyle = '#3B2741'
  ctx.fillRect(53, 34, 10, 8)
  ctx.fillRect(109, 34, 10, 8)
  return { name: 'pixel-fixture.png', mimeType: 'image/png', buffer: canvas.toBuffer('image/png') }
}

async function localContext(browser, width, height, mobile = false, colorScheme = 'light') {
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme,
    serviceWorkers: 'block',
  })
  await context.addInitScript(() => {
    window.cspViolations = []
    document.addEventListener('securitypolicyviolation', event => {
      window.cspViolations.push(event.effectiveDirective)
    })
  })
  // 同源仅放行静态页面和资源，绝不访问外网（含埋点和云端接口）。
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.protocol === 'blob:') return route.continue()
    if (url.origin !== origin || url.pathname.startsWith('/api/')) return route.abort()
    if (request.resourceType() !== 'document') return route.continue()
    const response = await route.fetch({ maxRedirects: 0 })
    return route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy-report-only': policy } })
  })
  return context
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const labelledChoice = (page, name) => page.locator('label').filter({ has: page.getByRole('radio', { name, exact: true }) })

async function selectAndGenerate(page, mobile) {
  await page.goto(`${origin}/create/image?lang=zh-CN`)
  const photo = page.getByRole('radio', { name: '真实图像', exact: true })
  assert(await photo.isChecked())
  if (mobile) await labelledChoice(page, 'Q 版像素画').tap()
  else {
    await photo.focus()
    await page.keyboard.press('ArrowRight')
  }
  const style = page.getByRole('radio', { name: '精美像素风格', exact: true })
  assert(await style.isChecked())
  assert.equal(await page.locator('.quantizer-style-list input').count(), 5)
  await page.locator('input[type=file]').setInputFiles(fixture())
  await page.getByRole('img', { name: '原图预览' }).waitFor()
  await page.getByLabel('画布尺寸', { exact: true }).selectOption('57x29')
  await button(page, '生成图纸').click()
  await button(page, '进入编辑器').waitFor()
  assert(await button(page, '进入编辑器').isEnabled())
  const result = page.getByRole('img', { name: '57 × 29 格图纸预览' })
  assert(await result.isVisible())
  if (mobile) {
    await page.waitForFunction(() => {
      const result = document.querySelector('.result-preview canvas')?.getBoundingClientRect()
      const footer = document.querySelector('.quantizer-footer')?.getBoundingClientRect()
      return result && footer && result.top >= 0 && result.bottom <= footer.top + 1
    })
  }
}

async function assertNoOverflow(page) {
  assert(await page.locator('.quantizer-page').evaluate(node => node.scrollWidth <= node.clientWidth + 1))
}

async function assertSavedPattern(page) {
  const works = await page.evaluate(() => new Promise((resolve, reject) => {
    const db = indexedDB.open('pindou-works')
    db.onerror = () => reject(db.error)
    db.onsuccess = () => {
      const tx = db.result.transaction('works')
      const all = tx.objectStore('works').getAll()
      all.onerror = () => reject(all.error)
      all.onsuccess = () => resolve(all.result)
      tx.oncomplete = () => db.result.close()
    }
  }))
  assert.equal(works.length, 1)
  const [work] = works
  assert.equal(work.sourceKind, 'pixel-art-quantized')
  assert.equal(work.gridWidth, 57)
  assert.equal(work.gridHeight, 29)
  const cells = work.canvasData.flat()
  assert.equal(cells.length, 57 * 29)
  assert(cells.every(cell => cell === null || /^#[0-9a-f]{6}$/i.test(cell)))
  assert(cells.some(cell => cell === null) && cells.some(cell => cell !== null))
  return cells.filter(Boolean).length
}

async function editAndUndo(page) {
  const beadCount = async () => Number.parseInt(await page.locator('.editor-size-chip').nth(1).innerText(), 10)
  const original = await beadCount()
  await button(page, '更多').click()
  await page.getByRole('button', { name: /^删除 [1-9]\d* 颗$/ }).click()
  const confirm = page.getByRole('dialog', { name: '确认删除颜色' })
  await confirm.waitFor()
  assert.equal(await beadCount(), original, 'the preview must not edit the drawing')
  await confirm.getByRole('button', { name: '确认执行' }).click()
  const edited = await beadCount()
  assert(edited > 0 && edited < original)
  await button(page, '撤销').click()
  assert.equal(await beadCount(), original)
  await button(page, '重做').click()
  assert.equal(await beadCount(), edited)
  return edited
}

let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
  for (const [width, height, mobile, scheme] of [[1440, 900, false, 'light'], [390, 844, true, 'light']]) {
    const context = await localContext(browser, width, height, mobile, scheme)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await selectAndGenerate(page, mobile)
    await assertNoOverflow(page)
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, `chibi-${width}x${height}.png`), animations: 'disabled' })
    }
    if (mobile) {
      assert(await page.locator('.quantizer-style-list').evaluate(node => node.scrollWidth > node.clientWidth))
      assert(!await button(page, '应用到画布').isVisible())
      await button(page, '更多操作').tap()
      assert(await button(page, '应用到画布').isVisible())
    }
    await labelledChoice(page, '复古游戏风格').click()
    assert(await button(page, '进入编辑器').isDisabled())
    assert(await button(page, '应用到画布').isDisabled())
    await button(page, '按新设置重新生成').click()
    await button(page, '进入编辑器').click()
    await page.waitForURL('**/editor')
    const editedBeads = await editAndUndo(page)
    await button(page, '完成').click()
    await button(page, '保存').click()
    await page.getByPlaceholder('请输入作品名称').fill('像素图纸验收')
    await button(page, '确认保存').click()
    await button(page, '确认保存').waitFor({ state: 'hidden' })
    assert.equal(await assertSavedPattern(page), editedBeads)

    await button(page, '完成').click()
    await page.getByRole('dialog').getByRole('button', { name: '导出', exact: true }).click()
    const pngDownload = page.waitForEvent('download')
    await button(page, '导出拼豆图纸 PNG').click()
    const png = await readFile(await (await pngDownload).path())
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG')
    assert(png.length > 1024)
    const svgDownload = page.waitForEvent('download')
    await button(page, '拼豆图纸 SVG').click()
    const svg = await readFile(await (await svgDownload).path(), 'utf8')
    assert.match(svg, /<svg\b/)
    assert.match(svg, /<rect\b/)
    assert.deepEqual(errors, [])
    assert.deepEqual(await page.evaluate(() => window.cspViolations), [])
    console.log(`PASS ${width}×${height}: styles, stale guard, editor undo/redo, IndexedDB, PNG/SVG, CSP`)
    await context.close()
  }
  for (const [width, height, mobile] of [
    [1920, 1080, false], [1280, 800, false], [1024, 768, false], [375, 667, true], [430, 932, true], [844, 390, true],
  ]) {
    const context = await localContext(browser, width, height, mobile, 'dark')
    const page = await context.newPage()
    await page.goto(`${origin}/create/image?lang=zh-CN`)
    await labelledChoice(page, 'Q 版像素画').click()
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
    assert(await labelledChoice(page, '精美像素风格').isVisible())
    await assertNoOverflow(page)
    console.log(`PASS ${width}×${height}: style picker layout`)
    await context.close()
  }
} finally {
  await browser?.close()
  await server.close()
}

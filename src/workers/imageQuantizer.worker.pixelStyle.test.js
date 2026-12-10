// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PERLER_PALETTE } from '../data/palettes/perler.js'
import { PIXEL_STYLE_IDS } from '../services/imageStyles/pixelStylePresets.js'
import { pixelStyleFingerprintForSettings } from '../services/imageStyles/pixelStyleFingerprintForSettings.js'

const DEFAULTS = {
  gridWidth: 21,
  gridHeight: 16,
  maxColors: 12,
  paletteColors: PERLER_PALETTE.colors,
  paletteId: 'perler',
  dithering: 'auto',
  randomSeed: 20261206,
}

function fixtureImage(width = 105, height = 80) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4
      const subject = ((x / width - 0.5) / 0.28) ** 2 + ((y / height - 0.5) / 0.38) ** 2 < 1
      data[i] = subject ? 235 - y - (x % 7) * 3 : 35 + x
      data[i + 1] = subject ? 168 - Math.floor(y / 2) : 70 + y
      data[i + 2] = subject ? 100 + Math.floor(x / 2) : 210 - x
      data[i + 3] = x < width / 8 || y < height / 8 ? 0 : 255
    }
  }
  return { width, height, data }
}

const TERMINAL_TYPES = new Set(['COMPLETE', 'ERROR', 'CANCELLED'])

// 让事件循环转一圈:Q 版任务在时间片之间让出,CANCEL 与终态消息都靠这个推进。
const tick = () => new Promise(resolve => setImmediate(resolve))

async function loadWorker() {
  const postMessage = vi.fn()
  const worker = { postMessage }
  vi.stubGlobal('self', worker)
  vi.resetModules()
  await import('./imageQuantizer.worker.js')
  return worker
}

async function settled(worker) {
  const terminal = () => worker.postMessage.mock.calls.find(([message]) => TERMINAL_TYPES.has(message.type))
  const deadline = Date.now() + 30_000
  while (!terminal()) {
    if (Date.now() > deadline) throw new Error('Worker 未在时限内给出终态消息')
    await tick()
  }
  // 终态之后再转几圈:确认之后不会再冒出任何消息。
  for (let i = 0; i < 4; i += 1) await tick()
  return terminal()[0]
}

function quantize(worker, payload) {
  worker.onmessage({ data: { type: 'QUANTIZE', payload } })
}

async function runQuantizer(options = {}) {
  const worker = await loadWorker()
  // photo 任务同步完成;Q 版任务分块执行,等到终态消息为止。
  quantize(worker, { imageData: fixtureImage(), ...DEFAULTS, ...options })
  await settled(worker)
  return worker.postMessage.mock.calls
}

function complete(calls) {
  const [message] = calls.at(-1)
  expect(message.type, message.error).toBe('COMPLETE')
  return message.payload
}

function digest({
  indexBuffer,
  quantizedColors,
  colorStats,
  renderMode,
  pixelStyle,
  blankCells,
  ...metadata
}) {
  const indices = new Uint16Array(indexBuffer)
  const hash = createHash('sha256')
    .update(JSON.stringify([Array.from(indices), quantizedColors.map(c => c.id), colorStats]))
    .digest('hex')
  return { hash, ...metadata }
}

afterEach(() => vi.unstubAllGlobals())

describe('真实图像输出基线', () => {
  // 在 91b909a（引入 Q 版分支前）记录：矩阵中每个索引、色卡顺序和计数都参与摘要。
  it('旧 payload 的自动模式和透明格', async () => {
    const legacy = complete(await runQuantizer())
    expect(legacy).toMatchObject({ renderMode: 'photo', pixelStyle: null })
    expect(legacy.blankCells).toBe(
      Array.from(new Uint16Array(legacy.indexBuffer)).filter(i => i === 65535).length
    )
    expect(complete(await runQuantizer({ renderMode: 'photo', pixelStyle: 'sprite' }))).toEqual(legacy)
    expect(digest(legacy)).toMatchInlineSnapshot(`
      {
        "BLANK_MARKER": 65535,
        "detectedType": "portrait",
        "effectiveDithering": "none",
        "effectiveMaxColors": 12,
        "hash": "ec487ab4a96c8ac5e43824239874917df5968317e87604d1290a665423db6fbd",
        "height": 16,
        "qualityMode": "fine",
        "requestedMode": "auto",
        "width": 21,
      }
    `)
  })

  it('矩形网格、OKLab、低色数和抖动', async () => {
    const settings = {
      colorSpace: 'oklab',
      imageMode: 'portrait',
      removeBackground: false,
      maxColors: 5,
      dithering: 'floyd-steinberg',
    }
    expect(digest(complete(await runQuantizer(settings)))).toMatchInlineSnapshot(`
      {
        "BLANK_MARKER": 65535,
        "detectedType": "portrait",
        "effectiveDithering": "floyd-steinberg",
        "effectiveMaxColors": 5,
        "hash": "fb4cb6d88c616ed817b96e2a9cbf5cf573e9be308e2ce58af243d7445e705b3b",
        "height": 16,
        "qualityMode": "fine",
        "requestedMode": "portrait",
        "width": 21,
      }
    `)
  })
})

describe('Q 版 Worker 协议', () => {
  it('五个风格输出真实、不同的品牌色矩阵；进度、索引、统计、转移列表一致', async () => {
    const outputs = new Set()
    const byId = new Map(PERLER_PALETTE.colors.map(color => [color.id, color.hex]))
    for (const pixelStyle of PIXEL_STYLE_IDS) {
      const calls = await runQuantizer({ renderMode: 'chibi', pixelStyle, colorSpace: 'oklab' })
      const result = complete(calls)
      expect(result).toMatchObject({
        renderMode: 'chibi',
        pixelStyle,
        effectiveMaxColors: 12,
        width: 21,
        height: 16,
        detectedType: null,
        // 每种风格的抖动由 preset 决定:polished 选择性 FS,stardew/retro 有序 Bayer,
        // chibi/sprite 关闭。
        effectiveDithering:
          pixelStyle === 'retro' || pixelStyle === 'stardew'
            ? 'ordered'
            : pixelStyle === 'polished'
              ? 'floyd-steinberg'
              : 'none',
      })
      expect(result.quantizedColors.length).toBeLessThanOrEqual(12)
      expect(result.settingsFingerprint).toBe(
        pixelStyleFingerprintForSettings({
          styleId: pixelStyle,
          gridWidth: 21,
          gridHeight: 16,
          paletteId: 'perler',
          maxColors: 12,
          seed: 20261206,
        })
      )
      expect(result.indexBuffer.byteLength).toBe(2 * 21 * 16)
      expect(calls.at(-1)[1]).toEqual([result.indexBuffer])
      const progress = calls
        .filter(([message]) => message.type === 'PROGRESS')
        .map(([message]) => message.progress)
      expect(progress.at(-1)).toBe(100)
      expect(progress.every((value, i) => i === 0 || value >= progress[i - 1])).toBe(true)

      const stats = {}
      let blanks = 0
      const matrix = Array.from(new Uint16Array(result.indexBuffer), index => {
        if (index === result.BLANK_MARKER) {
          blanks += 1
          return null
        }
        expect(index).toBeLessThan(result.quantizedColors.length)
        const { id, hex } = result.quantizedColors[index]
        expect(byId.get(id)).toBe(hex)
        stats[id] = (stats[id] ?? 0) + 1
        return id
      })
      expect(stats).toEqual(result.colorStats)
      expect(result.blankCells).toBe(blanks)
      expect(blanks).toBeGreaterThan(0)
      expect(blanks).toBeLessThan(matrix.length)
      outputs.add(JSON.stringify(matrix))
    }
    expect(outputs.size).toBe(5)
  })

  it('Q 版任务的每条进度消息都带任务身份,photo 的进度保持原样', async () => {
    // 回归:Worker 曾在分支之前无条件发一条不带 requestId 的 5% 进度。Q 版任务
    // 的每条消息都参与身份核对,主线程会把那条进度当成错配消息并中止整个任务 ——
    // 只有真实浏览器 + 真 Worker 才会暴露(单测里的假 Worker 不会主动发消息)。
    const chibiCalls = await runQuantizer({
      renderMode: 'chibi',
      pixelStyle: 'chibi',
      requestId: 'iq-1',
      generationRevision: 3,
      sourceRevision: 7,
    })
    const chibiProgress = chibiCalls
      .map(([message]) => message)
      .filter(message => message.type === 'PROGRESS')
    expect(chibiProgress.length).toBeGreaterThan(0)
    for (const message of chibiProgress) expect(message.requestId).toBe('iq-1')
    expect(complete(chibiCalls)).toMatchObject({ renderMode: 'chibi' })

    const photoCalls = await runQuantizer({ renderMode: 'photo' })
    for (const [message] of photoCalls) {
      if (message.type === 'PROGRESS') expect('requestId' in message).toBe(false)
    }
    expect(complete(photoCalls)).toMatchObject({ renderMode: 'photo' })
  })

  it('未知风格安全回退；小于网格的源图仍可生成并受限色约束', async () => {
    const imageData = { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255]).buffer }
    const options = { renderMode: 'chibi', imageData, maxColors: 1 }
    const result = complete(await runQuantizer({ ...options, pixelStyle: { id: 'retro' } }))
    expect(result).toEqual(complete(await runQuantizer({ ...options, pixelStyle: 'polished' })))
    expect(result.pixelStyle).toBe('polished')
    expect(result.quantizedColors).toHaveLength(1)
    expect(new Uint16Array(result.indexBuffer).every(index => index === 0)).toBe(true)
  })

  // 白底 + 居中的红色方块(9×8),网格与源图同为 21×16。
  const stickerImage = () => {
    const data = new Uint8ClampedArray(21 * 16 * 4)
    for (let i = 0; i < data.length / 4; i += 1) {
      const inside = i % 21 >= 6 && i % 21 < 15 && Math.floor(i / 21) >= 4 && Math.floor(i / 21) < 12
      data.set(inside ? [190, 56, 70, 255] : [245, 245, 245, 255], 4 * i)
    }
    return { width: 21, height: 16, data }
  }
  const nonBlankBounds = result => {
    const indices = new Uint16Array(result.indexBuffer)
    let minX = result.width
    let minY = result.height
    let maxX = -1
    let maxY = -1
    for (let cell = 0; cell < indices.length; cell += 1) {
      if (indices[cell] === result.BLANK_MARKER) continue
      const x = cell % result.width
      const y = Math.floor(cell / result.width)
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
    return { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 }
  }

  it('仅在用户开启时移除可靠的纯色背景，主体一格不动', async () => {
    const options = { renderMode: 'chibi', pixelStyle: 'chibi', imageData: stickerImage() }
    const kept = complete(await runQuantizer({ ...options, removeBackground: false }))
    const removed = complete(await runQuantizer(options))
    expect(kept.blankCells).toBe(0)
    expect(kept.background).toBeNull()
    expect(removed.blankCells).toBe(21 * 16 - 9 * 8)
    expect(removed.background).toMatchObject({ accepted: true, reason: null, removedCells: 21 * 16 - 9 * 8 })
    // chibi 不取景:主体仍留在原来的格子上。
    expect(removed.framedByMask).toBe(false)
    expect(nonBlankBounds(removed)).toEqual({ x0: 6, y0: 4, x1: 15, y1: 12 })
  })

  it('sprite 用可靠的背景分离结果给主体取景:留白 1 格、contain 居中', async () => {
    const options = { renderMode: 'chibi', pixelStyle: 'sprite', imageData: stickerImage() }
    const framed = complete(await runQuantizer(options))
    expect(framed.framedByMask).toBe(true)
    // 主体 9×8 放进 19×14 的可用区域:高取满 14,宽 14×9/8 ≈ 16,居中。
    expect(nonBlankBounds(framed)).toEqual({ x0: 2, y0: 1, x1: 18, y1: 15 })
    expect(framed.blankCells).toBe(21 * 16 - 16 * 14)
    // 取景框里只剩主体:主体的红色占绝大多数,另一色是 sprite 对外缘一格的压暗。
    expect(framed.statistics.colorUsage[0].count).toBeGreaterThan(16 * 14 * 0.7)
    expect(framed.statistics.usedColorCount).toBeLessThanOrEqual(3)
    const kept = complete(await runQuantizer({ ...options, removeBackground: false }))
    expect(kept.framedByMask).toBe(false)
    expect(kept.blankCells).toBe(0)
  })

  it('背景不可靠时整图保留,并说明原因', async () => {
    const data = new Uint8ClampedArray(21 * 16 * 4)
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 21; x += 1) data.set([30 + x * 10, 50 + y * 12, 120, 255], (y * 21 + x) * 4)
    }
    const result = complete(
      await runQuantizer({
        renderMode: 'chibi',
        pixelStyle: 'sprite',
        imageData: { width: 21, height: 16, data },
      })
    )
    expect(result.blankCells).toBe(0)
    expect(result.framedByMask).toBe(false)
    expect(result.background).toMatchObject({ accepted: false, reason: 'border-mixed', removedCells: 0 })
  })

  it('背景容差参与指纹;容差放宽后带柔影的背景才能被移除', async () => {
    // 24×22 的源图与网格:白底、红色主体、主体外一圈 3 格宽的浅灰柔影。
    const width = 24
    const height = 22
    const data = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const subject = x >= 9 && x < 15 && y >= 8 && y < 14
        const ring = Math.max(Math.abs(x - 12), Math.abs(y - 11))
        data.set(
          subject ? [190, 56, 70, 255] : ring <= 5 ? [225, 225, 225, 255] : [245, 245, 245, 255],
          (y * width + x) * 4
        )
      }
    }
    const options = {
      renderMode: 'chibi',
      pixelStyle: 'chibi',
      gridWidth: width,
      gridHeight: height,
      imageData: { width, height, data },
    }
    const strict = complete(await runQuantizer({ ...options, backgroundTolerance: 0.03 }))
    const loose = complete(await runQuantizer({ ...options, backgroundTolerance: 0.12 }))
    expect(strict.background).toMatchObject({ accepted: false, reason: 'near-background-leftovers' })
    expect(strict.blankCells).toBe(0)
    expect(loose.background).toMatchObject({ accepted: true, tolerance: 0.12 })
    expect(loose.blankCells).toBe(width * height - 6 * 6)
    const fingerprintFor = backgroundTolerance =>
      pixelStyleFingerprintForSettings({
        styleId: 'chibi',
        gridWidth: width,
        gridHeight: height,
        paletteId: 'perler',
        maxColors: 12,
        seed: 20261206,
        backgroundTolerance,
      })
    expect(strict.settingsFingerprint).toBe(fingerprintFor(0.03))
    expect(loose.settingsFingerprint).toBe(fingerprintFor(0.12))
    expect(strict.settingsFingerprint).not.toBe(loose.settingsFingerprint)
  })

  it('全透明图不分配颜色，非法缓冲与非法色卡走 ERROR', async () => {
    const options = {
      renderMode: 'chibi',
      imageData: { width: 9, height: 9, data: new Uint8ClampedArray(324) },
    }
    const result = complete(await runQuantizer(options))
    expect(result).toMatchObject({ blankCells: 21 * 16, colorStats: {}, quantizedColors: [] })
    const invalid = await runQuantizer({ ...options, imageData: { ...options.imageData, width: 10 } })
    const errorMessage = invalid.at(-1)[0]
    expect(errorMessage.type).toBe('ERROR')
    // 消息边界不带堆栈;UI 只显示通用文案,堆栈留在 Worker 内部。
    expect(errorMessage.error).not.toContain('\n')

    // 既没有合法 HEX 也没有有限 RGB 的颜色:报错而不是静默变黑。
    const badPalette = await runQuantizer({
      ...options,
      imageData: { width: 9, height: 9, data: new Uint8ClampedArray(324).fill(255) },
      paletteColors: [{ id: 'P01', hex: 'not-a-color' }],
    })
    expect(badPalette.at(-1)[0]).toMatchObject({ type: 'ERROR' })
    expect(badPalette.at(-1)[0].error).toMatch(/Invalid palette color/)
    // 重复色号同样拒绝。
    const duplicate = await runQuantizer({
      ...options,
      imageData: { width: 9, height: 9, data: new Uint8ClampedArray(324).fill(255) },
      paletteColors: [
        { id: 'P01', hex: '#FFFFFF', rgb: { r: 255, g: 255, b: 255 } },
        { id: 'P01', hex: '#000000', rgb: { r: 0, g: 0, b: 0 } },
      ],
    })
    expect(duplicate.at(-1)[0].error).toMatch(/Duplicate palette color id/)
  })
})

describe('Q 版 Worker 取消协议', () => {
  // 足够大的任务:第一个时间片结束时还没跑完,才有“进行中”可取消。
  const identity = requestId => ({
    requestId,
    generationRevision: 1,
    sourceRevision: 1,
  })
  const longJob = requestId => ({
    renderMode: 'chibi',
    pixelStyle: 'polished',
    ...identity(requestId),
    ...DEFAULTS,
    gridWidth: 114,
    gridHeight: 114,
    maxColors: 32,
    imageData: fixtureImage(900, 675),
  })
  const types = worker => worker.postMessage.mock.calls.map(([message]) => message.type)
  const cancel = (worker, requestId) => worker.onmessage({ data: { type: 'CANCEL', payload: { requestId } } })

  it('进行中的任务收到 CANCEL 后只回一条 CANCELLED，不发 COMPLETE / ERROR', async () => {
    const worker = await loadWorker()
    quantize(worker, longJob('job-1'))
    cancel(worker, 'job-1')
    const terminal = await settled(worker)
    expect(terminal).toEqual({ type: 'CANCELLED', requestId: 'job-1' })
    expect(types(worker)).not.toContain('COMPLETE')
    expect(types(worker)).not.toContain('ERROR')
    const progress = worker.postMessage.mock.calls
      .filter(([message]) => message.type === 'PROGRESS')
      .map(([message]) => message.progress)
    // 取消生效前只发出了部分进度;100 只属于正常完成。
    expect(progress.at(-1)).toBeLessThan(100)
    expect(progress.every(value => value < 100)).toBe(true)
    expect(types(worker).filter(type => type === 'CANCELLED')).toHaveLength(1)
  })

  it('requestId 不匹配的 CANCEL 被忽略，任务照常完成', async () => {
    const worker = await loadWorker()
    quantize(worker, longJob('job-2'))
    cancel(worker, 'someone-else')
    const terminal = await settled(worker)
    expect(terminal.type).toBe('COMPLETE')
    expect(terminal).toMatchObject({ requestId: 'job-2', generationRevision: 1, sourceRevision: 1 })
    expect(types(worker)).not.toContain('CANCELLED')
    expect(terminal.payload.settingsFingerprint).toBe(
      pixelStyleFingerprintForSettings({
        styleId: 'polished',
        gridWidth: 114,
        gridHeight: 114,
        paletteId: 'perler',
        maxColors: 32,
        seed: 20261206,
      })
    )
  })

  it('任务结束后到达的 CANCEL 不会再产生 CANCELLED', async () => {
    const worker = await loadWorker()
    quantize(worker, { renderMode: 'chibi', pixelStyle: 'retro', ...DEFAULTS })
    await settled(worker)
    const before = worker.postMessage.mock.calls.length
    cancel(worker, undefined)
    cancel(worker, 'late')
    for (let i = 0; i < 4; i += 1) await tick()
    expect(worker.postMessage.mock.calls).toHaveLength(before)
  })

  it('新任务接管时旧任务以 CANCELLED 结束，新任务的结果仍按自己的身份返回', async () => {
    const worker = await loadWorker()
    quantize(worker, longJob('old'))
    quantize(worker, { ...longJob('new'), gridWidth: 21, gridHeight: 16, imageData: fixtureImage() })
    // 两条终态消息由两个独立任务各自发出,先后顺序不受协议保证(旧任务可能正在
    // 时间片之间等待,macrotask 调度一变新任务就先完成)。等到两条都到齐再按
    // 集合断言「谁是什么」——只锁定语义,不锁调度顺序。
    const terminalMessages = () =>
      worker.postMessage.mock.calls
        .map(([message]) => message)
        .filter(message => TERMINAL_TYPES.has(message.type))
    const deadline = Date.now() + 30_000
    while (terminalMessages().length < 2) {
      if (Date.now() > deadline) throw new Error('两条终态消息没有在时限内到齐')
      await tick()
    }
    for (let i = 0; i < 8; i += 1) await tick()
    expect(
      terminalMessages()
        .map(message => `${message.type}:${message.requestId}`)
        .sort()
    ).toEqual(['CANCELLED:old', 'COMPLETE:new'])
  })

  it('photo 任务保持同步处理，不受 CANCEL 协议影响', async () => {
    const worker = await loadWorker()
    quantize(worker, { imageData: fixtureImage(), ...DEFAULTS })
    // 不等事件循环:返回时结果已经在消息队列里。
    expect(types(worker).at(-1)).toBe('COMPLETE')
    cancel(worker, undefined)
    for (let i = 0; i < 2; i += 1) await tick()
    expect(types(worker).filter(type => type === 'CANCELLED')).toHaveLength(0)
  })
})

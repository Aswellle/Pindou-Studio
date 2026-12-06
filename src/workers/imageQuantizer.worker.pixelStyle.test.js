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

async function runQuantizer(options = {}) {
  const postMessage = vi.fn()
  const worker = { postMessage }
  vi.stubGlobal('self', worker)
  vi.resetModules()
  await import('./imageQuantizer.worker.js')
  worker.onmessage({
    data: { type: 'QUANTIZE', payload: { imageData: fixtureImage(), ...DEFAULTS, ...options } },
  })
  return postMessage.mock.calls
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

  it('未知风格安全回退；小于网格的源图仍可生成并受限色约束', async () => {
    const imageData = { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 0, 255]).buffer }
    const options = { renderMode: 'chibi', imageData, maxColors: 1 }
    const result = complete(await runQuantizer({ ...options, pixelStyle: { id: 'retro' } }))
    expect(result).toEqual(complete(await runQuantizer({ ...options, pixelStyle: 'polished' })))
    expect(result.pixelStyle).toBe('polished')
    expect(result.quantizedColors).toHaveLength(1)
    expect(new Uint16Array(result.indexBuffer).every(index => index === 0)).toBe(true)
  })

  it('仅在用户开启时去除与边框相连的纯色背景，保留主体', async () => {
    const data = new Uint8ClampedArray(21 * 16 * 4)
    for (let i = 0; i < data.length / 4; i += 1) {
      const inside = i % 21 >= 6 && i % 21 < 15 && Math.floor(i / 21) >= 4 && Math.floor(i / 21) < 12
      data.set(inside ? [190, 56, 70, 255] : [245, 245, 245, 255], 4 * i)
    }
    const options = { renderMode: 'chibi', pixelStyle: 'sprite', imageData: { width: 21, height: 16, data } }
    const kept = complete(await runQuantizer({ ...options, removeBackground: false }))
    const removed = complete(await runQuantizer({ ...options, removeBackground: true }))
    expect(kept.blankCells).toBe(0)
    expect(removed.blankCells).toBe(21 * 16 - 9 * 8)
  })

  it('全透明图不分配颜色，非法缓冲走 ERROR', async () => {
    const options = {
      renderMode: 'chibi',
      imageData: { width: 9, height: 9, data: new Uint8ClampedArray(324) },
    }
    const result = complete(await runQuantizer(options))
    expect(result).toMatchObject({ blankCells: 21 * 16, colorStats: {}, quantizedColors: [] })
    const invalid = await runQuantizer({ ...options, imageData: { ...options.imageData, width: 10 } })
    expect(invalid.at(-1)[0].type).toBe('ERROR')
  })
})

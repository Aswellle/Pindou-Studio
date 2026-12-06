import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PERLER_PALETTE } from '../data/palettes/perler.js'

const DEFAULTS = {
  gridWidth: 21,
  gridHeight: 16,
  maxColors: 12,
  paletteColors: PERLER_PALETTE.colors,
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

function digest({ indexBuffer, quantizedColors, colorStats, ...metadata }) {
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
    expect(digest(complete(await runQuantizer()))).toMatchInlineSnapshot(`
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

// 像素引擎性能基准(Node,桌面 CPU;不是移动端实测)。
// 按 Hook 的源图预算生成合成图,测量特征提取 → 风格变换 → 网格量化的总耗时。
// 用法: node --expose-gc scripts/pixel-art-benchmark.mjs [--runs=3] [--grids=57,114,200]
import { performance } from 'node:perf_hooks'
import { PERLER_PALETTE } from '../src/data/palettes/perler.js'
import { extractGridFeatures } from '../src/services/imageStyles/pixelGridFeatures.js'
import { runPixelArtEngine } from '../src/services/imageStyles/pixelArtPipeline.js'
import {
  applyStyleColorTransform,
  smoothGridFeatures,
} from '../src/services/imageStyles/pixelStyleProcessor.js'
import {
  getPixelStylePreset,
  normalizePixelStyleSettings,
  PIXEL_STYLE_IDS,
  resolvePixelStyleSourceSize,
} from '../src/services/imageStyles/pixelStylePresets.js'

const flags = process.argv.slice(2)
const runs = Number((flags.find(flag => flag.startsWith('--runs=')) || '--runs=3').split('=')[1])
const grids = (flags.find(flag => flag.startsWith('--grids=')) || '--grids=57,114,200')
  .split('=')
  .at(-1)
  .split(',')
  .map(Number)

function makePhoto(width, height, seed) {
  const data = new Uint8ClampedArray(width * height * 4)
  let state = seed >>> 0
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
  const blobs = Array.from({ length: 42 }, () => ({
    x: random(),
    y: random(),
    rx: 0.03 + random() * 0.12,
    ry: 0.03 + random() * 0.12,
    hue: random() * 360,
    lightness: 35 + random() * 40,
  }))
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const nx = x / width
      const ny = y / height
      let r = 45 + 160 * nx
      let g = 90 + 120 * ny
      let b = 160 - 80 * nx
      for (const blob of blobs) {
        const dx = (nx - blob.x) / blob.rx
        const dy = (ny - blob.y) / blob.ry
        if (dx * dx + dy * dy <= 1) {
          const [br, bg, bb] = hslToRgb(blob.hue / 360, 0.6, blob.lightness / 100)
          r = r * 0.25 + br * 0.75
          g = g * 0.25 + bg * 0.75
          b = b * 0.25 + bb * 0.75
        }
      }
      if ((x + y) % 7 === 0) {
        r = Math.min(255, r + 18)
        g = Math.min(255, g + 12)
        b = Math.min(255, b + 8)
      }
      const offset = (y * width + x) * 4
      data[offset] = r
      data[offset + 1] = g
      data[offset + 2] = b
      data[offset + 3] = 255
    }
  }
  return { width, height, data }
}

function hslToRgb(h, s, l) {
  const hue = (p, q, t) => {
    let value = t
    if (value < 0) value += 1
    if (value > 1) value -= 1
    if (value < 1 / 6) return p + (q - p) * 6 * value
    if (value < 1 / 2) return q
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6
    return p
  }
  if (s === 0) return [l * 255, l * 255, l * 255]
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255]
}

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

function measure(styleId, grid, source) {
  const preset = getPixelStylePreset(styleId)
  const settings = normalizePixelStyleSettings(styleId)
  const samples = []
  let peakHeap = 0
  for (let run = 0; run < runs; run += 1) {
    if (global.gc) global.gc()
    const heapBefore = process.memoryUsage().heapUsed
    const started = performance.now()
    const features = extractGridFeatures(source, grid, grid, {
      samplingQuality: settings.samplingQuality,
      alphaPolicy: settings.alphaPolicy,
      alphaBlankThreshold: settings.alphaBlankThreshold,
    })
    const smoothed = preset.pipeline.includes('smooth') ? smoothGridFeatures(features, settings) : features
    const styled = applyStyleColorTransform(smoothed, settings).features
    const engine = runPixelArtEngine({
      features: styled,
      palette: PERLER_PALETTE.colors,
      settings,
      pipeline: preset.pipeline,
      maxColors: preset.defaultMaxColors,
    })
    const elapsed = performance.now() - started
    if (engine.labels.length !== grid * grid) throw new Error('矩阵长度不一致')
    samples.push(elapsed)
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed - heapBefore)
  }
  return {
    medianMs: Math.round(median(samples)),
    minMs: Math.round(Math.min(...samples)),
    peakHeapMb: peakHeap / 1048576,
  }
}

console.log(`Node ${process.version}, runs=${runs}, 合成图, Perler 色卡;单位 ms(桌面 CPU)`)
for (const grid of grids) {
  for (const styleId of PIXEL_STYLE_IDS) {
    const longSide = resolvePixelStyleSourceSize(grid, grid, styleId)
    const source = makePhoto(longSide, Math.round((longSide * 2) / 3), 20261207 + grid)
    const result = measure(styleId, grid, source)
    console.log(
      `${String(grid).padStart(3)}×${String(grid).padEnd(3)} ${styleId.padEnd(9)} 中位 ${String(result.medianMs).padStart(5)} ms  (${result.minMs}–)  heap 峰值 +${result.peakHeapMb.toFixed(1)} MB  源图 ${source.width}×${source.height}`
    )
  }
}

// @vitest-environment node
/**
 * 像素引擎 Golden 样例。全部素材由固定像素函数在测试内生成,不含外部图片,
 * 因此没有授权与分发问题;同一输入重复运行必须得到完全相同的矩阵。
 *
 * photo 路径的矩阵摘要由 imageQuantizer.worker.pixelStyle.test.js 的两个
 * inline snapshot 锁定(并已与引擎改造前的基线逐字节比对),这里不重复。
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PERLER_PALETTE } from '../../data/palettes/perler.js'
import { extractGridFeatures, resolveSubjectBounds } from './pixelGridFeatures.js'
import { runPixelArtEngine } from './pixelArtPipeline.js'
import { applyStyleColorTransform, smoothGridFeatures } from './pixelStyleProcessor.js'
import { getPixelStylePreset, normalizePixelStyleSettings, PIXEL_STYLE_IDS } from './pixelStylePresets.js'

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

// 人像:背景、头发、肤色渐变、两只单格眼睛、嘴、衣服。
const portrait = image(96, 96, (x, y) => {
  if (x < 6 || x >= 90 || y < 6 || y >= 90) return [244, 240, 232, 255]
  const dx = (x - 48) / 27
  const dy = (y - 54) / 33
  if (dx * dx + dy * dy <= 1) {
    if (x >= 35 && x < 39 && y >= 44 && y < 48) return [36, 30, 28, 255]
    if (x >= 57 && x < 61 && y >= 44 && y < 48) return [36, 30, 28, 255]
    if (x >= 44 && x < 52 && y >= 68 && y < 71) return [168, 72, 70, 255]
    return [
      226 - Math.floor((y - 20) * 0.45),
      178 - Math.floor((y - 20) * 0.4),
      148 - Math.floor((y - 20) * 0.3),
      255,
    ]
  }
  if (y < 40) return [62, 42, 36, 255]
  if (y >= 82) return [70, 108, 150, 255]
  return [236, 232, 224, 255]
})

const hardEdge = image(8, 8, x => (x < 4 ? [220, 30, 30, 255] : [30, 40, 220, 255]))
const transparentSprite = image(8, 8, (x, y) =>
  x >= 2 && x < 6 && y >= 2 && y < 6 ? [80, 170, 90, 255] : [0, 0, 0, 0]
)
const checker = image(8, 8, (x, y) => ((x + y) % 2 ? [30, 30, 30, 255] : [225, 225, 225, 255]))
const gradient = image(32, 8, x => [20 + x * 7, 20 + x * 7, 20 + x * 7, 255])
const singleton = image(8, 8, (x, y) => (x === 3 && y === 3 ? [20, 16, 14, 255] : [200, 150, 120, 255]))

function run(styleId, source, width, height) {
  const preset = getPixelStylePreset(styleId)
  const settings = normalizePixelStyleSettings(styleId)
  const subject = resolveSubjectBounds(source, width, height, settings)
  const features = extractGridFeatures(source, width, height, {
    samplingQuality: settings.samplingQuality,
    alphaPolicy: settings.alphaPolicy,
    alphaBlankThreshold: settings.alphaBlankThreshold,
    subjectBounds: subject?.subjectBounds ?? null,
    targetBounds: subject?.targetBounds ?? null,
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
  return { ...engine, features: styled, settings, preset }
}

const digest = ({ labels, colors }) =>
  createHash('sha256')
    .update(JSON.stringify([Array.from(labels), colors.map(color => color.id)]))
    .digest('hex')

describe('像素引擎 Golden 样例', () => {
  it('同一输入、同一设置重复三次得到完全相同的矩阵与统计', () => {
    for (const styleId of PIXEL_STYLE_IDS) {
      const runs = [0, 1, 2].map(() => run(styleId, portrait, 21, 21))
      expect(runs[1].labels).toEqual(runs[0].labels)
      expect(runs[2].labels).toEqual(runs[0].labels)
      expect(runs[1].colors).toEqual(runs[0].colors)
      expect(runs[1].statistics).toEqual(runs[0].statistics)
    }
  })

  it('输出颜色全部来自当前品牌色卡，索引合法，空白格保持空白', () => {
    const paletteIds = new Set(PERLER_PALETTE.colors.map(color => color.id))
    for (const styleId of PIXEL_STYLE_IDS) {
      const { labels, colors } = run(styleId, portrait, 21, 21)
      for (const color of colors) expect(paletteIds.has(color.id)).toBe(true)
      for (const label of labels) {
        if (label === 0xffff) continue
        expect(label).toBeLessThan(colors.length)
      }
      const sprite = run(styleId, transparentSprite, 8, 8)
      expect(sprite.labels[0]).toBe(0xffff)
      expect(sprite.labels[8 * 2 + 2]).not.toBe(0xffff)
      // 只有 sprite 会把 Alpha 主体 contain 到 (1,1)-(6,6)，其余风格按整图映射。
      if (styleId === 'sprite') {
        expect(sprite.labels[8 * 1 + 1]).not.toBe(0xffff)
        expect(sprite.labels[8 * 7 + 7]).toBe(0xffff)
      } else {
        expect(sprite.labels[9]).toBe(0xffff)
      }
    }
  })

  it('硬边在五种风格里都保留为两个不同的标签', () => {
    for (const styleId of PIXEL_STYLE_IDS) {
      const { labels } = run(styleId, hardEdge, 8, 8)
      for (let y = 0; y < 8; y += 1) {
        expect(labels[y * 8 + 3]).not.toBe(labels[y * 8 + 4])
      }
    }
  })

  it('单格高对比细节不会被优化或清理删除', () => {
    for (const styleId of ['chibi', 'sprite', 'polished']) {
      const { labels } = run(styleId, singleton, 8, 8)
      const eye = labels[3 * 8 + 3]
      expect(eye).not.toBe(0xffff)
      expect(eye).not.toBe(labels[3 * 8 + 2])
    }
  })

  it('平坦棋盘图不会被清成一整块，也不会凭空填充空白', () => {
    const { labels, statistics } = run('chibi', checker, 8, 8)
    expect(new Set(labels).size).toBeGreaterThan(1)
    expect(statistics.blankCellCount).toBe(0)
    // 棋盘每个格子的四邻都是另一色，64 个格子就是 64 个单格连通域。
    expect(statistics.totalComponents).toBe(64)
    expect(statistics.singletonComponentCount).toBe(64)
  })

  it('五种风格在人像样例上至少产生四种不同矩阵', () => {
    const signatures = PIXEL_STYLE_IDS.map(styleId => {
      const { labels } = run(styleId, portrait, 21, 21)
      return Array.from(labels).join(',')
    })
    expect(new Set(signatures).size).toBeGreaterThanOrEqual(4)
  })

  it('颜色误差是有限值，渐变与硬边样例没有 NaN', () => {
    for (const styleId of PIXEL_STYLE_IDS) {
      for (const [source, size] of [
        [gradient, [32, 8]],
        [hardEdge, [8, 8]],
      ]) {
        const { statistics } = run(styleId, source, size[0], size[1])
        expect(Number.isFinite(statistics.meanColorErrorOklab)).toBe(true)
        expect(Number.isFinite(statistics.percentile95ColorErrorOklab)).toBe(true)
        expect(statistics.meanColorErrorOklab).toBeLessThan(0.5)
      }
    }
  })

  it('人像 21×21 的矩阵摘要稳定', () => {
    const summaries = {}
    for (const styleId of PIXEL_STYLE_IDS) {
      const result = run(styleId, portrait, 21, 21)
      summaries[styleId] = {
        hash: digest(result),
        colors: result.colors.length,
        blankCells: result.statistics.blankCellCount,
      }
    }
    expect(summaries).toMatchInlineSnapshot(`
      {
        "chibi": {
          "blankCells": 0,
          "colors": 24,
          "hash": "59da793bb55ffd9be2b3b9403e4cdb13c5296469c218cb8e2cc02cbae99c0f14",
        },
        "polished": {
          "blankCells": 0,
          "colors": 32,
          "hash": "e9029c4d46a2aedb334ed459a4075125fef61c5a2334e2410539c377d5928cfc",
        },
        "retro": {
          "blankCells": 0,
          "colors": 16,
          "hash": "78bab195419143aa1f31aae815282b8a6806d781d46702bf1dd2884a95a7f1b9",
        },
        "sprite": {
          "blankCells": 0,
          "colors": 18,
          "hash": "2cb19d9283d216ac8a2b8fbd7024116b7613af1ed9a949d64b925b7ca0c3bae5",
        },
        "stardew": {
          "blankCells": 0,
          "colors": 28,
          "hash": "7d02edefbc38cb2f4483d8c668b560b129b657b6fb9a6736caa9a22a6cd9b7e3",
        },
      }
    `)
  })
})

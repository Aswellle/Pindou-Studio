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
import { rgbToOklab } from './colorMath.js'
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
// 浅肤色人像:几何与 portrait 相同,肤色取偏亮偏冷的粉白(真实人像里最常见的翻车输入)。
const fairPortrait = image(96, 96, (x, y) => {
  if (x < 6 || x >= 90 || y < 6 || y >= 90) return [236, 238, 240, 255]
  const dx = (x - 48) / 27
  const dy = (y - 54) / 33
  if (dx * dx + dy * dy <= 1) {
    if (x >= 35 && x < 39 && y >= 44 && y < 48) return [46, 38, 36, 255]
    if (x >= 57 && x < 61 && y >= 44 && y < 48) return [46, 38, 36, 255]
    if (x >= 44 && x < 52 && y >= 68 && y < 71) return [190, 110, 112, 255]
    return [
      238 - Math.floor((y - 20) * 0.5),
      194 - Math.floor((y - 20) * 0.5),
      182 - Math.floor((y - 20) * 0.45),
      255,
    ]
  }
  if (y < 40) return [92, 70, 62, 255]
  if (y >= 82) return [120, 140, 170, 255]
  return [240, 238, 234, 255]
})

// 多题材合成样例(全部由固定像素函数生成,无外部素材与授权问题):
// 动物 / 标志文字 / 风景 / 静物 / 全身 Sprite,覆盖人像之外的主要使用场景。
const animal = image(64, 64, (x, y) => {
  if (y < 22 && (Math.abs(x - 20) <= (y - 6) / 2 || Math.abs(x - 44) <= (y - 6) / 2)) {
    return [120, 88, 62, 255]
  }
  const dx = (x - 32) / 24
  const dy = (y - 36) / 20
  if (dx * dx + dy * dy <= 1) {
    if ((x - 25) ** 2 + (y - 32) ** 2 <= 9 || (x - 39) ** 2 + (y - 32) ** 2 <= 9) {
      return [40, 32, 28, 255]
    }
    if (Math.abs(x - 32) <= 2 && Math.abs(y - 42) <= 1) return [214, 120, 120, 255]
    if ((y - 36) % 6 < 2) return [160, 120, 84, 255]
    return [210, 168, 118, 255]
  }
  return [236, 232, 224, 255]
})

const logo = image(32, 32, (x, y) => {
  if ((x - 16) ** 2 + (y - 16) ** 2 <= 100) {
    if (x > 10 && x < 22 && y > 15 && y < 19) return [255, 255, 255, 255]
    return [210, 60, 48, 255]
  }
  if (x >= 6 && x < 10 && y >= 22 && y < 26) return [40, 80, 160, 255]
  return [248, 246, 242, 255]
})

const landscape = image(64, 48, (x, y) => {
  if (y < 26) {
    if ((x - 46) ** 2 + (y - 10) ** 2 <= 16) return [250, 214, 120, 255]
    return [120 + y * 3, 170 + y * 2, 225 - y, 255]
  }
  if (y < 34) return [80 + (x % 8) * 6, 130 + (y % 6) * 4, 70, 255]
  return [60 + (x % 6) * 4, 110 + (y % 5) * 3, 160 - (x % 7) * 3, 255]
})

const stillLife = image(48, 48, (x, y) => {
  if (y >= 34) return [150 + (y % 4) * 6, 104 + (x % 5) * 3, 72, 255]
  const dx = (x - 22) / 10
  const dy = (y - 24) / 10
  if (dx * dx + dy * dy <= 1) {
    if (x > 24 && y < 20) return [90, 150, 70, 255]
    return [200 - (y - 18) * 3, 60 + (x - 14) * 3, 56, 255]
  }
  if (y > 32) return [120, 90, 60, 255]
  return [238, 232, 220, 255]
})

const fullBodySprite = image(12, 24, (x, y) => {
  const head = (x - 6) ** 2 + (y - 5) ** 2 <= 6
  const body = y >= 10 && y < 17 && x >= 3 && x < 9
  const legs = y >= 17 && y < 23 && (x === 4 || x === 5 || x === 7 || x === 8)
  if (head) return [230, 190, 150, 255]
  if (body) return [70, 100, 180, 255]
  if (legs) return [50, 50, 60, 255]
  return [0, 0, 0, 0]
})

function run(styleId, source, width, height, overrides = {}) {
  const preset = getPixelStylePreset(styleId)
  const settings = normalizePixelStyleSettings(styleId, overrides)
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

  it('浅肤色在分档风格里落在暖色品牌色，不会整片变成灰 / 石色', () => {
    // 脸部中心区域的格子(避开眼睛与嘴)。
    const faceCells = []
    for (let y = 10; y < 15; y += 1) {
      for (let x = 8; x < 13; x += 1) faceCells.push(y * 21 + x)
    }
    const dominant = (styleId, overrides) => {
      const { labels, colors } = run(styleId, fairPortrait, 21, 21, overrides)
      const counts = new Map()
      for (const cell of faceCells) {
        const label = labels[cell]
        if (label === 0xffff) continue
        counts.set(label, (counts.get(label) ?? 0) + 1)
      }
      const [label] = [...counts.entries()].sort((left, right) => right[1] - left[1])[0]
      const { rgb } = colors[label]
      const [L, a, b] = rgbToOklab(rgb.r, rgb.g, rgb.b)
      return { id: colors[label].id, chroma: Math.hypot(a, b), L }
    }
    for (const styleId of ['retro', 'chibi', 'sprite']) {
      const skin = dominant(styleId)
      // 肤色系(桃、腮红、玫瑰)的彩度都在 0.04 以上;灰 / 石色系的彩度不到 0.015。
      expect(skin.chroma, `${styleId} 脸部主色 ${skin.id}`).toBeGreaterThan(0.04)
      expect(skin.L, `${styleId} 脸部主色 ${skin.id}`).toBeGreaterThan(0.7)
      // 对照:同一张脸在 4 档下落到灰 / 石色或纯白,这是把档位提高到 5 档以上的原因。
      const banded4 = dominant(styleId, { toneLevels: 4 })
      expect(banded4.chroma, `${styleId} 4 档脸部主色 ${banded4.id}`).toBeLessThan(0.02)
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
          "colors": 11,
          "hash": "07a89cd4e3a0b344e5e5c5bf5e98d2ad3c6774c0622e7d4765ccefd7edaced9d",
        },
        "polished": {
          "blankCells": 0,
          "colors": 21,
          "hash": "e01d94cb074d0d1d4485fea45651a5a9aa36c03ec05f172696c8b2d2686e0961",
        },
        "retro": {
          "blankCells": 0,
          "colors": 13,
          "hash": "b53fe8493a0d8b73c498383c0d355d912ac1ba400cb637a6b36ef39cefdbd0bd",
        },
        "sprite": {
          "blankCells": 0,
          "colors": 11,
          "hash": "40ed99e541353d35a52fa12cad52afcb5a059cba9abee737d9fb78ebaa1642b0",
        },
        "stardew": {
          "blankCells": 0,
          "colors": 19,
          "hash": "e7a8326da5e330263568319df48ccb30b0941141d189af094f7b13c4494bd40f",
        },
      }
    `)
  })

  it('多题材合成样例:五风格都产出合法、可区分的矩阵', () => {
    const cases = [
      ['animal', animal, 29, 29, 3],
      ['logo', logo, 29, 29, 2],
      ['landscape', landscape, 29, 21, 3],
      ['stillLife', stillLife, 29, 29, 3],
      ['fullBodySprite', fullBodySprite, 12, 24, 3],
    ]
    const paletteIds = new Set(PERLER_PALETTE.colors.map(color => color.id))
    for (const [name, source, gridWidth, gridHeight, minVariants] of cases) {
      const digests = new Set()
      for (const styleId of PIXEL_STYLE_IDS) {
        const first = run(styleId, source, gridWidth, gridHeight)
        const second = run(styleId, source, gridWidth, gridHeight)
        expect(digest(first), `${name}/${styleId} 应可复现`).toBe(digest(second))
        expect(first.labels.length).toBe(gridWidth * gridHeight)
        for (const color of first.colors) expect(paletteIds.has(color.id)).toBe(true)
        expect(Number.isFinite(first.statistics.meanColorErrorOklab)).toBe(true)
        expect(first.statistics.blankCellCount).toBeLessThanOrEqual(gridWidth * gridHeight)
        digests.add(digest(first))
      }
      // 平涂标志只有少量色块,风格差异天然小;其余题材至少三种矩阵。
      expect(digests.size, `${name}: 五风格区分度不足`).toBeGreaterThanOrEqual(minVariants)
    }
  })
})

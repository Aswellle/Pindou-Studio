// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { extractGridFeatures } from './pixelGridFeatures.js'
import {
  applyStyleDithering,
  assignLabels,
  buildDataCosts,
  cleanupConservative,
  computeStatistics,
  optimizeLabels,
  paletteToOklab,
  PIXEL_BLANK,
  selectBeadPaletteSubset,
} from './pixelGridQuantizer.js'
import { normalizePixelStyleSettings } from './pixelStylePresets.js'

const PALETTE = [
  { id: 'R', hex: '#FF0000', rgb: { r: 255, g: 0, b: 0 } },
  { id: 'G', hex: '#00FF00', rgb: { r: 0, g: 255, b: 0 } },
  { id: 'B', hex: '#0000FF', rgb: { r: 0, g: 0, b: 255 } },
  { id: 'K', hex: '#000000', rgb: { r: 0, g: 0, b: 0 } },
  { id: 'W', hex: '#FFFFFF', rgb: { r: 255, g: 255, b: 255 } },
]

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

function fakeFeatures({
  width,
  height,
  coverage,
  meanOklab,
  sampleOklab = meanOklab,
  sampleWeight = new Float32Array(coverage.length).fill(1),
  samplesPerAxis = 1,
  edgeStrength = new Float32Array(coverage.length),
  edgeRight = new Float32Array(coverage.length),
  edgeDown = new Float32Array(coverage.length),
  variance = new Float32Array(coverage.length),
}) {
  const cellCount = width * height
  return {
    width,
    height,
    cellCount,
    samplesPerAxis,
    coverage: Float32Array.from(coverage),
    meanOklab: Float32Array.from(meanOklab),
    sampleOklab: Float32Array.from(sampleOklab),
    sampleWeight: Float32Array.from(sampleWeight),
    sampleCoverage: Float32Array.from(sampleWeight),
    edgeStrength: Float32Array.from(edgeStrength),
    edgeRight: Float32Array.from(edgeRight),
    edgeDown: Float32Array.from(edgeDown),
    variance: Float32Array.from(variance),
    meanLinearRgb: new Float32Array(cellCount * 3),
  }
}

describe('品牌色卡子集选择', () => {
  it('只返回实际色卡颜色，数量不超过上限，重复运行完全一致', () => {
    const features = extractGridFeatures(
      image(4, 4, x => (x < 2 ? [220, 30, 30, 255] : [30, 40, 220, 255])),
      1,
      1
    )
    const first = selectBeadPaletteSubset(features, PALETTE, 2)
    const second = selectBeadPaletteSubset(features, PALETTE, 2)
    expect(first.indices).toEqual(second.indices)
    expect(first.indices.length).toBeLessThanOrEqual(2)
    expect(new Set(first.indices).size).toBe(first.indices.length)
    for (const color of first.colors) expect(PALETTE).toContain(color)
    expect(first.colors.map(color => color.id).sort()).toEqual(['B', 'R'])
  })

  it('目标不再下降时停止加色,不把 maxColors 填满', () => {
    // 四格完全同色:选到最近色后,再加任何颜色都不会降低目标,子集应停在 1 色。
    const features = fakeFeatures({
      width: 2,
      height: 2,
      coverage: [1, 1, 1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0],
    })
    const subset = selectBeadPaletteSubset(features, PALETTE, 4)
    expect(subset.indices).toHaveLength(1)
    // 正常多色输入仍然用得上上限内的颜色。
    const varied = fakeFeatures({
      width: 2,
      height: 2,
      coverage: [1, 1, 1, 1],
      meanOklab: [0.2, 0, 0, 0.8, 0, 0, 0.2, 0.2, 0, 0.8, -0.2, 0],
    })
    expect(selectBeadPaletteSubset(varied, PALETTE, 4).indices.length).toBeGreaterThan(1)
  })

  it('纯色图用 1 色时选中对应品牌色', () => {
    const features = extractGridFeatures(
      image(4, 4, () => [255, 0, 0, 255]),
      1,
      1
    )
    const subset = selectBeadPaletteSubset(features, PALETTE, 1)
    expect(subset.colors.map(color => color.id)).toEqual(['R'])
  })

  it('没有有效样本时返回空子集', () => {
    const features = extractGridFeatures(
      image(4, 4, () => [0, 0, 0, 0]),
      1,
      1
    )
    expect(selectBeadPaletteSubset(features, PALETTE, 3)).toEqual({ colors: [], oklab: [], indices: [] })
  })
})

describe('per-cell data cost 与标签分配', () => {
  it('子采样让红/蓝品牌色的代价低于绿色，而不是只看整格均值', () => {
    const features = extractGridFeatures(
      image(4, 4, x => (x < 2 ? [220, 30, 30, 255] : [30, 40, 220, 255])),
      1,
      1
    )
    const labs = paletteToOklab(PALETTE)
    const costs = buildDataCosts(features, labs)
    const costOf = id => costs[PALETTE.findIndex(color => color.id === id)]
    expect(costOf('R')).toBeLessThan(costOf('G'))
    expect(costOf('B')).toBeLessThan(costOf('G'))
    expect(assignLabels(features, costs, PALETTE.length)[0]).toBeLessThan(PALETTE.length)
  })

  it('透明格保持 BLANK；代价完全相同时取更小的色卡索引', () => {
    const blank = extractGridFeatures(
      image(2, 2, () => [0, 0, 0, 0]),
      1,
      1
    )
    const blankCosts = buildDataCosts(blank, paletteToOklab(PALETTE))
    expect(assignLabels(blank, blankCosts, PALETTE.length)[0]).toBe(PIXEL_BLANK)

    const tie = fakeFeatures({
      width: 1,
      height: 1,
      coverage: [1],
      meanOklab: [0.5, 0, 0],
    })
    const labels = assignLabels(tie, Float32Array.from([0.01, 0.01, 0.02]), 3)
    expect(labels[0]).toBe(0)
  })
})

describe('抖动', () => {
  const twoColors = PALETTE.filter(color => color.id === 'K' || color.id === 'W')
  const labs = paletteToOklab(twoColors)

  it('强度为 0 或风格关闭时不改变标签', () => {
    const features = fakeFeatures({
      width: 4,
      height: 4,
      coverage: new Array(16).fill(1),
      meanOklab: new Array(48).fill(0.5),
      variance: new Array(16).fill(0.01),
    })
    const labels = new Uint16Array(16).fill(0)
    const off = normalizePixelStyleSettings('retro', { ditherStrength: 0 })
    expect(applyStyleDithering(labels, features, labs, buildDataCosts(features, labs), off)).toBe(labels)
    const none = normalizePixelStyleSettings('chibi')
    expect(applyStyleDithering(labels, features, labs, buildDataCosts(features, labs), none)).toBe(labels)
  })

  it('选择性抖动在强边缘上被门控为零', () => {
    const features = fakeFeatures({
      width: 4,
      height: 1,
      coverage: [1, 1, 1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0],
      variance: [0.02, 0.02, 0.02, 0.02],
      edgeStrength: [1, 1, 1, 1],
    })
    const costs = buildDataCosts(features, labs)
    const labels = assignLabels(features, costs, 2)
    const settings = normalizePixelStyleSettings('stardew', {
      edgeProtection: 1,
      ditherStrength: 0.55,
    })
    const dithered = applyStyleDithering(labels, features, labs, costs, settings)
    expect(Array.from(dithered)).toEqual(Array.from(labels))
  })

  it('选择性误差扩散在平坦区域不产生抖点,full 仍会扩散', () => {
    // 全部同色且方差为 0:门控后的 selective 不应把误差扩散成网点。
    const features = fakeFeatures({
      width: 4,
      height: 4,
      coverage: new Array(16).fill(1),
      meanOklab: new Array(48).fill(0.5),
      variance: new Array(16).fill(0),
      edgeStrength: new Array(16).fill(0),
    })
    const costs = buildDataCosts(features, labs)
    const labels = assignLabels(features, costs, 2)
    const selective = normalizePixelStyleSettings('polished', {
      ditherMode: 'floyd-steinberg',
      ditherPolicy: 'selective',
      ditherStrength: 1,
      edgeProtection: 0,
    })
    const full = normalizePixelStyleSettings('polished', {
      ditherMode: 'floyd-steinberg',
      ditherPolicy: 'full',
      ditherStrength: 1,
      edgeProtection: 0,
    })
    const selectiveOut = applyStyleDithering(labels, features, labs, costs, selective)
    expect(new Set(selectiveOut)).toEqual(new Set([labels[0]]))
    const fullOut = applyStyleDithering(labels, features, labs, costs, full)
    expect(fullOut.some(label => label !== labels[0])).toBe(true)
  })

  it('误差扩散不进入透明格', () => {
    const features = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 0, 1],
      meanOklab: [0.5, 0, 0, 0, 0, 0, 0.5, 0, 0],
      variance: [0.02, 0, 0.02],
      edgeStrength: [0, 0, 0],
    })
    const labels = Uint16Array.from([0, PIXEL_BLANK, 1])
    const settings = normalizePixelStyleSettings('polished', {
      ditherMode: 'floyd-steinberg',
      ditherPolicy: 'full',
      ditherStrength: 1,
    })
    const dithered = applyStyleDithering(labels, features, labs, buildDataCosts(features, labs), settings)
    expect(dithered[1]).toBe(PIXEL_BLANK)
  })
})

describe('边缘感知标签优化', () => {
  const labs = paletteToOklab(PALETTE.filter(color => color.id === 'K' || color.id === 'W'))

  it('弱数据支持的孤立标签被邻域合并，强数据支持的细节保留', () => {
    const features = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0],
      edgeStrength: [0, 0, 0],
    })
    const weak = optimizeLabels(
      Uint16Array.from([0, 1, 0]),
      Float32Array.from([0, 0.5, 0.06, 0.05, 0, 0.5]),
      features,
      labs,
      normalizePixelStyleSettings('chibi', { regionMergeStrength: 1 })
    )
    expect(weak.labels[1]).toBe(0)

    const strong = optimizeLabels(
      Uint16Array.from([0, 1, 0]),
      Float32Array.from([0, 0.1, 0.5, 0.0, 0, 0.1]),
      features,
      labs,
      normalizePixelStyleSettings('chibi', { regionMergeStrength: 1 })
    )
    expect(strong.labels[1]).toBe(1)
  })

  it('透明格不参与优化，也不会被填充', () => {
    const features = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 0, 1],
      meanOklab: [0.5, 0, 0, 0, 0, 0, 0.5, 0, 0],
    })
    const result = optimizeLabels(
      Uint16Array.from([0, PIXEL_BLANK, 0]),
      Float32Array.from([0, 0.1, 0, 0, 0, 0.1]),
      features,
      labs,
      normalizePixelStyleSettings('chibi', { regionMergeStrength: 1 })
    )
    expect(result.labels[1]).toBe(PIXEL_BLANK)
  })
})

describe('保守清理', () => {
  it('只合并 data cost 更低的单格噪声，保留强数据细节', () => {
    const features = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0],
    })
    const noisy = cleanupConservative(
      Uint16Array.from([0, 1, 0]),
      Float32Array.from([0, 0.1, 0.05, 0.06, 0, 0.1]),
      features,
      normalizePixelStyleSettings('chibi')
    )
    expect(noisy.labels[1]).toBe(0)
    const detail = cleanupConservative(
      Uint16Array.from([0, 1, 0]),
      Float32Array.from([0, 0.1, 0.5, 0.0, 0, 0.1]),
      features,
      normalizePixelStyleSettings('chibi')
    )
    expect(detail.labels[1]).toBe(1)
  })

  it('透明格不被填充，轮廓上的单格不清理', () => {
    const features = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 0, 1],
      meanOklab: [0.5, 0, 0, 0, 0, 0, 0.5, 0, 0],
    })
    const blank = cleanupConservative(
      Uint16Array.from([0, PIXEL_BLANK, 0]),
      Float32Array.from([0, 0.1, 0, 0, 0, 0.1]),
      features,
      normalizePixelStyleSettings('chibi')
    )
    expect(blank.labels[1]).toBe(PIXEL_BLANK)

    const edge = fakeFeatures({
      width: 3,
      height: 1,
      coverage: [1, 1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0],
      edgeStrength: [0, 1, 0],
    })
    const kept = cleanupConservative(
      Uint16Array.from([0, 1, 0]),
      Float32Array.from([0, 0.1, 0.05, 0.06, 0, 0.1]),
      edge,
      normalizePixelStyleSettings('chibi')
    )
    expect(kept.labels[1]).toBe(1)
  })
})

describe('最终统计', () => {
  it('从最终矩阵重新扫描颜色用量、空白、连通域与色差', () => {
    const features = fakeFeatures({
      width: 4,
      height: 1,
      coverage: [1, 1, 0, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0, 0, 0, 0, 0.5, 0, 0],
    })
    const labels = Uint16Array.from([0, 0, PIXEL_BLANK, 1])
    const costs = Float32Array.from([0, 0.01, 0.01, 0, 0, 0, 0.09, 0.04])
    const stats = computeStatistics(labels, PALETTE.slice(0, 2), features, costs)
    expect(stats).toMatchObject({
      usedColorCount: 2,
      blankCellCount: 1,
      totalComponents: 2,
      singletonComponentCount: 1,
      smallComponentCellCount: 3,
    })
    expect(stats.colorUsage).toEqual([
      { colorId: 'R', count: 2 },
      { colorId: 'G', count: 1 },
    ])
    expect(stats.meanColorErrorOklab).toBeCloseTo(0.1, 4)
    // CIEDE2000 质量指标与 OKLab 距离口径不同,但都从最终矩阵重算且非负。
    expect(stats.meanColorErrorDeltaE00).toBeGreaterThan(0)
    expect(stats.percentile95ColorErrorDeltaE00).toBeGreaterThanOrEqual(stats.meanColorErrorDeltaE00)
  })

  it('用量相同时按色号码位排序,不依赖运行环境的 locale', () => {
    const features = fakeFeatures({
      width: 2,
      height: 1,
      coverage: [1, 1],
      meanOklab: [0.5, 0, 0, 0.5, 0, 0],
    })
    const palette = [
      { id: 'b', hex: '#000000' },
      { id: 'A', hex: '#FFFFFF' },
    ]
    const labels = Uint16Array.from([0, 1])
    const costs = Float32Array.from([0, 0.01, 0.01, 0])
    expect(computeStatistics(labels, palette, features, costs).colorUsage).toEqual([
      { colorId: 'A', count: 1 },
      { colorId: 'b', count: 1 },
    ])
  })
})

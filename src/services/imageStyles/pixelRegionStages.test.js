// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PIXEL_BLANK } from './pixelGridQuantizer.js'
import { simplifyRegionSteps, structuralOutlineSteps } from './pixelRegionStages.js'
import { drainSteps } from './stepRunner.js'

function featuresOf(width, height, { coverage = 1 } = {}) {
  const cellCount = width * height
  return {
    width,
    height,
    cellCount,
    coverage: new Float32Array(cellCount).fill(coverage),
    edgeStrength: new Float32Array(cellCount),
    edgeRight: new Float32Array(cellCount),
    edgeDown: new Float32Array(cellCount),
    meanOklab: new Float32Array(cellCount * 3),
  }
}

function settingsOf(overrides = {}) {
  return {
    regionMinCells: 4,
    detailProtection: 0.15,
    outlineMode: 'none',
    outlineStrength: 0.8,
    ...overrides,
  }
}

// 品牌色卡只取 OKLab 值;索引顺序即 tie-break 顺序。
const PALETTE = [
  [0.9, 0.02, 0.02], // 0 浅色
  [0.4, 0.02, 0.02], // 1 深色
  [0.25, 0.01, 0.01], // 2 更深
  [0.75, 0.02, 0.02], // 3 中间色
]

function costsFor(labels, paletteCount) {
  const costs = new Float32Array(labels.length * paletteCount)
  for (let cell = 0; cell < labels.length; cell += 1) {
    const own = labels[cell]
    for (let p = 0; p < paletteCount; p += 1) {
      // 自己的颜色代价最低,其余颜色都更差;数值只需保证确定性选择。
      costs[cell * paletteCount + p] = p === own ? 0 : 1 + p * 0.01
    }
  }
  return costs
}

function pixels(labels) {
  return Array.from(labels)
}

describe('区域简化', () => {
  it('低对比单格杂点并入相邻颜色', () => {
    const width = 7
    const height = 7
    const labels = new Uint16Array(width * height).fill(0)
    const center = 3 * width + 3
    labels[center] = 3
    const features = featuresOf(width, height)
    const costs = costsFor(labels, PALETTE.length)
    const result = drainSteps(simplifyRegionSteps(labels, features, PALETTE, costs, settingsOf()))
    expect(result[center]).toBe(0)
  })

  it('高对比单格细节不会被合并删除', () => {
    const width = 7
    const height = 7
    const labels = new Uint16Array(width * height).fill(0)
    const center = 3 * width + 3
    labels[center] = 1
    const features = featuresOf(width, height)
    const costs = costsFor(labels, PALETTE.length)
    const result = drainSteps(simplifyRegionSteps(labels, features, PALETTE, costs, settingsOf()))
    // 浅色 L0.9 与深色 L0.4 的差为 0.5,超过 0.15×1.8 的保护阈值。
    expect(result[center]).toBe(1)
  })

  it('空白格不被填充', () => {
    const width = 5
    const height = 5
    const labels = new Uint16Array(width * height).fill(0)
    const blank = 2 * width + 2
    labels[blank] = PIXEL_BLANK
    const features = featuresOf(width, height)
    const costs = costsFor(labels, PALETTE.length)
    const result = drainSteps(
      simplifyRegionSteps(labels, features, PALETTE, costs, settingsOf({ regionMinCells: 3 }))
    )
    expect(result[blank]).toBe(PIXEL_BLANK)
  })

  it('相同输入重复执行结果完全一致', () => {
    const width = 9
    const height = 9
    const labels = new Uint16Array(width * height).fill(0)
    labels[4 * width + 4] = 3
    labels[2 * width + 2] = 3
    const features = featuresOf(width, height)
    const costs = costsFor(labels, PALETTE.length)
    const first = drainSteps(simplifyRegionSteps(labels, features, PALETTE, costs, settingsOf()))
    const second = drainSteps(simplifyRegionSteps(labels, features, PALETTE, costs, settingsOf()))
    expect(pixels(first)).toEqual(pixels(second))
  })
})

describe('结构轮廓', () => {
  it('只在强边界较暗一侧加深,不改变另一侧', () => {
    const width = 8
    const height = 4
    const labels = new Uint16Array(width * height)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) labels[y * width + x] = x < 4 ? 0 : 1
    }
    const features = featuresOf(width, height)
    for (let y = 0; y < height; y += 1) features.edgeRight[y * width + 3] = 1
    const result = drainSteps(
      structuralOutlineSteps(labels, features, PALETTE, settingsOf({ outlineMode: 'structure' }))
    )
    // 深色一侧的首列变成更深的 2;浅色一侧保持 0。
    for (let y = 0; y < height; y += 1) {
      expect(result[y * width + 4]).toBe(2)
      expect(result[y * width + 3]).toBe(0)
    }
    // 深色区域内部不受影响。
    for (let y = 0; y < height; y += 1) expect(result[y * width + 6]).toBe(1)
  })

  it('轮廓模式不越过空白格,也不改写空白格', () => {
    const width = 5
    const height = 5
    const labels = new Uint16Array(width * height).fill(0)
    for (let y = 0; y < height; y += 1) labels[y * width + 4] = PIXEL_BLANK
    const features = featuresOf(width, height)
    const result = drainSteps(
      structuralOutlineSteps(labels, features, PALETTE, settingsOf({ outlineMode: 'silhouette' }))
    )
    for (let y = 0; y < height; y += 1) {
      // 浅色(0.9)的替身是次亮的一档 3(0.75),而不是最深的 2。
      expect(result[y * width + 3]).toBe(3)
      expect(result[y * width + 4]).toBe(PIXEL_BLANK)
    }
  })

  it('没有更暗的可用颜色时保持原标签', () => {
    const width = 6
    const height = 3
    const labels = new Uint16Array(width * height).fill(0)
    const features = featuresOf(width, height)
    const result = drainSteps(
      structuralOutlineSteps(labels, features, [[0.9, 0.02, 0.02]], settingsOf({ outlineMode: 'structure' }))
    )
    expect(pixels(result)).toEqual(pixels(labels))
  })
})

// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { extractGridFeatures } from './pixelGridFeatures.js'
import { applyStyleColorTransform, smoothGridFeatures } from './pixelStyleProcessor.js'
import { normalizePixelStyleSettings } from './pixelStylePresets.js'

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

const cellLab = (features, cell) => Array.from(features.meanOklab.subarray(cell * 3, cell * 3 + 3))

describe('边缘感知特征平滑', () => {
  it('smoothingStrength=0 是严格 no-op', () => {
    const features = extractGridFeatures(
      image(8, 8, () => [120, 90, 60, 255]),
      8,
      8
    )
    const settings = normalizePixelStyleSettings('polished', { smoothingStrength: 0 })
    expect(smoothGridFeatures(features, settings)).toBe(features)
  })

  it('降低小幅高频差异，且不修改输入、不填充透明格', () => {
    const source = image(12, 12, (x, y) => {
      if (x < 3) return [0, 0, 0, 0]
      const value = (x + y) % 2 ? 140 : 158
      return [value, value, value, 255]
    })
    const features = extractGridFeatures(source, 12, 12, { alphaBlankThreshold: 0.35 })
    const before = Array.from(features.meanOklab)
    const settings = normalizePixelStyleSettings('polished', {
      smoothingStrength: 0.6,
      edgeProtection: 0.2,
    })
    const smoothed = smoothGridFeatures(features, settings)
    expect(Array.from(features.meanOklab)).toEqual(before)
    for (let cell = 0; cell < 12 * 12; cell += 1) {
      if (features.coverage[cell] <= 0) expect(smoothed.coverage[cell]).toBe(0)
    }
    const delta = (grid, cell) => Math.abs(cellLab(grid, cell)[0] - cellLab(grid, cell + 1)[0])
    // 取棋盘内部的一对相邻格比较:平滑后差异应明显缩小。
    const cell = 5 * 12 + 5
    expect(delta(smoothed, cell)).toBeLessThan(delta(features, cell))
  })

  it('强边界阻止跨边缘平滑', () => {
    const source = image(8, 8, x => (x < 4 ? [220, 30, 30, 255] : [30, 40, 220, 255]))
    const features = extractGridFeatures(source, 8, 8)
    const settings = normalizePixelStyleSettings('chibi', {
      smoothingStrength: 1,
      edgeProtection: 1,
    })
    const smoothed = smoothGridFeatures(features, settings)
    const left = cellLab(smoothed, 7 * 8 + 3)
    const right = cellLab(smoothed, 7 * 8 + 4)
    expect(Math.hypot(right[0] - left[0], right[1] - left[1], right[2] - left[2])).toBeGreaterThan(0.25)
  })
})

describe('OKLab 风格颜色变换', () => {
  it('色阶量化只落在离散明度档位，亮度调整在量化之后仍然生效', () => {
    const features = extractGridFeatures(
      image(24, 2, x => [20 + x * 8, 20 + x * 8, 20 + x * 8, 255]),
      24,
      1
    )
    const retro = normalizePixelStyleSettings('retro')
    const stepped = applyStyleColorTransform(features, retro).features
    const bands = retro.toneLevels - 1
    const levels = new Set()
    for (let cell = 0; cell < 24; cell += 1) {
      const L = cellLab(stepped, cell)[0]
      const banded = Math.round(L * bands) / bands
      levels.add(banded)
      expect(Math.abs(L - banded)).toBeLessThan(1e-5)
    }
    expect(levels.size).toBeGreaterThan(1)
    const brighter = applyStyleColorTransform(features, retro, { brightness: 10 }).features
    expect(cellLab(brighter, 12)[0]).toBeGreaterThan(cellLab(stepped, 12)[0])
  })

  it('只压暗主体外缘，透明格保持空白', () => {
    const source = image(6, 6, x => (x < 2 ? [0, 0, 0, 0] : [190, 120, 80, 255]))
    const features = extractGridFeatures(source, 6, 6)
    const sprite = normalizePixelStyleSettings('sprite')
    const transformed = applyStyleColorTransform(features, sprite).features
    const edgeCell = 2 * 6 + 2
    const innerCell = 2 * 6 + 4
    expect(cellLab(transformed, edgeCell)[0]).toBeLessThan(cellLab(transformed, innerCell)[0])
    expect(Array.from(transformed.meanOklab.subarray(0, 6))).toEqual([0, 0, 0, 0, 0, 0])
    expect(Array.from(transformed.sampleOklab.subarray(0, 3))).toEqual([0, 0, 0])
  })

  it('变换后的颜色都能回到合法 sRGB 范围', () => {
    const features = extractGridFeatures(
      image(16, 16, (x, y) => [x * 16, y * 16, 255 - x * 8, 255]),
      16,
      16
    )
    for (const id of ['polished', 'stardew', 'retro', 'chibi', 'sprite']) {
      const { rgb } = applyStyleColorTransform(features, normalizePixelStyleSettings(id))
      for (let i = 0; i < rgb.length; i += 4) {
        if (!rgb[i + 3]) continue
        expect(rgb[i]).toBeGreaterThanOrEqual(0)
        expect(rgb[i]).toBeLessThanOrEqual(255)
        expect(rgb[i + 1]).toBeGreaterThanOrEqual(0)
        expect(rgb[i + 2]).toBeLessThanOrEqual(255)
      }
    }
  })
})

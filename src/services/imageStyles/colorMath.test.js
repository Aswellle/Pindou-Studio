// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  linearRgbToOklab,
  linearToSrgb,
  oklabDistanceSq,
  oklabToRgb,
  rgbToOklab,
  srgbToLinear,
} from './colorMath.js'

describe('sRGB 与线性 RGB', () => {
  it('端点精确，中间值符合标准传递函数', () => {
    expect(srgbToLinear(0)).toBe(0)
    expect(srgbToLinear(255)).toBe(1)
    expect(srgbToLinear(128)).toBeCloseTo(0.21586, 4)
    expect(linearToSrgb(0)).toBe(0)
    expect(linearToSrgb(1)).toBe(255)
  })

  it('0–255 全量往返误差不超过 1', () => {
    for (let value = 0; value <= 255; value += 1) {
      expect(Math.abs(linearToSrgb(srgbToLinear(value)) - value)).toBeLessThanOrEqual(1)
    }
  })
})

describe('OKLab', () => {
  it('黑白与参考红值落在已知位置', () => {
    const white = rgbToOklab(255, 255, 255)
    expect(white[0]).toBeCloseTo(1, 4)
    expect(Math.abs(white[1])).toBeLessThan(1e-4)
    expect(Math.abs(white[2])).toBeLessThan(1e-4)
    const black = rgbToOklab(0, 0, 0)
    expect(black[0]).toBeCloseTo(0, 5)
    const red = rgbToOklab(255, 0, 0)
    expect(red[0]).toBeCloseTo(0.6279, 3)
    expect(red[1]).toBeCloseTo(0.2249, 3)
    expect(red[2]).toBeCloseTo(0.1258, 3)
  })

  it('OKLab → sRGB 往返误差不超过 2，越色域时只收缩彩度', () => {
    for (const rgb of [
      [236, 47, 64],
      [18, 52, 86],
      [245, 222, 179],
      [90, 200, 120],
    ]) {
      const lab = rgbToOklab(...rgb)
      const back = oklabToRgb(...lab)
      back.forEach((value, i) => expect(Math.abs(value - rgb[i])).toBeLessThanOrEqual(2))
    }
    const clipped = oklabToRgb(0.5, 0.4, 0.4)
    expect(clipped.every(value => Number.isFinite(value) && value >= 0 && value <= 255)).toBe(true)
  })

  it('距离是三维欧氏平方距离，且与顺序无关', () => {
    const a = linearRgbToOklab(0.2, 0.4, 0.6)
    const b = linearRgbToOklab(0.6, 0.4, 0.2)
    expect(oklabDistanceSq(a, b)).toBeCloseTo(oklabDistanceSq(b, a), 12)
    expect(oklabDistanceSq(a, a)).toBe(0)
    expect(oklabDistanceSq(a, b)).toBeGreaterThan(0)
  })
})

// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { extractGridFeatures, resolveSubjectBounds } from './pixelGridFeatures.js'

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

const sample = (features, cell, sub) => {
  const slot = cell * features.samplesPerAxis ** 2 + sub
  return Array.from(features.sampleOklab.subarray(slot * 3, slot * 3 + 3))
}

describe('网格特征提取', () => {
  it('面积平均在线性 RGB 上做，黑白混合不会停在 gamma 中点', () => {
    const source = image(2, 1, x => (x === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]))
    const features = extractGridFeatures(source, 1, 1)
    expect(features.coverage[0]).toBeCloseTo(1, 5)
    // gamma 编码值直接平均会得到 127.5；线性平均应得到 0.5 → sRGB 约 188。
    expect(features.meanLinearRgb[0]).toBeCloseTo(0.5, 4)
    expect(features.meanLinearRgb[1]).toBeCloseTo(0.5, 4)
    expect(features.meanLinearRgb[2]).toBeCloseTo(0.5, 4)
  })

  it('2×2 子采样保留格内两种颜色，而不是只给一个均值', () => {
    const source = image(4, 4, x => (x < 2 ? [220, 30, 30, 255] : [30, 40, 220, 255]))
    const features = extractGridFeatures(source, 1, 1)
    expect(features.samplesPerAxis).toBe(2)
    const weights = Array.from(features.sampleWeight)
    expect(weights.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 5)
    const samples = [0, 1, 2, 3].map(sub => sample(features, 0, sub))
    const distance = (left, right) => Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2])
    // 同一列（0/2、1/3）是同一颜色；左右两列必须明显不同。
    expect(distance(samples[0], samples[2])).toBeLessThan(0.01)
    expect(distance(samples[1], samples[3])).toBeLessThan(0.01)
    expect(distance(samples[0], samples[1])).toBeGreaterThan(0.1)
    expect(features.variance[0]).toBeGreaterThan(0.01)
  })

  it('Alpha 覆盖决定空白：阈值两侧结果不同，透明像素不贡献颜色', () => {
    const source = image(2, 2, (_x, y) => (y === 0 ? [200, 40, 40, 255] : [0, 255, 0, 0]))
    const visible = extractGridFeatures(source, 1, 1, { alphaBlankThreshold: 0.35 })
    expect(visible.coverage[0]).toBeCloseTo(0.5, 4)
    expect(visible.meanLinearRgb[0]).toBeGreaterThan(0)
    const blank = extractGridFeatures(source, 1, 1, { alphaBlankThreshold: 0.6 })
    expect(blank.coverage[0]).toBeCloseTo(0.5, 4)
    expect(Array.from(blank.meanOklab)).toEqual([0, 0, 0])
    expect(Array.from(blank.sampleWeight)).toEqual([0, 0, 0, 0])
  })

  it('背景 mask 直接把格子置为空白，透明区域不被邻居填色', () => {
    const source = image(4, 1, () => [120, 120, 120, 255])
    const features = extractGridFeatures(source, 2, 1, { backgroundMask: new Uint8Array([1, 0]) })
    expect(features.coverage[0]).toBe(0)
    expect(Array.from(features.meanOklab.subarray(0, 3))).toEqual([0, 0, 0])
    expect(features.coverage[1]).toBeCloseTo(1, 5)
  })

  it('硬边产生右边界与边缘强度，纯色图两者都为 0', () => {
    const edge = extractGridFeatures(
      image(4, 2, x => (x < 2 ? [220, 30, 30, 255] : [30, 40, 220, 255])),
      2,
      1
    )
    expect(edge.edgeRight[0]).toBeGreaterThan(0.8)
    expect(edge.edgeStrength[0]).toBeGreaterThan(0.5)
    expect(edge.edgeStrength[1]).toBeGreaterThan(0.5)
    const flat = extractGridFeatures(
      image(4, 2, () => [90, 120, 150, 255]),
      2,
      1
    )
    expect(Array.from(flat.edgeStrength)).toEqual([0, 0])
    expect(Array.from(flat.edgeRight)).toEqual([0, 0])
  })

  it('源图小于网格时每个格都能采到颜色，不因放大出现空格', () => {
    const features = extractGridFeatures(
      image(1, 1, () => [255, 0, 0, 255]),
      3,
      3
    )
    expect(Array.from(features.coverage)).toEqual(new Array(9).fill(1))
    for (let cell = 0; cell < 9; cell += 1) {
      expect(features.meanOklab[cell * 3 + 1]).toBeCloseTo(0.2249, 3)
    }
  })

  it('同一输入重复提取完全一致', () => {
    const source = image(12, 9, (x, y) => [x * 17, y * 23, (x + y) * 11, 255])
    const first = extractGridFeatures(source, 5, 4)
    const second = extractGridFeatures(source, 5, 4)
    for (const key of [
      'meanLinearRgb',
      'meanOklab',
      'coverage',
      'variance',
      'edgeStrength',
      'edgeRight',
      'edgeDown',
      'sampleOklab',
      'sampleWeight',
      'sampleCoverage',
    ]) {
      expect(Array.from(second[key])).toEqual(Array.from(first[key]))
    }
  })

  it('composite 策略把透明像素合到指定背景色', () => {
    const source = image(2, 2, () => [0, 0, 0, 0])
    const features = extractGridFeatures(source, 1, 1, {
      alphaPolicy: 'composite',
      backgroundColor: [255, 255, 255],
    })
    expect(features.coverage[0]).toBeCloseTo(1, 5)
    expect(features.meanLinearRgb[0]).toBeCloseTo(1, 4)
    expect(features.meanLinearRgb[1]).toBeCloseTo(1, 4)
    expect(features.meanLinearRgb[2]).toBeCloseTo(1, 4)
  })

  it('拒绝非法尺寸与缓冲区长度', () => {
    expect(() =>
      extractGridFeatures({ width: 2 ** 32, height: 1, data: new Uint8ClampedArray(4) }, 9, 9)
    ).toThrow(RangeError)
    expect(() => extractGridFeatures({ width: 9, height: 9, data: new Uint8ClampedArray(4) }, 9, 9)).toThrow(
      RangeError
    )
    const valid = image(9, 9, () => [0, 0, 0, 255])
    expect(() => extractGridFeatures(valid, 201, 9)).toThrow(RangeError)
  })
})

describe('Sprite 主体框', () => {
  it('按 Alpha 轮廓 contain 到目标区域并保留留白', () => {
    const source = image(8, 8, (x, y) =>
      x >= 2 && x < 6 && y >= 2 && y < 6 ? [80, 170, 90, 255] : [0, 0, 0, 0]
    )
    const bounds = resolveSubjectBounds(source, 8, 8, {
      subjectPolicy: 'alpha-bounds',
      spritePaddingCells: 1,
    })
    expect(bounds).toEqual({
      subjectBounds: { x0: 2, y0: 2, x1: 6, y1: 6 },
      targetBounds: { x0: 1, y0: 1, x1: 7, y1: 7 },
    })
    const features = extractGridFeatures(source, 8, 8, bounds)
    expect(features.coverage[0]).toBe(0)
    expect(features.coverage[1 * 8 + 1]).toBe(1)
    expect(features.coverage[6 * 8 + 6]).toBe(1)
    expect(features.coverage[7 * 8 + 7]).toBe(0)
  })

  it('无 Alpha、铺满整图或非 alpha-bounds 时返回 null，不做自动抠图', () => {
    const opaque = image(8, 8, () => [10, 20, 30, 255])
    expect(
      resolveSubjectBounds(opaque, 8, 8, { subjectPolicy: 'alpha-bounds', spritePaddingCells: 1 })
    ).toBeNull()
    const sprite = image(8, 8, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? [1, 2, 3, 255] : [0, 0, 0, 0]))
    expect(
      resolveSubjectBounds(sprite, 8, 8, { subjectPolicy: 'preserve', spritePaddingCells: 1 })
    ).toBeNull()
  })
})

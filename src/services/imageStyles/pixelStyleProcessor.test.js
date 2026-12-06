// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { getPixelStylePreset, PIXEL_STYLE_IDS, resolvePixelStyleSourceSize } from './pixelStylePresets.js'
import { applyPixelStyleToImageData, samplePixelGrid } from './pixelStyleProcessor.js'

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { data, width, height }
}

const pixelAt = (grid, x, y) =>
  Array.from(grid.data.subarray((y * grid.width + x) * 4, (y * grid.width + x) * 4 + 4))

describe('Q 版区域采样', () => {
  it('按面积采样，不混入透明像素的 RGB', () => {
    const source = image(4, 2, x => (x === 0 ? [236, 47, 64, 255] : [0, 255, 0, 0]))
    const result = samplePixelGrid(source, 2, 1)
    expect(Array.from(result.data)).toEqual([236, 47, 64, 255, 0, 0, 0, 0])
  })

  it('独立处理一轴放大、一轴缩小，矩形取样不越界', () => {
    const source = image(2, 10, (x, y) => [100 * x, 20 * y, 0, 255])
    const result = samplePixelGrid(source, 9, 2)
    expect(pixelAt(result, 0, 0)).toEqual([0, 40, 0, 255])
    expect(pixelAt(result, 8, 1)).toEqual([100, 140, 0, 255])
  })

  it('拒绝非法尺寸和长度，并允许合同上限 1800 → 200', () => {
    const data = new Uint8ClampedArray(4 * 1800 * 1800)
    expect(() => samplePixelGrid({ data, width: 2 ** 32, height: 1 }, 9, 9)).toThrow(RangeError)
    expect(() => samplePixelGrid({ data, width: 9, height: 9 }, 9, 9)).toThrow(RangeError)
    expect(() => samplePixelGrid({ data, width: 1800, height: 1800 }, 201, 9)).toThrow(RangeError)
    const result = samplePixelGrid({ data, width: 1800, height: 1800 }, 200, 200)
    expect(result.data.length).toBe(4 * 200 * 200)
    expect(result.data.every(value => value === 0)).toBe(true)
    expect(resolvePixelStyleSourceSize(200, 200, 'polished')).toBe(1800)
  })
})

describe('Q 版风格化', () => {
  it('五个预设不可变；拒绝把对象当作 preset', () => {
    for (const id of PIXEL_STYLE_IDS) {
      const preset = getPixelStylePreset(id)
      expect(preset.id).toBe(id)
      expect(Object.isFrozen(preset) && Object.isFrozen(preset.grade)).toBe(true)
    }
    expect(getPixelStylePreset({ id: 'sprite' }).id).toBe('polished')
    expect(getPixelStylePreset('__proto__').id).toBe('polished')
  })

  it.each(PIXEL_STYLE_IDS)('%s 不在均匀图中制造颜色、轮廓或透明格', pixelStyle => {
    const result = applyPixelStyleToImageData(
      image(24, 18, () => [190, 90, 52, 255]),
      { pixelStyle }
    )
    const first = pixelAt(result, 0, 0)
    expect(first[3]).toBe(255)
    expect(result.data.every((value, i) => value === first[i % 4])).toBe(true)
    expect(result.edgeMap.every(value => value === 0)).toBe(true)
  })

  it('保留双色硬边；边缘图不会把内部纯色区域当作轮廓', () => {
    const source = image(24, 18, x => (x < 12 ? [224, 35, 35, 255] : [35, 45, 230, 255]))
    const result = applyPixelStyleToImageData(source, { pixelStyle: 'sprite' })
    const [red, , blue] = pixelAt(result, 11, 9)
    const [otherRed, , otherBlue] = pixelAt(result, 12, 9)
    expect(red - blue).toBeGreaterThan(80)
    expect(otherBlue - otherRed).toBeGreaterThan(80)
    expect(result.edgeMap[9 * 24 + 11]).toBeGreaterThan(0.45)
    expect(result.edgeMap[9 * 24 + 5]).toBe(0)
  })

  it('压缩灰度渐变但不颠倒明暗；亮度设置仍然有效', () => {
    const source = image(50, 9, x => [20 + x * 4, 20 + x * 4, 20 + x * 4, 255])
    const result = applyPixelStyleToImageData(source, { pixelStyle: 'retro' })
    const tones = Array.from({ length: 50 }, (_, x) => pixelAt(result, x, 4)[0])
    const gaps = tones.slice(1).map((value, i) => value - tones[i])
    const levels = getPixelStylePreset('retro').settings.toneLevels
    expect(gaps.every(gap => gap >= 0)).toBe(true)
    // 渐变被压成不超过档位数的几个离散明度,相邻档位之间是一次明显跳变。
    expect(new Set(tones).size).toBeLessThanOrEqual(levels)
    expect(gaps.filter(gap => gap > 30).length).toBeLessThanOrEqual(levels - 1)
    expect(gaps.some(gap => gap > 30)).toBe(true)
    const brighter = applyPixelStyleToImageData(source, { pixelStyle: 'retro', brightness: 10 })
    expect(pixelAt(brighter, 30, 4)[0]).toBeGreaterThan(tones[30])
  })

  it('降噪抑制小幅高频变化，不污染透明区或修改输入', () => {
    const source = image(24, 18, (x, y) => {
      if (x < 4) return [0, 0, 0, 0]
      const v = (x + y) % 2 ? 143 : 159
      return [v, v, v, 255]
    })
    const before = source.data.slice()
    const result = applyPixelStyleToImageData(source, { pixelStyle: 'polished' })
    expect(pixelAt(result, 2, 9)).toEqual([0, 0, 0, 0])
    expect(pixelAt(result, 4, 9)[3]).toBe(255)
    expect(Math.abs(pixelAt(result, 10, 9)[0] - pixelAt(result, 11, 9)[0])).toBeLessThan(16)
    expect(source.data).toEqual(before)
  })

  it('同一轮廓有五个可区别又确定的输出；小人的内描边更明显', () => {
    const source = image(24, 18, (x, y) => {
      if (x < 4 || x >= 20 || y < 3 || y >= 15) return [0, 0, 0, 0]
      return [192 + (x % 4) * 9, 88 + y * 5, 80 + x * 4, 255]
    })
    const results = PIXEL_STYLE_IDS.map(pixelStyle => {
      const first = applyPixelStyleToImageData(source, { pixelStyle })
      expect(first).toEqual(applyPixelStyleToImageData(source, { pixelStyle }))
      return first
    })
    expect(new Set(results.map(result => result.data.join(','))).size).toBe(5)
    const redDrop = result => pixelAt(result, 5, 7)[0] - pixelAt(result, 4, 7)[0]
    expect(redDrop(results[4])).toBeGreaterThan(redDrop(results[0]))
  })
})

// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  analyzeBorderBackground,
  BACKGROUND_TOLERANCE_RANGE,
  detectBorderBackground,
  normalizeBackgroundTolerance,
  subjectBoundsOfMask,
} from './backgroundMask.js'
import { extractGridFeatures, resolveSubjectBounds } from './pixelGridFeatures.js'
import { normalizePixelStyleSettings } from './pixelStylePresets.js'

function grid(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { width, height, data }
}

// 白底 + 居中的红色方块(6..13 × 5..12),四周留 5 格以上背景。
const sticker = (background = [245, 245, 245]) =>
  grid(20, 18, (x, y) => (x >= 6 && x < 14 && y >= 5 && y < 13 ? [190, 56, 70, 255] : [...background, 255]))

describe('纯色背景分离', () => {
  it('白底贴纸:背景全部选中,主体一格不动', () => {
    const report = analyzeBorderBackground(sticker())
    expect(report.accepted).toBe(true)
    expect(report.reason).toBeNull()
    expect(report.removed).toBe(20 * 18 - 8 * 8)
    expect(report.agreement).toBe(1)
    for (let y = 5; y < 13; y += 1) {
      for (let x = 6; x < 14; x += 1) expect(report.mask[y * 20 + x]).toBe(0)
    }
    expect(subjectBoundsOfMask(report.mask, 20, 18)).toEqual({ x0: 6, y0: 5, x1: 14, y1: 13 })
  })

  it('四边不是同一种颜色时不做猜测', () => {
    const busy = grid(20, 18, (x, y) => [40 + x * 9, 60 + y * 10, 120, 255])
    const report = analyzeBorderBackground(busy)
    expect(report.accepted).toBe(false)
    expect(report.reason).toBe('border-mixed')
    expect(detectBorderBackground(busy)).toBeNull()
  })

  it('主体外还有成片近似背景色(渐变 / 柔影)时放弃,而不是留下锯齿状半截背景', () => {
    // 白底,主体外面套一圈 3 格宽的浅灰柔影:柔影颜色比容差远一点,flood-fill
    // 只吃得下外面的白,柔影会整圈留下来。
    const shadowed = grid(24, 22, (x, y) => {
      if (x >= 9 && x < 15 && y >= 8 && y < 14) return [190, 56, 70, 255]
      const ring = Math.max(Math.abs(x - 12), Math.abs(y - 11))
      return ring <= 5 ? [225, 225, 225, 255] : [245, 245, 245, 255]
    })
    const strict = analyzeBorderBackground(shadowed, { tolerance: 0.03 })
    expect(strict.accepted).toBe(false)
    expect(strict.reason).toBe('near-background-leftovers')
    expect(strict.leftovers).toBeGreaterThan(20)
    // 容差放宽到能把柔影也算作背景时,背景连同柔影一起干净地去掉。
    const loose = analyzeBorderBackground(shadowed, { tolerance: 0.12 })
    expect(loose.accepted).toBe(true)
    expect(loose.removed).toBe(24 * 22 - 6 * 6)
  })

  it('主体压到画幅边缘:背景照常移除,但不作为取景依据', () => {
    const touching = grid(16, 16, (x, y) =>
      x >= 5 && x < 11 && y >= 5 && y < 16 ? [60, 120, 200, 255] : [250, 250, 250, 255]
    )
    const report = analyzeBorderBackground(touching)
    expect(report.accepted).toBe(true)
    expect(report.removed).toBe(16 * 16 - 6 * 11)
    expect(subjectBoundsOfMask(report.mask, 16, 16)).toBeNull()
  })

  it('主体占掉大半圈边缘时不做猜测;整张都是背景也不产出 mask', () => {
    const crowded = grid(16, 16, (x, y) =>
      x >= 5 && x < 16 && y >= 5 && y < 16 ? [60, 120, 200, 255] : [250, 250, 250, 255]
    )
    expect(analyzeBorderBackground(crowded).reason).toBe('border-mixed')
    expect(analyzeBorderBackground(grid(8, 8, () => [250, 250, 250, 255])).reason).toBe('coverage-too-large')
    // 主体几乎铺满、只剩一圈边:这一圈背景照样去得干净。
    const framed = grid(8, 8, (x, y) =>
      x > 0 && x < 7 && y > 0 && y < 7 ? [20, 20, 20, 255] : [250, 250, 250, 255]
    )
    expect(analyzeBorderBackground(framed)).toMatchObject({ accepted: true, removed: 28 })
  })

  it('边缘上有透明格的素材不处理:不透明的边缘往往是主体本身', () => {
    // 竖长贴纸上下顶到画幅:上下两条边全是主体颜色,不能当成背景删掉。
    const source = grid(12, 12, x => (x >= 3 && x < 9 ? [200, 40, 40, 255] : [0, 0, 0, 0]))
    const report = analyzeBorderBackground(source)
    expect(report.accepted).toBe(false)
    expect(report.reason).toBe('transparent-border')
    expect(report.mask).toBeNull()
    // 四边全透明(主体完全在画幅内部)同样没有可用的背景样本。
    const inset = grid(12, 12, (x, y) =>
      x >= 3 && x < 9 && y >= 3 && y < 9 ? [200, 40, 40, 255] : [0, 0, 0, 0]
    )
    expect(analyzeBorderBackground(inset).reason).toBe('no-border-samples')
  })

  it('同一输入重复分析结果完全一致', () => {
    const source = sticker([236, 232, 224])
    const first = analyzeBorderBackground(source)
    const second = analyzeBorderBackground(source)
    expect(Array.from(second.mask)).toEqual(Array.from(first.mask))
    expect(second.lab).toEqual(first.lab)
  })

  it('容差收敛到合法范围,非有限数字回退默认值', () => {
    const { min, max, default: fallback } = BACKGROUND_TOLERANCE_RANGE
    expect(normalizeBackgroundTolerance(5)).toBe(max)
    expect(normalizeBackgroundTolerance(-1)).toBe(min)
    expect(normalizeBackgroundTolerance(0.1)).toBe(0.1)
    expect(normalizeBackgroundTolerance(Number.NaN)).toBe(fallback)
    expect(normalizeBackgroundTolerance(undefined)).toBe(fallback)
  })
})

describe('Sprite 按可靠的背景分离结果取景', () => {
  // 源图 200×180:白底,主体占中间 40% 宽、44% 高,与 sticker 网格的格子比例一致。
  const source = grid(200, 180, (x, y) =>
    x >= 60 && x < 140 && y >= 50 && y < 130 ? [190, 56, 70, 255] : [245, 245, 245, 255]
  )
  const mask = detectBorderBackground(sticker()).mask

  it('optional-mask 策略下,把主体框 contain 到留白后的目标网格', () => {
    const settings = normalizePixelStyleSettings('sprite')
    expect(settings.subjectPolicy).toBe('optional-mask')
    const bounds = resolveSubjectBounds(source, 20, 18, settings, mask)
    expect(bounds.subjectBounds).toEqual({ x0: 60, y0: 50, x1: 140, y1: 130 })
    // 主体 8×8、留白 1 格:可用 18×16,正方形主体取 16×16,居中。
    expect(bounds.targetBounds).toEqual({ x0: 2, y0: 1, x1: 18, y1: 17 })
  })

  it('只认 Alpha 的策略不使用背景 mask;没有 mask 时继续整图映射', () => {
    const sprite = normalizePixelStyleSettings('sprite')
    expect(
      resolveSubjectBounds(source, 20, 18, { ...sprite, subjectPolicy: 'alpha-bounds' }, mask)
    ).toBeNull()
    expect(resolveSubjectBounds(source, 20, 18, sprite, null)).toBeNull()
    expect(resolveSubjectBounds(source, 20, 18, normalizePixelStyleSettings('chibi'), mask)).toBeNull()
  })

  it('素材自带 Alpha 时优先用 Alpha 轮廓', () => {
    const withAlpha = grid(200, 180, x => (x >= 80 && x < 120 ? [30, 30, 30, 255] : [0, 0, 0, 0]))
    const settings = normalizePixelStyleSettings('sprite')
    expect(resolveSubjectBounds(withAlpha, 20, 18, settings, mask).subjectBounds).toEqual({
      x0: 80,
      y0: 0,
      x1: 120,
      y1: 180,
    })
  })

  it('取景框内的特征只来自主体区域,框外保持空白', () => {
    const settings = normalizePixelStyleSettings('sprite')
    const bounds = resolveSubjectBounds(source, 20, 18, settings, mask)
    const features = extractGridFeatures(source, 20, 18, {
      samplingQuality: settings.samplingQuality,
      alphaPolicy: settings.alphaPolicy,
      alphaBlankThreshold: settings.alphaBlankThreshold,
      subjectBounds: bounds.subjectBounds,
      targetBounds: bounds.targetBounds,
    })
    expect(features.coverage[0]).toBe(0)
    expect(features.coverage[9 * 20 + 9]).toBe(1)
    for (let y = 1; y < 17; y += 1) {
      for (let x = 2; x < 18; x += 1) expect(features.coverage[y * 20 + x]).toBe(1)
    }
  })
})

// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PIXEL_STYLE,
  getPixelStylePreset,
  normalizePixelStyleSettings,
  PIXEL_ENGINE_VERSION,
  PIXEL_STYLE_IDS,
  PIXEL_STYLE_STAGES,
} from './pixelStylePresets.js'

describe('像素风格预设注册表', () => {
  it('每个预设都有版本、settings、阶段与约束，且全部只读', () => {
    for (const id of PIXEL_STYLE_IDS) {
      const preset = getPixelStylePreset(id)
      expect(preset.id).toBe(id)
      expect(preset.version).toBeGreaterThanOrEqual(1)
      expect(Object.isFrozen(preset)).toBe(true)
      expect(Object.isFrozen(preset.settings)).toBe(true)
      expect(Object.isFrozen(preset.pipeline)).toBe(true)
      expect(Object.isFrozen(preset.constraints)).toBe(true)
      expect(preset.pipeline.length).toBeGreaterThan(0)
      expect(preset.pipeline.every(stage => PIXEL_STYLE_STAGES.includes(stage))).toBe(true)
      expect(preset.settings.maxColors).toBe(preset.defaultMaxColors)
      // 抖动阶段只在开启抖动时出现，避免「配置说关、流水线还在跑」。
      expect(preset.pipeline.includes('dither')).toBe(preset.settings.ditherMode !== 'none')
    }
  })

  it('未知风格仍回退到默认风格，并保留可读取的实际 id', () => {
    expect(getPixelStylePreset({ id: 'sprite' }).id).toBe(DEFAULT_PIXEL_STYLE)
    expect(getPixelStylePreset('__proto__').id).toBe(DEFAULT_PIXEL_STYLE)
    expect(normalizePixelStyleSettings('nope').styleId).toBe(DEFAULT_PIXEL_STYLE)
  })

  it('规范化把覆盖值 clamp 到 schema 范围，并带上引擎与风格版本', () => {
    const settings = normalizePixelStyleSettings('retro', {
      maxColors: 999,
      smoothingStrength: -1,
      contrast: 5,
      warmth: -2,
      toneLevels: 1,
      spritePaddingCells: 99,
      unknownField: 'ignored',
    })
    expect(settings).toMatchObject({
      engineVersion: PIXEL_ENGINE_VERSION,
      styleId: 'retro',
      styleVersion: getPixelStylePreset('retro').version,
      maxColors: 64,
      smoothingStrength: 0,
      contrast: 1.3,
      warmth: -0.03,
      toneLevels: 2,
      spritePaddingCells: 8,
    })
    expect('unknownField' in settings).toBe(false)
    expect(Object.isFrozen(settings)).toBe(true)
    // 下限与 constraints.minColors 一致:4 色以下不是合法的风格上限。
    expect(normalizePixelStyleSettings('retro', { maxColors: 1 }).maxColors).toBe(4)
  })

  it('分档风格的明度档位不少于 5，浅肤色不会被压进灰色一档', () => {
    // 真实人像校准:4 档时亮度约 0.8 的浅肤色被就近压到 0.667，低彩度的暖色在这个
    // 亮度上离品牌色卡的灰 / 石色最近，整张脸变灰。5 档及以上浅肤色保持在 0.75 以上。
    for (const id of PIXEL_STYLE_IDS) {
      const { toneLevels } = getPixelStylePreset(id).settings
      if (toneLevels === null) continue
      expect(toneLevels).toBeGreaterThanOrEqual(5)
      const skin = 0.8
      const banded = Math.round(skin * (toneLevels - 1)) / (toneLevels - 1)
      expect(banded).toBeGreaterThanOrEqual(0.75)
    }
  })

  it('toneLevels 可以显式关闭；非法枚举与非有限数字直接报错', () => {
    expect(normalizePixelStyleSettings('chibi', { toneLevels: null }).toneLevels).toBeNull()
    expect(() => normalizePixelStyleSettings('chibi', { ditherMode: 'random' })).toThrow(RangeError)
    expect(() => normalizePixelStyleSettings('chibi', { samplingQuality: 'ultra' })).toThrow(RangeError)
    expect(() => normalizePixelStyleSettings('chibi', { contrast: Number.NaN })).toThrow(RangeError)
    expect(() => normalizePixelStyleSettings('chibi', { toneLevels: Infinity })).toThrow(RangeError)
  })

  it('五种风格的策略确有差异，而不是只改色数', () => {
    const signatures = PIXEL_STYLE_IDS.map(id => {
      const { settings, pipeline } = getPixelStylePreset(id)
      return JSON.stringify([
        pipeline,
        settings.ditherMode,
        settings.ditherPolicy,
        settings.toneLevels,
        settings.edgeProtection,
        settings.smoothingStrength,
        settings.subjectPolicy,
      ])
    })
    expect(new Set(signatures).size).toBe(5)
  })
})

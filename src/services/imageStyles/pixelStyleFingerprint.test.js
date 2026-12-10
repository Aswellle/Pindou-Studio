// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  createPixelStyleFingerprint,
  hashString,
  paletteRevisionOf,
  stableSerialize,
} from './pixelStyleFingerprint.js'
import { pixelStyleFingerprintForSettings } from './pixelStyleFingerprintForSettings.js'
import { normalizePixelStyleSettings, PIXEL_ENGINE_VERSION } from './pixelStylePresets.js'

const BASE = {
  styleId: 'retro',
  styleVersion: 2,
  gridWidth: 57,
  gridHeight: 57,
  paletteId: 'perler',
  paletteRevision: 'abcd1234',
  seed: 0,
  maxColors: 16,
  brightness: 0,
  contrast: 0,
  removeBackground: true,
  settings: normalizePixelStyleSettings('retro'),
}

describe('稳定序列化', () => {
  it('对象键排序、数组保序、-0 归一', () => {
    expect(stableSerialize({ b: 1, a: [2, 1] })).toBe(stableSerialize({ a: [2, 1], b: 1 }))
    expect(stableSerialize([2, 1])).not.toBe(stableSerialize([1, 2]))
    expect(stableSerialize(-0)).toBe('0')
    expect(stableSerialize({ x: null, y: true })).toBe('{"x":null,"y":true}')
  })

  it('非有限数字、undefined 与函数直接报错', () => {
    expect(() => stableSerialize(Number.NaN)).toThrow(TypeError)
    expect(() => stableSerialize(Infinity)).toThrow(TypeError)
    expect(() => stableSerialize({ a: undefined })).toThrow(TypeError)
    expect(() => stableSerialize({ a: () => 1 })).toThrow(TypeError)
  })

  it('短 hash 稳定且对内容敏感', () => {
    expect(hashString('perler')).toBe(hashString('perler'))
    expect(hashString('perler')).not.toBe(hashString('mard'))
  })
})

describe('像素生成指纹', () => {
  it('同一组输入得到同一字符串，键顺序不影响结果', () => {
    expect(createPixelStyleFingerprint(BASE)).toBe(createPixelStyleFingerprint({ ...BASE }))
    const reordered = Object.fromEntries(Object.entries(BASE).reverse())
    expect(createPixelStyleFingerprint(reordered)).toBe(createPixelStyleFingerprint(BASE))
  })

  it('风格版本、色卡 revision、色数与参数变化都会改变指纹', () => {
    const base = createPixelStyleFingerprint(BASE)
    expect(createPixelStyleFingerprint({ ...BASE, styleVersion: 3 })).not.toBe(base)
    expect(createPixelStyleFingerprint({ ...BASE, paletteRevision: 'ffffffff' })).not.toBe(base)
    expect(createPixelStyleFingerprint({ ...BASE, maxColors: 12 })).not.toBe(base)
    expect(createPixelStyleFingerprint({ ...BASE, brightness: 5 })).not.toBe(base)
    expect(
      createPixelStyleFingerprint({
        ...BASE,
        settings: normalizePixelStyleSettings('retro', { ditherStrength: 0.2 }),
      })
    ).not.toBe(base)
  })

  it('便捷入口与 Worker 字段一致，并包含引擎版本', () => {
    const fingerprint = pixelStyleFingerprintForSettings({
      styleId: 'retro',
      gridWidth: 57,
      gridHeight: 57,
      paletteId: 'perler',
      maxColors: 16,
    })
    expect(fingerprint).toContain(`"engineVersion":${PIXEL_ENGINE_VERSION}`)
    expect(fingerprint).toContain('"styleId":"retro"')
    expect(fingerprint).toContain('"paletteId":"perler"')
    expect(fingerprint).toBe(
      pixelStyleFingerprintForSettings({
        styleId: 'retro',
        gridWidth: 57,
        gridHeight: 57,
        paletteId: 'perler',
        maxColors: 16,
      })
    )
  })

  it('品牌色卡 revision 对 id 与 hex 变化都敏感', () => {
    const colors = [
      { id: 'P01', hex: '#FFFFFF' },
      { id: 'P02', hex: '#000000' },
    ]
    expect(paletteRevisionOf(colors)).toBe(paletteRevisionOf(colors))
    expect(paletteRevisionOf([...colors, { id: 'P03', hex: '#FF0000' }])).not.toBe(paletteRevisionOf(colors))
    expect(paletteRevisionOf([{ ...colors[0], hex: '#FEFEFE' }, colors[1]])).not.toBe(
      paletteRevisionOf(colors)
    )
  })
})

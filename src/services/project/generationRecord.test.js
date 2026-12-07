import { describe, expect, it } from 'vitest'
import { hashString } from '../imageStyles/pixelStyleFingerprint.js'
import {
  createGenerationRecord,
  GENERATION_RECORD_VERSION,
  normalizeGenerationRecord,
} from './generationRecord.js'

const result = {
  renderMode: 'chibi',
  pixelStyle: 'chibi',
  width: 21,
  height: 16,
  engineVersion: 2,
  styleVersion: 3,
  settingsFingerprint: '{"engineVersion":2,"styleId":"chibi"}',
  effectiveMaxColors: 24,
  statistics: {
    usedColorCount: 15,
    colorUsage: [{ colorId: 'P18', count: 40 }],
    blankCellCount: 4,
    singletonComponentCount: 19,
    smallComponentCellCount: 30,
    totalComponents: 88,
    meanColorErrorOklab: 0.0671,
    percentile95ColorErrorOklab: 0.172,
  },
  background: { accepted: true, reason: null, removedCells: 264, agreement: 1, tolerance: 0.06 },
}
const settings = {
  paletteId: 'mard',
  maxColors: 24,
  brightness: 0,
  contrast: -4,
  removeBackground: true,
  backgroundTolerance: 0.06,
}

describe('createGenerationRecord', () => {
  it('由 Q 版结果与生成设置构造记录:只保留 cells 推不出来的信息', () => {
    const record = createGenerationRecord(result, settings, { generatedAt: '2026-12-07T00:00:00.000Z' })
    expect(record).toEqual({
      version: GENERATION_RECORD_VERSION,
      generatedAt: '2026-12-07T00:00:00.000Z',
      engineVersion: 2,
      styleId: 'chibi',
      styleVersion: 3,
      gridWidth: 21,
      gridHeight: 16,
      paletteId: 'mard',
      maxColors: 24,
      brightness: 0,
      contrast: -4,
      removeBackground: true,
      backgroundTolerance: 0.06,
      // 只存指纹短摘要;逐色用量可由 cells 现算,不进记录。
      fingerprint: hashString(result.settingsFingerprint),
      statistics: {
        usedColorCount: 15,
        blankCellCount: 4,
        singletonComponentCount: 19,
        smallComponentCellCount: 30,
        totalComponents: 88,
        meanColorErrorOklab: 0.0671,
        percentile95ColorErrorOklab: 0.172,
      },
      background: { accepted: true, reason: null, removedCells: 264, tolerance: 0.06 },
    })
    expect(JSON.stringify(record).length).toBeLessThan(600)
  })

  it('CIEDE2000 指标可选:有则保存,缺失或非法不影响记录读取', () => {
    const withDelta = {
      ...result,
      statistics: {
        ...result.statistics,
        meanColorErrorDeltaE00: 3.2,
        percentile95ColorErrorDeltaE00: 7.4,
      },
    }
    const record = createGenerationRecord(withDelta, settings)
    expect(record.statistics).toMatchObject({
      meanColorErrorDeltaE00: 3.2,
      percentile95ColorErrorDeltaE00: 7.4,
    })
    expect(normalizeGenerationRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    // 旧记录没有这两个字段同样合法。
    const legacy = createGenerationRecord(result, settings)
    expect(normalizeGenerationRecord(JSON.parse(JSON.stringify(legacy)))).toEqual(legacy)
    // 可选字段非法时只丢这一项,必需统计仍在。
    const dirty = normalizeGenerationRecord({
      ...record,
      statistics: { ...record.statistics, meanColorErrorDeltaE00: 'x' },
    })
    expect(dirty).not.toBeNull()
    expect('meanColorErrorDeltaE00' in dirty.statistics).toBe(false)
    expect(dirty.statistics.meanColorErrorOklab).toBe(0.0671)
  })

  it('真实图像结果、缺少必要字段或统计不合法时不产出记录', () => {
    expect(createGenerationRecord({ ...result, renderMode: 'photo' }, settings)).toBeNull()
    expect(createGenerationRecord(null, settings)).toBeNull()
    expect(createGenerationRecord({ ...result, settingsFingerprint: undefined }, settings)).toBeNull()
    expect(createGenerationRecord({ ...result, engineVersion: 'two' }, settings)).toBeNull()
    expect(createGenerationRecord({ ...result, statistics: undefined }, settings)).toBeNull()
    expect(
      createGenerationRecord(
        { ...result, statistics: { ...result.statistics, usedColorCount: -1 } },
        settings
      )
    ).toBeNull()
  })

  it('没有尝试背景分离时 background 为 null、容差为 null', () => {
    const record = createGenerationRecord(
      { ...result, background: null },
      { ...settings, removeBackground: false, backgroundTolerance: undefined }
    )
    expect(record.background).toBeNull()
    expect(record.backgroundTolerance).toBeNull()
    expect(record.removeBackground).toBe(false)
    // 关闭背景移除时,界面仍会带默认容差;记录里不保存这个用不上的参数。
    expect(
      createGenerationRecord({ ...result, background: null }, { ...settings, removeBackground: false })
        .backgroundTolerance
    ).toBeNull()
  })
})

describe('normalizeGenerationRecord', () => {
  it('与 createGenerationRecord 互为往返:存进去再读出来完全一致', () => {
    const record = createGenerationRecord(result, settings, { generatedAt: '2026-12-07T00:00:00.000Z' })
    expect(normalizeGenerationRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
    const refused = createGenerationRecord(
      { ...result, background: { accepted: false, reason: 'border-mixed', removedCells: 0, agreement: 0.4 } },
      settings
    )
    expect(normalizeGenerationRecord(JSON.parse(JSON.stringify(refused)))).toEqual(refused)
  })

  it('存储层或文件里的脏值一律当作没有记录', () => {
    const record = createGenerationRecord(result, settings)
    expect(normalizeGenerationRecord(null)).toBeNull()
    expect(normalizeGenerationRecord('chibi')).toBeNull()
    expect(normalizeGenerationRecord([])).toBeNull()
    expect(normalizeGenerationRecord({ ...record, version: 2 })).toBeNull()
    expect(normalizeGenerationRecord({ ...record, fingerprint: 'not-a-hash' })).toBeNull()
    expect(normalizeGenerationRecord({ ...record, styleId: undefined })).toBeNull()
    expect(normalizeGenerationRecord({ ...record, gridWidth: 0 })).toBeNull()
    expect(normalizeGenerationRecord({ ...record, statistics: { usedColorCount: 3 } })).toBeNull()
    expect(
      normalizeGenerationRecord({
        ...record,
        background: { accepted: false, reason: 'made-up', removedCells: 0 },
      })
    ).toBeNull()
  })

  it('丢掉未知字段,缺失的可选字段取默认值', () => {
    const record = createGenerationRecord(result, settings)
    const normalized = normalizeGenerationRecord({
      ...record,
      injected: 'drop me',
      maxColors: undefined,
      paletteId: undefined,
      brightness: undefined,
      background: undefined,
    })
    expect(normalized).not.toBeNull()
    expect('injected' in normalized).toBe(false)
    expect(normalized.maxColors).toBeNull()
    expect(normalized.paletteId).toBe('perler')
    expect(normalized.brightness).toBe(0)
    expect(normalized.background).toBeNull()
  })
})

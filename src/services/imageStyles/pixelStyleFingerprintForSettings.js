/**
 * UI / Hook 用的指纹入口:按 styleId 与 paletteId 解析预设与色卡,与 Worker
 * 内部用同一组字段计算。单独成文件,避免 Worker 为了这个函数把整份品牌色卡
 * 数据打进 Worker bundle。
 */
import { getPalette } from '../../data/palettes/index.js'
import { normalizeBackgroundTolerance } from './backgroundMask.js'
import { createPixelStyleFingerprint, paletteRevisionOf } from './pixelStyleFingerprint.js'
import { getPixelStylePreset, normalizePixelStyleSettings } from './pixelStylePresets.js'

export function pixelStyleFingerprintForSettings({
  styleId,
  gridWidth,
  gridHeight,
  paletteId,
  maxColors,
  brightness = 0,
  contrast = 0,
  removeBackground = true,
  backgroundTolerance = null,
  seed = 0,
}) {
  const preset = getPixelStylePreset(styleId)
  const palette = getPalette(paletteId)
  return createPixelStyleFingerprint({
    styleId: preset.id,
    styleVersion: preset.version,
    gridWidth,
    gridHeight,
    paletteId,
    paletteRevision: paletteRevisionOf(palette.colors),
    seed,
    maxColors,
    brightness,
    contrast,
    removeBackground,
    // 与 Worker 一致:容差先收敛到合法范围;缺省时按默认容差计入。
    backgroundTolerance: normalizeBackgroundTolerance(backgroundTolerance),
    settings: normalizePixelStyleSettings(preset.id),
  })
}

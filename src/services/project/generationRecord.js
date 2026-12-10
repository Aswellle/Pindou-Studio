/**
 * generationRecord — 作品的「生成记录」:一张图纸最初由 Q 版生成器生成时的
 * 参数摘要与质量指标。
 *
 * 定位是溯源信息,不是图纸的权威统计:颜色数、总颗数这类数据始终由 cells
 * 现算(computeProjectStats);这里保存的是 cells 推不出来的东西 —— 引擎与
 * 风格版本、生成参数、生成那一刻的色差与连通域指标、背景分离的结论。
 * 用户在编辑器里改动图纸后,这份记录描述的仍是「生成时」的状态。
 *
 * 纯函数模块:不依赖 React、浏览器 API 或 Supabase。所有来自存储层 / 文件的
 * 输入都必须经过 normalizeGenerationRecord:形状不对就当作没有,不让脏值进模型。
 */

import { hashString } from '../imageStyles/pixelStyleFingerprint.js'

export const GENERATION_RECORD_VERSION = 1

/** statistics 里保存的字段(全部是非负有限数);colorUsage 可由 cells 推出,不存。 */
const STATISTIC_FIELDS = Object.freeze([
  'usedColorCount',
  'blankCellCount',
  'singletonComponentCount',
  'smallComponentCellCount',
  'totalComponents',
  'meanColorErrorOklab',
  'percentile95ColorErrorOklab',
])
/** 后加的 CIEDE2000 指标:旧结果没有它们,读取时允许缺失,存在则必须合法。 */
const OPTIONAL_STATISTIC_FIELDS = Object.freeze(['meanColorErrorDeltaE00', 'percentile95ColorErrorDeltaE00'])
const BACKGROUND_REASONS = Object.freeze([
  'no-border-samples',
  'transparent-border',
  'border-mixed',
  'coverage-empty',
  'coverage-too-large',
  'near-background-leftovers',
])
const MAX_GRID = 200
const MAX_CELLS = MAX_GRID * MAX_GRID
const FINGERPRINT_HASH = /^[0-9a-f]{8}$/

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function integerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : null
}

function isoOrNow(value) {
  if (typeof value !== 'string') return new Date().toISOString()
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function pickStatistics(statistics) {
  if (!isPlainObject(statistics)) return null
  const picked = {}
  for (const field of STATISTIC_FIELDS) {
    const value = statistics[field]
    if (!Number.isFinite(value) || value < 0) return null
    picked[field] = value
  }
  // 可选指标:存在才保存,形状不合法时丢弃这一项而不是整条记录作废。
  for (const field of OPTIONAL_STATISTIC_FIELDS) {
    const value = statistics[field]
    if (Number.isFinite(value) && value >= 0) picked[field] = value
  }
  return picked
}

function pickBackground(background) {
  if (!isPlainObject(background)) return null
  const accepted = background.accepted === true
  const reason =
    accepted || BACKGROUND_REASONS.includes(background.reason) ? (background.reason ?? null) : null
  if (!accepted && !reason) return null
  const removed = integerInRange(background.removedCells ?? background.removed, 0, MAX_CELLS)
  const record = { accepted, reason, removedCells: removed ?? 0 }
  if (Number.isFinite(background.tolerance)) record.tolerance = background.tolerance
  return record
}

/**
 * 由 Q 版生成结果与生成时的界面设置构造生成记录。
 *
 * @param {Object} result - useImageQuantizer 返回的生成结果(renderMode 为 'chibi')
 * @param {Object} settings - 生成时的设置:paletteId / maxColors / brightness / contrast /
 *   removeBackground / backgroundTolerance
 * @param {{ generatedAt?: string }} [options]
 * @returns {Object|null} 不是 Q 版结果或缺少必要字段时返回 null
 */
export function createGenerationRecord(result, settings = {}, options = {}) {
  if (!isPlainObject(result) || result.renderMode !== 'chibi') return null
  const fingerprint = typeof result.settingsFingerprint === 'string' ? result.settingsFingerprint : null
  if (!fingerprint) return null
  const background = isPlainObject(result.background) ? pickBackground(result.background) : null
  return assemble({
    generatedAt: isoOrNow(options.generatedAt),
    engineVersion: result.engineVersion,
    styleId: result.pixelStyle,
    styleVersion: result.styleVersion,
    gridWidth: result.width,
    gridHeight: result.height,
    paletteId: settings.paletteId,
    maxColors: settings.maxColors ?? result.effectiveMaxColors,
    brightness: settings.brightness,
    contrast: settings.contrast,
    removeBackground: settings.removeBackground !== false,
    backgroundTolerance: background?.tolerance ?? settings.backgroundTolerance,
    // 只存指纹的短摘要:完整指纹串有几百字符,且其中的参数已按字段拆开保存。
    fingerprint: hashString(fingerprint),
    statistics: pickStatistics(result.statistics),
    background,
  })
}

/**
 * 归一化来自存储层 / 文件的生成记录:逐字段校验,任何必要字段缺失都返回 null。
 * @returns {Object|null}
 */
export function normalizeGenerationRecord(value) {
  if (!isPlainObject(value) || value.version !== GENERATION_RECORD_VERSION) return null
  const fingerprint = typeof value.fingerprint === 'string' ? value.fingerprint.toLowerCase() : ''
  if (!FINGERPRINT_HASH.test(fingerprint)) return null
  // 存储输入从严:写了背景结论却对不上已知取值,说明这条记录不可信,整条不要。
  if (value.background != null && !isPlainObject(value.background)) return null
  const background = isPlainObject(value.background) ? pickBackground(value.background) : null
  if (isPlainObject(value.background) && !background) return null
  return assemble({
    generatedAt: isoOrNow(value.generatedAt),
    engineVersion: value.engineVersion,
    styleId: value.styleId,
    styleVersion: value.styleVersion,
    gridWidth: value.gridWidth,
    gridHeight: value.gridHeight,
    paletteId: value.paletteId,
    maxColors: value.maxColors,
    brightness: value.brightness,
    contrast: value.contrast,
    removeBackground: value.removeBackground !== false,
    backgroundTolerance: background?.tolerance ?? value.backgroundTolerance,
    fingerprint,
    statistics: pickStatistics(value.statistics),
    background,
  })
}

function assemble({
  generatedAt,
  engineVersion,
  styleId,
  styleVersion,
  gridWidth,
  gridHeight,
  paletteId,
  maxColors,
  brightness,
  contrast,
  removeBackground,
  backgroundTolerance,
  fingerprint,
  statistics,
  background,
}) {
  const engine = integerInRange(engineVersion, 1, 1000)
  const style = typeof styleId === 'string' && styleId ? styleId : null
  const version = integerInRange(styleVersion, 1, 1000)
  const width = integerInRange(gridWidth, 1, MAX_GRID)
  const height = integerInRange(gridHeight, 1, MAX_GRID)
  if (!generatedAt || !engine || !style || !version || !width || !height || !statistics) return null
  // 容差只在开启背景移除时有意义;关闭时记录 null,避免存一个用不上的参数。
  const tolerance = removeBackground && Number.isFinite(backgroundTolerance) ? backgroundTolerance : null
  return {
    version: GENERATION_RECORD_VERSION,
    generatedAt,
    engineVersion: engine,
    styleId: style,
    styleVersion: version,
    gridWidth: width,
    gridHeight: height,
    paletteId: typeof paletteId === 'string' && paletteId ? paletteId : 'perler',
    maxColors: integerInRange(maxColors, 1, 64),
    brightness: Number.isFinite(brightness) ? brightness : 0,
    contrast: Number.isFinite(contrast) ? contrast : 0,
    removeBackground,
    backgroundTolerance: tolerance,
    fingerprint,
    statistics,
    background,
  }
}

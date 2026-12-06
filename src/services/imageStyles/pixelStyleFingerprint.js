/**
 * 像素生成结果的 settings fingerprint。
 *
 * 指纹覆盖所有会改变输出矩阵的输入:引擎/风格版本、网格、品牌色卡与版本、
 * seed、maxColors、亮度/对比度、背景处理(开关与容差),以及规范化后的完整风格参数。
 * 用于比对新旧结果是否仍匹配当前 UI 状态;不包含 UI 文案、进度或预览 URL。
 *
 * 序列化是稳定的(对象键排序、数组保序、-0 归一为 0、非有限数字直接报错),
 * 因此同一组输入在任何调用顺序下都得到同一字符串。短 hash 只用于日志,
 * stale 判断比较完整字符串,不依赖 hash 抗碰撞。
 */

import { PIXEL_ENGINE_VERSION } from './pixelStylePresets.js'

function stableValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Fingerprint numbers must be finite')
    return JSON.stringify(Object.is(value, -0) ? 0 : value)
  }
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    const parts = []
    for (const key of keys) {
      if (value[key] === undefined) throw new TypeError(`Fingerprint field ${key} is undefined`)
      parts.push(`${JSON.stringify(key)}:${stableValue(value[key])}`)
    }
    return `{${parts.join(',')}}`
  }
  throw new TypeError('Fingerprint values must be JSON-like')
}

/** 递归按键排序的稳定序列化;数组顺序保持原样。 */
export function stableSerialize(value) {
  return stableValue(value)
}

/** FNV-1a 32 位;只用于 palette revision 与日志短摘要,不作为 stale 的唯一依据。 */
export function hashString(value) {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 品牌色卡版本:稳定 id + hex 的短 hash;切换色卡或改色值都会变。 */
export function paletteRevisionOf(colors) {
  return hashString(colors.map(color => `${color.id}:${color.hex}`).join('|'))
}

export function createPixelStyleFingerprint({
  styleId,
  styleVersion,
  gridWidth,
  gridHeight,
  paletteId,
  paletteRevision,
  seed,
  maxColors,
  brightness,
  contrast,
  removeBackground,
  backgroundTolerance = null,
  settings,
}) {
  return stableSerialize({
    engineVersion: PIXEL_ENGINE_VERSION,
    styleId,
    styleVersion,
    gridWidth,
    gridHeight,
    paletteId,
    paletteRevision,
    seed,
    maxColors,
    brightness,
    contrast,
    removeBackground,
    // 背景容差只在开启背景分离时参与;关闭时两边都传 null。
    backgroundTolerance: removeBackground ? backgroundTolerance : null,
    settings,
  })
}

/**
 * 纯色背景分离(Q 版的可选步骤):从画幅四边出发的 flood-fill。
 *
 * 只适合「背景与主体颜色差异明显、背景基本是同一种颜色」的图 —— 贴纸、
 * 表情包、产品图、纯色棚拍。渐变背景、带大片柔影的背景、主体与背景同色
 * 相连的情况,颜色本身分不出可靠的界线,这类输入会被判定为不可靠并返回
 * null:整图保留,不留下半截锯齿状的空白。用户可以调高容差再试,或关闭。
 *
 * 输入是采样后的网格(RGBA,alpha 为 0 的格子视为没有颜色),不是源图;
 * 纯函数,无 DOM、无随机,同一输入必然得到同一结果。
 */

import { rgbToOklab } from './colorMath.js'

/** 容差 = 格子颜色与背景参照色的 OKLab 距离上限。 */
export const BACKGROUND_TOLERANCE_RANGE = Object.freeze({ min: 0.02, max: 0.25, default: 0.06 })

/** analyzeBorderBackground 拒绝分离的原因;accepted 为 true 时为 null。 */
export const BACKGROUND_REJECTIONS = Object.freeze([
  'no-border-samples',
  'transparent-border',
  'border-mixed',
  'coverage-empty',
  'coverage-too-large',
  'near-background-leftovers',
])

export function normalizeBackgroundTolerance(value) {
  const { min, max, default: fallback } = BACKGROUND_TOLERANCE_RANGE
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function quantizeKey(r, g, b) {
  return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
}

/**
 * 完整分析:无论是否接受都返回统计与拒绝原因,便于测试与诊断。
 *
 * @param {{ width: number, height: number, data: Uint8ClampedArray|Uint8Array }} grid 采样网格
 * @param {{ tolerance?: number, minBorderAgreement?: number, maxLeftoverRatio?: number }} options
 */
export function analyzeBorderBackground(grid, options = {}) {
  const tolerance = normalizeBackgroundTolerance(options.tolerance)
  const { minBorderAgreement = 0.75, maxLeftoverRatio = 0.03 } = options
  const { width, height, data } = grid
  const total = width * height
  const report = {
    accepted: false,
    reason: null,
    mask: null,
    removed: 0,
    coverage: 0,
    leftovers: 0,
    agreement: 0,
    lab: null,
    tolerance,
  }
  if (!(width >= 2 && height >= 2)) {
    report.reason = 'no-border-samples'
    return report
  }

  const labs = new Float32Array(total * 3)
  const solid = new Uint8Array(total)
  for (let cell = 0; cell < total; cell += 1) {
    const offset = cell * 4
    if (!data[offset + 3]) continue
    solid[cell] = 1
    labs.set(rgbToOklab(data[offset], data[offset + 1], data[offset + 2]), cell * 3)
  }

  // 四边上不透明的格子作为背景样本;按 5 位量化后的众数确定背景参照色。
  // 边缘上有透明格说明素材自带 Alpha:不透明的那几段边缘很可能是主体本身
  // (比如上下顶到画幅的竖长贴纸),把它们当背景会把主体删掉,这种输入不处理。
  const border = []
  let transparentBorder = 0
  const sample = cell => {
    if (solid[cell]) border.push(cell)
    else transparentBorder += 1
  }
  for (let x = 0; x < width; x += 1) {
    sample(x)
    sample((height - 1) * width + x)
  }
  for (let y = 1; y < height - 1; y += 1) {
    sample(y * width)
    sample(y * width + width - 1)
  }
  if (!border.length) {
    report.reason = 'no-border-samples'
    return report
  }
  if (transparentBorder > 0) {
    report.reason = 'transparent-border'
    return report
  }

  const buckets = new Map()
  for (const cell of border) {
    const offset = cell * 4
    const key = quantizeKey(data[offset], data[offset + 1], data[offset + 2])
    const bucket = buckets.get(key)
    if (bucket) bucket.push(cell)
    else buckets.set(key, [cell])
  }
  let modal = null
  for (const bucket of buckets.values()) {
    if (!modal || bucket.length > modal.length) modal = bucket
  }
  let bgL = 0
  let bgA = 0
  let bgB = 0
  for (const cell of modal) {
    bgL += labs[cell * 3]
    bgA += labs[cell * 3 + 1]
    bgB += labs[cell * 3 + 2]
  }
  bgL /= modal.length
  bgA /= modal.length
  bgB /= modal.length
  report.lab = [bgL, bgA, bgB]

  const distance = cell =>
    Math.hypot(labs[cell * 3] - bgL, labs[cell * 3 + 1] - bgA, labs[cell * 3 + 2] - bgB)

  let agreed = 0
  for (const cell of border) {
    if (distance(cell) <= tolerance) agreed += 1
  }
  report.agreement = agreed / border.length
  // 四边本身就不是同一种颜色:背景复杂或主体压边,不做猜测。
  if (report.agreement < minBorderAgreement) {
    report.reason = 'border-mixed'
    return report
  }

  const mask = new Uint8Array(total)
  const stack = []
  for (const cell of border) {
    if (distance(cell) <= tolerance) {
      mask[cell] = 1
      stack.push(cell)
    }
  }
  while (stack.length) {
    const cell = stack.pop()
    const x = cell % width
    const y = Math.floor(cell / width)
    const push = neighbor => {
      if (!solid[neighbor] || mask[neighbor]) return
      if (distance(neighbor) > tolerance) return
      mask[neighbor] = 1
      stack.push(neighbor)
    }
    if (x > 0) push(cell - 1)
    if (x + 1 < width) push(cell + 1)
    if (y > 0) push(cell - width)
    if (y + 1 < height) push(cell + width)
  }

  let removed = 0
  for (let cell = 0; cell < total; cell += 1) removed += mask[cell]
  report.mask = mask
  report.removed = removed
  report.coverage = removed / total
  if (removed / total < 0.005) {
    report.reason = 'coverage-empty'
    return report
  }
  if (removed / total > 0.94) {
    report.reason = 'coverage-too-large'
    return report
  }

  // 干净程度:flood-fill 有没有留下成片的“光晕”。
  // 紧贴选中区的一圈是主体边缘的混色格或很薄的一层柔影,属正常;从第 2 圈到
  // 第 3 圈还有不少接近背景色却没被选中的格子,说明背景带渐变或厚柔影,
  // flood-fill 只吃掉了一部分,结果必然是锯齿状 —— 这种情况宁可不动。
  // 更靠内部的近似背景色(白衣、白毛)不算:那是主体自己的颜色,只要不连到
  // 边缘就不会被误删,也不该因此拒绝整张图。
  const band = Math.max(tolerance * 1.5, tolerance + 0.05)
  let reached = mask
  let leftovers = 0
  for (let step = 1; step <= 3; step += 1) {
    const next = Uint8Array.from(reached)
    for (let cell = 0; cell < total; cell += 1) {
      if (reached[cell] || !solid[cell]) continue
      const x = cell % width
      const y = Math.floor(cell / width)
      let touches = false
      for (let dy = -1; dy <= 1 && !touches; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue
          const nx = x + dx
          const ny = y + dy
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue
          if (reached[ny * width + nx]) {
            touches = true
            break
          }
        }
      }
      if (!touches) continue
      next[cell] = 1
      if (step >= 2 && distance(cell) <= band) leftovers += 1
    }
    reached = next
  }
  report.leftovers = leftovers
  if (leftovers > Math.max(3, total * maxLeftoverRatio)) {
    report.reason = 'near-background-leftovers'
    return report
  }

  report.accepted = true
  return report
}

/** 背景可靠时返回 mask 与统计;不可靠时返回 null,调用方按整图处理。 */
export function detectBorderBackground(grid, options = {}) {
  const report = analyzeBorderBackground(grid, options)
  return report.accepted ? report : null
}

/**
 * 背景分离之后主体的外接框(格子坐标,右下开区间)。
 * 主体压到画幅边缘时返回 null:被画幅切开的主体不应该再被裁切放大。
 */
export function subjectBoundsOfMask(mask, width, height) {
  if (!mask || mask.length !== width * height) return null
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (mask[y * width + x]) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return null
  if (minX === 0 || minY === 0 || maxX === width - 1 || maxY === height - 1) return null
  return { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 }
}

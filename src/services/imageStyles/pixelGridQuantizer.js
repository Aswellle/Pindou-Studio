/**
 * 拼豆网格量化:品牌色子集选择、per-cell data cost、标签分配、抖动、边缘感知
 * 优化、保守清理与统计。
 *
 * 全部函数只接收纯数据(feature、palette OKLab、TypedArray),不依赖 Worker、
 * DOM 或 React;排序、tie-break 与扫描顺序全部显式固定,同一输入重复运行得到
 * 完全相同的结果。
 *
 * 每个阶段写成 generator(`*Steps`),在格子块 / 贪心步之间 yield:同步入口用
 * drainSteps 一次跑完(测试、Golden),Worker 用分块驱动器让出事件循环并响应
 * 取消。两种驱动走同一段代码,让出位置不参与任何计算。
 */

import { oklabDistanceSq, oklabToRgb, rgbToOklab } from './colorMath.js'
import { ciede2000, rgbToLab } from '../../utils/colorDiff.js'
import { drainSteps } from './stepRunner.js'

export const PIXEL_BLANK = 0xffff
/** 每处理这么多格子让出一次;只影响让出频率,不影响结果(必须是 2 的幂)。 */
export const QUANTIZER_CELL_CHUNK = 1024
const CELL_CHUNK_MASK = QUANTIZER_CELL_CHUNK - 1

const BAYER_4X4 = Object.freeze([
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
])

const MAX_REPRESENTATIVES = 512
const MAX_SWAP_PASSES = 2
const SIGMA_R = 0.12
const TWO_SIGMA_SQ = 2 * SIGMA_R * SIGMA_R

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

function median(values) {
  if (!values.length) return 0
  const sorted = Float64Array.from(values).sort()
  return sorted[Math.floor(sorted.length / 2)]
}

function quantizeChannel(value, min, max) {
  const normalized = (value - min) / (max - min)
  return Math.max(0, Math.min(31, Math.floor(normalized * 32)))
}

/** 把品牌色卡转成 OKLab;只做一次,供子集选择与 data cost 共用。 */
export function paletteToOklab(paletteColors) {
  return paletteColors.map(color => rgbToOklab(color.rgb.r, color.rgb.g, color.rgb.b))
}

/**
 * 从实际品牌色卡中选择受限子集。
 *
 * 1. 把子样本按 OKLab 分桶压缩成最多 512 个加权代表色(确定性,按权重排序,
 *    同权重按桶键排序);
 * 2. 加权 greedy facility-location:每次加入使 J(S)=Σw·min d² 下降最多的
 *    实际品牌色,平局取色卡顺序更靠前的;
 * 3. 最多两次 1-swap 局部改进,只有 J 严格下降才接受。
 *
 * 返回的颜色顺序按品牌色卡原顺序排列,保证 label 与指纹稳定。
 */
export function selectBeadPaletteSubset(features, paletteColors, maxColors, options = {}) {
  return drainSteps(paletteSubsetSteps(features, paletteColors, maxColors, options))
}

export function* paletteSubsetSteps(features, paletteColors, maxColors, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const paletteLabs = paletteToOklab(paletteColors)
  const paletteCount = paletteColors.length
  if (!paletteCount) return { colors: [], oklab: [], indices: [] }
  const budget = Math.max(1, Math.min(Math.floor(maxColors), paletteCount))
  if (budget >= paletteCount) {
    return {
      colors: paletteColors.slice(),
      oklab: paletteLabs,
      indices: paletteColors.map((_, index) => index),
    }
  }

  const representatives = yield* compressSampleSteps(features, alphaBlankThreshold)
  if (!representatives.length) return { colors: [], oklab: [], indices: [] }

  const m = representatives.length
  const dist = new Float32Array(m * paletteCount)
  for (let i = 0; i < m; i += 1) {
    const sample = representatives[i].lab
    const base = i * paletteCount
    for (let p = 0; p < paletteCount; p += 1) {
      dist[base + p] = oklabDistanceSq(sample, paletteLabs[p])
    }
    if ((i & 31) === 31) yield
  }
  const weights = Float64Array.from(representatives, item => item.weight)

  const selected = []
  const chosen = new Uint8Array(paletteCount)
  const best = new Float32Array(m).fill(Infinity)
  // 贪心每步只接受「严格降低目标」的新色:目标是上限内的收益,不是必须用满
  // maxColors 的配额。纯色 / 低复杂度图选到第一色后目标不再下降,直接停止,
  // 不再靠 tie-break 把剩余槽位填满。
  let previousObjective = Infinity
  for (let step = 0; step < budget; step += 1) {
    let bestIndex = -1
    let bestObjective = Infinity
    for (let p = 0; p < paletteCount; p += 1) {
      if (chosen[p]) continue
      let objective = 0
      for (let i = 0; i < m; i += 1) {
        const candidate = dist[i * paletteCount + p]
        objective += weights[i] * Math.min(best[i], candidate)
        if (objective >= bestObjective) break
      }
      if (
        objective < bestObjective - 1e-12 ||
        (Math.abs(objective - bestObjective) <= 1e-12 && (bestIndex < 0 || p < bestIndex))
      ) {
        bestObjective = objective
        bestIndex = p
      }
    }
    if (bestIndex < 0) break
    // 第一色从 Infinity 起步,必然接受;之后没有可测收益(相对容差)就收手。
    if (step > 0 && !(bestObjective < previousObjective - Math.max(1e-12, previousObjective * 1e-9))) {
      break
    }
    previousObjective = bestObjective
    chosen[bestIndex] = 1
    selected.push(bestIndex)
    for (let i = 0; i < m; i += 1) {
      const candidate = dist[i * paletteCount + bestIndex]
      if (candidate < best[i]) best[i] = candidate
    }
    yield
  }

  // 有上限的 1-swap:每轮只接受全局最优的一次替换,最多两轮。
  //
  // 成本实测(7 张真实样张 × 57/114/200 网格 × Perler 80 / MARD 291 / COCO 291
  // × 24/64 色):整段选择(贪心 + 1-swap)中位数 3–88ms、最慢约 190ms(Node 冷启动,
  // 291 色板 + 64 色)。不做自适应预算 —— 收紧预算会直接牺牲配色质量,而这些时间
  // 在 Worker 里不可感知;每个贪心步骤与每个 swap 槽位之间都有 yield,
  // 取消延迟也不由它决定。
  for (let pass = 0; pass < MAX_SWAP_PASSES; pass += 1) {
    // 每个代表色到当前选中集的最小 / 次小距离:去掉任意一个选中色后的最小
    // 距离只会是这两者之一,不必每个槽位把其余选中色重扫一遍。
    const best = new Float32Array(m).fill(Infinity)
    const second = new Float32Array(m).fill(Infinity)
    const owner = new Int32Array(m).fill(-1)
    for (const p of selected) {
      for (let i = 0; i < m; i += 1) {
        const candidate = dist[i * paletteCount + p]
        if (candidate < best[i]) {
          second[i] = best[i]
          best[i] = candidate
          owner[i] = p
        } else if (candidate < second[i]) {
          second[i] = candidate
        }
      }
      yield
    }
    let currentObjective = 0
    for (let i = 0; i < m; i += 1) currentObjective += weights[i] * best[i]

    let swapFrom = -1
    let swapTo = -1
    let swapObjective = currentObjective
    for (let slot = 0; slot < selected.length; slot += 1) {
      const removed = selected[slot]
      for (let p = 0; p < paletteCount; p += 1) {
        if (chosen[p]) continue
        let objective = 0
        let pruned = false
        for (let i = 0; i < m; i += 1) {
          const candidate = dist[i * paletteCount + p]
          const floor = owner[i] === removed ? second[i] : best[i]
          objective += weights[i] * Math.min(floor, candidate)
          // 各项非负:部分和一旦超过当前最优就不可能被接受,提前结束这一项。
          if (objective > swapObjective + 1e-12) {
            pruned = true
            break
          }
        }
        if (pruned) continue
        if (
          objective < swapObjective - 1e-12 ||
          (Math.abs(objective - swapObjective) <= 1e-12 && swapTo >= 0 && p < swapTo)
        ) {
          swapObjective = objective
          swapFrom = slot
          swapTo = p
        }
      }
      yield
    }
    if (swapFrom < 0 || !(swapObjective < currentObjective - 1e-12)) break
    chosen[selected[swapFrom]] = 0
    chosen[swapTo] = 1
    selected[swapFrom] = swapTo
  }

  const indices = selected.slice().sort((a, b) => a - b)
  return {
    colors: indices.map(index => paletteColors[index]),
    oklab: indices.map(index => paletteLabs[index]),
    indices,
  }
}

function* compressSampleSteps(features, alphaBlankThreshold) {
  const { cellCount, coverage, samplesPerAxis, sampleOklab, sampleWeight, edgeStrength } = features
  const stride = samplesPerAxis * samplesPerAxis
  const buckets = new Map()
  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    if (coverage[cell] < alphaBlankThreshold) continue
    // 边缘权重有上限,避免少量高梯度噪点压过主体大面积颜色。
    const edgeBoost = 1 + Math.min(0.35, edgeStrength[cell] * 0.35)
    for (let sub = 0; sub < stride; sub += 1) {
      const slot = cell * stride + sub
      const weight = sampleWeight[slot] * edgeBoost
      if (!(weight > 0)) continue
      const L = sampleOklab[slot * 3]
      const a = sampleOklab[slot * 3 + 1]
      const b = sampleOklab[slot * 3 + 2]
      const key =
        (quantizeChannel(L, 0, 1) << 10) |
        (quantizeChannel(a, -0.4, 0.4) << 5) |
        quantizeChannel(b, -0.4, 0.4)
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = { key, weight: 0, L: 0, a: 0, b: 0 }
        buckets.set(key, bucket)
      }
      bucket.weight += weight
      bucket.L += L * weight
      bucket.a += a * weight
      bucket.b += b * weight
    }
  }
  const sorted = Array.from(buckets.values()).sort(
    (left, right) => right.weight - left.weight || left.key - right.key
  )
  return sorted.slice(0, MAX_REPRESENTATIVES).map(bucket => ({
    lab: [bucket.L / bucket.weight, bucket.a / bucket.weight, bucket.b / bucket.weight],
    weight: bucket.weight,
  }))
}

/**
 * 每个格子的 data cost:D_i(p) = Σ_q w_q · d²_OKLab(x_q, p)。
 * 子样本权重在特征提取时已归一化;空白格不计算,保持 0。
 */
export function buildDataCosts(features, paletteOklab, options = {}) {
  return drainSteps(dataCostSteps(features, paletteOklab, options))
}

export function* dataCostSteps(features, paletteOklab, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const { cellCount, coverage, samplesPerAxis, sampleOklab, sampleWeight } = features
  const paletteCount = paletteOklab.length
  const costs = new Float32Array(cellCount * paletteCount)
  if (!paletteCount) return costs
  const stride = samplesPerAxis * samplesPerAxis
  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    if (coverage[cell] < alphaBlankThreshold) continue
    const base = cell * paletteCount
    for (let sub = 0; sub < stride; sub += 1) {
      const slot = cell * stride + sub
      const weight = sampleWeight[slot]
      if (!(weight > 0)) continue
      const L = sampleOklab[slot * 3]
      const a = sampleOklab[slot * 3 + 1]
      const b = sampleOklab[slot * 3 + 2]
      for (let p = 0; p < paletteCount; p += 1) {
        const target = paletteOklab[p]
        const dL = L - target[0]
        const da = a - target[1]
        const db = b - target[2]
        costs[base + p] += weight * (dL * dL + da * da + db * db)
      }
    }
  }
  return costs
}

/** 每格取 data cost 最低的品牌色;平局取色卡顺序更靠前的,空白格保持 BLANK。 */
export function assignLabels(features, costs, paletteCount, options = {}) {
  return drainSteps(labelAssignmentSteps(features, costs, paletteCount, options))
}

export function* labelAssignmentSteps(features, costs, paletteCount, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const labels = new Uint16Array(features.cellCount).fill(PIXEL_BLANK)
  if (!paletteCount) return labels
  for (let cell = 0; cell < features.cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    if (features.coverage[cell] < alphaBlankThreshold) continue
    const base = cell * paletteCount
    let best = 0
    let bestCost = costs[base]
    for (let p = 1; p < paletteCount; p += 1) {
      if (costs[base + p] < bestCost) {
        bestCost = costs[base + p]
        best = p
      }
    }
    labels[cell] = best
  }
  return labels
}

/**
 * 按风格抖动。Bayer 4×4 在最近/次近两色之间按投影比例与固定阈值选择;
 * Floyd–Steinberg 在 OKLab 中做 serpentine 误差扩散。两者都受
 * edgeProtection × edgeStrength 门控,不跨越轮廓、不进入透明格。
 */
export function applyStyleDithering(labels, features, paletteOklab, costs, settings, options = {}) {
  return drainSteps(styleDitheringSteps(labels, features, paletteOklab, costs, settings, options))
}

export function* styleDitheringSteps(labels, features, paletteOklab, costs, settings, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const strength = settings.ditherStrength
  if (settings.ditherMode === 'none' || !(strength > 0) || paletteOklab.length < 2) return labels
  if (settings.ditherMode === 'bayer-4x4') {
    return yield* bayerDitherSteps(labels, features, paletteOklab, costs, settings, alphaBlankThreshold)
  }
  return yield* floydSteinbergDitherSteps(labels, features, paletteOklab, settings, alphaBlankThreshold)
}

function ditherGate(features, cell, settings) {
  if (settings.ditherPolicy === 'full') return 1
  const variance = features.variance[cell]
  const texture = clamp01((variance - 0.0005) / 0.0075)
  const textureGate = texture * texture * (3 - 2 * texture)
  return textureGate * (1 - settings.edgeProtection * features.edgeStrength[cell])
}

function* bayerDitherSteps(labels, features, paletteOklab, costs, settings, alphaBlankThreshold) {
  const { width, cellCount, coverage, meanOklab, edgeStrength } = features
  const paletteCount = paletteOklab.length
  const result = Uint16Array.from(labels)
  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    if (coverage[cell] < alphaBlankThreshold) continue
    const base = cell * paletteCount
    let p0 = 0
    let p1 = -1
    let best = costs[base]
    let second = Infinity
    for (let p = 1; p < paletteCount; p += 1) {
      const value = costs[base + p]
      if (value < best) {
        second = best
        p1 = p0
        best = value
        p0 = p
      } else if (value < second) {
        second = value
        p1 = p
      }
    }
    if (p1 < 0) continue
    const gate = ditherGate(features, cell, settings)
    const effective = settings.ditherStrength * gate
    if (!(effective > 0)) continue
    const left = paletteOklab[p0]
    const right = paletteOklab[p1]
    const direction = [right[0] - left[0], right[1] - left[1], right[2] - left[2]]
    const denominator =
      direction[0] * direction[0] + direction[1] * direction[1] + direction[2] * direction[2]
    if (denominator < 1e-8) continue
    const target = [meanOklab[cell * 3], meanOklab[cell * 3 + 1], meanOklab[cell * 3 + 2]]
    const t = clamp01(
      ((target[0] - left[0]) * direction[0] +
        (target[1] - left[1]) * direction[1] +
        (target[2] - left[2]) * direction[2]) /
        denominator
    )
    const x = cell % width
    const y = Math.floor(cell / width)
    const bayer = (BAYER_4X4[y % 4][x % 4] + 0.5) / 16
    const threshold = 0.5 + (bayer - 0.5) * effective
    result[cell] = t >= threshold ? p1 : p0
    // 强边缘上不抖:即使 gate 未完全归零,也不让轮廓变碎。
    if (edgeStrength[cell] > 0.85) result[cell] = p0
  }
  return result
}

function* floydSteinbergDitherSteps(labels, features, paletteOklab, settings, alphaBlankThreshold) {
  const { width, height, cellCount, coverage, meanOklab, edgeRight, edgeDown } = features
  const paletteCount = paletteOklab.length
  const result = Uint16Array.from(labels)
  const error = new Float32Array(cellCount * 3)
  const strength = settings.ditherStrength
  const eta = settings.edgeProtection
  // selective 与 Bayer 共用同一套纹理/边缘门控:平坦区与强边缘不扩散误差,
  // 只有真正有层次的区域才吃到网点。full 策略下保持原行为。
  const selective = settings.ditherPolicy !== 'full'

  const addError = (x, y, dx, dy, weight) => {
    const nx = x + dx
    const ny = y + dy
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return
    const cell = ny * width + nx
    if (coverage[cell] < alphaBlankThreshold) return
    let boundary = 0
    if (dx > 0) boundary = edgeRight[ny * width + x]
    else if (dx < 0) boundary = edgeRight[ny * width + x - 1]
    else if (dy > 0) boundary = edgeDown[y * width + x]
    else if (dy < 0) boundary = edgeDown[ny * width + x]
    const gate = 1 - eta * boundary
    if (!(gate > 0)) return
    const selectiveGate = selective ? ditherGate(features, cell, settings) : 1
    if (!(selectiveGate > 0)) return
    const factor = weight * strength * gate * selectiveGate
    error[cell * 3] += currentError[0] * factor
    error[cell * 3 + 1] += currentError[1] * factor
    error[cell * 3 + 2] += currentError[2] * factor
  }

  let currentError = [0, 0, 0]
  for (let y = 0; y < height; y += 1) {
    const forward = y % 2 === 0
    for (let step = 0; step < width; step += 1) {
      const x = forward ? step : width - 1 - step
      const cell = y * width + x
      if (coverage[cell] < alphaBlankThreshold) continue
      const target = [
        meanOklab[cell * 3] + error[cell * 3],
        meanOklab[cell * 3 + 1] + error[cell * 3 + 1],
        meanOklab[cell * 3 + 2] + error[cell * 3 + 2],
      ]
      let nearest = 0
      let best = Infinity
      for (let p = 0; p < paletteCount; p += 1) {
        const distance = oklabDistanceSq(target, paletteOklab[p])
        if (distance < best) {
          best = distance
          nearest = p
        }
      }
      result[cell] = nearest
      currentError = [
        Math.max(-0.12, Math.min(0.12, target[0] - paletteOklab[nearest][0])),
        Math.max(-0.12, Math.min(0.12, target[1] - paletteOklab[nearest][1])),
        Math.max(-0.12, Math.min(0.12, target[2] - paletteOklab[nearest][2])),
      ]
      const dir = forward ? 1 : -1
      addError(x, y, dir, 0, 7 / 16)
      addError(x, y, -dir, 1, 3 / 16)
      addError(x, y, 0, 1, 5 / 16)
      addError(x, y, dir, 1, 1 / 16)
    }
    yield
  }
  return result
}

/**
 * 边缘感知的网格标签优化(ICM):
 * E_i(p) = D_i(p) + λ Σ w_ij [p ≠ L_j],四邻域,最多 4 次正反交替 sweep,
 * 只在局部能量严格下降时接受,平局取更小的色卡索引。
 */
export function optimizeLabels(labels, costs, features, paletteOklab, settings, options = {}) {
  return drainSteps(optimizeLabelSteps(labels, costs, features, paletteOklab, settings, options))
}

export function* optimizeLabelSteps(labels, costs, features, paletteOklab, settings, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const paletteCount = paletteOklab.length
  const { width, height, cellCount, coverage, meanOklab, edgeRight, edgeDown } = features
  if (paletteCount < 2) return { labels, changes: 0 }

  const gaps = []
  const confidence = new Float32Array(cellCount)
  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    if (coverage[cell] < alphaBlankThreshold) continue
    const base = cell * paletteCount
    let best = Infinity
    let second = Infinity
    for (let p = 0; p < paletteCount; p += 1) {
      const value = costs[base + p]
      if (value < best) {
        second = best
        best = value
      } else if (value < second) second = value
    }
    if (Number.isFinite(second)) {
      gaps.push(second - best)
      confidence[cell] = second - best
    } else {
      confidence[cell] = Infinity
    }
  }
  const medianGap = Math.max(0.0005, median(gaps))
  // λ 取典型置信差的一半:足够合并弱支持的噪点,又不会把有明确数据支持的
  // 单格细节整体翻到邻域颜色上。
  const lambda = settings.regionMergeStrength * medianGap * 0.5
  // 数据支持明确的格子(最佳与次佳代价差很大)不参与邻域平滑:
  // 眼睛、纽扣、花蕊这类单格细节不能为了连续色块被吞掉。
  const protection = Math.max(0.02, medianGap * 2)
  const result = Uint16Array.from(labels)
  let changes = 0

  // 每格最多四个邻居、五个候选色,用固定大小的暂存区,不在逐格循环里分配对象。
  const neighbors = new Int32Array(4)
  const neighborWeights = new Float64Array(4)
  const candidates = new Int32Array(5)
  const edgeProtection = settings.edgeProtection
  let neighborCount = 0
  let costBase = 0

  const neighborWeight = (cell, dx, dy) => {
    const nx = (cell % width) + dx
    const ny = Math.floor(cell / width) + dy
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return 0
    const neighbor = ny * width + nx
    if (coverage[neighbor] < alphaBlankThreshold) return 0
    const boundary =
      dx > 0
        ? edgeRight[cell]
        : dx < 0
          ? edgeRight[cell - 1]
          : dy > 0
            ? edgeDown[cell]
            : edgeDown[cell - width]
    const distance = oklabDistanceSq(
      [meanOklab[cell * 3], meanOklab[cell * 3 + 1], meanOklab[cell * 3 + 2]],
      [meanOklab[neighbor * 3], meanOklab[neighbor * 3 + 1], meanOklab[neighbor * 3 + 2]]
    )
    const weight = Math.exp(-distance / TWO_SIGMA_SQ) * (1 - edgeProtection * boundary)
    if (!(weight > 0)) return 0
    return weight
  }

  // 邻居按 左、右、上、下 的固定顺序累加,与逐对象版本逐位一致。
  const energyOf = candidate => {
    let value = costs[costBase + candidate]
    for (let n = 0; n < neighborCount; n += 1) {
      if (result[neighbors[n]] !== candidate) value += lambda * neighborWeights[n]
    }
    return value
  }

  for (let iteration = 0; iteration < 4; iteration += 1) {
    let changed = 0
    const forward = iteration % 2 === 0
    for (let step = 0; step < cellCount; step += 1) {
      if ((step & CELL_CHUNK_MASK) === 0 && step) yield
      const cell = forward ? step : cellCount - 1 - step
      if (coverage[cell] < alphaBlankThreshold) continue
      if (confidence[cell] > protection) continue
      const x = cell % width
      const y = Math.floor(cell / width)
      neighborCount = 0
      if (x > 0) {
        const weight = neighborWeight(cell, -1, 0)
        if (weight > 0) {
          neighbors[neighborCount] = cell - 1
          neighborWeights[neighborCount] = weight
          neighborCount += 1
        }
      }
      if (x + 1 < width) {
        const weight = neighborWeight(cell, 1, 0)
        if (weight > 0) {
          neighbors[neighborCount] = cell + 1
          neighborWeights[neighborCount] = weight
          neighborCount += 1
        }
      }
      if (y > 0) {
        const weight = neighborWeight(cell, 0, -1)
        if (weight > 0) {
          neighbors[neighborCount] = cell - width
          neighborWeights[neighborCount] = weight
          neighborCount += 1
        }
      }
      if (y + 1 < height) {
        const weight = neighborWeight(cell, 0, 1)
        if (weight > 0) {
          neighbors[neighborCount] = cell + width
          neighborWeights[neighborCount] = weight
          neighborCount += 1
        }
      }
      if (!neighborCount) continue

      // 候选 = 当前色与四邻颜色去重后升序(平局时小索引优先依赖这个顺序)。
      const current = result[cell]
      let candidateCount = 0
      candidates[candidateCount] = current
      candidateCount += 1
      for (let n = 0; n < neighborCount; n += 1) {
        const label = result[neighbors[n]]
        let seen = false
        for (let c = 0; c < candidateCount; c += 1) {
          if (candidates[c] === label) {
            seen = true
            break
          }
        }
        if (!seen) {
          candidates[candidateCount] = label
          candidateCount += 1
        }
      }
      for (let c = 1; c < candidateCount; c += 1) {
        const value = candidates[c]
        let d = c - 1
        while (d >= 0 && candidates[d] > value) {
          candidates[d + 1] = candidates[d]
          d -= 1
        }
        candidates[d + 1] = value
      }

      costBase = cell * paletteCount
      const currentEnergy = energyOf(current)
      let bestLabel = current
      let bestEnergy = currentEnergy
      for (let c = 0; c < candidateCount; c += 1) {
        const candidate = candidates[c]
        if (candidate === current) continue
        const value = energyOf(candidate)
        if (value < bestEnergy - 1e-9 || (Math.abs(value - bestEnergy) <= 1e-12 && candidate < bestLabel)) {
          bestEnergy = value
          bestLabel = candidate
        }
      }
      if (bestLabel !== current && bestEnergy < currentEnergy - 1e-9) {
        result[cell] = bestLabel
        changed += 1
      }
    }
    changes += changed
    if (!changed) break
  }
  return { labels: result, changes }
}

/**
 * 保守清理:只处理面积 ≤ 2 的同色连通域,且必须同时满足
 * ① 替换后 data cost 严格更低;② 不在透明边界上;③ 边缘强度低。
 * 眼睛、纽扣、花蕊这类强数据支持的单格细节不会被删。
 */
export function cleanupConservative(labels, costs, features, settings, options = {}) {
  return drainSteps(conservativeCleanupSteps(labels, costs, features, settings, options))
}

export function* conservativeCleanupSteps(labels, costs, features, settings, options = {}) {
  const { alphaBlankThreshold = 0.35 } = options
  const paletteCount = costs.length / features.cellCount
  const { width, height, cellCount, coverage, edgeStrength } = features
  const result = Uint16Array.from(labels)
  const visited = new Uint8Array(cellCount)
  const margin = 1e-5 + settings.regionMergeStrength * 5e-5
  let cleaned = 0

  for (let start = 0; start < cellCount; start += 1) {
    if ((start & CELL_CHUNK_MASK) === 0 && start) yield
    if (visited[start] || result[start] === PIXEL_BLANK || coverage[start] < alphaBlankThreshold) continue
    const label = result[start]
    const component = []
    const stack = [start]
    visited[start] = 1
    while (stack.length) {
      const cell = stack.pop()
      component.push(cell)
      const x = cell % width
      const y = Math.floor(cell / width)
      const push = neighbor => {
        if (neighbor < 0 || neighbor >= cellCount || visited[neighbor]) return
        if (result[neighbor] !== label || coverage[neighbor] < alphaBlankThreshold) return
        visited[neighbor] = 1
        stack.push(neighbor)
      }
      if (x > 0) push(cell - 1)
      if (x + 1 < width) push(cell + 1)
      if (y > 0) push(cell - width)
      if (y + 1 < height) push(cell + width)
    }
    if (component.length > 2) continue
    for (const cell of component) {
      const x = cell % width
      const y = Math.floor(cell / width)
      const silhouette =
        (x > 0 && coverage[cell - 1] < alphaBlankThreshold) ||
        (x + 1 < width && coverage[cell + 1] < alphaBlankThreshold) ||
        (y > 0 && coverage[cell - width] < alphaBlankThreshold) ||
        (y + 1 < height && coverage[cell + width] < alphaBlankThreshold)
      if (silhouette || edgeStrength[cell] > 0.35) continue
      const alternatives = new Set()
      if (x > 0 && result[cell - 1] !== PIXEL_BLANK && result[cell - 1] !== result[cell])
        alternatives.add(result[cell - 1])
      if (x + 1 < width && result[cell + 1] !== PIXEL_BLANK && result[cell + 1] !== result[cell])
        alternatives.add(result[cell + 1])
      if (y > 0 && result[cell - width] !== PIXEL_BLANK && result[cell - width] !== result[cell])
        alternatives.add(result[cell - width])
      if (y + 1 < height && result[cell + width] !== PIXEL_BLANK && result[cell + width] !== result[cell])
        alternatives.add(result[cell + width])
      if (!alternatives.size) continue
      const base = cell * paletteCount
      let bestLabel = -1
      let bestCost = costs[base + result[cell]] - margin
      for (const candidate of Array.from(alternatives).sort((a, b) => a - b)) {
        if (costs[base + candidate] < bestCost) {
          bestCost = costs[base + candidate]
          bestLabel = candidate
        }
      }
      if (bestLabel >= 0) {
        result[cell] = bestLabel
        cleaned += 1
      }
    }
  }
  return { labels: result, cleaned }
}

/** 从最终矩阵重新扫描统计,不复用优化前的计数。 */
export function computeStatistics(labels, paletteColors, features, costs) {
  return drainSteps(statisticSteps(labels, paletteColors, features, costs))
}

export function* statisticSteps(labels, paletteColors, features, costs) {
  const paletteCount = paletteColors.length
  const { width, height, cellCount, meanOklab } = features
  const usage = new Uint32Array(paletteCount)
  // CIEDE2000 质量指标:OKLab 距离用于算法内部,不能直接当感知误差报告。
  // 目标色先转回 sRGB 再进 Lab(沿用仓库已验证的 colorDiff 实现),色卡侧
  // 每个颜色只转换一次;空白格不参与。
  const paletteLabs = paletteColors.map(color => {
    const rgb = color.rgb
    if (rgb && Number.isFinite(rgb.r) && Number.isFinite(rgb.g) && Number.isFinite(rgb.b)) {
      return rgbToLab(rgb.r, rgb.g, rgb.b)
    }
    const hex = String(color.hex || '#000000')
    return rgbToLab(
      parseInt(hex.slice(1, 3), 16) || 0,
      parseInt(hex.slice(3, 5), 16) || 0,
      parseInt(hex.slice(5, 7), 16) || 0
    )
  })
  let blankCells = 0
  const errors = new Float64Array(cellCount)
  const deltaEErrors = new Float64Array(cellCount)
  let errorCount = 0
  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & CELL_CHUNK_MASK) === 0 && cell) yield
    const label = labels[cell]
    if (label === PIXEL_BLANK) {
      blankCells += 1
      continue
    }
    usage[label] += 1
    if (paletteCount > 0) {
      errors[errorCount] = Math.sqrt(Math.max(0, costs[cell * paletteCount + label]))
      const [r, g, b] = oklabToRgb(meanOklab[cell * 3], meanOklab[cell * 3 + 1], meanOklab[cell * 3 + 2])
      deltaEErrors[errorCount] = ciede2000(rgbToLab(r, g, b), paletteLabs[label])
      errorCount += 1
    }
  }
  // 只排序实际写入的部分;TypedArray 的 sort 即数值升序,均值按排序后的顺序累加。
  const sortedErrors = errors.subarray(0, errorCount)
  sortedErrors.sort()
  const sortedDeltaE = deltaEErrors.subarray(0, errorCount)
  sortedDeltaE.sort()

  const visited = new Uint8Array(cellCount)
  let totalComponents = 0
  let singletonComponentCount = 0
  let smallComponentCellCount = 0
  for (let start = 0; start < cellCount; start += 1) {
    if ((start & CELL_CHUNK_MASK) === 0 && start) yield
    if (visited[start] || labels[start] === PIXEL_BLANK) continue
    const label = labels[start]
    let area = 0
    const stack = [start]
    visited[start] = 1
    while (stack.length) {
      const cell = stack.pop()
      area += 1
      const x = cell % width
      const y = Math.floor(cell / width)
      const push = neighbor => {
        if (neighbor < 0 || neighbor >= cellCount || visited[neighbor]) return
        if (labels[neighbor] !== label) return
        visited[neighbor] = 1
        stack.push(neighbor)
      }
      if (x > 0) push(cell - 1)
      if (x + 1 < width) push(cell + 1)
      if (y > 0) push(cell - width)
      if (y + 1 < height) push(cell + width)
    }
    totalComponents += 1
    if (area === 1) singletonComponentCount += 1
    if (area <= 2) smallComponentCellCount += area
  }

  let mean = 0
  for (let i = 0; i < errorCount; i += 1) mean += sortedErrors[i]
  mean = errorCount ? mean / errorCount : 0
  const p95 = errorCount ? sortedErrors[Math.min(errorCount - 1, Math.ceil(errorCount * 0.95) - 1)] : 0
  let meanDeltaE = 0
  for (let i = 0; i < errorCount; i += 1) meanDeltaE += sortedDeltaE[i]
  meanDeltaE = errorCount ? meanDeltaE / errorCount : 0
  const p95DeltaE = errorCount ? sortedDeltaE[Math.min(errorCount - 1, Math.ceil(errorCount * 0.95) - 1)] : 0
  const colorUsage = []
  for (let p = 0; p < paletteCount; p += 1) {
    if (usage[p] > 0) colorUsage.push({ colorId: paletteColors[p].id, count: usage[p] })
  }
  // tie-break 用码位比较而不是 localeCompare:统计排序不能随运行环境的
  // 语言/ICU 数据漂移,否则同一输入的输出摘要会在不同机器上不同。
  colorUsage.sort(
    (left, right) =>
      right.count - left.count || (left.colorId < right.colorId ? -1 : left.colorId > right.colorId ? 1 : 0)
  )
  return {
    usedColorCount: colorUsage.length,
    colorUsage,
    blankCellCount: blankCells,
    singletonComponentCount,
    smallComponentCellCount,
    totalComponents,
    meanColorErrorOklab: mean,
    percentile95ColorErrorOklab: p95,
    meanColorErrorDeltaE00: meanDeltaE,
    percentile95ColorErrorDeltaE00: p95DeltaE,
  }
}

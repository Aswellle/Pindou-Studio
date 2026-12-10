/**
 * 标签层面的两个风格阶段:区域简化与结构轮廓。
 *
 * 量化与 ICM 之后的标签图仍然接近照片:肤色、布料、背景上散落大量单格杂色,
 * 主体边界也没有像素画常见的深色轮廓。这里在标签上做两件事:
 *
 * - simplify:把面积小于 regionMinCells 的同色连通域并入数据代价最低的邻接色,
 *   但与所有邻接色的色卡距离都超过 detailProtection 的小区域(眼睛、嘴、纽扣、
 *   高光)原样保留 —— 低对比杂点被合并,高对比细节不被删。
 * - outline:强边界两侧明度差足够大时,把较暗一侧的边界格换成选中子集里更暗
 *   的颜色;邻接空白格(主体外缘)同样描边。只在已选子集内取色,不突破 maxColors,
 *   也不凭空生成黑线。
 *
 * 两个阶段都从不可变快照读取、写入新数组,扫描顺序固定,结果确定。
 */

import { PIXEL_BLANK } from './pixelGridQuantizer.js'

const CELL_CHUNK = 1024
const MAX_SIMPLIFY_PASSES = 3
const MIN_OUTLINE_REGION = 8

function distanceSq(left, right) {
  const dL = left[0] - right[0]
  const da = left[1] - right[1]
  const db = left[2] - right[2]
  return dL * dL + da * da + db * db
}

/** 4 邻接同色连通域;返回每格所属的分量编号与分量列表(格子按扫描顺序)。 */
function labelComponents(labels, width, height) {
  const cellCount = width * height
  const componentOf = new Int32Array(cellCount).fill(-1)
  const components = []
  const stack = []
  for (let start = 0; start < cellCount; start += 1) {
    if (componentOf[start] >= 0 || labels[start] === PIXEL_BLANK) continue
    const label = labels[start]
    const id = components.length
    const cells = []
    componentOf[start] = id
    stack.push(start)
    while (stack.length) {
      const cell = stack.pop()
      cells.push(cell)
      const x = cell % width
      const y = (cell - x) / width
      if (x > 0 && componentOf[cell - 1] < 0 && labels[cell - 1] === label) {
        componentOf[cell - 1] = id
        stack.push(cell - 1)
      }
      if (x + 1 < width && componentOf[cell + 1] < 0 && labels[cell + 1] === label) {
        componentOf[cell + 1] = id
        stack.push(cell + 1)
      }
      if (y > 0 && componentOf[cell - width] < 0 && labels[cell - width] === label) {
        componentOf[cell - width] = id
        stack.push(cell - width)
      }
      if (y + 1 < height && componentOf[cell + width] < 0 && labels[cell + width] === label) {
        componentOf[cell + width] = id
        stack.push(cell + width)
      }
    }
    cells.sort((a, b) => a - b)
    components.push({ label, cells })
  }
  return { componentOf, components }
}

export function* simplifyRegionSteps(labels, features, paletteOklab, costs, settings) {
  const minCells = settings.regionMinCells
  const paletteCount = paletteOklab.length
  if (!(minCells > 1) || paletteCount < 2) return labels
  const { width, height } = features
  const protectSq = settings.detailProtection * settings.detailProtection
  let result = Uint16Array.from(labels)

  for (let pass = 0; pass < MAX_SIMPLIFY_PASSES; pass += 1) {
    const { components } = labelComponents(result, width, height)
    const next = Uint16Array.from(result)
    let changed = 0
    for (let index = 0; index < components.length; index += 1) {
      if ((index & 255) === 255) yield
      const { label, cells } = components[index]
      if (cells.length >= minCells) continue
      // 邻接色与接触次数(按色卡索引升序处理,保证平局可复现)。
      const contacts = new Map()
      for (const cell of cells) {
        const x = cell % width
        const y = (cell - x) / width
        const touch = neighbor => {
          const labelsNeighbor = result[neighbor]
          if (labelsNeighbor === PIXEL_BLANK || labelsNeighbor === label) return
          contacts.set(labelsNeighbor, (contacts.get(labelsNeighbor) ?? 0) + 1)
        }
        if (x > 0) touch(cell - 1)
        if (x + 1 < width) touch(cell + 1)
        if (y > 0) touch(cell - width)
        if (y + 1 < height) touch(cell + width)
      }
      if (!contacts.size) continue
      const candidates = Array.from(contacts.keys())
        .filter(candidate => candidate !== PIXEL_BLANK)
        .sort((a, b) => a - b)
      // 低对比小斑点才合并;高对比孤立细节(眼睛、高光)保留。
      const nearestThreshold = settings.detailProtection * 1.8
      let nearestSq = Infinity
      for (const candidate of candidates) {
        nearestSq = Math.min(nearestSq, distanceSq(paletteOklab[label], paletteOklab[candidate]))
      }
      if (nearestSq > nearestThreshold * nearestThreshold) continue
      let bestLabel = -1
      let bestCost = Infinity
      let bestContacts = -1
      for (const candidate of candidates) {
        let cost = 0
        for (const cell of cells) cost += costs[cell * paletteCount + candidate]
        const touching = contacts.get(candidate)
        if (cost < bestCost - 1e-9 || (Math.abs(cost - bestCost) <= 1e-9 && touching > bestContacts)) {
          bestCost = cost
          bestLabel = candidate
          bestContacts = touching
        }
      }
      if (bestLabel < 0) continue
      for (const cell of cells) next[cell] = bestLabel
      changed += 1
    }
    result = next
    yield
    if (!changed) break
  }
  return result
}

export function* structuralOutlineSteps(labels, features, paletteOklab, settings) {
  const mode = settings.outlineMode
  const strength = settings.outlineStrength
  const paletteCount = paletteOklab.length
  if (mode === 'none' || !(strength > 0) || paletteCount < 2) return labels
  const { width, height, cellCount, edgeRight, edgeDown } = features
  const structure = mode === 'structure'
  const edgeFloor = 0.55
  const minLightGap = 0.1
  const { componentOf, components } = labelComponents(labels, width, height)
  const result = Uint16Array.from(labels)
  // 每个色卡颜色的「更暗替身」:目标明度下降 0.18×strength、彩度略收,只在
  // 子集内找明度确实更低的最近色;找不到就不描边。
  const darker = new Int32Array(paletteCount).fill(-1)
  for (let p = 0; p < paletteCount; p += 1) {
    const [L, a, b] = paletteOklab[p]
    const target = [Math.max(0, L - 0.18 * strength), a * 0.85, b * 0.85]
    let best = -1
    let bestDistance = Infinity
    for (let q = 0; q < paletteCount; q += 1) {
      if (q === p || !(paletteOklab[q][0] < L - 0.03)) continue
      const distance = distanceSq(target, paletteOklab[q])
      if (distance < bestDistance) {
        bestDistance = distance
        best = q
      }
    }
    darker[p] = best
  }

  for (let cell = 0; cell < cellCount; cell += 1) {
    if ((cell & (CELL_CHUNK - 1)) === 0 && cell) yield
    const label = labels[cell]
    if (label === PIXEL_BLANK) continue
    // 不动小细节:眼睛、高光本身已经是对比点,再压暗只会糊成一团。
    const ownSize = components[componentOf[cell]].cells.length
    if (ownSize < 3) continue
    const x = cell % width
    const y = (cell - x) / width
    const L = paletteOklab[label][0]
    let outline = false
    const check = (neighbor, boundary) => {
      if (outline) return
      const other = labels[neighbor]
      if (other === PIXEL_BLANK) {
        outline = true
        return
      }
      if (!structure || other === label) return
      // 内部轮廓只画在两块成形色块之间:散点之间的边界画了只会变成更多杂点。
      if (ownSize < MIN_OUTLINE_REGION || components[componentOf[neighbor]].cells.length < MIN_OUTLINE_REGION)
        return
      if (boundary >= edgeFloor && paletteOklab[other][0] - L >= minLightGap) outline = true
    }
    if (x > 0) check(cell - 1, edgeRight[cell - 1])
    if (x + 1 < width) check(cell + 1, edgeRight[cell])
    if (y > 0) check(cell - width, edgeDown[cell - width])
    if (y + 1 < height) check(cell + width, edgeDown[cell])
    if (outline && darker[label] >= 0) result[cell] = darker[label]
  }
  return result
}

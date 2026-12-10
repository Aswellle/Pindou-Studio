/**
 * 网格特征提取:把源图按目标拼豆网格切成连续矩形,每格再切 2×2(高质量 3×3)
 * 子区域,在**线性 RGB** 上按 Alpha 覆盖面积做加权平均,并输出 OKLab 特征、
 * 局部方差与边缘图。
 *
 * 为什么不是单格一个均值:一个目标格横跨皮肤、头发和背景时,单一均值会混出
 * 源图不存在的“泥色”;子采样把局部结构保留到后续 data cost,让标签分配能
 * 判断这一格更像哪种品牌色。
 *
 * 输出全部是紧凑 TypedArray,不创建每格颜色对象;数组布局在下方返回值注释中
 * 说明。纯函数,无 DOM、无随机。
 *
 * 提取写成 generator(`gridFeatureSteps`),在网格行与源图行块之间 yield,供 Worker
 * 分块让出事件循环并响应取消;`extractGridFeatures` 是一次跑完的同步入口。
 */

import { subjectBoundsOfMask } from './backgroundMask.js'
import { linearLuma, linearRgbToOklab, oklabDistanceSq, srgbToLinear } from './colorMath.js'
import { drainSteps } from './stepRunner.js'

export const PIXEL_FEATURE_MAX_SOURCE_SIZE = 1800
export const PIXEL_FEATURE_MAX_GRID_SIZE = 200
/** 源图梯度每处理这么多行让出一次;只影响让出频率,不影响结果。 */
export const FEATURE_SOURCE_ROW_CHUNK = 16

function validateImage(image) {
  if (!image || typeof image !== 'object') throw new RangeError('Invalid pixel style image')
  const { width, height, data } = image
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > PIXEL_FEATURE_MAX_SOURCE_SIZE ||
    height > PIXEL_FEATURE_MAX_SOURCE_SIZE
  ) {
    throw new RangeError('Invalid pixel style image dimensions')
  }
  if (!(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) {
    throw new RangeError('Invalid pixel style RGBA buffer')
  }
}

function validateGrid(width, height) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > PIXEL_FEATURE_MAX_GRID_SIZE ||
    height > PIXEL_FEATURE_MAX_GRID_SIZE
  ) {
    throw new RangeError('Invalid pixel style grid dimensions')
  }
}

function percentile(values, ratio) {
  if (!values.length) return 0
  const sorted = Float64Array.from(values).sort()
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))
  return sorted[index]
}

function validateBounds(bounds, width, height, label, integer) {
  const { x0, y0, x1, y1 } = bounds
  const values = [x0, y0, x1, y1]
  if (
    !values.every(Number.isFinite) ||
    x0 < 0 ||
    y0 < 0 ||
    x1 > width ||
    y1 > height ||
    x1 <= x0 ||
    y1 <= y0 ||
    (integer && !values.every(Number.isInteger))
  ) {
    throw new RangeError(`Invalid pixel style ${label} bounds`)
  }
}

/** 主体 bounding box 按 contain 放进留白后的目标网格,居中。 */
function fitSubjectTarget(subjectWidth, subjectHeight, gridWidth, gridHeight, padding) {
  const availableWidth = gridWidth - 2 * padding
  const availableHeight = gridHeight - 2 * padding
  if (availableWidth < 1 || availableHeight < 1) return null
  const aspect = subjectWidth / subjectHeight
  let targetWidth
  let targetHeight
  if (availableWidth / availableHeight > aspect) {
    targetHeight = availableHeight
    targetWidth = Math.max(1, Math.round(availableHeight * aspect))
  } else {
    targetWidth = availableWidth
    targetHeight = Math.max(1, Math.round(availableWidth / aspect))
  }
  targetWidth = Math.min(availableWidth, targetWidth)
  targetHeight = Math.min(availableHeight, targetHeight)
  const x0 = Math.floor((gridWidth - targetWidth) / 2)
  const y0 = Math.floor((gridHeight - targetHeight) / 2)
  return { x0, y0, x1: x0 + targetWidth, y1: y0 + targetHeight }
}

/**
 * Sprite 的主体框:有可信的主体范围时,把 bounding box 按 contain 放进目标
 * 网格(保留 spritePaddingCells 留白)。
 *
 * 可信范围的来源只有两种:
 * - 上传素材自带的 Alpha 轮廓(subjectPolicy 为 alpha-bounds 或 optional-mask);
 * - 调用方传入、已被判定为可靠的纯色背景 mask(仅 optional-mask;由
 *   backgroundMask 的边界 flood-fill 产生,主体压到画幅边缘时不用)。
 *
 * 两者都没有、主体几乎铺满整图、或设置不是这两种策略时返回 null,继续用整图。
 */
export function resolveSubjectBounds(source, gridWidth, gridHeight, settings, backgroundMask = null) {
  const policy = settings?.subjectPolicy
  if (policy !== 'alpha-bounds' && policy !== 'optional-mask') return null
  validateImage(source)
  validateGrid(gridWidth, gridHeight)
  const { data, width, height } = source
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] <= 8) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  const padding = Math.max(0, Math.min(8, Math.round(settings.spritePaddingCells ?? 0)))
  // Alpha 轮廓只在素材确实带透明区、且主体没有铺满整图时才算可信范围;
  // 完全不透明的图这里的 bounding box 就是整图,不算数,继续看背景 mask。
  if (maxX >= 0) {
    const subjectWidth = maxX - minX + 1
    const subjectHeight = maxY - minY + 1
    if (subjectWidth * subjectHeight < width * height * 0.98) {
      const targetBounds = fitSubjectTarget(subjectWidth, subjectHeight, gridWidth, gridHeight, padding)
      if (!targetBounds) return null
      return {
        subjectBounds: { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 },
        targetBounds,
      }
    }
  }
  if (policy !== 'optional-mask' || !backgroundMask) return null
  // 背景分离给出的主体框是格子坐标:换算回源图像素,再走同一套 contain。
  const cells = subjectBoundsOfMask(backgroundMask, gridWidth, gridHeight)
  if (!cells) return null
  if ((cells.x1 - cells.x0) * (cells.y1 - cells.y0) >= gridWidth * gridHeight * 0.9) return null
  const subjectBounds = {
    x0: (cells.x0 / gridWidth) * width,
    y0: (cells.y0 / gridHeight) * height,
    x1: (cells.x1 / gridWidth) * width,
    y1: (cells.y1 / gridHeight) * height,
  }
  const targetBounds = fitSubjectTarget(
    subjectBounds.x1 - subjectBounds.x0,
    subjectBounds.y1 - subjectBounds.y0,
    gridWidth,
    gridHeight,
    padding
  )
  if (!targetBounds) return null
  return { subjectBounds, targetBounds }
}

/**
 * @returns {{
 *   width: number, height: number, samplesPerAxis: number, cellCount: number,
 *   meanLinearRgb: Float32Array, // cellCount*3, 线性 RGB 0–1
 *   meanOklab: Float32Array,     // cellCount*3
 *   coverage: Float32Array,      // cellCount, Alpha 覆盖 0–1
 *   variance: Float32Array,      // cellCount, 子样本 OKLab 加权方差
 *   edgeStrength: Float32Array,  // cellCount, 0–1
 *   edgeRight: Float32Array,     // cellCount, 与右邻的边界强度 0–1
 *   edgeDown: Float32Array,      // cellCount, 与下邻的边界强度 0–1
 *   sampleOklab: Float32Array,   // cellCount*samplesPerAxis^2*3
 *   sampleWeight: Float32Array,  // cellCount*samplesPerAxis^2, 归一化权重,和为 1
 *   sampleCoverage: Float32Array // cellCount*samplesPerAxis^2, 子区域 Alpha 覆盖
 * }}
 */
export function extractGridFeatures(image, gridWidth, gridHeight, options = {}) {
  return drainSteps(gridFeatureSteps(image, gridWidth, gridHeight, options))
}

export function* gridFeatureSteps(image, gridWidth, gridHeight, options = {}) {
  validateImage(image)
  validateGrid(gridWidth, gridHeight)
  const {
    samplingQuality = 'standard',
    alphaPolicy = 'preserve-alpha',
    alphaBlankThreshold = 0.35,
    backgroundColor = null,
    backgroundMask = null,
    subjectBounds = null,
    targetBounds = null,
  } = options
  const maxPerAxis = samplingQuality === 'high' ? 3 : 2
  const { data, width: sourceWidth, height: sourceHeight } = image
  if (Boolean(subjectBounds) !== Boolean(targetBounds)) {
    throw new RangeError('Pixel style subjectBounds and targetBounds must be provided together')
  }
  const subject = subjectBounds ?? { x0: 0, y0: 0, x1: sourceWidth, y1: sourceHeight }
  const target = targetBounds ?? { x0: 0, y0: 0, x1: gridWidth, y1: gridHeight }
  if (subjectBounds) {
    validateBounds(subject, sourceWidth, sourceHeight, 'subject', false)
    validateBounds(target, gridWidth, gridHeight, 'target', true)
  }
  const subjectWidth = subject.x1 - subject.x0
  const subjectHeight = subject.y1 - subject.y0
  const targetWidth = target.x1 - target.x0
  const targetHeight = target.y1 - target.y0
  const cellCount = gridWidth * gridHeight
  const sampleStride = maxPerAxis * maxPerAxis

  const meanLinearRgb = new Float32Array(cellCount * 3)
  const meanOklab = new Float32Array(cellCount * 3)
  const coverage = new Float32Array(cellCount)
  const variance = new Float32Array(cellCount)
  const sampleOklab = new Float32Array(cellCount * sampleStride * 3)
  const sampleWeight = new Float32Array(cellCount * sampleStride)
  const sampleCoverage = new Float32Array(cellCount * sampleStride)

  const composite = alphaPolicy === 'composite' && Array.isArray(backgroundColor)
  const bgLinear = composite
    ? [srgbToLinear(backgroundColor[0]), srgbToLinear(backgroundColor[1]), srgbToLinear(backgroundColor[2])]
    : null

  const subR = new Float64Array(sampleStride)
  const subG = new Float64Array(sampleStride)
  const subB = new Float64Array(sampleStride)
  const subWeight = new Float64Array(sampleStride)
  const subArea = new Float64Array(sampleStride)

  for (let gy = 0; gy < gridHeight; gy += 1) {
    if (gy < target.y0 || gy >= target.y1) continue
    const y0 = subject.y0 + ((gy - target.y0) / targetHeight) * subjectHeight
    const y1 = subject.y0 + ((gy + 1 - target.y0) / targetHeight) * subjectHeight
    const cellHeight = y1 - y0
    for (let gx = 0; gx < gridWidth; gx += 1) {
      if (gx < target.x0 || gx >= target.x1) continue
      const cell = gy * gridWidth + gx
      const x0 = subject.x0 + ((gx - target.x0) / targetWidth) * subjectWidth
      const x1 = subject.x0 + ((gx + 1 - target.x0) / targetWidth) * subjectWidth
      const cellWidth = x1 - x0
      const cellArea = cellWidth * cellHeight
      const axisX = cellWidth < 1 ? 1 : maxPerAxis
      const axisY = cellHeight < 1 ? 1 : maxPerAxis
      const axisCount = axisX * axisY
      subR.fill(0, 0, axisCount)
      subG.fill(0, 0, axisCount)
      subB.fill(0, 0, axisCount)
      subWeight.fill(0, 0, axisCount)
      subArea.fill(0, 0, axisCount)

      const pxStart = Math.max(0, Math.floor(x0))
      const pxEnd = Math.min(sourceWidth, Math.ceil(x1))
      const pyStart = Math.max(0, Math.floor(y0))
      const pyEnd = Math.min(sourceHeight, Math.ceil(y1))
      for (let py = pyStart; py < pyEnd; py += 1) {
        const overlapY = Math.min(y1, py + 1) - Math.max(y0, py)
        if (overlapY <= 0) continue
        const subY = Math.max(0, Math.min(axisY - 1, Math.floor(((py + 0.5 - y0) / cellHeight) * axisY)))
        for (let px = pxStart; px < pxEnd; px += 1) {
          const overlapX = Math.min(x1, px + 1) - Math.max(x0, px)
          if (overlapX <= 0) continue
          const area = overlapX * overlapY
          const offset = (py * sourceWidth + px) * 4
          const alpha = data[offset + 3] / 255
          if (alpha <= 0 && !composite) continue
          const subX = Math.max(0, Math.min(axisX - 1, Math.floor(((px + 0.5 - x0) / cellWidth) * axisX)))
          const sub = subY * axisX + subX
          let weight = area
          let r = srgbToLinear(data[offset])
          let g = srgbToLinear(data[offset + 1])
          let b = srgbToLinear(data[offset + 2])
          if (composite) {
            r = r * alpha + bgLinear[0] * (1 - alpha)
            g = g * alpha + bgLinear[1] * (1 - alpha)
            b = b * alpha + bgLinear[2] * (1 - alpha)
          } else {
            weight *= alpha
          }
          subR[sub] += r * weight
          subG[sub] += g * weight
          subB[sub] += b * weight
          subWeight[sub] += weight
          subArea[sub] += area
        }
      }

      let totalWeight = 0
      for (let sub = 0; sub < axisCount; sub += 1) totalWeight += subWeight[sub]
      const cellCoverage = cellArea > 0 ? totalWeight / cellArea : 0
      const masked = backgroundMask?.[cell] === 1
      const transparent = masked || cellCoverage < alphaBlankThreshold || totalWeight <= 0
      if (transparent) {
        coverage[cell] = masked ? 0 : cellCoverage
        continue
      }
      coverage[cell] = Math.min(1, cellCoverage)
      let meanR = 0
      let meanG = 0
      let meanB = 0
      for (let sub = 0; sub < axisCount; sub += 1) {
        if (subWeight[sub] <= 0) continue
        meanR += subR[sub]
        meanG += subG[sub]
        meanB += subB[sub]
      }
      meanR /= totalWeight
      meanG /= totalWeight
      meanB /= totalWeight
      meanLinearRgb[cell * 3] = meanR
      meanLinearRgb[cell * 3 + 1] = meanG
      meanLinearRgb[cell * 3 + 2] = meanB
      const mean = linearRgbToOklab(meanR, meanG, meanB)
      meanOklab[cell * 3] = mean[0]
      meanOklab[cell * 3 + 1] = mean[1]
      meanOklab[cell * 3 + 2] = mean[2]

      const expectedSubArea = cellArea / axisCount
      let varianceSum = 0
      for (let sub = 0; sub < axisCount; sub += 1) {
        if (subWeight[sub] <= 0) continue
        const weight = subWeight[sub] / totalWeight
        const oklab = linearRgbToOklab(
          subR[sub] / subWeight[sub],
          subG[sub] / subWeight[sub],
          subB[sub] / subWeight[sub]
        )
        const slot = cell * sampleStride + sub
        sampleOklab[slot * 3] = oklab[0]
        sampleOklab[slot * 3 + 1] = oklab[1]
        sampleOklab[slot * 3 + 2] = oklab[2]
        sampleWeight[slot] = weight
        sampleCoverage[slot] = expectedSubArea > 0 ? Math.min(1, subArea[sub] / expectedSubArea) : 0
        varianceSum += weight * oklabDistanceSq(oklab, mean)
      }
      variance[cell] = varianceSum
    }
    yield
  }

  const result = {
    width: gridWidth,
    height: gridHeight,
    samplesPerAxis: maxPerAxis,
    cellCount,
    meanLinearRgb,
    meanOklab,
    coverage,
    variance,
    edgeStrength: new Float32Array(cellCount),
    edgeRight: new Float32Array(cellCount),
    edgeDown: new Float32Array(cellCount),
    sampleOklab,
    sampleWeight,
    sampleCoverage,
  }
  yield* gridEdgeSteps({
    data,
    sourceWidth,
    sourceHeight,
    gridWidth,
    gridHeight,
    coverage,
    meanOklab,
    alphaBlankThreshold,
    composite,
    bgLinear,
    subject,
    target,
    subjectWidth,
    subjectHeight,
    targetWidth,
    targetHeight,
    result,
  })
  return result
}

function* gridEdgeSteps(context) {
  const {
    data,
    sourceWidth,
    sourceHeight,
    gridWidth,
    gridHeight,
    coverage,
    meanOklab,
    alphaBlankThreshold,
    composite,
    bgLinear,
    subject,
    target,
    subjectWidth,
    subjectHeight,
    targetWidth,
    targetHeight,
    result,
  } = context
  const { edgeStrength, edgeRight, edgeDown } = result
  const cellCount = gridWidth * gridHeight

  // 源图梯度:线性亮度上做 Sobel,聚合到目标格,再按 95 分位归一化。
  // 亮度行用 3 行环形缓冲,按源图行块推进:Sobel 在第 y 行只需要 y-1、y、y+1,
  // 不必为整张源图预留一份亮度图,块与块之间还可以让出事件循环。
  const luma = new Float32Array(3 * sourceWidth)
  const writeLumaRow = y => {
    const base = (y % 3) * sourceWidth
    for (let x = 0; x < sourceWidth; x += 1) {
      const offset = (y * sourceWidth + x) * 4
      const alpha = data[offset + 3] / 255
      let value = 0
      if (alpha > 0 || composite) {
        let r = srgbToLinear(data[offset])
        let g = srgbToLinear(data[offset + 1])
        let b = srgbToLinear(data[offset + 2])
        if (composite) {
          r = r * alpha + bgLinear[0] * (1 - alpha)
          g = g * alpha + bgLinear[1] * (1 - alpha)
          b = b * alpha + bgLinear[2] * (1 - alpha)
        }
        value = linearLuma(r, g, b)
      }
      luma[base + x] = value
    }
  }
  const gradientSum = new Float64Array(cellCount)
  const gradientCount = new Uint32Array(cellCount)
  if (sourceHeight >= 3) {
    writeLumaRow(0)
    writeLumaRow(1)
  }
  for (let y = 1; y < sourceHeight - 1; y += 1) {
    // 下一行写进 (y+1)%3,覆盖的是早已不用的第 y-2 行。
    writeLumaRow(y + 1)
    const cellY = Math.min(
      target.y1 - 1,
      target.y0 + Math.floor(((y + 0.5 - subject.y0) / subjectHeight) * targetHeight)
    )
    if (y >= subject.y0 && y < subject.y1 && cellY >= target.y0) {
      const top = ((y - 1) % 3) * sourceWidth
      const mid = (y % 3) * sourceWidth
      const bottom = ((y + 1) % 3) * sourceWidth
      for (let x = 1; x < sourceWidth - 1; x += 1) {
        if (x < subject.x0 || x >= subject.x1) continue
        const gx =
          luma[top + x + 1] +
          2 * luma[mid + x + 1] +
          luma[bottom + x + 1] -
          (luma[top + x - 1] + 2 * luma[mid + x - 1] + luma[bottom + x - 1])
        const gy =
          luma[bottom + x - 1] +
          2 * luma[bottom + x] +
          luma[bottom + x + 1] -
          (luma[top + x - 1] + 2 * luma[top + x] + luma[top + x + 1])
        const cellX = Math.min(
          target.x1 - 1,
          target.x0 + Math.floor(((x + 0.5 - subject.x0) / subjectWidth) * targetWidth)
        )
        if (cellX < target.x0) continue
        const cell = cellY * gridWidth + cellX
        gradientSum[cell] += Math.sqrt(gx * gx + gy * gy)
        gradientCount[cell] += 1
      }
    }
    if ((y & (FEATURE_SOURCE_ROW_CHUNK - 1)) === 0) yield
  }
  const gradientMean = new Float32Array(cellCount)
  for (let i = 0; i < cellCount; i += 1) {
    gradientMean[i] = gradientCount[i] > 0 ? gradientSum[i] / gradientCount[i] : 0
  }
  const gradientWhite = Math.max(0.04, percentile(gradientMean, 0.95))

  // 相邻格边界:OKLab 距离先减去绝对下限再按白点归一化,避免平滑渐变被
  // 「分位数归一化」整体放大成满强度边缘;透明边界直接视为轮廓。
  const rightRaw = new Float32Array(cellCount)
  const downRaw = new Float32Array(cellCount)
  const boundaryValues = []
  for (let y = 0; y < gridHeight; y += 1) {
    for (let x = 0; x < gridWidth; x += 1) {
      const cell = y * gridWidth + x
      if (x + 1 < gridWidth) {
        const right = cell + 1
        const value = boundaryDistance(coverage, meanOklab, alphaBlankThreshold, cell, right)
        rightRaw[cell] = value
        if (value > 0) boundaryValues.push(value)
      }
      if (y + 1 < gridHeight) {
        const down = cell + gridWidth
        const value = boundaryDistance(coverage, meanOklab, alphaBlankThreshold, cell, down)
        downRaw[cell] = value
        if (value > 0) boundaryValues.push(value)
      }
    }
    yield
  }
  const boundaryWhite = boundaryValues.length ? Math.max(0.06, percentile(boundaryValues, 0.95)) : 1

  for (let y = 0; y < gridHeight; y += 1) {
    for (let x = 0; x < gridWidth; x += 1) {
      const cell = y * gridWidth + x
      if (coverage[cell] <= 0) continue
      edgeRight[cell] = edgeLevel(rightRaw[cell], boundaryWhite)
      edgeDown[cell] = edgeLevel(downRaw[cell], boundaryWhite)
      const left = x > 0 ? edgeRight[cell - 1] : 0
      const up = y > 0 ? edgeDown[cell - gridWidth] : 0
      const gradient = edgeLevel(gradientMean[cell], gradientWhite, 0.004)
      edgeStrength[cell] = Math.max(gradient, edgeRight[cell], edgeDown[cell], left, up)
    }
    yield
  }
}

function edgeLevel(value, white, floor = 0.01) {
  if (!(value > floor)) return 0
  return Math.min(1, (value - floor) / Math.max(1e-6, white - floor))
}

function boundaryDistance(coverage, meanOklab, threshold, a, b) {
  const aVisible = coverage[a] >= threshold
  const bVisible = coverage[b] >= threshold
  if (!aVisible && !bVisible) return 0
  if (!aVisible || !bVisible) return 1
  const left = [meanOklab[a * 3], meanOklab[a * 3 + 1], meanOklab[a * 3 + 2]]
  const right = [meanOklab[b * 3], meanOklab[b * 3 + 1], meanOklab[b * 3 + 2]]
  return Math.sqrt(oklabDistanceSq(left, right))
}

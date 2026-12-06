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
 */

import { linearLuma, linearRgbToOklab, oklabDistanceSq, srgbToLinear } from './colorMath.js'

export const PIXEL_FEATURE_MAX_SOURCE_SIZE = 1800
export const PIXEL_FEATURE_MAX_GRID_SIZE = 200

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
  validateImage(image)
  validateGrid(gridWidth, gridHeight)
  const {
    samplingQuality = 'standard',
    alphaPolicy = 'preserve-alpha',
    alphaBlankThreshold = 0.35,
    backgroundColor = null,
    backgroundMask = null,
  } = options
  const maxPerAxis = samplingQuality === 'high' ? 3 : 2
  const { data, width: sourceWidth, height: sourceHeight } = image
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
    const y0 = (gy * sourceHeight) / gridHeight
    const y1 = ((gy + 1) * sourceHeight) / gridHeight
    const cellHeight = y1 - y0
    for (let gx = 0; gx < gridWidth; gx += 1) {
      const cell = gy * gridWidth + gx
      const x0 = (gx * sourceWidth) / gridWidth
      const x1 = ((gx + 1) * sourceWidth) / gridWidth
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
  computeEdges({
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
    result,
  })
  return result
}

function computeEdges(context) {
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
    result,
  } = context
  const { edgeStrength, edgeRight, edgeDown } = result
  const cellCount = gridWidth * gridHeight

  // 源图梯度:线性亮度上做 Sobel,聚合到目标格,再按 95 分位归一化。
  const luma = new Float32Array(sourceWidth * sourceHeight)
  for (let i = 0; i < luma.length; i += 1) {
    const offset = i * 4
    const alpha = data[offset + 3] / 255
    if (alpha <= 0 && !composite) continue
    let r = srgbToLinear(data[offset])
    let g = srgbToLinear(data[offset + 1])
    let b = srgbToLinear(data[offset + 2])
    if (composite) {
      r = r * alpha + bgLinear[0] * (1 - alpha)
      g = g * alpha + bgLinear[1] * (1 - alpha)
      b = b * alpha + bgLinear[2] * (1 - alpha)
    }
    luma[i] = linearLuma(r, g, b)
  }
  const gradientSum = new Float64Array(cellCount)
  const gradientCount = new Uint32Array(cellCount)
  for (let y = 1; y < sourceHeight - 1; y += 1) {
    const cellY = Math.min(gridHeight - 1, Math.floor(((y + 0.5) * gridHeight) / sourceHeight))
    for (let x = 1; x < sourceWidth - 1; x += 1) {
      const top = (y - 1) * sourceWidth
      const mid = y * sourceWidth
      const bottom = (y + 1) * sourceWidth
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
      const cellX = Math.min(gridWidth - 1, Math.floor(((x + 0.5) * gridWidth) / sourceWidth))
      const cell = cellY * gridWidth + cellX
      gradientSum[cell] += Math.sqrt(gx * gx + gy * gy)
      gradientCount[cell] += 1
    }
  }
  const gradientMean = new Float32Array(cellCount)
  for (let i = 0; i < cellCount; i += 1) {
    gradientMean[i] = gradientCount[i] > 0 ? gradientSum[i] / gradientCount[i] : 0
  }
  const gradientWhite = Math.max(0.04, percentile(Array.from(gradientMean), 0.95))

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

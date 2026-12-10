import { linearRgbToOklab, oklabDistanceSq, oklabToRgb, srgbToLinear } from './colorMath.js'
import { PIXEL_FEATURE_MAX_GRID_SIZE } from './pixelGridFeatures.js'
import { normalizePixelStyleSettings, PIXEL_STYLE_MAX_SOURCE_SIZE } from './pixelStylePresets.js'
import { drainSteps } from './stepRunner.js'

export const PIXEL_STYLE_MAX_GRID_SIZE = PIXEL_FEATURE_MAX_GRID_SIZE

function validateSize(width, height, max) {
  if (![width, height].every(side => Number.isInteger(side) && side >= 1 && side <= max)) {
    throw new RangeError('Invalid pixel style image dimensions')
  }
}

function validateImage(image, max) {
  validateSize(image.width, image.height, max)
  if (!(image.data instanceof Uint8ClampedArray) || image.data.length !== image.width * image.height * 4) {
    throw new RangeError('Invalid pixel style RGBA buffer')
  }
}

function sampleAxis(source, target) {
  const step = source / target
  return Array.from({ length: target }, (_, i) => {
    if (step <= 1) {
      const center = Math.min(source - 1, Math.floor((i + 0.5) * step))
      return [{ index: center, weight: 1 }]
    }
    const left = i * step
    const right = Math.min(source, (i + 1) * step)
    const weights = []
    for (let index = Math.floor(left); index < Math.ceil(right); index += 1) {
      weights.push({ index, weight: Math.min(right, index + 1) - Math.max(left, index) })
    }
    return weights
  })
}

/**
 * 第一阶段的兼容采样:按覆盖面积和 alpha 取单格均值。
 *
 * 新引擎改用 pixelGridFeatures 的线性 RGB 子采样;这个函数保留给现有调用方与
 * 回归测试,不要在新代码里继续使用它。
 */
export function samplePixelGrid(image, width, height) {
  return drainSteps(samplePixelGridSteps(image, width, height))
}

export function* samplePixelGridSteps(image, width, height) {
  validateImage(image, PIXEL_STYLE_MAX_SOURCE_SIZE)
  validateSize(width, height, PIXEL_STYLE_MAX_GRID_SIZE)
  const { data: source, width: sourceWidth, height: sourceHeight } = image
  const data = new Uint8ClampedArray(width * height * 4)
  const columns = sampleAxis(sourceWidth, width)
  const rows = sampleAxis(sourceHeight, height)
  const cellArea = Math.max(1, sourceWidth / width) * Math.max(1, sourceHeight / height)

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let alpha = 0,
        red = 0,
        green = 0,
        blue = 0
      for (const row of rows[y]) {
        for (const column of columns[x]) {
          const i = (row.index * sourceWidth + column.index) * 4
          const a = source[i + 3]
          if (a < 5) continue
          const weight = (a / 255) * column.weight * row.weight
          alpha += weight
          red += source[i] * weight
          green += source[i + 1] * weight
          blue += source[i + 2] * weight
        }
      }
      if (alpha < cellArea * 0.5) continue
      const i = (y * width + x) * 4
      data[i] = red / alpha
      data[i + 1] = green / alpha
      data[i + 2] = blue / alpha
      data[i + 3] = 255
    }
    yield
  }
  return { data, width, height }
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

function percentile(values, ratio) {
  if (!values.length) return 0
  const sorted = Float64Array.from(values).sort()
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))]
}

function boundaryLevel(value, white) {
  const floor = 0.01
  if (!(value > floor)) return 0
  return Math.min(1, (value - floor) / Math.max(1e-6, white - floor))
}

function isSilhouette(features, cell, threshold = 0) {
  const { width, height, coverage } = features
  const x = cell % width
  const y = Math.floor(cell / width)
  return (
    (x > 0 && coverage[cell - 1] < threshold) ||
    (x + 1 < width && coverage[cell + 1] < threshold) ||
    (y > 0 && coverage[cell - width] < threshold) ||
    (y + 1 < height && coverage[cell + width] < threshold)
  )
}

/**
 * 把已经采样过的 RGBA 网格包装成统一的 cell feature。
 *
 * 兼容入口用:每个格子只有一个样本(样本权重 1),边缘图由相邻格 OKLab 距离
 * 与透明边界构成。完整源图请走 extractGridFeatures 的 2×2 子采样。
 */
function featuresFromRgbaGrid(grid, backgroundMask) {
  const { width, height, data } = grid
  const cellCount = width * height
  const meanLinearRgb = new Float32Array(cellCount * 3)
  const meanOklab = new Float32Array(cellCount * 3)
  const coverage = new Float32Array(cellCount)
  const sampleOklab = new Float32Array(cellCount * 3)
  const sampleWeight = new Float32Array(cellCount)
  const edgeStrength = new Float32Array(cellCount)
  const edgeRight = new Float32Array(cellCount)
  const edgeDown = new Float32Array(cellCount)

  for (let cell = 0; cell < cellCount; cell += 1) {
    const offset = cell * 4
    if (!data[offset + 3] || backgroundMask?.[cell]) continue
    const r = srgbToLinear(data[offset])
    const g = srgbToLinear(data[offset + 1])
    const b = srgbToLinear(data[offset + 2])
    const oklab = linearRgbToOklab(r, g, b)
    meanLinearRgb[cell * 3] = r
    meanLinearRgb[cell * 3 + 1] = g
    meanLinearRgb[cell * 3 + 2] = b
    meanOklab[cell * 3] = oklab[0]
    meanOklab[cell * 3 + 1] = oklab[1]
    meanOklab[cell * 3 + 2] = oklab[2]
    sampleOklab[cell * 3] = oklab[0]
    sampleOklab[cell * 3 + 1] = oklab[1]
    sampleOklab[cell * 3 + 2] = oklab[2]
    coverage[cell] = 1
    sampleWeight[cell] = 1
  }

  const rightRaw = new Float32Array(cellCount)
  const downRaw = new Float32Array(cellCount)
  const values = []
  const distance = (a, b) => {
    if (coverage[a] <= 0 && coverage[b] <= 0) return 0
    if (coverage[a] <= 0 || coverage[b] <= 0) return 1
    return Math.sqrt(
      oklabDistanceSq(
        [meanOklab[a * 3], meanOklab[a * 3 + 1], meanOklab[a * 3 + 2]],
        [meanOklab[b * 3], meanOklab[b * 3 + 1], meanOklab[b * 3 + 2]]
      )
    )
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cell = y * width + x
      if (x + 1 < width) {
        rightRaw[cell] = distance(cell, cell + 1)
        if (rightRaw[cell] > 0) values.push(rightRaw[cell])
      }
      if (y + 1 < height) {
        downRaw[cell] = distance(cell, cell + width)
        if (downRaw[cell] > 0) values.push(downRaw[cell])
      }
    }
  }
  const white = values.length ? Math.max(0.06, percentile(values, 0.95)) : 1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cell = y * width + x
      if (coverage[cell] <= 0) continue
      edgeRight[cell] = boundaryLevel(rightRaw[cell], white)
      edgeDown[cell] = boundaryLevel(downRaw[cell], white)
      edgeStrength[cell] = Math.max(
        edgeRight[cell],
        edgeDown[cell],
        x > 0 ? edgeRight[cell - 1] : 0,
        y > 0 ? edgeDown[cell - width] : 0
      )
    }
  }

  return {
    width,
    height,
    samplesPerAxis: 1,
    cellCount,
    meanLinearRgb,
    meanOklab,
    coverage,
    variance: new Float32Array(cellCount),
    edgeStrength,
    edgeRight,
    edgeDown,
    sampleOklab,
    sampleWeight,
    sampleCoverage: Float32Array.from(sampleWeight),
  }
}

function sharedBoundary(features, cell, dx, dy) {
  const { width, edgeRight, edgeDown } = features
  let boundary = 0
  if (dx > 0) boundary = Math.max(boundary, edgeRight[cell])
  if (dx < 0) boundary = Math.max(boundary, edgeRight[cell - 1])
  if (dy > 0) boundary = Math.max(boundary, edgeDown[cell])
  if (dy < 0) boundary = Math.max(boundary, edgeDown[cell - width])
  if (dx && dy) {
    // 对角邻居取两条相邻边界的较大值,避免跨过任一强边平滑。
    if (dx > 0) boundary = Math.max(boundary, edgeRight[cell + dy * width])
    if (dy > 0) boundary = Math.max(boundary, edgeDown[cell + dx])
  }
  return boundary
}

/**
 * 边缘感知的网格特征平滑(3×3 Jacobi 更新)。
 *
 * 权重 = exp(-ΔOKLab² / 2σ²) × (1 - edgeProtection × 边界强度) × 空间权重。
 * 每次 pass 从不可变输入读取、写入独立输出,不原地更新;透明格不参与。
 * smoothingStrength = 0 时严格返回原对象。
 */
export function smoothGridFeatures(features, settings) {
  return drainSteps(smoothGridFeatureSteps(features, settings))
}

export function* smoothGridFeatureSteps(features, settings) {
  const strength = settings.smoothingStrength
  if (!(strength > 0)) return features
  const { width, height, cellCount, meanOklab, coverage, sampleOklab, sampleWeight, samplesPerAxis } =
    features
  const nextMean = Float32Array.from(meanOklab)
  const sigma = 0.12
  const twoSigmaSq = 2 * sigma * sigma
  const eta = settings.edgeProtection

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cell = y * width + x
      if (coverage[cell] <= 0) continue
      const center = [meanOklab[cell * 3], meanOklab[cell * 3 + 1], meanOklab[cell * 3 + 2]]
      let sumL = center[0] * 2
      let sumA = center[1] * 2
      let sumB = center[2] * 2
      let total = 2
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy
        if (ny < 0 || ny >= height) continue
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue
          const nx = x + dx
          if (nx < 0 || nx >= width) continue
          const neighbor = ny * width + nx
          if (coverage[neighbor] <= 0) continue
          const sample = [meanOklab[neighbor * 3], meanOklab[neighbor * 3 + 1], meanOklab[neighbor * 3 + 2]]
          const boundary = sharedBoundary(features, cell, dx, dy)
          const weight =
            Math.exp(-oklabDistanceSq(center, sample) / twoSigmaSq) *
            (1 - eta * boundary) *
            (dx && dy ? 0.7 : 1)
          if (!(weight > 0)) continue
          sumL += sample[0] * weight
          sumA += sample[1] * weight
          sumB += sample[2] * weight
          total += weight
        }
      }
      nextMean[cell * 3] = center[0] + (sumL / total - center[0]) * strength
      nextMean[cell * 3 + 1] = center[1] + (sumA / total - center[1]) * strength
      nextMean[cell * 3 + 2] = center[2] + (sumB / total - center[2]) * strength
    }
    yield
  }

  // 子样本随格均值一起平移,保留格内结构;只夹紧 L,不改变 a/b 的相对关系。
  const nextSamples = Float32Array.from(sampleOklab)
  const stride = samplesPerAxis * samplesPerAxis
  for (let cell = 0; cell < cellCount; cell += 1) {
    if (coverage[cell] <= 0) continue
    const dL = nextMean[cell * 3] - meanOklab[cell * 3]
    const da = nextMean[cell * 3 + 1] - meanOklab[cell * 3 + 1]
    const db = nextMean[cell * 3 + 2] - meanOklab[cell * 3 + 2]
    if (!dL && !da && !db) continue
    for (let sub = 0; sub < stride; sub += 1) {
      const slot = cell * stride + sub
      if (sampleWeight[slot] <= 0) continue
      nextSamples[slot * 3] = clamp01(sampleOklab[slot * 3] + dL)
      nextSamples[slot * 3 + 1] = sampleOklab[slot * 3 + 1] + da
      nextSamples[slot * 3 + 2] = sampleOklab[slot * 3 + 2] + db
    }
    if ((cell & 1023) === 1023) yield
  }

  return { ...features, meanOklab: nextMean, sampleOklab: nextSamples }
}

/**
 * 在 OKLab 里做风格颜色变换:明度对比/偏移、彩度缩放、有界暖色偏移、
 * 可选明度阶梯量化,以及按轮廓强度做的边界压暗。
 *
 * 所有变换都在 Alpha mask 内;越色域时由 oklabToRgb 收缩 chroma,不直接钳制
 * RGB 通道。返回变换后的 feature(供 data cost 使用)与一份 sRGB RGBA(供背景
 * 检测和兼容入口使用)。
 */
export function applyStyleColorTransform(features, settings, adjustments = {}) {
  return drainSteps(styleColorTransformSteps(features, settings, adjustments))
}

export function* styleColorTransformSteps(features, settings, adjustments = {}) {
  const { brightness = 0, contrast = 0 } = adjustments
  const brightnessShift = Number.isFinite(brightness) ? Math.max(-1, Math.min(1, brightness / 100)) : 0
  const contrastFactor = Number.isFinite(contrast) ? Math.max(0, Math.min(2, 1 + contrast / 100)) : 1
  const { cellCount, meanOklab, sampleOklab, sampleWeight, coverage, samplesPerAxis } = features
  const nextMean = new Float32Array(meanOklab.length)
  const nextSamples = new Float32Array(sampleOklab.length)
  const rgb = new Uint8ClampedArray(cellCount * 4)
  const stride = samplesPerAxis * samplesPerAxis

  const transform = (L, a, b, darken) => {
    let l = clamp01((L - 0.5) * settings.contrast * contrastFactor + 0.5)
    const aa = a * settings.chromaScale
    const bb = b * settings.chromaScale + settings.warmth
    if (settings.toneLevels) {
      const levels = settings.toneLevels
      l = Math.round(l * (levels - 1)) / (levels - 1)
    }
    // 亮度是用户级调整,放在色阶量化之后,避免刚好卡在档位边界时完全无效。
    l = clamp01(l + brightnessShift + (settings.brightness ?? 0))
    // 轮廓强度只压暗主体外缘,不生成黑色描边,也不把内部色边整片加深。
    l = clamp01(l - darken)
    return [l, aa, bb]
  }

  for (let cell = 0; cell < cellCount; cell += 1) {
    if (coverage[cell] <= 0) continue
    const darken = isSilhouette(features, cell, 0.35) ? settings.outlineStrength * 0.06 : 0
    const mean = transform(meanOklab[cell * 3], meanOklab[cell * 3 + 1], meanOklab[cell * 3 + 2], darken)
    nextMean[cell * 3] = mean[0]
    nextMean[cell * 3 + 1] = mean[1]
    nextMean[cell * 3 + 2] = mean[2]
    const [r, g, b] = oklabToRgb(mean[0], mean[1], mean[2])
    rgb[cell * 4] = r
    rgb[cell * 4 + 1] = g
    rgb[cell * 4 + 2] = b
    rgb[cell * 4 + 3] = 255
    for (let sub = 0; sub < stride; sub += 1) {
      const slot = cell * stride + sub
      if (sampleWeight[slot] <= 0) continue
      const transformed = transform(
        sampleOklab[slot * 3],
        sampleOklab[slot * 3 + 1],
        sampleOklab[slot * 3 + 2],
        darken
      )
      nextSamples[slot * 3] = transformed[0]
      nextSamples[slot * 3 + 1] = transformed[1]
      nextSamples[slot * 3 + 2] = transformed[2]
    }
    if ((cell & 511) === 511) yield
  }

  return {
    features: { ...features, meanOklab: nextMean, sampleOklab: nextSamples },
    rgb,
  }
}

/**
 * 兼容入口:对已经采样过的 RGBA 网格做风格化,返回 RGBA、边缘图与尺寸。
 * 新流水线请直接组合 extractGridFeatures → smoothGridFeatures →
 * applyStyleColorTransform,避免先压回 RGBA 再解析。
 */
export function applyPixelStyleToImageData(
  grid,
  { pixelStyle, settings: inputSettings, brightness = 0, contrast = 0, backgroundMask } = {}
) {
  validateImage(grid, PIXEL_STYLE_MAX_GRID_SIZE)
  const settings = inputSettings ?? normalizePixelStyleSettings(pixelStyle)
  const features = featuresFromRgbaGrid(grid, backgroundMask)
  const smoothed = smoothGridFeatures(features, settings)
  const transformed = applyStyleColorTransform(smoothed, settings, { brightness, contrast })
  return {
    data: transformed.rgb,
    width: grid.width,
    height: grid.height,
    edgeMap: transformed.features.edgeStrength,
    pixelStyle: settings.styleId,
  }
}

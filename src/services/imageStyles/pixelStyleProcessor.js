import { getPixelStylePreset, PIXEL_STYLE_MAX_SOURCE_SIZE } from './pixelStylePresets.js'

export const PIXEL_STYLE_MAX_GRID_SIZE = 200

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

// 按覆盖面积和 alpha 取样。放大的一轴用像素中心，缩小的一轴仍聚合，不让小图越界。
// 后续算子只处理这份网格，不创建第二份全分辨率图。
export function samplePixelGrid(image, width, height) {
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
  }
  return { data, width, height }
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

function luma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function smoothGrid({ data, width, height }, sigma, backgroundMask) {
  const smoothed = new Uint8ClampedArray(data.length)
  const range = 3 * (255 * sigma) ** 2
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const i = index * 4
      if (!data[i + 3] || backgroundMask?.[index]) continue
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2]
      let sumR = 2 * r,
        sumG = 2 * g,
        sumB = 2 * b,
        total = 2
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy
        if (ny < 0 || ny >= height) continue
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx
          if ((!dx && !dy) || nx < 0 || nx >= width) continue
          const neighbor = ny * width + nx
          const n = neighbor * 4
          if (!data[n + 3] || backgroundMask?.[neighbor]) continue
          const distance = ((data[n] - r) ** 2 + (data[n + 1] - g) ** 2 + (data[n + 2] - b) ** 2) / range
          if (distance >= 4) continue
          const weight = (dx && dy ? 0.6 : 1) / (1 + distance) ** 2
          sumR += weight * data[n]
          sumG += weight * data[n + 1]
          sumB += weight * data[n + 2]
          total += weight
        }
      }
      smoothed[i] = sumR / total
      smoothed[i + 1] = sumG / total
      smoothed[i + 2] = sumB / total
      smoothed[i + 3] = 255
    }
  }
  return smoothed
}

const SIDES = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
]

/** 对已经采样的网格做风格化，输出 RGBA、结构边缘和同一坐标系的尺寸。 */
export function applyPixelStyleToImageData(
  grid,
  { pixelStyle, brightness = 0, contrast = 0, backgroundMask } = {}
) {
  validateImage(grid, PIXEL_STYLE_MAX_GRID_SIZE)
  const { id, grade, outline, toneLevels, smoothing } = getPixelStylePreset(pixelStyle)
  const { width, height } = grid
  const smoothed = smoothGrid(grid, smoothing.rangeSigma, backgroundMask)
  const data = new Uint8ClampedArray(smoothed.length)
  const edgeMap = new Float32Array(width * height)
  const brightnessShift = Number.isFinite(brightness) ? Math.max(-1, Math.min(1, brightness / 100)) : 0
  const contrastFactor = Number.isFinite(contrast) ? Math.max(0, Math.min(2, 1 + contrast / 100)) : 1

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x
      const i = index * 4
      if (!smoothed[i + 3]) continue
      const r = smoothed[i] / 255,
        g = smoothed[i + 1] / 255,
        b = smoothed[i + 2] / 255
      const light = luma(r, g, b)
      let edge = 0,
        brighterNeighbor = 0,
        neighbors = 0,
        silhouette = false
      for (const [dx, dy] of SIDES) {
        if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue
        const n = ((y + dy) * width + x + dx) * 4
        if (!smoothed[n + 3]) {
          silhouette = true
          continue
        }
        neighbors += 1
        const nr = smoothed[n] / 255,
          ng = smoothed[n + 1] / 255,
          nb = smoothed[n + 2] / 255
        edge = Math.max(edge, Math.hypot(nr - r, ng - g, nb - b) / Math.sqrt(3))
        brighterNeighbor = Math.max(brighterNeighbor, luma(nr, ng, nb) - light)
      }
      edgeMap[index] = silhouette ? 1 : edge
      const adjusted = clamp01(0.5 + (light - 0.5) * grade.contrast * contrastFactor + brightnessShift)
      const stepped = Math.round(adjusted * (toneLevels - 1)) / (toneLevels - 1)
      const boundary = silhouette && neighbors >= 2 ? 0.44 : 0
      const darkEdge = Math.max(boundary, brighterNeighbor - outline.threshold, 0)
      const tone = (0.32 * adjusted + 0.68 * stepped) * (1 - outline.strength * darkEdge)
      // 暖色偏移只调彩度分量；等比例缩小越色域的彩度，避免独立钳制 RGB 改变色相。
      const warm = grade.warmth * Math.min(1, 4 * tone * (1 - tone))
      const dr = (r - light) * grade.saturation + 0.55 * warm
      const dg = (g - light) * grade.saturation + 0.08 * warm
      const db = (b - light) * grade.saturation - 0.8 * warm
      const offset = luma(dr, dg, db)
      const scale = Math.min(
        1,
        channelScale(dr - offset, tone),
        channelScale(dg - offset, tone),
        channelScale(db - offset, tone)
      )
      data[i] = (tone + (dr - offset) * scale) * 255
      data[i + 1] = (tone + (dg - offset) * scale) * 255
      data[i + 2] = (tone + (db - offset) * scale) * 255
      data[i + 3] = 255
    }
  }
  return { data, width, height, edgeMap, pixelStyle: id }
}

function channelScale(delta, tone) {
  if (delta > 0) return (1 - tone) / delta
  if (delta < 0) return tone / -delta
  return 1
}

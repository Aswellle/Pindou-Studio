// 图像量化 Web Worker - 基于 pixelbead.art 完整算法
// 包含: 背景检测, K-means++ 调色板选择, 边缘感知区域采样,
//       Floyd-Steinberg/有序抖动, ICM 空间优化, Unsharp Mask 预处理
// Phase 2: 支持 Transferable ArrayBuffer 输入, outW/outH 非正方形, highQuality/removeBackground 外部控制

import {
  getPixelStylePreset,
  normalizePixelStyleSettings,
  PIXEL_ENGINE_VERSION,
} from '../services/imageStyles/pixelStylePresets.js'
import {
  createPixelStyleFingerprint,
  paletteRevisionOf,
} from '../services/imageStyles/pixelStyleFingerprint.js'
import {
  analyzeBorderBackground,
  normalizeBackgroundTolerance,
} from '../services/imageStyles/backgroundMask.js'
import { gridFeatureSteps, resolveSubjectBounds } from '../services/imageStyles/pixelGridFeatures.js'
import { pixelArtEngineSteps } from '../services/imageStyles/pixelArtPipeline.js'
import {
  samplePixelGridSteps,
  smoothGridFeatureSteps,
  styleColorTransformSteps,
} from '../services/imageStyles/pixelStyleProcessor.js'
import { COOPERATIVE_BUDGET_MS, JobCancelled, runCooperatively } from './cooperativeRunner.js'

const paletteCache = new Map()
const BLANK = 0xffff

// ==================== 工具函数 ====================

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function degToRad(d) {
  return (d * Math.PI) / 180
}

function radToDeg(r) {
  return (r * 180) / Math.PI // 修复: 弧度 × (180/π) = 角度
}

// ==================== 颜色空间转换 ====================

export function srgbToLinear(v) {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function linearToSrgb(v) {
  const c = Math.max(0, Math.min(1, v))
  return c <= 0.0031308 ? c * 12.92 * 255 : (1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255
}

function labF(t) {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116
}

export function rgbToLab(r, g, b) {
  const rl = srgbToLinear(r)
  const gl = srgbToLinear(g)
  const bl = srgbToLinear(b)

  const x = rl * 0.4124 + gl * 0.3576 + bl * 0.1805
  const y = rl * 0.2126 + gl * 0.7152 + bl * 0.0722
  const z = rl * 0.0193 + gl * 0.1192 + bl * 0.9505

  const xn = 0.95047,
    yn = 1.0,
    zn = 1.08883

  const fx = labF(x / xn)
  const fy = labF(y / yn)
  const fz = labF(z / zn)

  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}

// ==================== OKLab 颜色空间 (Björn Ottosson) ====================

// sRGB → Linear RGB → LMS（使用 OKLab 标准矩阵）
export function linearRgbToLms(r, g, b) {
  return [
    r * 0.4122214708 + g * 0.5363325363 + b * 0.0514459929,
    r * 0.2119034982 + g * 0.6806995451 + b * 0.1073969566,
    r * 0.0883024619 + g * 0.2817188376 + b * 0.6299787005,
  ]
}

// LMS → OKLab（立方根 + 线性变换）
export function lmsToOklab(l, m, s) {
  const l_ = Math.cbrt(l)
  const m_ = Math.cbrt(m)
  const s_ = Math.cbrt(s)
  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ]
}
// CIELAB → OKLab（用于 nearestColor 输入转换）
export function labToOklab(lab) {
  const [L, a, b] = lab
  // Lab → XYZ (D65)
  const fy = (L + 16) / 116
  const fx = a / 500 + fy
  const fz = fy - b / 200

  const labFInv = t => (t > 6 / 29 ? t * t * t : 3 * (6 / 29) * (6 / 29) * (t - 4 / 29))
  const xn = 0.95047,
    yn = 1.0,
    zn = 1.08883
  const x = xn * labFInv(fx)
  const y = yn * labFInv(fy)
  const z = zn * labFInv(fz)

  // XYZ → Linear RGB
  const rl = 3.2406 * x - 1.5372 * y - 0.4986 * z
  const gl = -0.9689 * x + 1.8758 * y + 0.0415 * z
  const bl = 0.0557 * x - 0.204 * y + 1.057 * z

  // Linear RGB → LMS → OKLab
  const [l, m, s] = linearRgbToLms(Math.max(0, rl), Math.max(0, gl), Math.max(0, bl))
  return lmsToOklab(l, m, s)
}

// sRGB → OKLab（完整管线）
export function rgbToOklab(r, g, b) {
  const rl = srgbToLinear(r)
  const gl = srgbToLinear(g)
  const bl = srgbToLinear(b)
  const [l, m, s] = linearRgbToLms(rl, gl, bl)
  // OKLab 要求 LMS 分量非负（超出色域的颜色可能出现负值，钳制到 0）
  return lmsToOklab(Math.max(0, l), Math.max(0, m), Math.max(0, s))
}

// OKLab → sRGB（反转换）
export function oklabToRgb(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  const rl = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const gl = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s

  return [clamp(linearToSrgb(rl), 0, 255), clamp(linearToSrgb(gl), 0, 255), clamp(linearToSrgb(bl), 0, 255)]
}

// OKLab 色差（欧氏距离）
export function deltaEOKLab(lab1, lab2) {
  const dL = lab1[0] - lab2[0]
  const da = lab1[1] - lab2[1]
  const db = lab1[2] - lab2[2]
  return Math.sqrt(dL * dL + da * da + db * db)
}

// OKLab 加权色差（参考改进文档建议权重）
// wL=1.30, wC=0.85, wH=1.00 — 明度权重更高，因为拼豆图纸中明度结构比色相更关键
// 色相项用感知弧长 2√(C1·C2)·sin(Δh/2)（CIEDE2000 同款弦长分解,与 dC 同量级）:
// 原始弧度(0–π)比 OKLab 彩度(典型 0.02–0.3)大 10–30 倍,会让 wC/wH 的相对权重失效
export function deltaEOKLabWeighted(lab1, lab2) {
  const [L1, a1, b1] = lab1
  const [L2, a2, b2] = lab2
  const C1 = Math.sqrt(a1 * a1 + b1 * b1)
  const C2 = Math.sqrt(a2 * a2 + b2 * b2)

  const dL = L1 - L2
  const dC = C1 - C2
  const dh = Math.atan2(b1, a1) - Math.atan2(b2, a2)
  const dH = 2 * Math.sqrt(C1 * C2) * Math.sin(dh / 2)

  const wL = 1.3,
    wC = 0.85,
    wH = 1.0
  return Math.sqrt(wL * dL * dL + wC * dC * dC + wH * dH * dH)
}

// ==================== CIEDE2000 ====================

// ==================== CIEDE2000 ====================

export function deltaE2000(lab1, lab2) {
  const [L1, a1, b1] = lab1
  const [L2, a2, b2] = lab2

  const avgLp = (L1 + L2) / 2.0
  const C1 = Math.sqrt(a1 * a1 + b1 * b1)
  const C2 = Math.sqrt(a2 * a2 + b2 * b2)
  const avgC = (C1 + C2) / 2.0

  const G = 0.5 * (1 - Math.sqrt(Math.pow(avgC, 7) / (Math.pow(avgC, 7) + Math.pow(25, 7))))
  const a1p = (1 + G) * a1
  const a2p = (1 + G) * a2
  const C1p = Math.sqrt(a1p * a1p + b1 * b1)
  const C2p = Math.sqrt(a2p * a2p + b2 * b2)

  const avgCp = (C1p + C2p) / 2.0

  let h1p = Math.atan2(b1, a1p)
  if (h1p < 0) h1p += 2 * Math.PI
  let h2p = Math.atan2(b2, a2p)
  if (h2p < 0) h2p += 2 * Math.PI

  let avgHp = 0
  // Sharma 原式:|Δh'| > π 时两组色相跨过 0° 边界,按 h1+h2 与 2π 的关系分支
  // (与 utils/colorDiff.js 的 UI 侧实现保持一致;Sharma 数据集 11/12/15/16/17/19 号对锁定此分支)
  if (Math.abs(h1p - h2p) <= Math.PI) {
    avgHp = (h1p + h2p) / 2.0
  } else if (h1p + h2p < 2 * Math.PI) {
    avgHp = (h1p + h2p + 2 * Math.PI) / 2.0
  } else {
    avgHp = (h1p + h2p - 2 * Math.PI) / 2.0
  }

  let deltahp = 0
  if (Math.abs(h1p - h2p) <= Math.PI) {
    deltahp = h2p - h1p
  } else if (h2p <= h1p) {
    deltahp = h2p - h1p + 2 * Math.PI
  } else {
    deltahp = h2p - h1p - 2 * Math.PI
  }

  const deltaLp = L2 - L1
  const deltaCp = C2p - C1p
  const deltaHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(deltahp / 2.0)

  const T =
    1 -
    0.17 * Math.cos(avgHp - degToRad(30)) +
    0.24 * Math.cos(2 * avgHp) +
    0.32 * Math.cos(3 * avgHp + degToRad(6)) -
    0.2 * Math.cos(4 * avgHp - degToRad(63))

  const deltaTheta = degToRad(30) * Math.exp(-Math.pow((radToDeg(avgHp) - 275) / 25, 2))
  const Rc = 2 * Math.sqrt(Math.pow(avgCp, 7) / (Math.pow(avgCp, 7) + Math.pow(25, 7)))
  const Sl = 1 + (0.015 * Math.pow(avgLp - 50, 2)) / Math.sqrt(20 + Math.pow(avgLp - 50, 2))
  const Sc = 1 + 0.045 * avgCp
  const Sh = 1 + 0.015 * avgCp * T
  const Rt = -Math.sin(2 * deltaTheta) * Rc

  const kL = 1,
    kC = 1,
    kH = 1

  return Math.sqrt(
    Math.pow(deltaLp / (kL * Sl), 2) +
      Math.pow(deltaCp / (kC * Sc), 2) +
      Math.pow(deltaHp / (kH * Sh), 2) +
      Rt * (deltaCp / (kC * Sc)) * (deltaHp / (kH * Sh))
  )
}

// 快速色差（CIEDE76）
export function deltaEFast(lab1, lab2) {
  const dL = lab1[0] - lab2[0]
  const da = lab1[1] - lab2[1]
  const db = lab1[2] - lab2[2]
  return Math.sqrt(dL * dL + da * da + db * db)
}

// ==================== 背景检测 ====================

function quantKey(r, g, b) {
  return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function detectBackground(data, width, height, userThreshold, removeSolidBorder = false) {
  const edgeCount = width * 2 + height * 2
  const stride = Math.max(1, Math.floor(edgeCount / 5000))
  const colors = []

  for (let x = 0; x < width; x += stride) {
    const top = x * 4
    colors.push([data[top], data[top + 1], data[top + 2]])
    const bottom = ((height - 1) * width + x) * 4
    colors.push([data[bottom], data[bottom + 1], data[bottom + 2]])
  }
  for (let y = 0; y < height; y += stride) {
    const left = y * width * 4
    colors.push([data[left], data[left + 1], data[left + 2]])
    const right = (y * width + (width - 1)) * 4
    colors.push([data[right], data[right + 1], data[right + 2]])
  }

  if (!colors.length) return null

  const buckets = new Map()
  for (const [r, g, b] of colors) {
    const key = quantKey(r, g, b)
    buckets.set(key, (buckets.get(key) || 0) + 1)
  }

  let bestKey = null,
    bestCount = -1
  for (const [k, c] of buckets.entries()) {
    if (c > bestCount) {
      bestCount = c
      bestKey = k
    }
  }
  if (bestKey === null) return null

  let sumR = 0,
    sumG = 0,
    sumB = 0,
    n = 0
  for (const [r, g, b] of colors) {
    if (quantKey(r, g, b) === bestKey) {
      sumR += r
      sumG += g
      sumB += b
      n += 1
    }
  }

  const baseRgb = [Math.round(sumR / n), Math.round(sumG / n), Math.round(sumB / n)]
  const baseLab = rgbToLab(baseRgb[0], baseRgb[1], baseRgb[2])

  const sampleDists = colors.map(([r, g, b]) => deltaE2000(baseLab, rgbToLab(r, g, b)))
  const med = median(sampleDists)
  const deviations = sampleDists.map(d => Math.abs(d - med))
  const mad = median(deviations) || 1
  const autoThresh = Math.max(8, Math.min(16, med + 2 * mad))
  const threshold = userThreshold ? Math.max(6, Math.min(24, userThreshold)) : autoThresh
  // Q 版只切掉高置信度的纯色边框；复杂背景保留给用户手动清理。
  if (
    removeSolidBorder &&
    sampleDists.filter(distance => distance <= threshold).length < colors.length * 0.75
  ) {
    return null
  }

  const total = width * height
  const mask = new Uint8Array(total)
  const queue = []

  const pushIf = idx => {
    if (idx < 0 || idx >= total || mask[idx]) return
    const o = idx * 4
    const dist = deltaE2000(baseLab, rgbToLab(data[o], data[o + 1], data[o + 2]))
    if (dist <= threshold) {
      mask[idx] = 1
      queue.push(idx)
    }
  }

  for (let x = 0; x < width; x += 1) {
    pushIf(x)
    pushIf((height - 1) * width + x)
  }
  for (let y = 0; y < height; y += 1) {
    pushIf(y * width)
    pushIf(y * width + (width - 1))
  }

  while (queue.length) {
    const idx = queue.pop()
    const x = idx % width
    const y = Math.floor(idx / width)
    if (x > 0) pushIf(idx - 1)
    if (x + 1 < width) pushIf(idx + 1)
    if (y > 0) pushIf(idx - width)
    if (y + 1 < height) pushIf(idx + width)
  }

  const erode = src => {
    const dst = new Uint8Array(total)
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const idx = y * width + x
        if (!src[idx]) continue
        if (src[idx - width] && src[idx + width] && src[idx - 1] && src[idx + 1]) {
          dst[idx] = 1
        }
      }
    }
    return dst
  }

  // Q 版传入的是已采样网格，再侵蚀一格会在主体四周留下一圈背景；照片规则不变。
  const background = removeSolidBorder ? mask : erode(mask)
  let covCount = 0
  for (let i = 0; i < total; i += 1) covCount += background[i]
  const coverage = covCount / total

  if (coverage < 0.005 || coverage > (removeSolidBorder ? 0.94 : 0.35)) return null
  // 返回背景参照色 lab：主体显著性（能量函数 E_saliency）需要"与背景的色距"
  return { mask: background, lab: baseLab, coverage }
}

// ==================== 能量函数权重（边缘 / 显著性） ====================
// 文档 §九~十五：E_total = E_color + λ1·E_neighbor + λ2·E_edge + λ3·E_saliency + λ4·E_isolation
// 本节产出逐格 [0,1] 权重图，供三处消费：
//   1) 加权 K-means++（调色板分配向边缘/主体倾斜）
//   2) ICM 保真代价加权（边缘/主体格子色错代价更高，空间平滑让位）
//   3) 误差扩散门控（抖动不污染显著区域）

// 边缘强度 [0,1]：以 95 分位为白点归一化，避免个别离群格压扁整体分布
export function computeEdgeStrength(edgeMap) {
  const n = edgeMap.length
  const strength = new Float32Array(n)
  const vals = []
  for (let i = 0; i < n; i += 1) {
    if (edgeMap[i] > 0) vals.push(edgeMap[i])
  }
  if (!vals.length) return strength
  vals.sort((a, b) => a - b)
  const pivot = vals[Math.floor((vals.length - 1) * 0.95)] || 1
  for (let i = 0; i < n; i += 1) {
    strength[i] = clamp(edgeMap[i] / pivot, 0, 1)
  }
  return strength
}

// 主体显著性 [0,1]：与背景参照色的色距（无背景时退化为全图均色）
// + 局部对比（边缘强度）+ 轻微中心先验（拼豆主体通常居中）
export function computeSaliencyMap(areaColors, edgeStrength, outW, outH, bgLab) {
  const total = outW * outH
  let sumL = 0,
    sumA = 0,
    sumB = 0,
    count = 0
  for (let i = 0; i < total; i += 1) {
    const c = areaColors[i]
    if (!c) continue
    sumL += c.lab[0]
    sumA += c.lab[1]
    sumB += c.lab[2]
    count += 1
  }
  const meanLab = count > 0 ? [sumL / count, sumA / count, sumB / count] : null
  const refLab = bgLab || meanLab

  const raw = new Float32Array(total)
  let maxRaw = 0
  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      const idx = y * outW + x
      const c = areaColors[idx]
      if (!c) continue
      const bgDist = refLab ? Math.min(1, deltaE2000(c.lab, refLab) / 40) : 0.5
      const centerPrior = clamp(
        1 - 0.7 * (Math.abs(x / Math.max(1, outW - 1) - 0.5) + Math.abs(y / Math.max(1, outH - 1) - 0.5)),
        0,
        1
      )
      const v = (0.55 * bgDist + 0.45 * edgeStrength[idx]) * centerPrior
      raw[idx] = v
      if (v > maxRaw) maxRaw = v
    }
  }
  const sal = new Float32Array(total)
  if (maxRaw > 0) {
    for (let i = 0; i < total; i += 1) sal[i] = raw[i] / maxRaw
  }
  return sal
}

// 逐格保护权重 [0,1]：边缘与显著性的合成，供 ICM/抖动门控使用
function computeProtectionMap(edgeStrength, saliency) {
  const total = edgeStrength.length
  const protection = new Float32Array(total)
  for (let i = 0; i < total; i += 1) {
    protection[i] = clamp(0.5 * edgeStrength[i] + 0.5 * saliency[i], 0, 1)
  }
  return protection
}

// ==================== 图片类型识别（自动适配，文档 §二十五~二十六） ====================

// 分类特征：颜色丰富度 / 平坦度（主色桶占比）/ 饱和度 / 肤色占比 / 边缘密度
export function extractImageFeatures(data, width, height, bgCoverage, edgeDensity) {
  const total = width * height
  const stride = Math.max(1, Math.floor(total / 20000))
  const buckets = new Map()
  let sampled = 0,
    satSum = 0,
    skinCount = 0

  for (let i = 0; i < total; i += stride) {
    const o = i * 4
    if (data[o + 3] < 5) continue
    const r = data[o],
      g = data[o + 1],
      b = data[o + 2]
    sampled += 1
    buckets.set(quantKey(r, g, b), (buckets.get(quantKey(r, g, b)) || 0) + 1)
    const mx = Math.max(r, g, b),
      mn = Math.min(r, g, b)
    satSum += mx === 0 ? 0 : (mx - mn) / mx
    // YCbCr 肤色判据（Cb/Cr 椭圆域的经典近似）
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    if (
      r > 95 &&
      g > 40 &&
      b > 20 &&
      mx > mn &&
      Math.abs(r - g) > 15 &&
      cb > 77 &&
      cb < 127 &&
      cr > 133 &&
      cr < 173
    ) {
      skinCount += 1
    }
  }
  if (sampled === 0) sampled = 1

  const counts = [...buckets.values()].sort((a, b) => b - a)
  let flatTop = 0
  for (let i = 0; i < Math.min(8, counts.length); i += 1) flatTop += counts[i]

  return {
    uniqueColors: buckets.size,
    uniqueRatio: buckets.size / sampled,
    flatness: flatTop / sampled,
    meanSaturation: satSum / sampled,
    skinRatio: skinCount / sampled,
    bgCoverage: bgCoverage || 0,
    edgeDensity: edgeDensity || 0,
  }
}

// 判定顺序：logo（极少纯色）→ illustration（平面色块+高饱和）→ portrait（肤色主体）→ landscape（兜底）
export function classifyImageType(f) {
  if (f.uniqueColors <= 24 || (f.uniqueRatio <= 0.05 && f.flatness >= 0.85 && f.edgeDensity >= 0.05)) {
    return 'logo'
  }
  if (f.flatness >= 0.6 && f.uniqueRatio <= 0.25) return 'illustration'
  if (f.skinRatio >= 0.08) return 'portrait'
  return 'landscape'
}

// 各类型自适应参数（文档 §二十五）
// colorBudget: 颜色数乘数 — 照片类刻意温和甚至收紧:相近色过多会让最近邻匹配
// 在同色系颜色间逐格翻转,加剧椒盐噪点;logo 收紧保留纯色块
// edgeBoost/salBoost: 加权 K-means 中边缘/显著性对采样权重的影响系数
// dithering: 'auto' 细节过渡模式的类型默认值
const IMAGE_TYPE_PARAMS = {
  portrait: { colorBudget: 1.0, dithering: 'none', edgeBoost: 1.6, salBoost: 1.2 },
  illustration: { colorBudget: 0.9, dithering: 'none', edgeBoost: 1.8, salBoost: 0.8 },
  logo: { colorBudget: 0.6, dithering: 'none', edgeBoost: 2.0, salBoost: 0.5 },
  landscape: { colorBudget: 1.1, dithering: 'floyd-steinberg', edgeBoost: 1.0, salBoost: 0.6 },
}

const QUALITY_PARAMS = {
  standard: { sampleTarget: 8000, kmeansIterations: 8, refinementIterations: 2, cleanup: false },
  fine: { sampleTarget: 22000, kmeansIterations: 16, refinementIterations: 4, cleanup: true },
  master: { sampleTarget: 32000, kmeansIterations: 24, refinementIterations: 6, cleanup: true },
}

function resolveQualityMode(qualityMode, highQuality) {
  if (qualityMode === 'standard' || qualityMode === 'fine' || qualityMode === 'master') return qualityMode
  if (qualityMode === 'fast' || highQuality === false) return 'standard'
  return 'fine'
}

// 网格尺寸 → 基准颜色数（文档 §二十七：32→8-16、64→16-32、100→24-48、150→32-64）
export function suggestColorsForGrid(outW, outH) {
  const long = Math.max(outW, outH)
  if (long <= 40) return 12
  if (long <= 70) return 24
  if (long <= 110) return 36
  if (long <= 150) return 48
  return 64
}

// ==================== 调色板处理 ====================

function getPaletteLabs(palette) {
  const key = palette.map(p => p.id).join('|')
  if (paletteCache.has(key)) return paletteCache.get(key)
  const labs = palette.map(p => rgbToLab(p.rgb.r, p.rgb.g, p.rgb.b))
  const oklabs = palette.map(p => rgbToOklab(p.rgb.r, p.rgb.g, p.rgb.b))
  paletteCache.set(key, { key, labs, oklabs })
  return { key, labs, oklabs }
}

// K-means++ 调色板选择
// colorSpace: 'lab' (默认, CIEDE2000) 或 'oklab' (OKLab 感知均匀)
// 聚类距离与最终匹配保持一致：OKLab 使用无权 ΔE_OK；Lab 聚类使用快速 Lab 欧氏距离。
// Lab 模式仍在最终最近色匹配阶段使用 CIEDE2000，避免对每个采样点重复计算昂贵色差。
// sampleWeights: 与 hiRes 像素一一对应的采样权重(边缘/显著性加权 K-means++,可 null = 等权)
function createSeededRandom(seed) {
  let state = Number(seed) >>> 0 || 0x9e3779b9
  return () => {
    state = (Math.imul(state ^ (state >>> 16), 0x45d9f3b) + 0x1b873593) >>> 0
    return (state >>> 0) / 0x100000000
  }
}

function hashImageSeed(imageData, maxColors, colorSpace) {
  const data = imageData.data
  let hash = 2166136261
  const step = Math.max(1, Math.floor(data.length / 4096))
  for (let i = 0; i < data.length; i += step) {
    hash ^= data[i]
    hash = Math.imul(hash, 16777619)
  }
  hash ^= imageData.width
  hash = Math.imul(hash, 16777619)
  hash ^= imageData.height
  hash = Math.imul(hash, 16777619)
  hash ^= maxColors
  hash = Math.imul(hash, 16777619)
  for (let i = 0; i < colorSpace.length; i += 1) {
    hash ^= colorSpace.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

// K-means++ 调色板选择
function kmeansSelectPalette(
  imageData,
  maxColors,
  palette,
  paletteLabs,
  bgMask,
  quality,
  colorSpace,
  sampleWeights,
  randomSeed
) {
  const useOklab = colorSpace === 'oklab'
  const labs = useOklab ? paletteLabs.oklabs : paletteLabs.labs
  const distFn = useOklab ? deltaEOKLab : deltaEFast
  const mapDistFn = useOklab ? deltaEOKLab : deltaE2000
  const toColorSpace = useOklab ? rgbToOklab : rgbToLab
  const random = createSeededRandom(randomSeed ?? hashImageSeed(imageData, maxColors, colorSpace))
  const { data, width, height } = imageData
  const total = width * height
  const targetSamples = quality.sampleTarget
  const stride = Math.max(1, Math.floor(total / targetSamples))
  const samples = []
  const weights = []
  for (let i = 0; i < total; i += stride) {
    if (bgMask?.[i]) continue
    const o = i * 4
    samples.push(toColorSpace(data[o], data[o + 1], data[o + 2]))
    weights.push(sampleWeights ? sampleWeights[i] : 1)
  }
  if (!samples.length || maxColors >= palette.length) {
    return { palette, labs: { labs: paletteLabs.labs, oklabs: paletteLabs.oklabs } }
  }
  const k = Math.min(maxColors, samples.length)
  const centers = [samples[Math.floor(random() * samples.length)]]
  while (centers.length < k) {
    let totalDistance = 0
    const dists = new Float64Array(samples.length)
    for (let i = 0; i < samples.length; i += 1) {
      let best = Infinity
      for (const center of centers) {
        const d = distFn(samples[i], center)
        if (d < best) best = d
      }
      const weighted = best * best * weights[i]
      dists[i] = weighted
      totalDistance += weighted
    }
    let picked = samples.length - 1
    if (totalDistance > 0) {
      const target = random() * totalDistance
      let accumulated = 0
      for (let i = 0; i < dists.length; i += 1) {
        accumulated += dists[i]
        if (accumulated >= target) {
          picked = i
          break
        }
      }
    }
    centers.push(samples[picked])
  }

  const assign = new Array(samples.length).fill(0)
  const iterMax = quality.kmeansIterations
  for (let iter = 0; iter < iterMax; iter += 1) {
    for (let i = 0; i < samples.length; i += 1) {
      let best = 0,
        bestDist = Infinity
      for (let c = 0; c < centers.length; c += 1) {
        const d = distFn(samples[i], centers[c])
        if (d < bestDist) {
          bestDist = d
          best = c
        }
      }
      assign[i] = best
    }
    const sums = centers.map(() => [0, 0, 0, 0])
    for (let i = 0; i < samples.length; i += 1) {
      const c = assign[i],
        s = samples[i],
        w = weights[i]
      sums[c][0] += s[0] * w
      sums[c][1] += s[1] * w
      sums[c][2] += s[2] * w
      sums[c][3] += w
    }
    for (let c = 0; c < centers.length; c += 1) {
      if (sums[c][3] > 0)
        centers[c] = [sums[c][0] / sums[c][3], sums[c][1] / sums[c][3], sums[c][2] / sums[c][3]]
    }
  }

  const nearestCounts = new Array(palette.length).fill(0)
  for (const sample of samples) {
    let nearest = 0,
      nearestDistance = Infinity
    for (let p = 0; p < palette.length; p += 1) {
      const distance = distFn(sample, labs[p])
      if (distance < nearestDistance) {
        nearestDistance = distance
        nearest = p
      }
    }
    nearestCounts[nearest] += 1
  }
  const lockCandidates = []
  for (let p = 0; p < palette.length; p += 1) {
    const { r, g, b } = palette[p].rgb
    const ratio = nearestCounts[p] / samples.length
    const isNeutralAnchor = (Math.max(r, g, b) <= 24 || Math.min(r, g, b) >= 232) && ratio >= 0.001
    const isDominantAccent = Math.max(r, g, b) - Math.min(r, g, b) >= 150 && ratio >= 0.005
    if (isNeutralAnchor || isDominantAccent) lockCandidates.push({ index: p, count: nearestCounts[p] })
  }
  lockCandidates.sort((a, b) => b.count - a.count)
  const lockedIndices = lockCandidates.slice(0, maxColors).map(({ index }) => index)

  const mapped = centers
    .map(center => {
      let best = 0,
        bestDist = Infinity
      for (let p = 0; p < palette.length; p += 1) {
        const d = mapDistFn(center, labs[p])
        if (d < bestDist) {
          bestDist = d
          best = p
        }
      }
      return { index: best, dist: bestDist }
    })
    .sort((a, b) => a.dist - b.dist)
  const picked = [...lockedIndices],
    used = new Set(lockedIndices)
  for (const mappedColor of mapped) {
    if (!used.has(mappedColor.index)) {
      picked.push(mappedColor.index)
      used.add(mappedColor.index)
    }
    if (picked.length === maxColors) break
  }
  for (let i = 0; picked.length < maxColors && i < palette.length; i += 1) {
    if (!used.has(i)) {
      picked.push(i)
      used.add(i)
    }
  }
  return {
    palette: picked.map(i => palette[i]),
    labs: {
      labs: picked.map(i => paletteLabs.labs[i]),
      oklabs: picked.map(i => paletteLabs.oklabs[i]),
    },
  }
}

function nearestColor(workColor, palette, paletteLabs, colorSpace) {
  const useOklab = colorSpace === 'oklab'
  const labs = useOklab ? paletteLabs.oklabs : paletteLabs.labs
  const distFn = useOklab ? deltaEOKLab : deltaE2000
  const inputLab = workColor
  let best = 0,
    bestDist = Infinity
  for (let i = 0; i < palette.length; i += 1) {
    const d = distFn(inputLab, labs[i])
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  }
  return best
}

// ==================== 亮度/对比度调整 ====================

function applyBrightnessContrastLinear(r, g, b, brightness, contrast) {
  const toLinear = v => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  const toSRGB = v => {
    const c = Math.max(0, Math.min(1, v))
    return c <= 0.0031308 ? c * 12.92 * 255 : (1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255
  }

  const rl = toLinear(r),
    gl = toLinear(g),
    bl = toLinear(b)
  const bShift = brightness / 100
  const cFactor = (259 * (contrast + 255)) / (255 * (259 - contrast))
  const adj = x => cFactor * (x - 0.5) + 0.5 + bShift

  return [clamp(toSRGB(adj(rl)), 0, 255), clamp(toSRGB(adj(gl)), 0, 255), clamp(toSRGB(adj(bl)), 0, 255)]
}

// ==================== 边缘感知区域采样 ====================

export function computeEdgeAwareAreaColors(hiResData, hiResW, hiResH, outW, outH, brightness, contrast) {
  const cellW = hiResW / outW
  const cellH = hiResH / outH
  const result = new Array(outW * outH)
  const edgeMap = new Float32Array(outW * outH)
  const EDGE_VARIANCE_THRESHOLD = 0.008

  for (let oy = 0; oy < outH; oy += 1) {
    for (let ox = 0; ox < outW; ox += 1) {
      const x0 = ox * cellW,
        y0 = oy * cellH
      const x1 = (ox + 1) * cellW,
        y1 = (oy + 1) * cellH
      const ix0 = Math.floor(x0),
        iy0 = Math.floor(y0)
      const ix1 = Math.min(Math.ceil(x1), hiResW)
      const iy1 = Math.min(Math.ceil(y1), hiResH)

      const pixels = []
      let totalWeight = 0,
        transparentWeight = 0

      for (let py = iy0; py < iy1; py += 1) {
        const coverY = Math.min(py + 1, y1) - Math.max(py, y0)
        for (let px = ix0; px < ix1; px += 1) {
          const coverX = Math.min(px + 1, x1) - Math.max(px, x0)
          const weight = coverX * coverY
          const srcIdx = (py * hiResW + px) * 4
          const a = hiResData[srcIdx + 3]
          if (a < 5) {
            transparentWeight += weight
            continue
          }

          let r = hiResData[srcIdx],
            g = hiResData[srcIdx + 1],
            b = hiResData[srcIdx + 2]
          if (brightness !== 0 || contrast !== 0) {
            ;[r, g, b] = applyBrightnessContrastLinear(r, g, b, brightness, contrast)
          }
          const lr = srgbToLinear(r),
            lg = srgbToLinear(g),
            lb = srgbToLinear(b)
          pixels.push({ lr, lg, lb, weight })
          totalWeight += weight
        }
      }

      const outIdx = oy * outW + ox
      if (totalWeight < 0.001 || transparentWeight > totalWeight) {
        result[outIdx] = null
        edgeMap[outIdx] = 0
        continue
      }

      let sumLR = 0,
        sumLG = 0,
        sumLB = 0
      for (const p of pixels) {
        sumLR += p.lr * p.weight
        sumLG += p.lg * p.weight
        sumLB += p.lb * p.weight
      }
      const avgLR = sumLR / totalWeight,
        avgLG = sumLG / totalWeight,
        avgLB = sumLB / totalWeight

      let variance = 0
      for (const p of pixels) {
        const dr = p.lr - avgLR,
          dg = p.lg - avgLG,
          db = p.lb - avgLB
        variance += (dr * dr + dg * dg + db * db) * p.weight
      }
      variance /= totalWeight
      edgeMap[outIdx] = variance

      if (variance > EDGE_VARIANCE_THRESHOLD && pixels.length >= 4) {
        const labAvg = rgbToLab(linearToSrgb(avgLR), linearToSrgb(avgLG), linearToSrgb(avgLB))
        const labPixels = pixels.map(p => ({
          lab: rgbToLab(linearToSrgb(p.lr), linearToSrgb(p.lg), linearToSrgb(p.lb)),
          lr: p.lr,
          lg: p.lg,
          lb: p.lb,
          weight: p.weight,
        }))

        let farthestDist = 0,
          farthestIdx = 0
        for (let i = 0; i < labPixels.length; i++) {
          const d = deltaEFast(labPixels[i].lab, labAvg)
          if (d > farthestDist) {
            farthestDist = d
            farthestIdx = i
          }
        }

        let c1 = labAvg,
          c2 = labPixels[farthestIdx].lab
        let w1 = 0,
          w2 = 0
        let sumLR1 = 0,
          sumLG1 = 0,
          sumLB1 = 0
        let sumLR2 = 0,
          sumLG2 = 0,
          sumLB2 = 0
        let sumL1 = 0,
          sumA1 = 0,
          sumB1 = 0
        let sumL2 = 0,
          sumA2 = 0,
          sumB2 = 0

        for (let iter = 0; iter < 3; iter++) {
          w1 = 0
          w2 = 0
          sumLR1 = 0
          sumLG1 = 0
          sumLB1 = 0
          sumLR2 = 0
          sumLG2 = 0
          sumLB2 = 0
          sumL1 = 0
          sumA1 = 0
          sumB1 = 0
          sumL2 = 0
          sumA2 = 0
          sumB2 = 0

          for (const p of labPixels) {
            const d1 = deltaEFast(p.lab, c1)
            const d2 = deltaEFast(p.lab, c2)
            if (d1 <= d2) {
              w1 += p.weight
              sumLR1 += p.lr * p.weight
              sumLG1 += p.lg * p.weight
              sumLB1 += p.lb * p.weight
              sumL1 += p.lab[0] * p.weight
              sumA1 += p.lab[1] * p.weight
              sumB1 += p.lab[2] * p.weight
            } else {
              w2 += p.weight
              sumLR2 += p.lr * p.weight
              sumLG2 += p.lg * p.weight
              sumLB2 += p.lb * p.weight
              sumL2 += p.lab[0] * p.weight
              sumA2 += p.lab[1] * p.weight
              sumB2 += p.lab[2] * p.weight
            }
          }
          if (w1 > 0) c1 = [sumL1 / w1, sumA1 / w1, sumB1 / w1]
          if (w2 > 0) c2 = [sumL2 / w2, sumA2 / w2, sumB2 / w2]
        }

        if (w1 >= w2 && w1 > 0) {
          const r = linearToSrgb(sumLR1 / w1),
            g = linearToSrgb(sumLG1 / w1),
            b = linearToSrgb(sumLB1 / w1)
          result[outIdx] = { lab: rgbToLab(r, g, b), rgb: [r, g, b] }
        } else if (w2 > 0) {
          const r = linearToSrgb(sumLR2 / w2),
            g = linearToSrgb(sumLG2 / w2),
            b = linearToSrgb(sumLB2 / w2)
          result[outIdx] = { lab: rgbToLab(r, g, b), rgb: [r, g, b] }
        } else {
          const r = linearToSrgb(avgLR),
            g = linearToSrgb(avgLG),
            b = linearToSrgb(avgLB)
          result[outIdx] = { lab: rgbToLab(r, g, b), rgb: [r, g, b] }
        }
      } else {
        const r = linearToSrgb(avgLR),
          g = linearToSrgb(avgLG),
          b = linearToSrgb(avgLB)
        result[outIdx] = { lab: rgbToLab(r, g, b), rgb: [r, g, b] }
      }
    }
  }
  return { colors: result, edgeMap }
}

// ==================== 区域方差计算 ====================

function computeAreaVariance(hiResData, hiResW, hiResH, outW, outH) {
  const cellW = hiResW / outW,
    cellH = hiResH / outH
  const result = new Float32Array(outW * outH)

  for (let oy = 0; oy < outH; oy += 1) {
    for (let ox = 0; ox < outW; ox += 1) {
      const x0 = Math.floor(ox * cellW),
        y0 = Math.floor(oy * cellH)
      const x1 = Math.min(Math.ceil((ox + 1) * cellW), hiResW)
      const y1 = Math.min(Math.ceil((oy + 1) * cellH), hiResH)

      let sumLum = 0,
        sumLum2 = 0,
        count = 0
      for (let py = y0; py < y1; py += 1) {
        for (let px = x0; px < x1; px += 1) {
          const srcIdx = (py * hiResW + px) * 4
          if (hiResData[srcIdx + 3] < 5) continue
          const lum =
            0.2126 * hiResData[srcIdx] + 0.7152 * hiResData[srcIdx + 1] + 0.0722 * hiResData[srcIdx + 2]
          sumLum += lum
          sumLum2 += lum * lum
          count += 1
        }
      }
      if (count > 0) {
        const mean = sumLum / count
        result[oy * outW + ox] = sumLum2 / count - mean * mean
      }
    }
  }
  return result
}

// ==================== Unsharp Mask 锐化 ====================

function applyUnsharpMask(data, width, height, amount, radius) {
  const total = width * height
  const blurred = new Float32Array(total * 3)
  const kernelSize = radius <= 1 ? 3 : 5
  const half = Math.floor(kernelSize / 2)
  const kernel =
    kernelSize === 3
      ? [1, 2, 1, 2, 4, 2, 1, 2, 1]
      : [1, 4, 6, 4, 1, 4, 16, 24, 16, 4, 6, 24, 36, 24, 6, 4, 16, 24, 16, 4, 1, 4, 6, 4, 1]

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sumR = 0,
        sumG = 0,
        sumB = 0,
        wSum = 0
      for (let ky = -half; ky <= half; ky++) {
        const yy = clamp(y + ky, 0, height - 1)
        for (let kx = -half; kx <= half; kx++) {
          const xx = clamp(x + kx, 0, width - 1)
          const ki = (ky + half) * kernelSize + (kx + half)
          const w = kernel[ki]
          const srcIdx = (yy * width + xx) * 4
          if (data[srcIdx + 3] < 5) continue
          sumR += srgbToLinear(data[srcIdx]) * w
          sumG += srgbToLinear(data[srcIdx + 1]) * w
          sumB += srgbToLinear(data[srcIdx + 2]) * w
          wSum += w
        }
      }
      const idx = y * width + x
      if (wSum > 0) {
        blurred[idx * 3] = sumR / wSum
        blurred[idx * 3 + 1] = sumG / wSum
        blurred[idx * 3 + 2] = sumB / wSum
      }
    }
  }

  const result = new Uint8ClampedArray(data.length)
  for (let i = 0; i < total; i++) {
    const srcIdx = i * 4
    const a = data[srcIdx + 3]
    result[srcIdx + 3] = a
    if (a < 5) {
      result[srcIdx] = data[srcIdx]
      result[srcIdx + 1] = data[srcIdx + 1]
      result[srcIdx + 2] = data[srcIdx + 2]
      continue
    }
    const origR = srgbToLinear(data[srcIdx]),
      origG = srgbToLinear(data[srcIdx + 1]),
      origB = srgbToLinear(data[srcIdx + 2])
    const sharpR = origR + amount * (origR - blurred[i * 3])
    const sharpG = origG + amount * (origG - blurred[i * 3 + 1])
    const sharpB = origB + amount * (origB - blurred[i * 3 + 2])
    result[srcIdx] = clamp(linearToSrgb(sharpR), 0, 255)
    result[srcIdx + 1] = clamp(linearToSrgb(sharpG), 0, 255)
    result[srcIdx + 2] = clamp(linearToSrgb(sharpB), 0, 255)
  }
  return result
}

// ==================== ICM 空间优化 ====================

function spatialRefinement(
  outIdx,
  areaColors,
  activePalette,
  activeLabs,
  outW,
  outH,
  iterations,
  spatialWeight,
  colorSpace,
  protection,
  synchronous = false
) {
  const useOklab = colorSpace === 'oklab'
  const paletteLabs = useOklab ? activeLabs.oklabs : activeLabs.labs
  const distFn = useOklab ? deltaEOKLab : deltaE2000
  const smoothDistFn = useOklab ? deltaEOKLab : deltaEFast
  const total = outW * outH
  const current = new Uint16Array(outIdx)

  for (let iter = 0; iter < iterations; iter++) {
    // Q 版每轮只读取上一轮邻居，避免色块沿扫描顺序传播；照片保持原有顺序。
    const previous = synchronous ? current.slice() : current
    let changed = 0
    for (let y = 0; y < outH; y += 1) {
      for (let x = 0; x < outW; x += 1) {
        const idx = y * outW + x
        if (!areaColors[idx] || current[idx] === BLANK) continue

        const targetLab = areaColors[idx].lab
        const targetWorkLab = useOklab ? areaColors[idx].oklab : targetLab
        // 能量函数(文档 §十四 边缘保护,温和档):边缘/主体格子的色错代价略高,
        // 平滑权重不变 —— 强保真/强平滑豁免组合实测会压平面部细节(眉毛/唇线),禁用
        const prot = protection ? protection[idx] : 0
        const fidelityScale = 1 + 0.4 * prot
        let bestCost = Infinity,
          bestColor = current[idx]

        const neighbors = []
        if (x > 0 && previous[idx - 1] !== BLANK) neighbors.push(previous[idx - 1])
        if (x + 1 < outW && previous[idx + 1] !== BLANK) neighbors.push(previous[idx + 1])
        if (y > 0 && previous[idx - outW] !== BLANK) neighbors.push(previous[idx - outW])
        if (y + 1 < outH && previous[idx + outW] !== BLANK) neighbors.push(previous[idx + outW])

        const candidates = new Set()
        candidates.add(current[idx])
        for (const n of neighbors) candidates.add(n)
        candidates.add(nearestColor(targetWorkLab, activePalette, activeLabs, colorSpace))

        for (const ci of candidates) {
          const fidelityCost = distFn(targetWorkLab, paletteLabs[ci]) * fidelityScale
          let smoothCost = 0
          for (const n of neighbors) {
            if (n !== ci) smoothCost += smoothDistFn(paletteLabs[ci], paletteLabs[n])
          }
          smoothCost = neighbors.length > 0 ? smoothCost / neighbors.length : 0
          const totalCost = fidelityCost + spatialWeight * smoothCost
          if (totalCost < bestCost) {
            bestCost = totalCost
            bestColor = ci
          }
        }

        if (bestColor !== current[idx]) {
          current[idx] = bestColor
          changed += 1
        }
      }
    }
    if (changed === 0) break
  }

  const counts = new Array(activePalette.length).fill(0)
  for (let i = 0; i < total; i += 1) {
    outIdx[i] = current[i]
    if (current[i] !== BLANK) counts[current[i]] += 1
  }
  return counts
}

// ==================== 孤立豆清理 ====================

/**
 * 检测并清理孤立豆（量化噪点）。
 * 孤立豆定义：一个格子的4邻域（上下左右）颜色都与其不同。
 * 清理策略：计算将孤立豆替换为邻域主导颜色时的 OKLab 色距，
 * 只有当色距小于阈值时才替换，避免破坏眼睛、瞳孔等重要细节。
 * 禁止简单 majority filter — 必须同时考虑颜色距离和邻域一致性。
 */
export function cleanupIsolatedBeads(
  outIdx,
  areaColors,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: 调用方按位置传参,保留参数位置
  activePalette,
  activeLabs,
  outW,
  outH,
  colorSpace,
  threshold
) {
  const useOklab = colorSpace === 'oklab'
  const distFn = useOklab ? deltaEOKLab : deltaE2000
  const cleaned = new Uint16Array(outIdx) // 副本，避免原地修改影响邻居判断
  let cleanedCount = 0

  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      const idx = y * outW + x
      if (outIdx[idx] === BLANK || !areaColors[idx]) continue

      // 收集4邻域颜色（上、下、左、右）
      const neighbors = []
      if (y > 0 && outIdx[idx - outW] !== BLANK) neighbors.push(outIdx[idx - outW])
      if (y + 1 < outH && outIdx[idx + outW] !== BLANK) neighbors.push(outIdx[idx + outW])
      if (x > 0 && outIdx[idx - 1] !== BLANK) neighbors.push(outIdx[idx - 1])
      if (x + 1 < outW && outIdx[idx + 1] !== BLANK) neighbors.push(outIdx[idx + 1])

      // 少于2个邻居不算孤立
      if (neighbors.length < 2) continue

      // 检查是否所有邻居颜色都与当前格子不同
      const currentColor = outIdx[idx]
      const allDifferent = neighbors.every(n => n !== currentColor)
      if (!allDifferent) continue

      // 找邻域主导颜色（出现次数最多的颜色）
      const counts = new Map()
      for (const n of neighbors) {
        counts.set(n, (counts.get(n) || 0) + 1)
      }
      let dominantColor = neighbors[0]
      let maxCount = 0
      for (const [color, count] of counts) {
        if (count > maxCount) {
          maxCount = count
          dominantColor = color
        }
      }

      // 只有当主导颜色出现次数 >= 邻居数的一半时才认为是孤立豆
      // 这避免了在真实细节（如眼睛边界）处误清理
      if (maxCount < Math.ceil(neighbors.length / 2)) continue

      // 计算将当前颜色替换为主导颜色时的色距
      // 必须与 dominantLab 同空间:默认(lab)模式下拿 OKLab 值去比 CIEDE2000 会得到无意义色距
      const currentLab = useOklab
        ? rgbToOklab(areaColors[idx].rgb[0], areaColors[idx].rgb[1], areaColors[idx].rgb[2])
        : areaColors[idx].lab
      const dominantLab = useOklab ? activeLabs.oklabs[dominantColor] : activeLabs.labs[dominantColor]
      const colorDist = distFn(currentLab, dominantLab)

      // 只有当色距小于阈值时才替换
      if (colorDist < threshold) {
        cleaned[idx] = dominantColor
        cleanedCount++
      }
    }
  }

  return { cleaned, cleanedCount }
}

/**
 * 清理小型同色连通域，覆盖 2×2 小岛和短的 1px 量化线。
 * 只在边界有明确主导色、替换色差较小且区域未被 edge/saliency 保护时执行。
 */
export function cleanupTinyIslands(
  outIdx,
  areaColors,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: 调用方按位置传参,保留参数位置
  activePalette,
  activeLabs,
  outW,
  outH,
  colorSpace,
  threshold,
  protection = null,
  maxSize = 4
) {
  const useOklab = colorSpace === 'oklab'
  const distFn = useOklab ? deltaEOKLab : deltaE2000
  const visited = new Uint8Array(outW * outH)
  const cleaned = new Uint16Array(outIdx)
  let cleanedCount = 0

  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      const start = y * outW + x
      if (visited[start] || outIdx[start] === BLANK) continue
      const component = []
      const queue = [start]
      visited[start] = 1
      for (let qi = 0; qi < queue.length; qi += 1) {
        const index = queue[qi]
        component.push(index)
        const cy = Math.floor(index / outW)
        const cx = index % outW
        const neighbors = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ]
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= outW || ny < 0 || ny >= outH) continue
          const next = ny * outW + nx
          if (!visited[next] && outIdx[next] === outIdx[start]) {
            visited[next] = 1
            queue.push(next)
          }
        }
      }
      if (component.length > maxSize) continue

      const boundaryCounts = new Map()
      let boundaryTotal = 0
      let protectedCell = false
      for (const index of component) {
        if (protection && protection[index] > 0.55) protectedCell = true
        const cy = Math.floor(index / outW)
        const cx = index % outW
        const neighbors = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ]
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= outW || ny < 0 || ny >= outH) continue
          const next = ny * outW + nx
          if (outIdx[next] !== BLANK && outIdx[next] !== outIdx[start]) {
            boundaryCounts.set(outIdx[next], (boundaryCounts.get(outIdx[next]) || 0) + 1)
            boundaryTotal += 1
          }
        }
      }
      if (protectedCell || boundaryTotal === 0) continue

      let dominantColor = null,
        dominantCount = 0
      for (const [color, count] of boundaryCounts) {
        if (count > dominantCount) {
          dominantColor = color
          dominantCount = count
        }
      }
      if (dominantCount < Math.ceil(boundaryTotal / 2)) continue

      let canReplace = true
      for (const index of component) {
        if (!areaColors[index]) {
          canReplace = false
          break
        }
        const target = useOklab ? areaColors[index].oklab : areaColors[index].lab
        const replacement = useOklab ? activeLabs.oklabs[dominantColor] : activeLabs.labs[dominantColor]
        if (distFn(target, replacement) >= threshold) {
          canReplace = false
          break
        }
      }
      if (!canReplace) continue
      for (const index of component) {
        cleaned[index] = dominantColor
        cleanedCount += 1
      }
    }
  }
  return { cleaned, cleanedCount }
}

// ==================== 棋盘抑制 ====================
// ==================== 棋盘抑制 ====================

/**
 * 检测并抑制棋盘伪影（ABABAB/BABABA 高频交替纹理）。
 * 当两种颜色的 OKLab 距离较大且局部交替频率异常高时，
 * 将孤立棋盘格子重新映射为邻域主导颜色，减少量化产生的棋盘噪点。
 * 仅在明确棋盘模式区域操作，不破坏真实细节。
 */
export function suppressCheckerboard(
  outIdx,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: 调用方按位置传参,保留参数位置
  areaColors,
  // biome-ignore lint/correctness/noUnusedFunctionParameters: 调用方按位置传参,保留参数位置
  activePalette,
  activeLabs,
  outW,
  outH,
  colorSpace,
  threshold
) {
  const useOklab = colorSpace === 'oklab'
  const distFn = useOklab ? deltaEOKLab : deltaE2000
  const suppressed = new Uint16Array(outIdx)
  let suppressedCount = 0

  // 检测 2x2 棋盘模式：ABAB 或 BABA
  for (let y = 0; y + 1 < outH; y += 1) {
    for (let x = 0; x + 1 < outW; x += 1) {
      const idx00 = y * outW + x
      const idx001 = idx00 + 1
      const idx10 = idx00 + outW
      const idx11 = idx10 + 1

      if (
        outIdx[idx00] === BLANK ||
        outIdx[idx001] === BLANK ||
        outIdx[idx10] === BLANK ||
        outIdx[idx11] === BLANK
      )
        continue

      const c00 = outIdx[idx00],
        c01 = outIdx[idx001],
        c10 = outIdx[idx10],
        c11 = outIdx[idx11]

      // ABAB 模式: c00==c11 && c01==c10 && c00!=c01
      const isABAB = c00 === c11 && c01 === c10 && c00 !== c01
      if (!isABAB) continue

      // 计算两种颜色的 OKLab 距离
      const labA = useOklab ? activeLabs.oklabs[c00] : activeLabs.labs[c00]
      const labB = useOklab ? activeLabs.oklabs[c01] : activeLabs.labs[c01]
      const colorDist = distFn(labA, labB)

      // 色距太小不处理（不是伪影）
      if (colorDist < threshold) continue

      // 检查是否处于更大的棋盘区域（3x3 范围内模式一致）
      // 只有当周围也是棋盘模式时才认为是伪影
      let checkerNeighbors = 0
      for (let dy = -1; dy <= 1; dy += 2) {
        for (let dx = -1; dx <= 1; dx += 2) {
          const ny = y + dy,
            nx = x + dx
          if (ny < 0 || ny + 1 >= outH || nx < 0 || nx + 1 >= outW) continue
          const nIdx00 = ny * outW + nx
          const nIdx001 = nIdx00 + 1
          const nIdx10 = nIdx00 + outW
          const nIdx11 = nIdx10 + 1
          if (
            outIdx[nIdx00] === BLANK ||
            outIdx[nIdx001] === BLANK ||
            outIdx[nIdx10] === BLANK ||
            outIdx[nIdx11] === BLANK
          )
            continue
          const nc00 = outIdx[nIdx00],
            nc01 = outIdx[nIdx001],
            nc10 = outIdx[nIdx10],
            nc11 = outIdx[nIdx11]
          if (nc00 === nc11 && nc01 === nc10 && nc00 !== nc01 && (nc00 === c00 || nc00 === c01)) {
            checkerNeighbors++
          }
        }
      }

      // 周围有棋盘模式才处理（避免破坏真实棋盘图案如衣服格子等）
      if (checkerNeighbors < 2) continue

      // 将当前 2x2 区域重新映射为单一主导颜色
      // 选择面积更大的颜色（或邻域中出现更多的颜色）
      const colorCounts = new Map()
      colorCounts.set(c00, (colorCounts.get(c00) || 0) + 2)
      colorCounts.set(c01, (colorCounts.get(c01) || 0) + 2)

      // 检查周围8格的颜色分布
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dy === 0 && dx === 0) continue
          const ny = y + dy,
            nx = x + dx
          if (ny < 0 || ny >= outH || nx < 0 || nx >= outW) continue
          const nIdx = ny * outW + nx
          if (outIdx[nIdx] !== BLANK) {
            colorCounts.set(outIdx[nIdx], (colorCounts.get(outIdx[nIdx]) || 0) + 1)
          }
        }
      }

      let dominantColor = c00
      let maxCount = 0
      for (const [color, count] of colorCounts) {
        if (count > maxCount) {
          maxCount = count
          dominantColor = color
        }
      }

      // 替换当前 2x2 区域为单一颜色
      suppressed[idx00] = dominantColor
      suppressed[idx001] = dominantColor
      suppressed[idx10] = dominantColor
      suppressed[idx11] = dominantColor
      suppressedCount++
    }
  }

  return { suppressed, suppressedCount }
}

// ==================== 有序抖动 ====================

function orderedDitherValue(x, y) {
  const matrix = [
    [0, 8, 2, 10],
    [12, 4, 14, 6],
    [3, 11, 1, 9],
    [15, 7, 13, 5],
  ]
  return matrix[y % 4][x % 4] / 16 - 0.5
}

// ==================== Q 版像素画 ====================

function ditheringLabel(mode) {
  return mode === 'bayer-4x4' ? 'ordered' : mode
}

function hasTransparentPixel(data) {
  // 只看 Alpha 字节;逐字节回调版在 2000 万字节的缓冲上要慢一个数量级。
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) return true
  }
  return false
}

/**
 * Q 版生成的全部阶段,写成 generator:行 / 格子块之间 yield,由 runCooperatively
 * 按时间预算让出事件循环并响应取消。yield 位置不参与任何计算。
 */
function* pixelStyleSteps(source, width, height, palette, options, qualityMode, reportProgress) {
  if (!palette.length) throw new RangeError('Missing pixel style palette')
  const preset = getPixelStylePreset(options.pixelStyle)
  const settings = normalizePixelStyleSettings(preset.id)
  const budget = Number.isFinite(options.maxColors) ? Math.floor(options.maxColors) : preset.defaultMaxColors
  const effectiveMaxColors = clamp(budget, 1, Math.min(palette.length, BLANK))
  const threshold = settings.alphaBlankThreshold
  // 背景容差只在开启背景分离时影响输出;关闭时不进指纹,避免无意义的过期提示。
  const removeBackground = options.removeBackground !== false
  const backgroundTolerance = removeBackground
    ? normalizeBackgroundTolerance(options.backgroundTolerance)
    : null
  const fingerprint = createPixelStyleFingerprint({
    styleId: preset.id,
    styleVersion: preset.version,
    gridWidth: width,
    gridHeight: height,
    paletteId: options.paletteId ?? null,
    paletteRevision: paletteRevisionOf(palette),
    seed: Number.isFinite(options.randomSeed) ? options.randomSeed : 0,
    maxColors: effectiveMaxColors,
    brightness: Number.isFinite(options.brightness) ? options.brightness : 0,
    contrast: Number.isFinite(options.contrast) ? options.contrast : 0,
    removeBackground,
    backgroundTolerance,
    settings,
  })
  reportProgress(12)

  // 纯色背景分离(可选):从画幅四边 flood-fill,只有结果可靠时才使用;素材自带
  // Alpha 时不需要。新特征提取随后带 mask 做一次,避免先算完特征再回头把背景格
  // 改空白、导致边缘图与 mask 不一致。
  const hasTransparency = hasTransparentPixel(source.data)
  let background = null
  let backgroundReport = null
  if (removeBackground && !hasTransparency) {
    backgroundReport = analyzeBorderBackground(yield* samplePixelGridSteps(source, width, height), {
      tolerance: backgroundTolerance,
    })
    background = backgroundReport.accepted ? backgroundReport : null
  }

  const subject = resolveSubjectBounds(source, width, height, settings, background?.mask ?? null)
  // 用背景分离的主体框取景时,取景框内没有被遮蔽的格子。
  const framedByMask = Boolean(subject && background && !hasTransparency)
  const framedMask = framedByMask
    ? remapBackgroundMask(
        background.mask,
        width,
        height,
        subject.subjectBounds,
        source.width,
        source.height,
        width,
        height
      )
    : (background?.mask ?? null)
  const features = yield* gridFeatureSteps(source, width, height, {
    samplingQuality: settings.samplingQuality,
    alphaPolicy: settings.alphaPolicy,
    alphaBlankThreshold: threshold,
    backgroundMask: framedMask,
    subjectBounds: subject?.subjectBounds ?? null,
    targetBounds: subject?.targetBounds ?? null,
  })
  reportProgress(30)

  const pipeline = new Set(preset.pipeline)
  let smoothed = features
  if (pipeline.has('smooth')) {
    smoothed = yield* smoothGridFeatureSteps(features, settings)
    // Q 版要求大色块与干净肤色:再做一遍同参数的边缘感知平滑,把照片纹理
    // 压成平涂;边缘由 edgeProtection 保护,不会把五官糊掉。
    if (preset.id === 'chibi') smoothed = yield* smoothGridFeatureSteps(smoothed, settings)
  }
  const styled = yield* styleColorTransformSteps(smoothed, settings, {
    brightness: options.brightness,
    contrast: options.contrast,
  })
  reportProgress(48)

  const progressByStage = {
    palette: 55,
    assign: 62,
    dither: 72,
    optimize: 84,
    cleanup: 92,
    validate: 96,
  }
  const engine = yield* pixelArtEngineSteps({
    features: styled.features,
    palette,
    settings,
    pipeline: preset.pipeline,
    maxColors: effectiveMaxColors,
    onStage: stage => reportProgress(progressByStage[stage] ?? 96),
  })
  const { labels, statistics } = engine
  const colorStats = {}
  for (const { colorId, count } of statistics.colorUsage) colorStats[colorId] = count
  reportProgress(100)
  return {
    indexBuffer: labels.buffer,
    width,
    height,
    quantizedColors: engine.colors,
    colorStats,
    BLANK_MARKER: BLANK,
    detectedType: null,
    requestedMode: null,
    effectiveMaxColors,
    effectiveDithering: ditheringLabel(settings.ditherMode),
    qualityMode,
    renderMode: 'chibi',
    pixelStyle: preset.id,
    engineVersion: PIXEL_ENGINE_VERSION,
    styleVersion: preset.version,
    settingsFingerprint: fingerprint,
    blankCells: statistics.blankCellCount,
    statistics,
    // 背景分离的结论随结果返回,供界面说明“移除了多少”或“为什么没动”。
    // null 表示没有尝试(用户关闭,或素材自带 Alpha)。
    background: backgroundReport
      ? {
          accepted: backgroundReport.accepted,
          reason: backgroundReport.reason,
          removedCells: backgroundReport.removed,
          agreement: Number(backgroundReport.agreement.toFixed(3)),
          tolerance: backgroundReport.tolerance,
        }
      : null,
    framedByMask,
  }
}

/**
 * 把全画幅网格上的背景 mask 重采样到「按主体框取景」后的网格。
 *
 * 取景后目标格覆盖的源像素范围变了,直接把旧 mask 传进去会与取景坐标错位;
 * 这里逐格取目标格中心的源像素,再换算回旧网格坐标读取 mask。取景框外
 * (padding)与主体内部的背景格都会保留为 1,所以不会被填成豆子。
 */
function remapBackgroundMask(
  mask,
  sourceGridWidth,
  sourceGridHeight,
  subjectBounds,
  sourceWidth,
  sourceHeight,
  targetWidth,
  targetHeight
) {
  if (!mask || mask.length !== sourceGridWidth * sourceGridHeight || !subjectBounds) return null
  const result = new Uint8Array(targetWidth * targetHeight)
  const subjectWidth = subjectBounds.x1 - subjectBounds.x0
  const subjectHeight = subjectBounds.y1 - subjectBounds.y0
  for (let y = 0; y < targetHeight; y += 1) {
    for (let x = 0; x < targetWidth; x += 1) {
      const sourceX = subjectBounds.x0 + ((x + 0.5) / targetWidth) * subjectWidth
      const sourceY = subjectBounds.y0 + ((y + 0.5) / targetHeight) * subjectHeight
      const sourceCellX = Math.max(
        0,
        Math.min(sourceGridWidth - 1, Math.floor((sourceX / sourceWidth) * sourceGridWidth))
      )
      const sourceCellY = Math.max(
        0,
        Math.min(sourceGridHeight - 1, Math.floor((sourceY / sourceHeight) * sourceGridHeight))
      )
      result[y * targetWidth + x] = mask[sourceCellY * sourceGridWidth + sourceCellX]
    }
  }
  return result
}

// ==================== Q 版任务生命周期 ====================

// 一个 Worker 同一时刻只有一个当前有效的 Q 版任务。主线程每个任务各起一个
// Worker,这里的“当前任务”主要用于让迟到的 CANCEL 与被接管的旧任务各归其位。
let currentPixelStyleJob = null

function cancelPixelStyleJob(requestId) {
  const job = currentPixelStyleJob
  if (!job || job.requestId !== requestId) return
  job.cancelled = true
}

async function runPixelStyleJob(request, source, outW, outH, palette, activeQualityMode) {
  const previous = currentPixelStyleJob
  // 新任务到来时旧任务不等待:标记后在它的下一个检查点以 CANCELLED 结束。
  if (previous) previous.cancelled = true
  const job = {
    requestId: request.requestId ?? null,
    generationRevision: request.generationRevision ?? null,
    sourceRevision: request.sourceRevision ?? null,
    cancelled: false,
  }
  currentPixelStyleJob = job
  const envelope = { requestId: job.requestId }
  try {
    const result = await runCooperatively(
      pixelStyleSteps(source, outW, outH, palette, request, activeQualityMode, progress =>
        self.postMessage({ type: 'PROGRESS', progress, ...envelope })
      ),
      { isCancelled: () => job.cancelled, budgetMs: COOPERATIVE_BUDGET_MS }
    )
    // 处理完再核对一次任务身份:最后一个时间片里到达的取消同样不能发出结果。
    if (job.cancelled) throw new JobCancelled()
    self.postMessage(
      {
        type: 'COMPLETE',
        ...envelope,
        generationRevision: job.generationRevision,
        sourceRevision: job.sourceRevision,
        payload: result,
      },
      [result.indexBuffer]
    )
  } catch (error) {
    if (job.cancelled || error instanceof JobCancelled) {
      self.postMessage({ type: 'CANCELLED', ...envelope })
    } else {
      // 消息边界只发可读信息,不回传堆栈:UI 已经统一显示通用文案,
      // 堆栈应当留在 Worker 自己的日志里,而不是穿过 postMessage。
      self.postMessage({ type: 'ERROR', ...envelope, error: error.message })
    }
  } finally {
    if (currentPixelStyleJob === job) currentPixelStyleJob = null
  }
}

// ==================== 主处理流程 ====================

self.onmessage = event => {
  const { type, payload } = event.data

  if (type === 'CANCEL') {
    // Q 版任务的协作式取消:只认当前任务的 requestId,迟到或错配的取消直接忽略。
    cancelPixelStyleJob(payload?.requestId)
    return
  }

  if (type === 'QUANTIZE') {
    try {
      const {
        imageData,
        gridSize, // 向后兼容：正方形尺寸
        gridWidth, // Phase 3: 支持非正方形
        gridHeight,
        maxColors,
        paletteColors,
        dithering,
        brightness = 0,
        contrast = 0,
        highQuality: inputHighQuality,
        qualityMode = null,
        removeBackground = true,
        colorSpace = 'lab',
        imageMode = 'auto',
        randomSeed = null,
      } = payload

      const outW = gridWidth || gridSize
      const outH = gridHeight || gridSize
      const highQuality = inputHighQuality !== false
      const activeQualityMode = resolveQualityMode(qualityMode, highQuality)
      const quality = QUALITY_PARAMS[activeQualityMode]
      // 向后兼容旧调用：未提供 qualityMode 时保持 high/fast 的原有行为。
      const safeMaxColors = Math.max(1, Math.min(maxColors || 1, paletteColors.length))

      // 处理调色板格式 — 统一为 { id, name, hex, rgb: { r, g, b } }。
      // 色卡是跨线程输入,不能假设它一定合法:颜色既没有合法 HEX 也没有有限
      // RGB 时,旧实现会静默得到 NaN 或退回 #000,输出全黑却没有任何错误。
      const palette = paletteColors.map((c, index) => {
        const hex = typeof c?.hex === 'string' ? c.hex.trim() : ''
        const hasHex = /^#[0-9a-f]{6}$/i.test(hex)
        const rgbValues = [c?.rgb?.r, c?.rgb?.g, c?.rgb?.b]
        const hasRgb = rgbValues.every(value => Number.isFinite(value))
        if (!hasHex && !hasRgb) throw new RangeError(`Invalid palette color at index ${index}`)
        const r = hasRgb ? rgbValues[0] : parseInt(hex.slice(1, 3), 16)
        const g = hasRgb ? rgbValues[1] : parseInt(hex.slice(3, 5), 16)
        const b = hasRgb ? rgbValues[2] : parseInt(hex.slice(5, 7), 16)
        return {
          id: c.id || hex, // 品牌色号优先（P18），回退到 hex
          name: c.name || c.id || hex,
          hex: hasHex
            ? hex.toUpperCase()
            : `#${[r, g, b]
                .map(v => v.toString(16).padStart(2, '0'))
                .join('')
                .toUpperCase()}`,
          rgb: { r, g, b },
        }
      })
      const paletteIds = new Set()
      for (const color of palette) {
        if (paletteIds.has(color.id)) throw new RangeError(`Duplicate palette color id: ${color.id}`)
        paletteIds.add(color.id)
      }

      // Phase 2: 支持 ArrayBuffer (Transferable) 和 Array 两种输入格式
      let hiResData
      if (imageData.data instanceof ArrayBuffer) {
        hiResData = new Uint8ClampedArray(imageData.data)
      } else if (imageData.data instanceof Uint8ClampedArray) {
        hiResData = imageData.data
      } else {
        hiResData = new Uint8ClampedArray(imageData.data)
      }
      const hiResW = imageData.width
      const hiResH = imageData.height
      if (payload.renderMode === 'chibi') {
        // Q 版任务分块执行并在块间让出事件循环;COMPLETE / ERROR / CANCELLED
        // 都在任务内发出,photo 路径保持原先的一次性同步处理。
        void runPixelStyleJob(
          payload,
          { data: hiResData, width: hiResW, height: hiResH },
          outW,
          outH,
          palette,
          activeQualityMode
        )
        return
      }
      // photo 路径保持原有的同步流程与进度序列。
      // 这条进度**不能**在 Q 版分支之前发:它不带任务身份,而 Q 版任务的每条消息
      // 都带 requestId,主线程会把它当成错配消息并中止整个任务。
      self.postMessage({ type: 'PROGRESS', progress: 5 })
      // 图片两维都不大于网格时不能直接 1:1 映射(会越界读 undefined → NaN),
      // 必须走边缘感知分支(内含放大)。canDirectMap 为 true 时走原逻辑。
      const canDirectMap = hiResW >= outW && hiResH >= outH
      const hasHiRes = canDirectMap ? hiResW > outW || hiResH > outH : true

      const paletteLabs = getPaletteLabs(palette)

      self.postMessage({ type: 'PROGRESS', progress: 10 })

      // 锐化预处理
      if (hasHiRes) {
        const scaleRatio = hiResW / outW
        if (scaleRatio > 3) {
          const sharpAmount = clamp(0.15 + (scaleRatio - 5) * 0.03, 0.1, 0.5)
          hiResData = applyUnsharpMask(hiResData, hiResW, hiResH, sharpAmount, 1)
        }
      }

      self.postMessage({ type: 'PROGRESS', progress: 20 })

      // 背景检测（由 removeBackground 参数控制）— 返回 { mask, lab, coverage }
      const bgResult = removeBackground ? detectBackground(hiResData, hiResW, hiResH, null) : null
      const bgMask = bgResult ? bgResult.mask : null

      self.postMessage({ type: 'PROGRESS', progress: 25 })

      // 边缘感知区域采样（先于调色板选择：能量权重需要每格边缘强度）
      let areaColors, edgeMap
      if (hasHiRes) {
        const areaResult = computeEdgeAwareAreaColors(
          hiResData,
          hiResW,
          hiResH,
          outW,
          outH,
          brightness,
          contrast
        )
        areaColors = areaResult.colors
        edgeMap = areaResult.edgeMap
      } else {
        areaColors = new Array(outW * outH)
        edgeMap = new Float32Array(outW * outH)
        const srcTotal = hiResW * hiResH
        for (let i = 0; i < outW * outH; i += 1) {
          if (i >= srcTotal) {
            areaColors[i] = null
            continue
          } // 防御:越界按透明处理
          const o = i * 4
          const a = hiResData[o + 3]
          if (a < 5) {
            areaColors[i] = null
            continue
          }
          let r = hiResData[o],
            g = hiResData[o + 1],
            b = hiResData[o + 2]
          if (brightness !== 0 || contrast !== 0) {
            ;[r, g, b] = applyBrightnessContrastLinear(r, g, b, brightness, contrast)
          }
          areaColors[i] = { lab: rgbToLab(r, g, b), rgb: [r, g, b] }
        }
      }

      // 当使用 OKLab 色彩空间时，将 areaColors 的 lab 转为 OKLab 供匹配使用
      if (colorSpace === 'oklab') {
        for (let i = 0; i < areaColors.length; i += 1) {
          if (areaColors[i]) {
            areaColors[i].oklab = rgbToOklab(areaColors[i].rgb[0], areaColors[i].rgb[1], areaColors[i].rgb[2])
          }
        }
      }

      // 能量函数权重（文档 §九~十五）：边缘强度 + 主体显著性 → 逐格保护权重
      const edgeStrength = computeEdgeStrength(edgeMap)
      const saliency = computeSaliencyMap(
        areaColors,
        edgeStrength,
        outW,
        outH,
        bgResult ? bgResult.lab : null
      )
      const protection = computeProtectionMap(edgeStrength, saliency)
      let edgeDensitySum = 0,
        edgeDensityCount = 0
      for (let i = 0; i < edgeStrength.length; i += 1) {
        if (areaColors[i]) {
          edgeDensitySum += edgeStrength[i]
          edgeDensityCount += 1
        }
      }
      const edgeDensity = edgeDensityCount > 0 ? edgeDensitySum / edgeDensityCount : 0

      // 图片类型识别（文档 §二十六）：auto 时按特征判定，否则用用户指定类型
      const REQUESTABLE_MODES = ['auto', 'portrait', 'illustration', 'logo', 'landscape']
      const requestedMode = REQUESTABLE_MODES.includes(imageMode) ? imageMode : 'auto'
      const features = extractImageFeatures(
        hiResData,
        hiResW,
        hiResH,
        bgResult ? bgResult.coverage : 0,
        edgeDensity
      )
      const activeMode = requestedMode === 'auto' ? classifyImageType(features) : requestedMode
      const typeParams = IMAGE_TYPE_PARAMS[activeMode]

      // 颜色预算（§二十五/二十七）：用户基准 × 类型乘数（人像/风景略多、Logo 收紧）
      const effectiveMaxColors = Math.max(
        1,
        Math.min(palette.length, Math.round(safeMaxColors * typeParams.colorBudget))
      )
      const deterministicSeed =
        randomSeed ??
        hashImageSeed({ data: hiResData, width: hiResW, height: hiResH }, effectiveMaxColors, colorSpace)
      // 细节过渡：'auto' 由图片类型决定（人像/动漫/Logo 关闭，风景轻度渐变）
      const effectiveDithering = dithering === 'auto' ? typeParams.dithering : dithering

      // 采样权重：输出格权重映射回源像素（加权 K-means++）
      let sampleWeights = null
      if (hasHiRes && (typeParams.edgeBoost !== 1 || typeParams.salBoost !== 1)) {
        const cellWf = hiResW / outW,
          cellHf = hiResH / outH
        sampleWeights = new Float32Array(hiResW * hiResH)
        for (let y = 0; y < hiResH; y += 1) {
          const oy = Math.min(outH - 1, Math.floor(y / cellHf))
          const rowBase = oy * outW
          for (let x = 0; x < hiResW; x += 1) {
            const ci = rowBase + Math.min(outW - 1, Math.floor(x / cellWf))
            sampleWeights[y * hiResW + x] =
              1 + typeParams.edgeBoost * edgeStrength[ci] + typeParams.salBoost * saliency[ci]
          }
        }
      }

      // K-means++ 调色板选择（边缘/显著性加权）
      let subset
      if (hasHiRes) {
        subset = kmeansSelectPalette(
          { data: hiResData, width: hiResW, height: hiResH },
          effectiveMaxColors,
          palette,
          paletteLabs,
          bgMask,
          quality,
          colorSpace,
          sampleWeights,
          deterministicSeed
        )
      } else {
        subset = kmeansSelectPalette(
          { data: hiResData, width: hiResW, height: hiResH },
          effectiveMaxColors,
          palette,
          paletteLabs,
          null,
          quality,
          colorSpace,
          null,
          deterministicSeed
        )
      }
      const activePalette = subset.palette
      const activeLabs = subset.labs

      self.postMessage({ type: 'PROGRESS', progress: 50 })

      // 区域方差计算
      let areaVariance
      if (hasHiRes) {
        areaVariance = computeAreaVariance(hiResData, hiResW, hiResH, outW, outH)
      } else {
        areaVariance = new Float32Array(outW * outH)
        for (let y = 0; y < outH; y += 1) {
          for (let x = 0; x < outW; x += 1) {
            let sum = 0,
              sum2 = 0,
              count = 0
            for (let dy = -1; dy <= 1; dy += 1) {
              const yy = y + dy
              if (yy < 0 || yy >= outH) continue
              for (let dx = -1; dx <= 1; dx += 1) {
                const xx = x + dx
                if (xx < 0 || xx >= outW) continue
                const idx = yy * outW + xx
                const o = idx * 4
                const lum = 0.2126 * hiResData[o] + 0.7152 * hiResData[o + 1] + 0.0722 * hiResData[o + 2]
                sum += lum
                sum2 += lum * lum
                count += 1
              }
            }
            const mean = sum / count
            areaVariance[y * outW + x] = sum2 / count - mean * mean
          }
        }
      }

      const outTotal = outW * outH
      const outIdx = new Uint16Array(outTotal)
      let outCounts = new Array(activePalette.length).fill(0)

      const resolutionFactor = Math.min(1.0, Math.max(0.15, (Math.min(outW, outH) - 15) / 60))
      const VAR_LOW = 50,
        VAR_HIGH = 240

      self.postMessage({ type: 'PROGRESS', progress: 70 })

      // Floyd-Steinberg 蛇形抖动
      if (effectiveDithering === 'floyd-steinberg') {
        const bufferL = new Float32Array(outTotal)
        const bufferA = new Float32Array(outTotal)
        const bufferB = new Float32Array(outTotal)
        const isTransparent = new Uint8Array(outTotal)

        for (let i = 0; i < outTotal; i += 1) {
          if (!areaColors[i]) {
            isTransparent[i] = 1
            outIdx[i] = BLANK
            continue
          }
          const workColor = colorSpace === 'oklab' ? areaColors[i].oklab : areaColors[i].lab
          bufferL[i] = workColor[0]
          bufferA[i] = workColor[1]
          bufferB[i] = workColor[2]
        }
        for (let y = 0; y < outH; y += 1) {
          const leftToRight = y % 2 === 0
          const xStart = leftToRight ? 0 : outW - 1
          const xEnd = leftToRight ? outW : -1
          const xStep = leftToRight ? 1 : -1

          for (let x = xStart; x !== xEnd; x += xStep) {
            const idx = y * outW + x
            if (isTransparent[idx]) continue

            const workColor = [bufferL[idx], bufferA[idx], bufferB[idx]]
            const colorIndex = nearestColor(workColor, activePalette, activeLabs, colorSpace)
            outIdx[idx] = colorIndex
            outCounts[colorIndex] += 1
            const matchedColor =
              colorSpace === 'oklab' ? activeLabs.oklabs[colorIndex] : activeLabs.labs[colorIndex]
            let errL = bufferL[idx] - matchedColor[0]
            let errA = bufferA[idx] - matchedColor[1]
            let errB = bufferB[idx] - matchedColor[2]

            const variance = areaVariance[idx]
            const varFactor = Math.max(0, Math.min(1, (variance - VAR_LOW) / (VAR_HIGH - VAR_LOW)))
            // 抖动误差不扩散进边缘/显著格子（能量函数 λ2·E_edge + λ3·E_saliency 的抖动侧门控）
            const diffusionStrength = varFactor * resolutionFactor * (1 - 0.5 * protection[idx])

            if (diffusionStrength <= 0.02) continue
            errL *= diffusionStrength
            errA *= diffusionStrength
            errB *= diffusionStrength

            const xFwd = x + xStep,
              xBack = x - xStep

            if (xFwd >= 0 && xFwd < outW && !isTransparent[y * outW + xFwd]) {
              const fi = y * outW + xFwd
              bufferL[fi] += (errL * 7) / 16
              bufferA[fi] += (errA * 7) / 16
              bufferB[fi] += (errB * 7) / 16
            }
            if (y + 1 < outH) {
              const below = (y + 1) * outW + x
              if (!isTransparent[below]) {
                bufferL[below] += (errL * 5) / 16
                bufferA[below] += (errA * 5) / 16
                bufferB[below] += (errB * 5) / 16
              }
              if (xBack >= 0 && xBack < outW && !isTransparent[(y + 1) * outW + xBack]) {
                const bi = (y + 1) * outW + xBack
                bufferL[bi] += (errL * 1) / 16
                bufferA[bi] += (errA * 1) / 16
                bufferB[bi] += (errB * 1) / 16
              }
              if (xFwd >= 0 && xFwd < outW && !isTransparent[(y + 1) * outW + xFwd]) {
                const fi = (y + 1) * outW + xFwd
                bufferL[fi] += (errL * 3) / 16
                bufferA[fi] += (errA * 3) / 16
                bufferB[fi] += (errB * 3) / 16
              }
            }
          }
        }
      } else if (effectiveDithering === 'ordered') {
        // 有序抖动
        for (let y = 0; y < outH; y += 1) {
          for (let x = 0; x < outW; x += 1) {
            const idx = y * outW + x
            if (!areaColors[idx]) {
              outIdx[idx] = BLANK
              continue
            }

            const workColor = [...(colorSpace === 'oklab' ? areaColors[idx].oklab : areaColors[idx].lab)]
            const variance = areaVariance[idx]
            const varFactor = Math.max(0, Math.min(1, (variance - VAR_LOW) / (VAR_HIGH - VAR_LOW)))
            const t = orderedDitherValue(x, y)
            const amount = colorSpace === 'oklab' ? 0.12 : 12
            workColor[0] =
              colorSpace === 'oklab'
                ? clamp(workColor[0] + t * amount * varFactor * resolutionFactor, 0, 1)
                : clamp(workColor[0] + t * amount * varFactor * resolutionFactor, 0, 100)

            const colorIndex = nearestColor(workColor, activePalette, activeLabs, colorSpace)
            outIdx[idx] = colorIndex
            outCounts[colorIndex] += 1
          }
        }
      } else {
        // 无抖动
        for (let y = 0; y < outH; y += 1) {
          for (let x = 0; x < outW; x += 1) {
            const idx = y * outW + x
            if (!areaColors[idx]) {
              outIdx[idx] = BLANK
              continue
            }
            const workColor = colorSpace === 'oklab' ? areaColors[idx].oklab : areaColors[idx].lab
            const colorIndex = nearestColor(workColor, activePalette, activeLabs, colorSpace)
            outIdx[idx] = colorIndex
            outCounts[colorIndex] += 1
          }
        }
      }

      self.postMessage({ type: 'PROGRESS', progress: 85 })

      // ICM 空间优化（对小尺寸图纸效果更明显）— 短边 ≤120 即触发，兼容矩形网格
      if (Math.min(outW, outH) <= 120) {
        const minDim = Math.min(outW, outH)
        const spatialWeight = minDim <= 30 ? 0.25 : minDim <= 50 ? 0.18 : minDim <= 80 ? 0.12 : 0.07
        const refinementIters = quality.refinementIterations
        outCounts = spatialRefinement(
          outIdx,
          areaColors,
          activePalette,
          activeLabs,
          outW,
          outH,
          refinementIters,
          spatialWeight,
          colorSpace,
          protection
        )
      }

      // 棋盘抑制 — 在 ICM 之后检测并平滑 ABAB/BABA 高频交替伪影
      const checkerThreshold = colorSpace === 'oklab' ? 0.1 : 10
      const { suppressed: suppressedIdx, suppressedCount } = suppressCheckerboard(
        outIdx,
        areaColors,
        activePalette,
        activeLabs,
        outW,
        outH,
        colorSpace,
        checkerThreshold
      )
      if (suppressedCount > 0) {
        for (let i = 0; i < outW * outH; i += 1) {
          outIdx[i] = suppressedIdx[i]
        }
      }

      // 孤立豆清理 — 检测并替换量化噪点（单像素孤岛），避免棋盘/孤立豆伪影
      // OKLab 色距阈值 0.08（约等于 CIEDE2000 的 8），仅替换低代价孤立豆
      const cleanThreshold = colorSpace === 'oklab' ? 0.08 : 8
      const { cleaned: cleanedIdx, cleanedCount } = cleanupIsolatedBeads(
        outIdx,
        areaColors,
        activePalette,
        activeLabs,
        outW,
        outH,
        colorSpace,
        cleanThreshold
      )
      if (cleanedCount > 0) {
        // 用清理后的索引替换原 outIdx
        for (let i = 0; i < outW * outH; i += 1) {
          outIdx[i] = cleanedIdx[i]
        }
      }
      if (quality.cleanup) {
        const tinyThreshold = colorSpace === 'oklab' ? 0.06 : 6
        const { cleaned: islandCleanedIdx, cleanedCount: islandCleanedCount } = cleanupTinyIslands(
          outIdx,
          areaColors,
          activePalette,
          activeLabs,
          outW,
          outH,
          colorSpace,
          tinyThreshold,
          protection,
          4
        )
        if (islandCleanedCount > 0) {
          for (let i = 0; i < outTotal; i += 1) outIdx[i] = islandCleanedIdx[i]
        }
      }

      self.postMessage({ type: 'PROGRESS', progress: 90 })

      // 颜色统计 — 全部后处理(合并/棋盘/孤立豆)结束后统一重算,确保计数准确
      const colorStats = {}
      const finalCounts = new Array(activePalette.length).fill(0)
      let blankCells = 0
      for (let i = 0; i < outW * outH; i += 1) {
        if (outIdx[i] !== BLANK) finalCounts[outIdx[i]] += 1
        else blankCells += 1
      }
      for (let i = 0; i < activePalette.length; i += 1) {
        if (finalCounts[i] > 0) colorStats[activePalette[i].id] = finalCounts[i]
      }

      self.postMessage({ type: 'PROGRESS', progress: 100 })

      // Transferable 索引输出 — 大图节省 >90% 序列化时间
      // outIdx.buffer 所有权转移给主线程，Worker 此后不可访问
      self.postMessage(
        {
          type: 'COMPLETE',
          payload: {
            indexBuffer: outIdx.buffer,
            width: outW,
            height: outH,
            quantizedColors: activePalette,
            colorStats,
            BLANK_MARKER: 0xffff,
            // 类型识别与自适应结果（UI 展示"识别为 XX · 已自动优化"）
            detectedType: activeMode,
            requestedMode,
            effectiveMaxColors,
            effectiveDithering,
            qualityMode: activeQualityMode,
            renderMode: 'photo',
            pixelStyle: null,
            blankCells,
          },
        },
        [outIdx.buffer]
      )
    } catch (error) {
      // 与 Q 版分支一致:只回传消息,不把堆栈发给主线程。
      self.postMessage({ type: 'ERROR', error: error.message })
    }
  }
}

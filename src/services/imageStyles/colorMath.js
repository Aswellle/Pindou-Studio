/**
 * 像素引擎的色彩数学: sRGB ↔ 线性 RGB、线性 RGB ↔ OKLab、OKLab 距离。
 *
 * 约定:
 * - sRGB 通道用 0–255;线性 RGB 用 0–1;OKLab 的 L 用 0–1,a/b 为有符号小数。
 * - 面积平均必须在**线性 RGB** 上做;把 gamma 编码值直接平均会让暗部偏亮、
 *   混出源图不存在的颜色。
 * - OKLab 距离是三维欧氏平方距离,只用于快速候选排序与网格代价;
 *   它不等于 CIEDE2000,不能把两者的数值互相替代。
 * 无 DOM、无随机、纯函数。
 */

const SRGB_TO_LINEAR = (() => {
  const table = new Float32Array(256)
  for (let i = 0; i < 256; i += 1) {
    const v = i / 255
    table[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return table
})()

/** sRGB 0–255 → 线性 RGB 0–1(查表,边界自动 clamp)。 */
export function srgbToLinear(value) {
  const index = Math.max(0, Math.min(255, Math.round(value)))
  return SRGB_TO_LINEAR[index]
}

/** 线性 RGB 0–1 → sRGB 0–255。 */
export function linearToSrgb(value) {
  if (!(value > 0)) return 0
  if (value >= 1) return 255
  const encoded = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}

/** 线性 RGB(0–1)→ OKLab。 */
export function linearRgbToOklab(r, g, b) {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
  const lRoot = Math.cbrt(l)
  const mRoot = Math.cbrt(m)
  const sRoot = Math.cbrt(s)
  return [
    0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
    1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
    0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot,
  ]
}

/** OKLab → 线性 RGB(可能越界,调用方决定如何做 gamut 处理)。 */
export function oklabToLinearRgb(L, a, b) {
  const lRoot = L + 0.3963377774 * a + 0.2158037573 * b
  const mRoot = L - 0.1055613458 * a - 0.0638541728 * b
  const sRoot = L - 0.0894841775 * a - 1.291485548 * b
  const l = lRoot ** 3
  const m = mRoot ** 3
  const s = sRoot ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

/** sRGB 0–255 → OKLab。 */
export function rgbToOklab(r, g, b) {
  return linearRgbToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b))
}

/**
 * OKLab → sRGB 0–255,越色域时按等比例收缩 chroma 直到落回 [0,1]。
 * 只缩 a/b 不压 L,避免为了进色域把明暗关系也改掉。
 */
export function oklabToRgb(L, a, b) {
  const clampedL = Math.max(0, Math.min(1, L))
  let scale = 1
  let linear = oklabToLinearRgb(clampedL, a, b)
  if (linear.some(channel => channel < -1e-6 || channel > 1 + 1e-6)) {
    let low = 0
    let high = 1
    for (let i = 0; i < 14; i += 1) {
      const mid = (low + high) / 2
      const candidate = oklabToLinearRgb(clampedL, a * mid, b * mid)
      if (candidate.every(channel => channel >= -1e-6 && channel <= 1 + 1e-6)) low = mid
      else high = mid
    }
    scale = low
    linear = oklabToLinearRgb(clampedL, a * scale, b * scale)
  }
  return [
    linearToSrgb(Math.max(0, Math.min(1, linear[0]))),
    linearToSrgb(Math.max(0, Math.min(1, linear[1]))),
    linearToSrgb(Math.max(0, Math.min(1, linear[2]))),
  ]
}

/** OKLab 三维欧氏平方距离(不是 CIEDE2000)。 */
export function oklabDistanceSq(left, right) {
  const dL = left[0] - right[0]
  const da = left[1] - right[1]
  const db = left[2] - right[2]
  return dL * dL + da * da + db * db
}

/** 线性 RGB 亮度(用于梯度与边缘,不与感知明度混用)。 */
export function linearLuma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

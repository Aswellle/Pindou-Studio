/**
 * Q 版像素风格预设 —— 五种风格的参数表(无 DOM、无随机、可序列化)。
 *
 * 这里只放「数据」:每种风格的强度与策略开关。真正执行处理的函数在
 * pixelStyleProcessor.js。参数表 Object.freeze,运行期只读;Worker 与界面都只能
 * 通过 getPixelStylePreset(id) 取到合法预设,未知 id 一律回退到 polished,
 * 不接受外部传入任意参数对象覆盖算法。
 *
 * 数值含义见 pixelStyleProcessor.js 各算子;取值是调校起点(见开发文档 03 篇 §3.6),
 * 最终以真实样例的视觉回归为准。
 */

export const PIXEL_STYLE_IDS = Object.freeze(['polished', 'stardew', 'retro', 'chibi', 'sprite'])

/** 未知风格 id 的安全回退 */
export const DEFAULT_PIXEL_STYLE = 'polished'

function freezePreset(preset) {
  for (const key of ['smoothing', 'grade', 'outline', 'refinement']) {
    Object.freeze(preset[key])
  }
  return Object.freeze(preset)
}

const PRESETS = {
  polished: {
    id: 'polished',
    defaultMaxColors: 32,
    // 每格源像素:决定主线程缩放源图时的目标尺寸(Q 版远小于真实图像的 49)
    sourcePixelsPerCell: 12,
    smoothing: { rangeSigma: 0.16 },
    grade: { saturation: 1.06, contrast: 1.06, warmth: 0.0 },
    toneLevels: 6,
    outline: { strength: 0.3, threshold: 0.2 },
    dithering: 'none',
    refinement: { spatialWeight: 1.15, cleanup: 'balanced', preserveChecker: false },
  },
  stardew: {
    id: 'stardew',
    defaultMaxColors: 28,
    sourcePixelsPerCell: 9,
    smoothing: { rangeSigma: 0.16 },
    // 真人样片上保留暖色方向，但减轻中间调被统一染成橙棕色。
    grade: { saturation: 1.0, contrast: 1.04, warmth: 0.055 },
    toneLevels: 5,
    outline: { strength: 0.24, threshold: 0.22 },
    dithering: 'none',
    refinement: { spatialWeight: 1.2, cleanup: 'balanced', preserveChecker: false },
  },
  retro: {
    id: 'retro',
    defaultMaxColors: 16,
    sourcePixelsPerCell: 9,
    smoothing: { rangeSigma: 0.2 },
    grade: { saturation: 1.1, contrast: 1.14, warmth: 0.0 },
    toneLevels: 4,
    outline: { strength: 0.45, threshold: 0.16 },
    dithering: 'ordered',
    refinement: { spatialWeight: 1.25, cleanup: 'aggressive', preserveChecker: true },
  },
  chibi: {
    id: 'chibi',
    defaultMaxColors: 24,
    sourcePixelsPerCell: 10,
    smoothing: { rangeSigma: 0.14 },
    grade: { saturation: 1.16, contrast: 1.1, warmth: 0.03 },
    toneLevels: 5,
    outline: { strength: 0.34, threshold: 0.2 },
    dithering: 'none',
    refinement: { spatialWeight: 1.2, cleanup: 'balanced', preserveChecker: false },
  },
  sprite: {
    id: 'sprite',
    defaultMaxColors: 18,
    sourcePixelsPerCell: 9,
    smoothing: { rangeSigma: 0.18 },
    grade: { saturation: 1.06, contrast: 1.16, warmth: 0.0 },
    toneLevels: 4,
    outline: { strength: 0.5, threshold: 0.15 },
    dithering: 'none',
    refinement: { spatialWeight: 1.1, cleanup: 'conservative', preserveChecker: false },
  },
}

for (const preset of Object.values(PRESETS)) freezePreset(preset)
Object.freeze(PRESETS)

/** 阈值越大，允许替换的色差越大。 */
export const CLEANUP_LEVELS = Object.freeze({ conservative: 0.45, balanced: 1, aggressive: 1.25 })

/** 未知风格回退到 polished，调用方可从返回值的 id 读取实际生效的风格。 */
export function getPixelStylePreset(id) {
  return PRESETS[PIXEL_STYLE_IDS.includes(id) ? id : DEFAULT_PIXEL_STYLE]
}

/** Q 版工作图最长边上限；照片保留原来的 3000。 */
export const PIXEL_STYLE_MAX_SOURCE_SIZE = 1800

export function resolvePixelStyleSourceSize(gridWidth, gridHeight, pixelStyle) {
  const perCell = getPixelStylePreset(pixelStyle).sourcePixelsPerCell
  return Math.min(Math.max(gridWidth, gridHeight) * perCell, PIXEL_STYLE_MAX_SOURCE_SIZE)
}

/**
 * 像素风格预设注册表 —— 五种风格的唯一参数来源(无 DOM、无随机、可序列化)。
 *
 * 第二阶段把参数收敛到 `settings` 一套 schema:每个字段都有明确范围,由
 * `normalizePixelStyleSettings` 统一校验与 clamp。`smoothing` / `grade` /
 * `outline` / `dithering` / `refinement` 是第一阶段 Worker 仍在读取的旧视图,
 * 由同一份数据派生并保留到 Worker 迁移完成;新增代码一律读 `settings`。
 *
 * 版本语义:任何会改变输出矩阵的默认参数或处理顺序变化都要递增 `version`
 * (单个风格)或 `PIXEL_ENGINE_VERSION`(全引擎),并进入 settingsFingerprint。
 */

export const PIXEL_ENGINE_VERSION = 3

export const PIXEL_STYLE_IDS = Object.freeze(['polished', 'stardew', 'retro', 'chibi', 'sprite'])

/** 未知风格 id 的安全回退 */
export const DEFAULT_PIXEL_STYLE = 'polished'

/** 引擎阶段顺序;单个预设可省略不执行的阶段(例如关闭抖动时没有 dither)。 */
export const PIXEL_STYLE_STAGES = Object.freeze([
  'features',
  'style',
  'smooth',
  'palette',
  'assign',
  'dither',
  'optimize',
  'cleanup',
  'simplify',
  'outline',
  'validate',
])

const SAMPLING_QUALITIES = Object.freeze(['standard', 'high'])
const DITHER_MODES = Object.freeze(['none', 'floyd-steinberg', 'bayer-4x4'])
const DITHER_POLICIES = Object.freeze(['full', 'selective'])
const ALPHA_POLICIES = Object.freeze(['preserve-alpha', 'composite'])
const SUBJECT_POLICIES = Object.freeze(['preserve', 'optional-mask', 'alpha-bounds'])
const OUTLINE_MODES = Object.freeze(['none', 'silhouette', 'structure'])

const SETTINGS = {
  polished: {
    maxColors: 32,
    samplingQuality: 'standard',
    smoothingStrength: 0.18,
    edgeProtection: 0.78,
    outlineStrength: 0.42,
    ditherMode: 'floyd-steinberg',
    ditherPolicy: 'selective',
    ditherStrength: 0.18,
    regionMergeStrength: 0.22,
    contrast: 1.02,
    brightness: 0,
    chromaScale: 1.0,
    warmth: 0.0,
    toneLevels: null,
    alphaPolicy: 'preserve-alpha',
    alphaBlankThreshold: 0.35,
    subjectPolicy: 'preserve',
    spritePaddingCells: 0,
    regionMinCells: 2,
    detailProtection: 0.14,
    outlineMode: 'none',
  },
  stardew: {
    maxColors: 28,
    samplingQuality: 'standard',
    smoothingStrength: 0.34,
    edgeProtection: 0.84,
    outlineStrength: 0.58,
    ditherMode: 'bayer-4x4',
    ditherPolicy: 'selective',
    ditherStrength: 0.16,
    regionMergeStrength: 0.34,
    contrast: 1.04,
    brightness: 0,
    chromaScale: 1.08,
    warmth: 0.025,
    toneLevels: null,
    alphaPolicy: 'preserve-alpha',
    alphaBlankThreshold: 0.35,
    subjectPolicy: 'preserve',
    spritePaddingCells: 0,
    regionMinCells: 3,
    detailProtection: 0.12,
    outlineMode: 'silhouette',
  },
  retro: {
    maxColors: 16,
    samplingQuality: 'standard',
    smoothingStrength: 0.04,
    edgeProtection: 0.96,
    outlineStrength: 0.88,
    ditherMode: 'bayer-4x4',
    ditherPolicy: 'selective',
    ditherStrength: 0.7,
    regionMergeStrength: 0.1,
    contrast: 1.1,
    brightness: 0,
    chromaScale: 1.1,
    warmth: 0.0,
    toneLevels: 6,
    alphaPolicy: 'preserve-alpha',
    alphaBlankThreshold: 0.35,
    subjectPolicy: 'preserve',
    spritePaddingCells: 0,
    regionMinCells: 2,
    detailProtection: 0.12,
    outlineMode: 'structure',
  },
  chibi: {
    maxColors: 24,
    samplingQuality: 'standard',
    smoothingStrength: 0.4,
    edgeProtection: 0.92,
    outlineStrength: 0.66,
    ditherMode: 'none',
    ditherPolicy: 'selective',
    ditherStrength: 0.06,
    regionMergeStrength: 0.38,
    contrast: 1.05,
    brightness: 0.02,
    chromaScale: 1.06,
    warmth: 0.0,
    toneLevels: null,
    alphaPolicy: 'preserve-alpha',
    alphaBlankThreshold: 0.35,
    subjectPolicy: 'preserve',
    spritePaddingCells: 0,
    regionMinCells: 4,
    detailProtection: 0.15,
    outlineMode: 'silhouette',
  },
  sprite: {
    maxColors: 18,
    samplingQuality: 'standard',
    smoothingStrength: 0.22,
    edgeProtection: 0.97,
    outlineStrength: 0.86,
    ditherMode: 'none',
    ditherPolicy: 'full',
    ditherStrength: 0.0,
    regionMergeStrength: 0.4,
    contrast: 1.06,
    brightness: 0,
    chromaScale: 1.06,
    warmth: 0.0,
    toneLevels: 6,
    alphaPolicy: 'preserve-alpha',
    alphaBlankThreshold: 0.45,
    subjectPolicy: 'optional-mask',
    spritePaddingCells: 1,
    regionMinCells: 3,
    detailProtection: 0.15,
    outlineMode: 'structure',
  },
}

// 第一阶段的旧字段视图:Worker 迁移到 settings 之前继续读取,数值保持不变。
const LEGACY = {
  polished: {
    defaultMaxColors: 32,
    sourcePixelsPerCell: 12,
    smoothing: { rangeSigma: 0.16 },
    grade: { saturation: 1.06, contrast: 1.06, warmth: 0.0 },
    toneLevels: 6,
    outline: { strength: 0.3, threshold: 0.2 },
    dithering: 'none',
    refinement: { spatialWeight: 1.15, cleanup: 'balanced', preserveChecker: false },
  },
  stardew: {
    defaultMaxColors: 28,
    sourcePixelsPerCell: 9,
    smoothing: { rangeSigma: 0.16 },
    grade: { saturation: 1.0, contrast: 1.04, warmth: 0.055 },
    toneLevels: 5,
    outline: { strength: 0.24, threshold: 0.22 },
    dithering: 'none',
    refinement: { spatialWeight: 1.2, cleanup: 'balanced', preserveChecker: false },
  },
  retro: {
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

// 风格差异必须体现在阶段组合与参数上,而不只是 maxColors。
const PIPELINES = {
  polished: [
    'features',
    'style',
    'smooth',
    'palette',
    'assign',
    'dither',
    'optimize',
    'cleanup',
    'simplify',
    'outline',
    'validate',
  ],
  stardew: [
    'features',
    'style',
    'smooth',
    'palette',
    'assign',
    'dither',
    'optimize',
    'cleanup',
    'simplify',
    'outline',
    'validate',
  ],
  retro: [
    'features',
    'style',
    'palette',
    'assign',
    'dither',
    'optimize',
    'cleanup',
    'simplify',
    'outline',
    'validate',
  ],
  chibi: [
    'features',
    'style',
    'smooth',
    'palette',
    'assign',
    'optimize',
    'cleanup',
    'simplify',
    'outline',
    'validate',
  ],
  sprite: [
    'features',
    'style',
    'smooth',
    'palette',
    'assign',
    'optimize',
    'cleanup',
    'simplify',
    'outline',
    'validate',
  ],
}

const CONSTRAINTS = Object.freeze({
  minColors: 4,
  maxColors: 64,
  allowTransparency: true,
})

function freezePreset(preset) {
  Object.freeze(preset.settings)
  Object.freeze(preset.constraints)
  Object.freeze(preset.pipeline)
  for (const key of ['smoothing', 'grade', 'outline', 'refinement']) Object.freeze(preset[key])
  return Object.freeze(preset)
}

// 风格版本:默认参数变化后递增,旧结果凭 styleVersion 与 settingsFingerprint 即可识别为过期。
// retro / sprite 的明度档位按真实人像校准为 6 档:4 档会把浅肤色压成灰色,5 档的
// 档位边界正好落在浅色背景与高光里(出现白 / 灰两段背景和脸部白斑),版本为 3。
// chibi 从第 4 版起不再做全局档位量化,改用更强的边缘感知平滑 + 区域简化得到平涂色块,
// 这与双次平滑一起进入指纹;同时增加区域简化与结构轮廓阶段,并拉开五种风格的颜色差异。
const VERSIONS = Object.freeze({ polished: 3, stardew: 3, retro: 4, chibi: 4, sprite: 4 })

const PRESETS = {}
for (const id of PIXEL_STYLE_IDS) {
  PRESETS[id] = freezePreset({
    id,
    version: VERSIONS[id],
    ...LEGACY[id],
    settings: { ...SETTINGS[id] },
    pipeline: [...PIPELINES[id]],
    constraints: { ...CONSTRAINTS },
  })
}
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

const NUMBER_RANGES = {
  // 与 constraints.minColors 对齐:风格参数不允许把上限压到 4 色以下。
  maxColors: [4, 64, true],
  smoothingStrength: [0, 1, false],
  edgeProtection: [0, 1, false],
  outlineStrength: [0, 1, false],
  ditherStrength: [0, 1, false],
  regionMergeStrength: [0, 1, false],
  contrast: [0.8, 1.3, false],
  brightness: [-0.08, 0.08, false],
  chromaScale: [0.75, 1.25, false],
  warmth: [-0.03, 0.03, false],
  alphaBlankThreshold: [0, 1, false],
  spritePaddingCells: [0, 8, true],
  regionMinCells: [1, 12, true],
  detailProtection: [0, 0.5, false],
}

const ENUM_RANGES = {
  samplingQuality: SAMPLING_QUALITIES,
  ditherMode: DITHER_MODES,
  ditherPolicy: DITHER_POLICIES,
  alphaPolicy: ALPHA_POLICIES,
  subjectPolicy: SUBJECT_POLICIES,
  outlineMode: OUTLINE_MODES,
}

function clampNumber(key, value) {
  const [min, max, integer] = NUMBER_RANGES[key]
  if (!Number.isFinite(value)) throw new RangeError(`Pixel style setting ${key} must be finite`)
  const clamped = Math.min(max, Math.max(min, value))
  return integer ? Math.round(clamped) : clamped
}

function normalizeToneLevels(value) {
  if (value === null) return null
  if (!Number.isFinite(value)) throw new RangeError('Pixel style setting toneLevels must be finite or null')
  return Math.round(Math.min(8, Math.max(2, value)))
}

/**
 * 把预设默认值与受信任的覆盖值合并成一份只读设置。
 *
 * 覆盖值只接受 schema 内的字段:未知字段被忽略(UI 可能传递与风格无关的
 * 控件值),枚举值未知直接抛错,数字做范围 clamp。Worker 只接收 styleId 与
 * 白名单内的普通参数,不接收可执行函数或任意 preset 对象。
 */
export function normalizePixelStyleSettings(styleId, overrides = {}) {
  const preset = getPixelStylePreset(styleId)
  const source = overrides && typeof overrides === 'object' ? overrides : {}
  const settings = {}
  for (const [key, base] of Object.entries(preset.settings)) {
    if (!(key in source) || source[key] === undefined) {
      settings[key] = base
      continue
    }
    const value = source[key]
    if (key === 'toneLevels') {
      settings[key] = normalizeToneLevels(value)
    } else if (key in ENUM_RANGES) {
      if (!ENUM_RANGES[key].includes(value)) {
        throw new RangeError(`Pixel style setting ${key} has unsupported value`)
      }
      settings[key] = value
    } else if (key in NUMBER_RANGES) {
      settings[key] = clampNumber(key, value)
    } else {
      settings[key] = base
    }
  }
  Object.freeze(settings)
  return Object.freeze({
    engineVersion: PIXEL_ENGINE_VERSION,
    styleId: preset.id,
    styleVersion: preset.version,
    ...settings,
  })
}

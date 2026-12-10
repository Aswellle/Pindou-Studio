// @vitest-environment node
/**
 * 真实照片 Golden 语料(可选、按目录自动启用)
 *
 * 语料目录二选一,前者优先:
 *   src/services/imageStyles/__fixtures__/            可入库(素材必须有明确授权)
 *   testing-images/golden/                            本地私有(gitignored,不入库)
 *
 * 目录里放 `manifest.json` 和按题材分的子目录(portraits/、animals/、landscapes/……),
 * 格式见 06-quality-gates-and-golden-tests.md §2/§4:
 *
 *   {
 *     "version": 1,
 *     "paletteId": "perler",
 *     "grid": { "longSide": 57 },
 *     "cases": [
 *       {
 *         "caseId": "portrait-neutral-01",
 *         "asset": "portraits/portrait-neutral-01.png",
 *         "license": "CC0-1.0",
 *         "source": "https://commons.wikimedia.org/wiki/File:...",
 *         "author": "…",
 *         "sha256": "…64 位十六进制…",
 *         "grid": { "width": 57, "height": 57 },
 *         "meanDeltaE00Max": 20,
 *         "minStyleVariants": 3
 *       }
 *     ]
 *   }
 *
 * 约定:
 *   - `license` 与 `source` 必填,记录素材来源与授权;没有授权的截图/角色原图不要放进来。
 *   - `sha256` 必填,锁定文件内容;文件被替换或下载损坏时测试直接指出。
 *   - `grid` 可省略,默认按 `grid.longSide` 保持宽高比;显式给出时必须在 9–200 内。
 *   - 真实照片不锁完整矩阵 hash(换解码器/调参都会变),只断言:确定性、色卡合法、
 *     统计有限、平均 ΔE00 不超过阈值、五风格至少产生 `minStyleVariants` 种矩阵。
 *     需要逐字节快照时用合成 Golden(pixelArtEngine.golden.test.js)。
 *
 * 未找到 manifest.json 时整个文件跳过。仓库已入库 11 张真实照片(10 张 CC0 + 1 张
 * Public Domain),CI 会直接运行;testing-images/golden/ 仍可用于本地私有补充。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PALETTES } from '../../data/palettes/index.js'
import { extractGridFeatures, resolveSubjectBounds } from './pixelGridFeatures.js'
import { runPixelArtEngine } from './pixelArtPipeline.js'
import { applyStyleColorTransform, smoothGridFeatures } from './pixelStyleProcessor.js'
import { getPixelStylePreset, normalizePixelStyleSettings, PIXEL_STYLE_IDS } from './pixelStylePresets.js'

const require = createRequire(import.meta.url)
const { createCanvas, loadImage } = require('@napi-rs/canvas')

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const CORPUS_ROOTS = [
  fileURLToPath(new URL('./__fixtures__/', import.meta.url)),
  path.join(REPO_ROOT, 'testing-images', 'golden'),
]
const MAX_SOURCE_SIDE = 768

function findCorpus() {
  for (const root of CORPUS_ROOTS) {
    const manifestPath = path.join(root, 'manifest.json')
    if (fs.existsSync(manifestPath)) return { root, manifestPath }
  }
  return null
}

function readManifest({ root, manifestPath }) {
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`无法解析 ${manifestPath}: ${error.message}`)
  }
  if (!Array.isArray(manifest.cases) || !manifest.cases.length) {
    throw new Error(`${manifestPath} 的 cases 必须是非空数组`)
  }
  const paletteId = manifest.paletteId ?? 'perler'
  if (!PALETTES[paletteId]) throw new Error(`${manifestPath}: 未知色卡 ${paletteId}`)
  for (const entry of manifest.cases) {
    const where = `${manifestPath} / ${entry.caseId ?? '(缺少 caseId)'}`
    if (!entry.caseId) throw new Error(`${where}: caseId 必填`)
    if (!entry.asset) throw new Error(`${where}: asset 必填`)
    if (!entry.license) throw new Error(`${where}: license 必填(记录素材授权)`)
    if (!entry.source) throw new Error(`${where}: source 必填(记录素材来源)`)
    if (!/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')) throw new Error(`${where}: sha256 必须是 64 位十六进制`)
    const assetPath = path.join(root, entry.asset)
    if (!fs.existsSync(assetPath)) throw new Error(`${where}: 找不到素材 ${assetPath}`)
  }
  return { ...manifest, paletteId, root }
}

/** 与 Worker 一致:长边超过上限时用高质量缩放;测试里再收一档,保证整套语料跑得动。 */
function toSource(image) {
  const scale = Math.min(1, MAX_SOURCE_SIDE / Math.max(image.width, image.height))
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, width, height)
  const { data } = ctx.getImageData(0, 0, width, height)
  return { data, width, height }
}

function resolveGrid(entry, manifest, source) {
  const explicit = entry.grid
  if (explicit && (explicit.width !== undefined || explicit.height !== undefined)) {
    const width = Number(explicit.width)
    const height = Number(explicit.height)
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new Error(`${entry.caseId}: grid 必须同时给出整数 width 与 height`)
    }
    if (width < 9 || height < 9 || width > 200 || height > 200) {
      throw new Error(`${entry.caseId}: grid 每边必须在 9–200`)
    }
    return { width, height }
  }
  const longSide = Number(manifest.grid?.longSide ?? 57)
  if (!Number.isInteger(longSide) || longSide < 9 || longSide > 200) {
    throw new Error(`manifest.grid.longSide 必须是 9–200 的整数`)
  }
  const landscape = source.width >= source.height
  const shortSide = Math.max(
    9,
    Math.min(
      200,
      Math.round((longSide * Math.min(source.width, source.height)) / Math.max(source.width, source.height))
    )
  )
  return { width: landscape ? longSide : shortSide, height: landscape ? shortSide : longSide }
}

function runStyle(styleId, source, grid, palette) {
  const preset = getPixelStylePreset(styleId)
  const settings = normalizePixelStyleSettings(styleId)
  const subject = resolveSubjectBounds(source, grid.width, grid.height, settings)
  const features = extractGridFeatures(source, grid.width, grid.height, {
    samplingQuality: settings.samplingQuality,
    alphaPolicy: settings.alphaPolicy,
    alphaBlankThreshold: settings.alphaBlankThreshold,
    subjectBounds: subject?.subjectBounds ?? null,
    targetBounds: subject?.targetBounds ?? null,
  })
  const smoothed = preset.pipeline.includes('smooth') ? smoothGridFeatures(features, settings) : features
  const styled = applyStyleColorTransform(smoothed, settings).features
  const engine = runPixelArtEngine({
    features: styled,
    palette: palette.colors,
    settings,
    pipeline: preset.pipeline,
    maxColors: preset.defaultMaxColors,
  })
  return { ...engine, maxColors: preset.defaultMaxColors }
}

const digest = ({ labels, colors }) =>
  createHash('sha256')
    .update(JSON.stringify([Array.from(labels), colors.map(color => color.id)]))
    .digest('hex')

const corpus = findCorpus()
const manifest = corpus ? readManifest(corpus) : null
const palette = manifest ? PALETTES[manifest.paletteId] : null
const paletteIds = palette ? new Set(palette.colors.map(color => color.id)) : null

describe.skipIf(!corpus)(`真实照片 Golden 语料(${corpus ? path.basename(corpus.root) : '未启用'})`, () => {
  manifest?.cases.forEach((entry, index) => {
    it(`${entry.caseId} · 五风格`, async () => {
      const bytes = fs.readFileSync(path.join(manifest.root, entry.asset))
      const actual = createHash('sha256').update(bytes).digest('hex')
      expect(actual, `${entry.caseId} 的素材内容与 manifest.sha256 不一致`).toBe(entry.sha256.toLowerCase())

      const image = await loadImage(bytes)
      const source = toSource(image)
      const grid = resolveGrid(entry, manifest, source)
      const meanDeltaE00Max = entry.meanDeltaE00Max ?? 20
      const minStyleVariants = entry.minStyleVariants ?? 3
      const digests = new Map()

      for (const styleId of PIXEL_STYLE_IDS) {
        const result = runStyle(styleId, source, grid, palette)
        const { labels, colors, statistics } = result
        const cells = grid.width * grid.height

        expect(labels.length).toBe(cells)
        for (const color of colors) expect(paletteIds.has(color.id)).toBe(true)
        for (const label of labels) {
          if (label === 0xffff) continue
          expect(label).toBeLessThan(colors.length)
        }

        expect(colors.length).toBeLessThanOrEqual(result.maxColors)
        expect(statistics.usedColorCount).toBeGreaterThanOrEqual(1)
        expect(statistics.blankCellCount).toBeLessThanOrEqual(cells)
        expect(Number.isFinite(statistics.meanColorErrorOklab)).toBe(true)
        expect(Number.isFinite(statistics.percentile95ColorErrorOklab)).toBe(true)
        expect(Number.isFinite(statistics.meanColorErrorDeltaE00)).toBe(true)
        expect(Number.isFinite(statistics.percentile95ColorErrorDeltaE00)).toBe(true)
        expect(statistics.meanColorErrorDeltaE00).toBeLessThanOrEqual(meanDeltaE00Max)

        digests.set(styleId, digest(result))
        console.log(
          `${entry.caseId}/${styleId}: ${colors.length} 色 / 用 ${statistics.usedColorCount}, ` +
            `ΔE00 ${statistics.meanColorErrorDeltaE00.toFixed(2)} (p95 ${statistics.percentile95ColorErrorDeltaE00.toFixed(2)})`
        )
      }

      // 真实照片至少应体现三种风格差异;平涂素材可在 manifest 里调低。
      expect(new Set(digests.values()).size).toBeGreaterThanOrEqual(minStyleVariants)

      // 第一条语料额外锁确定性:同一输入重复运行矩阵完全一致。
      if (index === 0) {
        for (const styleId of PIXEL_STYLE_IDS) {
          expect(
            digest(runStyle(styleId, source, grid, palette)),
            `${entry.caseId}/${styleId} 应可复现`
          ).toBe(digests.get(styleId))
        }
      }
    }, 60_000)
  })
})

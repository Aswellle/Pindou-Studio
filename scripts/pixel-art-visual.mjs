// 像素风格真实照片视觉回归:对一个目录里的图片跑五种风格的 Q 版生成,
// 输出每张图的对照图(原图 + 五种风格)与指标,供人工检查质量。
//
// 走的是真实的 imageQuantizer.worker(Q 版分支,含协作式分块驱动),不是另写
// 一条简化管线;源图按各风格的像素预算缩放,与 Hook 的做法一致。
//
// 图片只读取、不上传;输出目录默认是 verify-output/(已被 Git 忽略),样图
// 本身不要提交。用法:
//   node scripts/pixel-art-visual.mjs --images <dir> [--out verify-output/pixel-engine-real]
//     [--grid=87] [--palette=perler] [--styles=polished,stardew,retro,chibi,sprite] [--cell=4] [--tolerance=0.06]
import { createRequire } from 'node:module'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const require = createRequire(import.meta.url)
const { createCanvas, loadImage } = require('@napi-rs/canvas')

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const hit = args.find(item => item === `--${name}` || item.startsWith(`--${name}=`))
  if (!hit) return fallback
  if (hit === `--${name}`) return args[args.indexOf(hit) + 1] ?? fallback
  return hit.slice(name.length + 3)
}

const imagesDir = flag('images', null)
if (!imagesDir) {
  console.error(
    '用法: node scripts/pixel-art-visual.mjs --images <dir> [--out <dir>] [--grid=87] [--palette=perler]'
  )
  process.exit(1)
}
const outDir = resolve(flag('out', 'verify-output/pixel-engine-real'))
const longSide = Math.max(9, Math.min(200, Number(flag('grid', 87))))
const paletteId = flag('palette', 'perler')
const styleIds = flag('styles', 'polished,stardew,retro,chibi,sprite').split(',')
const cellSize = Math.max(2, Number(flag('cell', 4)))
const backgroundTolerance = flag('tolerance', null)

const ROOT = new URL('..', import.meta.url)
const load = relative => import(new URL(relative, ROOT).href)
const { PALETTES } = await load('src/data/palettes/index.js')
const { PIXEL_STYLE_IDS, getPixelStylePreset, resolvePixelStyleSourceSize } = await load(
  'src/services/imageStyles/pixelStylePresets.js'
)

const palette = PALETTES[paletteId]
if (!palette) throw new Error(`未知色卡: ${paletteId}`)
for (const styleId of styleIds) {
  if (!PIXEL_STYLE_IDS.includes(styleId)) throw new Error(`未知风格: ${styleId}`)
}

// 以 Node 的 self 桩加载真实 Worker;终态消息到达时结束等待。
const terminalTypes = new Set(['COMPLETE', 'ERROR', 'CANCELLED'])
let finishJob = null
globalThis.self = {
  onmessage: null,
  postMessage: message => {
    if (terminalTypes.has(message.type)) finishJob?.(message)
  },
}
await load('src/workers/imageQuantizer.worker.js')

function runWorker(payload) {
  return new Promise((resolveJob, reject) => {
    finishJob = message => {
      finishJob = null
      if (message.type === 'COMPLETE') resolveJob(message.payload)
      else reject(new Error(message.error ?? message.type))
    }
    self.onmessage({ data: { type: 'QUANTIZE', payload } })
    setTimeout(() => reject(new Error('Worker 未在时限内给出终态消息')), 120_000).unref?.()
  })
}

function sourceFor(image, styleId, gridWidth, gridHeight) {
  const budget = resolvePixelStyleSourceSize(gridWidth, gridHeight, styleId)
  const longest = Math.max(image.width, image.height)
  const scale = Math.min(budget, longest) / longest
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, width, height)
  return { width, height, data: ctx.getImageData(0, 0, width, height).data }
}

const files = (await readdir(imagesDir)).filter(name => /\.(jpe?g|png|webp|bmp)$/i.test(name))
if (!files.length) throw new Error(`目录里没有图片: ${imagesDir}`)
await mkdir(outDir, { recursive: true })

const COLUMN = 400
const GAP = 16
const HEADER = 64
const perRow = 3
const metrics = []
let failures = 0

for (const name of files) {
  const image = await loadImage(await readFile(join(imagesDir, name)))
  const landscape = image.width >= image.height
  const gridWidth = landscape ? longSide : Math.max(9, Math.round((longSide * image.width) / image.height))
  const gridHeight = landscape ? Math.max(9, Math.round((longSide * image.height) / image.width)) : longSide
  const tiles = [{ label: '原图', kind: 'source', image }]
  for (const styleId of styleIds) {
    const preset = getPixelStylePreset(styleId)
    const source = sourceFor(image, styleId, gridWidth, gridHeight)
    const started = performance.now()
    try {
      const result = await runWorker({
        imageData: source,
        gridSize: longSide,
        gridWidth,
        gridHeight,
        maxColors: preset.defaultMaxColors,
        paletteColors: palette.colors,
        paletteId,
        dithering: 'none',
        brightness: 0,
        contrast: 0,
        highQuality: true,
        qualityMode: null,
        removeBackground: true,
        ...(backgroundTolerance === null ? {} : { backgroundTolerance: Number(backgroundTolerance) }),
        colorSpace: 'lab',
        imageMode: 'auto',
        randomSeed: 0,
        renderMode: 'chibi',
        pixelStyle: styleId,
      })
      const elapsed = performance.now() - started
      const { statistics } = result
      metrics.push({
        file: name,
        style: styleId,
        grid: [gridWidth, gridHeight],
        source: [source.width, source.height],
        selectedColors: result.quantizedColors.length,
        usedColors: statistics.usedColorCount,
        meanError: Number(statistics.meanColorErrorOklab.toFixed(4)),
        p95Error: Number(statistics.percentile95ColorErrorOklab.toFixed(4)),
        meanDeltaE00: Number((statistics.meanColorErrorDeltaE00 ?? 0).toFixed(2)),
        p95DeltaE00: Number((statistics.percentile95ColorErrorDeltaE00 ?? 0).toFixed(2)),
        singletons: statistics.singletonComponentCount,
        components: statistics.totalComponents,
        blankCells: statistics.blankCellCount,
        background: result.background
          ? result.background.accepted
            ? 'accepted'
            : result.background.reason
          : null,
        framedByMask: Boolean(result.framedByMask),
        elapsedMs: Math.round(elapsed),
      })
      tiles.push({ label: styleId, kind: 'pattern', result, gridWidth, gridHeight, elapsed, statistics })
    } catch (error) {
      failures += 1
      console.error(`${name} / ${styleId} 失败: ${error.message}`)
      tiles.push({ label: `${styleId} 失败`, kind: 'error' })
    }
  }

  const rows = Math.ceil(tiles.length / perRow)
  const sheetHeight = HEADER + rows * (COLUMN + 44) + (rows - 1) * GAP
  const sheet = createCanvas(perRow * COLUMN + (perRow - 1) * GAP, sheetHeight)
  const ctx = sheet.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, sheet.width, sheet.height)
  ctx.fillStyle = '#111111'
  ctx.font = '16px "Microsoft YaHei", sans-serif'
  ctx.fillText(
    `${name}   源图 ${image.width}×${image.height}   网格 ${gridWidth}×${gridHeight}   色卡 ${paletteId}`,
    12,
    26
  )
  ctx.font = '13px "Microsoft YaHei", sans-serif'
  ctx.fillText('每种风格按各自的像素预算缩放后走真实 Worker;空白格显示为浅灰。', 12, 48)

  tiles.forEach((tile, index) => {
    const x = (index % perRow) * (COLUMN + GAP)
    const y = HEADER + Math.floor(index / perRow) * (COLUMN + 44 + GAP)
    if (tile.kind === 'source') {
      const scale = Math.min(COLUMN / tile.image.width, COLUMN / tile.image.height)
      const w = tile.image.width * scale
      const h = tile.image.height * scale
      ctx.drawImage(tile.image, x + (COLUMN - w) / 2, y + (COLUMN - h) / 2, w, h)
      ctx.fillStyle = '#111111'
      ctx.fillText(tile.label, x, y + COLUMN + 18)
      return
    }
    if (tile.kind === 'error') {
      ctx.fillStyle = '#b00020'
      ctx.fillText(tile.label, x, y + COLUMN / 2)
      return
    }
    const { result, gridWidth: gw, gridHeight: gh, statistics: stats } = tile
    const indices = new Uint16Array(result.indexBuffer)
    const size = Math.max(2, Math.min(cellSize, Math.floor(COLUMN / Math.max(gw, gh))))
    const ox = x + Math.floor((COLUMN - gw * size) / 2)
    const oy = y + Math.floor((COLUMN - gh * size) / 2)
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        const label = indices[gy * gw + gx]
        ctx.fillStyle = label === result.BLANK_MARKER ? '#e9e9e9' : result.quantizedColors[label].hex
        ctx.fillRect(ox + gx * size, oy + gy * size, size, size)
      }
    }
    ctx.fillStyle = '#111111'
    ctx.fillText(
      `${tile.label}   ${result.quantizedColors.length} 色 / 用 ${stats.usedColorCount}   OKLab ${stats.meanColorErrorOklab.toFixed(3)}   ΔE00 ${(stats.meanColorErrorDeltaE00 ?? 0).toFixed(2)}/${(stats.percentile95ColorErrorDeltaE00 ?? 0).toFixed(2)}   单格 ${stats.singletonComponentCount}   ${Math.round(tile.elapsed)} ms`,
      x,
      y + COLUMN + 18
    )
  })
  const outName = name.replace(/\.[^.]+$/, '')
  await writeFile(join(outDir, `${outName}-${longSide}.png`), sheet.toBuffer('image/png'))
  console.log(`写入 ${join(outDir, `${outName}-${longSide}.png`)}`)
}

await writeFile(join(outDir, `metrics-${longSide}-${paletteId}.json`), JSON.stringify(metrics, null, 2))
const pad = (value, length) => String(value).padEnd(length)
console.log(
  `\n${pad('图片', 16)}${pad('风格', 9)}${pad('选中', 5)}${pad('使用', 5)}${pad('OKLab均', 9)}${pad('p95', 8)}${pad('ΔE00', 7)}${pad('单格', 5)}${pad('空白', 6)}ms`
)
for (const row of metrics) {
  console.log(
    `${pad(row.file.slice(0, 14), 16)}${pad(row.style, 9)}${pad(row.selectedColors, 5)}${pad(row.usedColors, 5)}${pad(row.meanError.toFixed(4), 9)}${pad(row.p95Error.toFixed(4), 8)}${pad(row.meanDeltaE00.toFixed(2), 7)}${pad(row.singletons, 5)}${pad(row.blankCells, 6)}${row.elapsedMs}`
  )
}
if (failures) {
  console.error(`${failures} 个组合失败`)
  process.exitCode = 1
}

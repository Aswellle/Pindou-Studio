/**
 * 像素网格量化流水线:只做编排,具体算法在 pixelGridQuantizer 的纯函数里。
 *
 * Worker 负责源图、背景检测与风格变换;这里接收已经变换好的 feature 与
 * 当前品牌色卡,按预设的阶段列表完成子集选择、代价、分配、抖动、优化、
 * 清理与统计。Golden 测试可以直接复用同一入口。
 */

import {
  applyStyleDithering,
  assignLabels,
  buildDataCosts,
  cleanupConservative,
  computeStatistics,
  optimizeLabels,
  PIXEL_BLANK,
  selectBeadPaletteSubset,
} from './pixelGridQuantizer.js'

export function runPixelArtEngine({ features, palette, settings, pipeline, maxColors, onStage = () => {} }) {
  const threshold = settings.alphaBlankThreshold
  const stages = new Set(pipeline)
  const subset = selectBeadPaletteSubset(features, palette, maxColors, {
    alphaBlankThreshold: threshold,
  })
  onStage('palette')
  const paletteCount = subset.colors.length
  let labels = new Uint16Array(features.cellCount).fill(PIXEL_BLANK)
  let costs = new Float32Array(0)
  if (paletteCount > 0) {
    costs = buildDataCosts(features, subset.oklab, { alphaBlankThreshold: threshold })
    labels = assignLabels(features, costs, paletteCount, { alphaBlankThreshold: threshold })
    onStage('assign')
    if (stages.has('dither')) {
      labels = applyStyleDithering(labels, features, subset.oklab, costs, settings, {
        alphaBlankThreshold: threshold,
      })
      onStage('dither')
    }
    if (stages.has('optimize')) {
      labels = optimizeLabels(labels, costs, features, subset.oklab, settings, {
        alphaBlankThreshold: threshold,
      }).labels
      onStage('optimize')
    }
    if (stages.has('cleanup')) {
      labels = cleanupConservative(labels, costs, features, settings, {
        alphaBlankThreshold: threshold,
      }).labels
      onStage('cleanup')
    }
  }
  const statistics = computeStatistics(labels, subset.colors, features, costs)
  onStage('validate')
  return { labels, colors: subset.colors, costs, statistics }
}

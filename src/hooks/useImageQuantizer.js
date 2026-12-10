import { useState, useCallback, useEffect, useRef } from 'react'
import { getPalette } from '../data/palettes'
import {
  getPixelStylePreset,
  resolvePixelStyleSourceSize,
} from '../services/imageStyles/pixelStylePresets.js'
import { pixelStyleFingerprintForSettings } from '../services/imageStyles/pixelStyleFingerprintForSettings.js'
import { isSvgFile, ensureSvgSize } from '../utils/imageGuard'

/**
 * 取消 Q 版任务后等待 Worker 回 CANCELLED 的宽限期。正常情况下 Worker 在下一个
 * 时间片(约一个 COOPERATIVE_BUDGET_MS 加一个检查点)内就会回应;超过这个时间
 * 说明它卡在不可中断的同步段里,直接强制终止,不让它继续占用 CPU 与内存。
 */
export const CANCEL_GRACE_MS = 1000

// 任务身份:请求 ID 全局唯一;源图 revision 跟随文件对象,同一个文件只换设置
// 重新生成时保持不变,重新上传(新的 File 对象)才递增。
let requestSequence = 0
let sourceSequence = 0
const sourceRevisions = new WeakMap()

function nextRequestId() {
  requestSequence += 1
  return `iq-${requestSequence}`
}

function sourceRevisionOf(file) {
  if (!file || typeof file !== 'object') return 0
  let revision = sourceRevisions.get(file)
  if (revision === undefined) {
    sourceSequence += 1
    revision = sourceSequence
    sourceRevisions.set(file, revision)
  }
  return revision
}

// 每个 Worker 只收尾一次:宽限期到了强制终止之后,迟到的回执或结果不会再碰它。
function settleWorker(job) {
  if (job.settled) return
  job.settled = true
  clearTimeout(job.cancelTimer)
  job.worker?.terminate()
}

/**
 * 任务结束后的 Worker 收尾。photo 任务一直是同步处理,只能立即终止;
 * Q 版任务在块间让出事件循环,先发 CANCEL 让它自己收尾并回 CANCELLED,
 * 宽限期内没有回应再强制终止。
 */
function releaseWorker(job) {
  const worker = job.worker
  if (!worker) return
  if (job.requestId === null) {
    worker.terminate()
    return
  }
  job.cancelTimer = setTimeout(() => settleWorker(job), CANCEL_GRACE_MS)
  try {
    worker.postMessage({ type: 'CANCEL', payload: { requestId: job.requestId } })
  } catch {
    settleWorker(job)
  }
}

export function useImageQuantizer() {
  const [isProcessing, setIsProcessing] = useState(false)
  const [progress, setProgress] = useState(0)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const activeJob = useRef(null)
  const generation = useRef(0)

  const stopJob = useCallback(() => {
    const job = activeJob.current
    if (!job) return
    activeJob.current = null // 解码和 Worker 消息均按任务身份检查，迟到的回调不改状态。
    job.controller.abort()
    job.reject(new Error('CANCELLED'))
    releaseWorker(job)
  }, [])

  useEffect(() => stopJob, [stopJob])

  const quantize = useCallback(
    (imageFile, options = {}) => {
      const renderMode = options.renderMode === 'chibi' ? 'chibi' : 'photo'
      const preset = renderMode === 'chibi' ? getPixelStylePreset(options.pixelStyle) : null
      const {
        gridSize = 29,
        gridWidth,
        gridHeight,
        maxColors = preset?.defaultMaxColors ?? 29,
        paletteId = 'perler',
        dithering = 'none',
        brightness = 0,
        contrast = 0,
        highQuality = true,
        qualityMode = null,
        removeBackground = true,
        backgroundTolerance = null,
        colorSpace = 'lab',
        imageMode = 'auto',
        randomSeed = null,
      } = options
      const outW = gridWidth || gridSize
      const outH = gridHeight || gridSize
      const palette = getPalette(paletteId)
      // 指纹必须与 Worker 内部用同一组字段计算;maxColors 先按色卡容量收敛,
      // 否则调用方传入超量色数时两边会得到不同结果。seed 同理:Worker 用
      // randomSeed 参与指纹,这里漏传会让非 0 seed 的结果被判成过期。
      const seed = Number.isFinite(randomSeed) ? randomSeed : 0
      const settingsFingerprint = preset
        ? pixelStyleFingerprintForSettings({
            styleId: preset.id,
            gridWidth: outW,
            gridHeight: outH,
            paletteId,
            maxColors: Math.max(1, Math.min(maxColors, palette.colors.length)),
            brightness: Number.isFinite(brightness) ? brightness : 0,
            contrast: Number.isFinite(contrast) ? contrast : 0,
            removeBackground,
            backgroundTolerance,
            seed,
          })
        : null

      stopJob()
      setIsProcessing(true)
      setProgress(0)
      setResult(null)
      setError(null)
      // 每次生成都推进一代;结果必须同时匹配请求 ID、代次、源图与设置指纹。
      generation.current += 1
      const identity = preset
        ? {
            requestId: nextRequestId(),
            generationRevision: generation.current,
            sourceRevision: sourceRevisionOf(imageFile),
          }
        : { requestId: null, generationRevision: null, sourceRevision: null }

      return new Promise((resolve, reject) => {
        const job = { controller: new AbortController(), reject, worker: null, ...identity }
        activeJob.current = job
        const finish = () => {
          activeJob.current = null
          settleWorker(job)
          setIsProcessing(false)
        }
        const fail = error => {
          if (activeJob.current !== job) return
          finish()
          setError(error.message)
          reject(error)
        }
        const run = async () => {
          const img = await loadImageNormalized(imageFile, job.controller.signal)
          if (activeJob.current !== job) return

          // Photo 保留原先的尺寸预算与取整；极窄图片的短边至少为一个像素。
          const budget = preset
            ? resolvePixelStyleSourceSize(outW, outH, preset.id)
            : Math.min(Math.max(outW, outH) * 49, 3000)
          const longest = Math.max(img.width, img.height)
          const scale = Math.min(budget, longest) / longest
          const scaledWidth = Math.max(1, Math.round(img.width * scale))
          const scaledHeight = Math.max(1, Math.round(img.height * scale))
          const canvas = document.createElement('canvas')
          canvas.width = scaledWidth
          canvas.height = scaledHeight
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('Image canvas unavailable')
          ctx.imageSmoothingEnabled = true
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(img, 0, 0, scaledWidth, scaledHeight)

          const pixelBuffer = ctx.getImageData(0, 0, scaledWidth, scaledHeight).data.buffer
          const worker = new Worker(new URL('../workers/imageQuantizer.worker.js', import.meta.url), {
            type: 'module',
          })
          job.worker = worker
          worker.onmessage = ({ data }) => {
            if (data.type === 'CANCELLED') {
              // 只有本次取消对应的回执才收尾;错配或迟到的回执不碰别的任务。
              if (activeJob.current !== job && data.requestId === job.requestId) settleWorker(job)
              return
            }
            if (activeJob.current !== job) return
            if ((data.requestId ?? null) !== job.requestId) {
              fail(new Error('Invalid quantization request'))
              return
            }
            if (data.type === 'PROGRESS') setProgress(data.progress)
            else if (data.type === 'ERROR') fail(new Error(data.error))
            else if (data.type === 'COMPLETE') {
              try {
                if (
                  job.requestId !== null &&
                  (data.generationRevision !== job.generationRevision ||
                    data.sourceRevision !== job.sourceRevision)
                ) {
                  throw new Error('Invalid quantization revision')
                }
                if (preset && data.payload.settingsFingerprint !== settingsFingerprint) {
                  throw new Error('Invalid quantization fingerprint')
                }
                const decoded = decodeResult(data.payload)
                finish()
                setResult(decoded)
                resolve(decoded)
              } catch (error) {
                fail(error)
              }
            }
          }
          worker.onerror = event => fail(new Error(event.message || 'Image Worker failed'))
          worker.onmessageerror = () => fail(new Error('Invalid image Worker message'))
          worker.postMessage(
            {
              type: 'QUANTIZE',
              payload: {
                imageData: { width: scaledWidth, height: scaledHeight, data: pixelBuffer },
                gridSize,
                gridWidth: outW,
                gridHeight: outH,
                maxColors,
                paletteColors: palette.colors,
                paletteId,
                settingsFingerprint,
                dithering,
                brightness,
                contrast,
                highQuality,
                qualityMode,
                removeBackground,
                colorSpace,
                imageMode,
                randomSeed,
                renderMode,
                pixelStyle: preset?.id ?? null,
                // Q 版任务的请求携带任务身份与背景容差;Worker 在终态消息里原样带回
                // 身份供核对。photo 请求的 payload 保持原样。
                ...(preset
                  ? {
                      requestId: job.requestId,
                      generationRevision: job.generationRevision,
                      sourceRevision: job.sourceRevision,
                      backgroundTolerance,
                    }
                  : {}),
              },
            },
            [pixelBuffer]
          )
        }
        run().catch(fail)
      })
    },
    [stopJob]
  )

  const cancel = useCallback(() => {
    stopJob()
    setIsProcessing(false)
    setProgress(0)
  }, [stopJob])

  const reset = useCallback(() => {
    cancel()
    setResult(null)
    setError(null)
  }, [cancel])

  return { isProcessing, progress, result, error, quantize, cancel, reset }
}

function decodeResult({ indexBuffer, width, height, quantizedColors, BLANK_MARKER = 0xffff, ...metadata }) {
  const indices = new Uint16Array(indexBuffer)
  if (indices.length !== width * height) throw new Error('Invalid quantization result size')
  const canvasData = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      const index = indices[y * width + x]
      if (index === BLANK_MARKER) return null
      const color = quantizedColors[index]
      if (!color) throw new Error('Invalid quantization result color')
      return color.id
    })
  )
  return { canvasData, width, height, quantizedColors, ...metadata }
}

function loadImage(file, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('CANCELLED'))
      return
    }
    const img = new Image()
    const url = URL.createObjectURL(file)
    const cleanup = () => {
      signal.removeEventListener('abort', abort)
      img.onload = null
      img.onerror = null
      URL.revokeObjectURL(url)
    }
    const abort = () => {
      cleanup()
      img.removeAttribute('src')
      reject(new Error('CANCELLED'))
    }
    signal.addEventListener('abort', abort, { once: true })
    img.onload = () => {
      cleanup()
      resolve(img)
    }
    img.onerror = () => {
      cleanup()
      reject(new Error('图片加载失败'))
    }
    img.src = url
  })
}

// SVG 若只有 viewBox，先补显式尺寸；其他格式不读全文、不产生额外拷贝。
async function loadImageNormalized(file, signal) {
  if (!isSvgFile(file)) return loadImage(file, signal)
  let text
  try {
    text = await file.text()
  } catch {
    return loadImage(file, signal)
  }
  if (signal.aborted) throw new Error('CANCELLED')
  const patched = ensureSvgSize(text)
  return loadImage(patched === text ? file : new Blob([patched], { type: 'image/svg+xml' }), signal)
}

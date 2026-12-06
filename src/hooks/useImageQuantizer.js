import { useState, useCallback, useRef } from 'react'
import { getPalette } from '../data/palettes'
import { isSvgFile, ensureSvgSize } from '../utils/imageGuard'

export function useImageQuantizer() {
  const [isProcessing, setIsProcessing] = useState(false)
  const [progress, setProgress] = useState(0)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const workerRef = useRef(null)
  const genRef = useRef(0) // 量化代次:过期 worker 的消息一律丢弃
  const pendingRejectRef = useRef(null) // 当前挂起 Promise 的 reject,cancel 时解开

  const quantize = useCallback(async (imageFile, options) => {
    const {
      gridSize = 29, // 向后兼容：正方形
      gridWidth, // Phase 3: 非正方形宽
      gridHeight, // Phase 3: 非正方形高
      maxColors = 29,
      paletteId = 'perler',
      dithering = 'none', // 'none' | 'floyd-steinberg' | 'ordered'
      brightness = 0,
      contrast = 0,
      highQuality = true,
      qualityMode = null,
      removeBackground = true,
      colorSpace = 'lab',
      imageMode = 'auto',
      randomSeed = null,
    } = options

    const outW = gridWidth || gridSize
    const outH = gridHeight || gridSize

    setIsProcessing(true)
    setProgress(0)
    setResult(null)
    setError(null)

    try {
      const img = await loadImageNormalized(imageFile)

      // Phase 6.3: 源分辨率提升 25→49 (7×7 per cell)，与专业站对齐
      // 上限 3000px 防止大图内存爆炸
      const minSourcePerCell = 49
      const maxSourceSize = 3000
      const targetSourceSize = Math.min(
        Math.max(outW, outH) * minSourcePerCell,
        maxSourceSize,
        Math.max(img.width, img.height)
      )
      const scale = targetSourceSize / Math.max(img.width, img.height)
      const scaledWidth = Math.round(img.width * scale)
      const scaledHeight = Math.round(img.height * scale)

      const canvas = document.createElement('canvas')
      canvas.width = scaledWidth
      canvas.height = scaledHeight
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, 0, 0, scaledWidth, scaledHeight)

      const imageData = ctx.getImageData(0, 0, scaledWidth, scaledHeight)

      // Phase 2: 使用 Transferable ArrayBuffer 传输（零拷贝）
      // getImageData 返回全新缓冲,直接 transfer 即可(无需 slice 复制)
      const pixelBuffer = imageData.data.buffer

      const palette = getPalette(paletteId)
      const paletteColors = palette.colors

      // 终止上一个 worker:连续快速量化时旧 COMPLETE 会晚到覆盖新结果,旧 worker 连同转移缓冲一起泄漏
      if (workerRef.current) workerRef.current.terminate()
      const gen = ++genRef.current

      workerRef.current = new Worker(new URL('../workers/imageQuantizer.worker.js', import.meta.url), {
        type: 'module',
      })

      return new Promise((resolve, reject) => {
        pendingRejectRef.current = reject
        workerRef.current.onmessage = e => {
          const { type, progress: prog, payload, error: err } = e.data
          if (gen !== genRef.current) return // 过期代次的消息直接丢弃

          if (type === 'PROGRESS') {
            setProgress(prog)
          } else if (type === 'COMPLETE') {
            // 将 Transferable 索引格式还原为 canvasData 二维数组，保持上游 API 不变
            const {
              indexBuffer,
              width,
              height,
              quantizedColors,
              colorStats,
              BLANK_MARKER,
              detectedType,
              requestedMode,
              effectiveMaxColors,
              effectiveDithering,
              qualityMode: effectiveQualityMode,
            } = payload
            const indices = new Uint16Array(indexBuffer)
            const BLANK = BLANK_MARKER ?? 0xffff

            const canvasData = new Array(height)
            for (let y = 0; y < height; y++) {
              const row = new Array(width)
              for (let x = 0; x < width; x++) {
                const idx = indices[y * width + x]
                row[x] = idx === BLANK ? null : quantizedColors[idx].id
              }
              canvasData[y] = row
            }

            const compatPayload = {
              canvasData,
              colorStats,
              quantizedColors,
              width,
              height,
              detectedType,
              requestedMode,
              effectiveMaxColors,
              effectiveDithering,
              qualityMode: effectiveQualityMode,
            }
            setResult(compatPayload)
            setIsProcessing(false)
            workerRef.current.terminate()
            workerRef.current = null
            pendingRejectRef.current = null
            resolve(compatPayload)
          } else if (type === 'ERROR') {
            setError(err)
            setIsProcessing(false)
            workerRef.current.terminate()
            workerRef.current = null
            pendingRejectRef.current = null
            reject(new Error(err))
          }
        }

        workerRef.current.onerror = err => {
          if (gen !== genRef.current) return
          setError(err.message)
          setIsProcessing(false)
          workerRef.current.terminate()
          workerRef.current = null
          pendingRejectRef.current = null
          reject(err)
        }

        // Phase 2: Transferable 传输 — pixelBuffer 所有权转移给 worker
        workerRef.current.postMessage(
          {
            type: 'QUANTIZE',
            payload: {
              imageData: {
                width: scaledWidth,
                height: scaledHeight,
                data: pixelBuffer, // ArrayBuffer（Transferable）
              },
              gridSize, // 向后兼容
              gridWidth: outW,
              gridHeight: outH,
              maxColors,
              paletteColors,
              dithering,
              brightness,
              contrast,
              highQuality,
              qualityMode,
              removeBackground,
              colorSpace,
              imageMode,
              randomSeed,
            },
          },
          [pixelBuffer] // Transferable list — 零拷贝
        )
      })
    } catch (err) {
      setError(err.message)
      setIsProcessing(false)
      throw err
    }
  }, [])

  const cancel = useCallback(() => {
    genRef.current++ // 使当前代次消息全部过期
    if (workerRef.current) {
      workerRef.current.terminate()
      workerRef.current = null
    }
    // 解开悬挂的 quantize Promise(此前 cancel 后 await 永久悬挂)
    pendingRejectRef.current?.(new Error('CANCELLED'))
    pendingRejectRef.current = null
    setIsProcessing(false)
    setProgress(0)
  }, [])

  const reset = useCallback(() => {
    setResult(null)
    setError(null)
    setProgress(0)
  }, [])

  return {
    isProcessing,
    progress,
    result,
    error,
    quantize,
    cancel,
    reset,
  }
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    } // 解码完成后释放,不泄漏 URL 注册项
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('图片加载失败'))
    } // 包装错误,避免 err.message undefined
    img.src = url
  })
}

/**
 * 解码入口:SVG 先补显式尺寸再解码。
 *
 * 只带 viewBox 的 SVG 在 `<img>` 里没有固有尺寸,浏览器按 300×150 渲染 ——
 * 矢量图纸会被压成 300px 宽,逐格采样时每格不到 1.5px,识别必然失败。
 * 非 SVG 直接原样解码,不读全文、不产生额外拷贝。
 */
async function loadImageNormalized(file) {
  if (!isSvgFile(file)) return loadImage(file)
  let text
  try {
    text = await file.text()
  } catch {
    return loadImage(file) // 读不出全文就按原样试一次,让解码阶段自己报错
  }
  const patched = ensureSvgSize(text)
  if (patched === text) return loadImage(file)
  return loadImage(new Blob([patched], { type: 'image/svg+xml' }))
}

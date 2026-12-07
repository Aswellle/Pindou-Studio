import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import BackButton from '../BackButton'
import { useImageQuantizer } from '../../hooks/useImageQuantizer'
import { useScrollLock } from '../../hooks/useScrollLock'
import { useDialogA11y } from '../../hooks/useDialogA11y'
import { getPalette, PALETTE_LIST } from '../../data/palettes'
import { recommendGridSize, suggestMaxColorsForGrid } from '../../utils/autoGrid'
import { checkImageFile, checkImagePixels, readImageHead, isHeicFile } from '../../utils/imageGuard'
import { heicToPngBlob } from '../../utils/imageFormats'
import { DEFAULT_PIXEL_STYLE, getPixelStylePreset } from '../../services/imageStyles/pixelStylePresets.js'
import { pixelStyleFingerprintForSettings } from '../../services/imageStyles/pixelStyleFingerprintForSettings.js'
import { BACKGROUND_TOLERANCE_RANGE } from '../../services/imageStyles/backgroundMask.js'
import { createGenerationRecord } from '../../services/project/generationRecord.js'
import { PixelStylePicker, QuantizerModeSwitch } from './PixelStyleControls'
import './ImageQuantizer.css'

// 拟真珠子渲染 — 径向渐变 + 高光 + 中心孔
function drawBeadPreview(ctx, cx, cy, radius, hexColor) {
  const r = parseInt(hexColor.slice(1, 3), 16)
  const g = parseInt(hexColor.slice(3, 5), 16)
  const b = parseInt(hexColor.slice(5, 7), 16)
  const lighten = (c, f) => Math.min(255, Math.round(c + (255 - c) * f))
  const darken = (c, f) => Math.max(0, Math.round(c * (1 - f)))
  const highlight = `rgb(${lighten(r, 0.35)},${lighten(g, 0.35)},${lighten(b, 0.35)})`
  const shadow = `rgb(${darken(r, 0.18)},${darken(g, 0.18)},${darken(b, 0.18)})`

  const grad = ctx.createRadialGradient(cx - radius * 0.25, cy - radius * 0.25, radius * 0.05, cx, cy, radius)
  grad.addColorStop(0, highlight)
  grad.addColorStop(0.5, hexColor)
  grad.addColorStop(1.0, shadow)

  ctx.beginPath()
  ctx.arc(cx, cy, radius, 0, Math.PI * 2)
  ctx.fillStyle = grad
  ctx.fill()

  // 月牙形高光
  if (radius >= 3) {
    ctx.beginPath()
    ctx.arc(cx - radius * 0.28, cy - radius * 0.28, radius * 0.28, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255,255,255,0.38)'
    ctx.fill()
  }

  // 中心孔（珠子特征）
  if (radius >= 5) {
    ctx.beginPath()
    ctx.arc(cx, cy, radius * 0.14, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(${darken(r, 0.3)},${darken(g, 0.3)},${darken(b, 0.3)},0.7)`
    ctx.fill()
  }
}

/**
 * 放大查看画布 — 大尺寸纯色方块渲染 + pixelated 保持锐利。
 * 默认预览是拟真圆珠(渐变),放大看会有渐变过渡带的"模糊"观感;
 * 放大模式用每格一个纯色块(无渐变),放大后每颗珠子颜色清晰锐利。
 */
function ZoomPreviewCanvas({ result, resolveHex }) {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || !result) return
    const w0 = result.width
    const h0 = result.height
    const cell = Math.min(16, Math.floor(1600 / Math.max(w0, h0))) // 每格 ≤16px,长边 ≤1600px
    const w = w0 * cell
    const h = h0 * cell
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#e8e8e8'
    ctx.fillRect(0, 0, w, h)
    for (let y = 0; y < h0; y++) {
      for (let x = 0; x < w0; x++) {
        const hex = resolveHex(result.canvasData[y]?.[x])
        if (hex) {
          ctx.fillStyle = hex
          ctx.fillRect(x * cell, y * cell, cell, cell)
        }
      }
    }
  }, [result, resolveHex])
  return <canvas ref={ref} style={{ imageRendering: 'pixelated', maxWidth: '95vw', maxHeight: '85vh' }} />
}

const GRID_PRESETS = [
  { key: 'auto', w: null, h: null, auto: true },
  { key: '29x29', w: 29, h: 29 },
  { key: '57x57', w: 57, h: 57 },
  { key: '114x114', w: 114, h: 114 },
  { key: '140x140', w: 140, h: 140 },
  { key: '57x29', w: 57, h: 29 },
  { key: '29x57', w: 29, h: 57 },
  { key: 'aspect', w: null, h: null, aspect: true },
  { key: 'custom', w: null, h: null },
]

// 图片解码 → 缩到 ≤96px 采样 → 内容分析推荐网格（DOM 依赖，纯分析在 utils/autoGrid）
// sourceWidth/Height 传原图尺寸：封顶与宽高比必须基于原图，而非采样画布
function analyzeImageElement(img) {
  const maxSide = 96
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
  const w = Math.max(1, Math.round(img.width * scale))
  const h = Math.max(1, Math.round(img.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  ctx.drawImage(img, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h)
  return recommendGridSize({ data, width: w, height: h, sourceWidth: img.width, sourceHeight: img.height })
}

function isResultCurrent(result, current, generated) {
  // 指纹覆盖引擎/风格版本、色卡 revision 与规范化参数;identity 与逐字段比较
  // 继续保留,三者同时匹配才算当前结果。
  const fingerprint =
    current.renderMode === 'chibi'
      ? pixelStyleFingerprintForSettings({
          styleId: current.pixelStyle,
          gridWidth: current.gridWidth,
          gridHeight: current.gridHeight,
          paletteId: current.paletteId,
          maxColors: current.maxColors,
          brightness: current.brightness,
          contrast: current.contrast,
          removeBackground: current.removeBackground,
          backgroundTolerance: current.backgroundTolerance,
        })
      : null
  return Boolean(
    result &&
      generated?.result === result &&
      (result.renderMode ?? 'photo') === current.renderMode &&
      (result.pixelStyle ?? null) === current.pixelStyle &&
      result.width === current.gridWidth &&
      result.height === current.gridHeight &&
      Object.keys(current).every(key => current[key] === generated.settings[key]) &&
      (fingerprint === null || result.settingsFingerprint === fingerprint)
  )
}

export default function ImageQuantizer({ onApply, onEnterEditor, onClose }) {
  const { t } = useTranslation()
  const {
    isProcessing,
    progress,
    result,
    error,
    quantize,
    cancel,
    reset: resetQuantizer,
  } = useImageQuantizer()
  const [zoomPreview, setZoomPreview] = useState(false)

  // iOS Safari 键盘弹起时锁定背景滚动,避免 visual viewport 偏移把浮层推走
  // (统一滚动锁:与其他弹层叠加时按引用计数释放)
  useScrollLock(true)

  // 品牌 ID → hex 查找表(预览与放大查看共用)
  const resultColorMap = useMemo(() => {
    const m = {}
    if (result?.quantizedColors) {
      for (const c of result.quantizedColors) m[c.id] = c.hex || c.id
    }
    return m
  }, [result])

  // 只放行合法 hex(品牌 ID 与 '#xyz' 都会污染 canvas fillStyle → 渲染黑块)
  const resolveHex = useCallback(
    v => {
      if (!v) return null
      if (typeof v === 'string' && v.startsWith('#')) {
        const test = parseInt(v.slice(1), 16)
        return Number.isNaN(test) ? null : v
      }
      const resolved = resultColorMap[v]
      if (resolved && typeof resolved === 'string' && resolved.startsWith('#')) {
        const test = parseInt(resolved.slice(1), 16)
        return Number.isNaN(test) ? null : resolved
      }
      return null
    },
    [resultColorMap]
  )

  const [selectedPalette, setSelectedPalette] = useState('perler')
  const [gridPreset, setGridPreset] = useState('auto')
  const [gridWidth, setGridWidth] = useState(29)
  const [gridHeight, setGridHeight] = useState(29)
  const [imageAspectRatio, setImageAspectRatio] = useState(1)
  const [longSide, setLongSide] = useState(57)
  const [maxColors, setMaxColors] = useState(12)
  const [hasUserTouchedMaxColors, setHasUserTouchedMaxColors] = useState(false)
  const [renderMode, setRenderMode] = useState('photo')
  const [pixelStyle, setPixelStyle] = useState(DEFAULT_PIXEL_STYLE)
  const [chibiMaxColors, setChibiMaxColors] = useState(null)
  const [dithering, setDithering] = useState('auto')
  const [colorSpace, setColorSpace] = useState('lab')
  const [brightness, setBrightness] = useState(0)
  const [contrast, setContrast] = useState(0)
  const [removeBackground, setRemoveBackground] = useState(true)
  const [backgroundTolerance, setBackgroundTolerance] = useState(BACKGROUND_TOLERANCE_RANGE.default)
  const [qualityMode, setQualityMode] = useState('fine')
  const [imageMode, setImageMode] = useState('auto')
  const [autoSuggest, setAutoSuggest] = useState(null)
  const [previewUrl, setPreviewUrl] = useState(null)
  const [fileError, setFileError] = useState('') // 选图被门控拦下时的可见提示(i18n 文案)
  // 任一重置路径(重新上传/重新选图)都清掉选图提示,避免旧提示残留
  const reset = useCallback(() => {
    setFileError('')
    resetQuantizer()
  }, [resetQuantizer])
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false)
  const [generated, setGenerated] = useState(null)
  const [moreActionsOpen, setMoreActionsOpen] = useState(false)
  const [isDragActive, setIsDragActive] = useState(false)

  const fileInputRef = useRef(null)
  const uploadRef = useRef(null)
  const uploadRequest = useRef(0)
  const resultPreviewRef = useRef(null)
  const resultCanvasRef = useRef(null)

  // 浮层可访问性(规格 08 §5):本页自身是路由页面(不承担 dialog 语义),
  // 但页内两个浮层需要 —— 未保存确认框与放大查看。
  // 未保存更改必须显式选择「继续编辑」或「丢弃并关闭」:遮罩与 Escape 都不关闭,
  // 避免用户随手点空白处就离开,误以为更改还在。
  const { ref: unsavedRef, dialogProps: unsavedDialogProps } = useDialogA11y({
    open: showUnsavedDialog,
    onClose: () => setShowUnsavedDialog(false),
    label: t('quantizer.unsavedTitle'),
    role: 'alertdialog',
    dismissible: false,
  })
  const { ref: zoomRef, dialogProps: zoomDialogProps } = useDialogA11y({
    open: !!zoomPreview,
    onClose: () => setZoomPreview(false),
    label: t('quantizer.zoomPreview'),
  })

  // 结果预览画布：按可用容器尺寸自适应格子大小并重绘。
  // 桌面工作台里左栏高度由视口决定，固定 480px 长边会撑破栏宽/栏高，
  // 因此改成「实测容器 → 计算整数格子 → 绘制」，容器尺寸变化时用 ResizeObserver 重绘。
  useEffect(() => {
    const host = resultPreviewRef.current
    const canvas = resultCanvasRef.current
    if (!host || !canvas || !result?.canvasData) return

    const paint = () => {
      const { width: displayWidth, height: displayHeight } = result
      if (!displayWidth || !displayHeight) return

      // 桌面：栏位有确定高度，用实测值；窄屏：.result-preview 高度由画布撑开(循环依赖),
      // 改用视口预算封顶,保证长图不把页面撑出屏幕
      const widthBudget = host.clientWidth > 40 ? host.clientWidth : 480
      const heightBudget =
        host.clientHeight > 40 ? host.clientHeight : Math.min(560, Math.round(window.innerHeight * 0.5))

      const pixelArt = result.renderMode === 'chibi'
      const cellSize = Math.max(
        pixelArt ? 1 : 2,
        Math.min(10, Math.floor(Math.min(widthBudget / displayWidth, heightBudget / displayHeight)))
      )
      const cssW = displayWidth * cellSize
      const cssH = displayHeight * cellSize
      const dpr = Math.min(window.devicePixelRatio || 1, 2)

      canvas.width = cssW * dpr
      canvas.height = cssH * dpr
      canvas.style.width = `${cssW}px`
      canvas.style.height = `${cssH}px`

      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (!pixelArt) {
        ctx.fillStyle = '#e8e8e8'
        ctx.fillRect(0, 0, cssW, cssH)
      }

      for (let y = 0; y < displayHeight; y++) {
        for (let x = 0; x < displayWidth; x++) {
          const hex = resolveHex(result.canvasData[y]?.[x])
          if (!hex) continue
          if (pixelArt) {
            ctx.fillStyle = hex
            ctx.fillRect(x * cellSize, y * cellSize, cellSize, cellSize)
          } else {
            const cx = x * cellSize + cellSize / 2
            const cy = y * cellSize + cellSize / 2
            drawBeadPreview(ctx, cx, cy, Math.max(cellSize / 2 - 0.5, 1), hex)
          }
        }
      }
    }

    paint()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(paint)
    observer.observe(host)
    return () => observer.disconnect()
  }, [result, resolveHex])

  // 尺寸变化时自动同步推荐值（仅在用户未手动调整时）— 按网格长边分档（文档 §二十七）
  useEffect(() => {
    if (!hasUserTouchedMaxColors) {
      setMaxColors(suggestMaxColorsForGrid(gridWidth, gridHeight))
    }
  }, [gridWidth, gridHeight, hasUserTouchedMaxColors])

  // 自动尺寸模式 — 上传图片后按内容分析推荐网格，用户无需自己挑选尺寸
  useEffect(() => {
    if (gridPreset !== 'auto' || !autoSuggest) return
    setGridWidth(autoSuggest.gridWidth)
    setGridHeight(autoSuggest.gridHeight)
  }, [gridPreset, autoSuggest])

  // 按原图比例模式 — longSide / 宽高比变化时实时更新 gridWidth/gridHeight
  useEffect(() => {
    if (gridPreset !== 'aspect') return
    if (imageAspectRatio >= 1) {
      setGridWidth(longSide)
      setGridHeight(Math.max(9, Math.round(longSide / imageAspectRatio)))
    } else {
      setGridHeight(longSide)
      setGridWidth(Math.max(9, Math.round(longSide * imageAspectRatio)))
    }
  }, [gridPreset, longSide, imageAspectRatio])

  const isChibi = renderMode === 'chibi'
  const palette = getPalette(selectedPalette)
  const maxStyleColors = Math.min(96, palette.colors.length)
  const activeMaxColors = isChibi
    ? Math.min(maxStyleColors, chibiMaxColors ?? getPixelStylePreset(pixelStyle).defaultMaxColors)
    : maxColors
  const currentSettings = {
    previewUrl,
    paletteId: selectedPalette,
    gridWidth,
    gridHeight,
    maxColors: activeMaxColors,
    dithering: isChibi ? 'none' : dithering,
    // 色彩还原与质量只属于照片管线:Q 版引擎不消费这两项(指纹也不含),
    // 归一化成固定值,避免改动了不起作用的控件把当前结果误判成过期。
    colorSpace: isChibi ? 'lab' : colorSpace,
    brightness,
    contrast,
    removeBackground,
    // 背景容差:只在 Q 版且开启背景移除时由界面调节;photo 模式恒为默认值,不参与其结果。
    backgroundTolerance: isChibi ? backgroundTolerance : BACKGROUND_TOLERANCE_RANGE.default,
    qualityMode: isChibi ? 'fine' : qualityMode,
    imageMode: isChibi ? 'auto' : imageMode,
    renderMode,
    pixelStyle: isChibi ? pixelStyle : null,
  }
  const stale = Boolean(result && !isResultCurrent(result, currentSettings, generated))
  const resultIsChibi = result?.renderMode === 'chibi'
  const resultColors = Object.values(result?.colorStats ?? {})
  const totalBeads = resultColors.reduce((total, count) => total + count, 0)
  const blankCells = result?.blankCells ?? (result ? result.width * result.height - totalBeads : 0)
  const emptyResult = Boolean(result && totalBeads === 0)

  useEffect(() => {
    if (!generated || generated.result !== result || !resultIsChibi) return
    // 单列时结果在全部设置之后，生成完先展示图纸。
    if (window.matchMedia?.('(max-width: 980px)')?.matches) {
      resultPreviewRef.current?.closest('.result-section')?.scrollIntoView?.({ block: 'start' })
    }
  }, [generated, result, resultIsChibi])

  const releaseUpload = useCallback(() => {
    const upload = uploadRef.current
    uploadRef.current = null
    if (upload) URL.revokeObjectURL(upload.url)
  }, [])

  useEffect(
    () => () => {
      uploadRequest.current += 1
      releaseUpload()
    },
    [releaseUpload]
  )

  const handleClose = () => {
    if (result) setShowUnsavedDialog(true)
    else onClose()
  }

  const handleFullReset = () => {
    uploadRequest.current += 1
    releaseUpload()
    reset()
    setPreviewUrl(null)
    setGenerated(null)
    setZoomPreview(false)
    setMoreActionsOpen(false)
    setAutoSuggest(null)
    setImageMode('auto')
    setGridPreset('auto')
    setGridWidth(29)
    setGridHeight(29)
    setHasUserTouchedMaxColors(false)
    setChibiMaxColors(null)
  }

  // 旧图片的 onload 不能用来更新新图片的宽高比或推荐尺寸。
  useEffect(() => {
    if (!previewUrl) return
    const img = new Image()
    img.onload = () => {
      if (uploadRef.current?.url !== previewUrl) return
      setImageAspectRatio(img.width / img.height)
      try {
        setAutoSuggest(analyzeImageElement(img))
      } catch {
        // 分析失败不影响主流程：保持当前网格设置。
      }
    }
    img.src = previewUrl
    return () => {
      img.onload = null
    }
  }, [previewUrl])

  // 文件门控:选图(输入/拖放/粘贴)统一走这里 —— 类型 + 字节数 + 像素数三重校验,
  // 像素数在**解码前**用文件头判定(纯色像素画常"文件很小但像素极多",按字节数拦不住)。
  // 任一不过关都通过页面错误区给出可见提示,不再出现"点了没反应"。
  //
  // HEIC(iOS 相册默认格式)先转成 PNG 再预览:Chrome/Firefox 解不了 HEIC,
  // 直接塞给 <img> 会显示破图,而用户看到的是「图片加载失败」这种误导性提示。
  // PDF 不在这里支持 —— 它是图纸格式,走「导入图纸」路径更合适。
  const acceptFile = useCallback(
    async file => {
      if (isProcessing) return
      const request = ++uploadRequest.current
      const fileCode = checkImageFile(file)
      if (fileCode) {
        setFileError(t(`quantizer.errors.${fileCode}`, fileCode))
        return
      }
      let pixelCode = null
      // PNG/JPEG 只需文件头:IHDR 与绝大多数 JPEG 的 SOF 都在前 64KB 内;
      // SVG 读成全文文本才能拿到根元素尺寸(几 KB 的 SVG 可以声明上万像素,
      // 且根标签前可以塞超长注释把标签推到头部之外)
      const head = await readImageHead(file)
      if (request !== uploadRequest.current) return
      if (head) pixelCode = checkImagePixels(head)
      if (pixelCode) {
        setFileError(t(`quantizer.errors.${pixelCode}`, pixelCode))
        return
      }

      // HEIC 的像素数要解码后才知道,这里不预判;转换本身在 worker 之外、
      // 在预览之前完成,失败时给出明确的格式提示而不是「加载失败」。
      let source = file
      if (isHeicFile(file)) {
        try {
          source = await heicToPngBlob(file)
        } catch (e) {
          if (request !== uploadRequest.current) return
          const code = ['heicUnsupported', 'tooManyPixels'].includes(e?.message)
            ? e.message
            : 'heicDecodeFailed'
          setFileError(t(`quantizer.errors.${code}`, t('chartImport.decodeFailed')))
          return
        }
      }

      if (request !== uploadRequest.current) return
      const url = URL.createObjectURL(source)
      releaseUpload()
      uploadRef.current = { source, url }
      setPreviewUrl(url)
      setAutoSuggest(null)
      reset()
      setGenerated(null)
      setMoreActionsOpen(false)
    },
    [isProcessing, releaseUpload, reset, t]
  )

  const handleFileSelect = useCallback(
    e => {
      const file = e.target.files[0]
      if (file) acceptFile(file)
      e.target.value = '' // 允许重新选择同一个文件
    },
    [acceptFile]
  )

  const handleDrop = useCallback(
    e => {
      e.preventDefault()
      setIsDragActive(false)
      const file = e.dataTransfer.files[0]
      if (file) acceptFile(file)
    },
    [acceptFile]
  )

  const handleDragOver = useCallback(e => {
    e.preventDefault()
    setIsDragActive(true)
  }, [])

  const handleDragLeave = useCallback(e => {
    e.preventDefault()
    setIsDragActive(false)
  }, [])

  useEffect(() => {
    const handlePaste = event => {
      const target = event.target
      if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')) return
      const file = Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'))
      if (!file || isProcessing || showUnsavedDialog || zoomPreview) return
      event.preventDefault()
      acceptFile(file)
    }
    document.addEventListener('paste', handlePaste)
    return () => document.removeEventListener('paste', handlePaste)
  }, [acceptFile, isProcessing, showUnsavedDialog, zoomPreview])

  const handleGenerate = async () => {
    const upload = uploadRef.current
    if (!upload || isProcessing) return
    // 若用户在旧图仍显示时点生成，未完成的替换不应静默替换此次输入。
    uploadRequest.current += 1
    setGenerated(null)
    setFileError('')
    setMoreActionsOpen(false)
    try {
      const { previewUrl: url, ...options } = currentSettings
      const nextResult = await quantize(upload.source, {
        ...options,
        gridSize: Math.max(gridWidth, gridHeight),
        highQuality: qualityMode !== 'standard',
      })
      if (uploadRef.current?.url === url) setGenerated({ settings: currentSettings, result: nextResult })
    } catch (error) {
      // Hook 持有错误状态；主动取消不显示错误,其余失败留一条排查线索,
      // 否则指纹/revision 核对失败这类线上问题无迹可查。
      if (error?.message !== 'CANCELLED') console.warn('Quantization failed:', error)
    }
  }

  const handoff = callback => {
    if (!callback || isProcessing || emptyResult || !isResultCurrent(result, currentSettings, generated))
      return false
    callback(result.canvasData, {
      palette: generated.settings.paletteId,
      gridSize: Math.max(result.width, result.height),
      gridWidth: result.width,
      gridHeight: result.height,
      colorStats: result.colorStats,
      renderMode: result.renderMode ?? 'photo',
      pixelStyle: result.pixelStyle ?? null,
      sourceKind: resultIsChibi ? 'pixel-art-quantized' : 'photo-quantized',
      // 生成记录:Q 版结果随交接带出参数摘要与生成时的质量指标,App 会随作品
      // 一起保存;照片量化没有记录(工厂返回 null)。
      generation: createGenerationRecord(result, generated.settings),
    })
    return true
  }

  const handleApply = () => {
    if (handoff(onApply)) onClose()
  }
  // App 负责跳转到编辑器；不能同时调用 onClose 触发回退。
  const handleEnterEditor = () => handoff(onEnterEditor)
  const handoffDisabled = isProcessing || stale || emptyResult
  const prioritizeRegenerate = stale || emptyResult || !onEnterEditor
  const regenerateAction = (
    <button
      type="button"
      className={`btn ${prioritizeRegenerate ? 'btn-primary' : 'btn-secondary'}`}
      onClick={handleGenerate}
      disabled={isProcessing || !previewUrl}
    >
      {t(stale ? 'quantizer.regenerateWithSettings' : 'quantizer.regenerate')}
    </button>
  )
  const editorAction = onEnterEditor && (
    <button
      type="button"
      className={`btn ${prioritizeRegenerate ? 'btn-secondary' : 'btn-primary'}`}
      onClick={handleEnterEditor}
      disabled={handoffDisabled}
      title={t('quantizer.enterEditorHint')}
    >
      {t('quantizer.enterEditor', '进入编辑器')}
    </button>
  )

  // 独立功能页：不继承站点导航，页面内部提供自己的返回与状态层。
  return (
    <div className={`quantizer-page${isChibi ? ' quantizer-page-pixel-art' : ''}`}>
      <div className="quantizer-shell">
        <header className="quantizer-header">
          <BackButton size="lg" onClick={handleClose} />
          <div className="quantizer-header-title">
            <span className="quantizer-brand-mark" aria-hidden="true">
              ✦
            </span>
            <div>
              <p className="quantizer-eyebrow">PINDOU STUDIO / CREATE</p>
              <h1>{t('quantizer.title', '图片转拼豆')}</h1>
            </div>
          </div>
          <div className="quantizer-header-meta">
            <span className="quantizer-status-dot" aria-hidden="true" />
            <span>
              {result
                ? t('quantizer.stepResult', '预览成品')
                : previewUrl
                  ? t('quantizer.stepConfigure', '调整设置')
                  : t('quantizer.stepUpload', '上传图片')}
            </span>
          </div>
        </header>
        <QuantizerModeSwitch value={renderMode} onChange={setRenderMode} disabled={isProcessing} />

        {/* 步骤指示条 — 上传 → 设置 → 预览，让流程一目了然 */}
        <div className="quantizer-steps">
          <div className={`step-item ${!previewUrl ? 'active' : 'done'}`}>
            <span className="step-dot">{previewUrl ? '✓' : '1'}</span>
            <span className="step-label">{t('quantizer.stepUpload', '上传图片')}</span>
          </div>
          <div className="step-connector" />
          <div className={`step-item ${previewUrl && !result ? 'active' : result ? 'done' : ''}`}>
            <span className="step-dot">{result ? '✓' : '2'}</span>
            <span className="step-label">{t('quantizer.stepConfigure', '调整设置')}</span>
          </div>
          <div className="step-connector" />
          <div className={`step-item ${result ? 'active' : ''}`}>
            <span className="step-dot">3</span>
            <span className="step-label">{t('quantizer.stepResult', '预览成品')}</span>
          </div>
        </div>

        <div className={`quantizer-content${result ? ' has-result' : ''}`}>
          <div className="upload-section">
            {!previewUrl ? (
              <div
                className={`upload-zone ${isDragActive ? 'drag-active' : ''}`}
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label={t('quantizer.browse')}
                  accept="image/*,.heic,.heif"
                  onChange={handleFileSelect}
                  disabled={isProcessing}
                  hidden
                />
                <div className="upload-icon-badge">
                  <span className="upload-icon-ring" />
                  <span className="upload-icon">📷</span>
                </div>
                <p className="upload-main-text">
                  {isDragActive
                    ? t('quantizer.dropActive', '松开鼠标上传图片')
                    : t('quantizer.dragDrop', '拖拽图片到这里')}
                </p>
                <p className="upload-or">{t('quantizer.or', '或')}</p>
                <button
                  type="button"
                  className="btn btn-secondary upload-browse-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {t('quantizer.browse', '浏览文件')}
                </button>
                <p className="upload-paste">{t('quantizer.paste', '粘贴图片 (Ctrl+V)')}</p>
              </div>
            ) : (
              <div className="preview-section">
                <div className="preview-image-frame">
                  <img src={previewUrl} alt={t('quantizer.sourcePreview')} className="preview-image" />
                </div>
                <button
                  className="btn btn-ghost change-btn"
                  disabled={isProcessing}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {t('quantizer.changeImage', '更换图片')}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label={t('quantizer.browse')}
                  accept="image/*,.heic,.heif"
                  onChange={handleFileSelect}
                  disabled={isProcessing}
                  hidden
                />
              </div>
            )}
          </div>

          <div className="settings-section">
            <h3>
              <span className="settings-icon">⚙</span>
              {t('quantizer.settings', '量化设置')}
            </h3>
            {isChibi && (
              <PixelStylePicker value={pixelStyle} onChange={setPixelStyle} disabled={isProcessing} />
            )}

            <div className="setting-item">
              <label htmlFor="quantizer-palette">{t('quantizer.palette', '目标色卡')}</label>
              <select
                id="quantizer-palette"
                value={selectedPalette}
                onChange={e => setSelectedPalette(e.target.value)}
                disabled={isProcessing}
              >
                {PALETTE_LIST.map(p => (
                  <option key={p.id} value={p.id}>
                    {t(`palette.brand.${p.id}`)} ({p.colorCount} {t('quantizer.colors', '色')})
                  </option>
                ))}
              </select>
              <span className="setting-hint">
                {t(`palette.origin.${palette.id}`)} · {t(`palette.beadSize.${palette.id}`)} (
                {palette.beadSize}mm)
              </span>
            </div>

            <div className="setting-item">
              <label htmlFor="quantizer-grid">{t('quantizer.gridSize', '画布尺寸')}</label>
              <select
                id="quantizer-grid"
                value={gridPreset}
                onChange={e => {
                  const val = e.target.value
                  setGridPreset(val)
                  const preset = GRID_PRESETS.find(p => p.key === val)
                  if (preset?.w) {
                    setGridWidth(preset.w)
                    setGridHeight(preset.h)
                  }
                  // auto / aspect / custom 由 useEffect 或用户手动输入驱动
                }}
                disabled={isProcessing}
              >
                {GRID_PRESETS.map(p => (
                  <option key={p.key} value={p.key}>
                    {t(`quantizer.presets.${p.key}`)}
                  </option>
                ))}
              </select>
              {gridPreset === 'auto' && (
                <span className="setting-hint">
                  {!previewUrl
                    ? t('quantizer.autoSizePending')
                    : autoSuggest
                      ? t('quantizer.autoSizeApplied', {
                          size: `${autoSuggest.gridWidth} × ${autoSuggest.gridHeight}`,
                        })
                      : t('quantizer.autoSizePending')}
                </span>
              )}
              {gridPreset === 'aspect' && (
                <div className="aspect-mode-inputs">
                  <label
                    htmlFor="quantizer-long-side"
                    style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                  >
                    {t('quantizer.longSide')}: {longSide}
                  </label>
                  <input
                    id="quantizer-long-side"
                    type="range"
                    min="29"
                    max="200"
                    value={longSide}
                    onChange={e => setLongSide(Number(e.target.value))}
                    disabled={isProcessing}
                  />
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                    {previewUrl ? (
                      <>
                        {t('quantizer.actualSize')}:{' '}
                        <strong>
                          {gridWidth} × {gridHeight}
                        </strong>
                        （{t('quantizer.aspectRatio')} {imageAspectRatio.toFixed(3)}）
                      </>
                    ) : (
                      t('quantizer.uploadFirst')
                    )}
                  </div>
                </div>
              )}
              {gridPreset === 'custom' && (
                <div className="custom-grid-inputs">
                  <input
                    type="number"
                    min="9"
                    max="200"
                    value={gridWidth}
                    onChange={e =>
                      setGridWidth(Math.max(9, Math.min(200, Math.round(Number(e.target.value)))))
                    }
                    disabled={isProcessing}
                    aria-label={t('quantizer.widthPlaceholder')}
                    placeholder={t('quantizer.widthPlaceholder')}
                  />
                  <span>×</span>
                  <input
                    type="number"
                    min="9"
                    max="200"
                    value={gridHeight}
                    onChange={e =>
                      setGridHeight(Math.max(9, Math.min(200, Math.round(Number(e.target.value)))))
                    }
                    disabled={isProcessing}
                    aria-label={t('quantizer.heightPlaceholder')}
                    placeholder={t('quantizer.heightPlaceholder')}
                  />
                </div>
              )}
            </div>

            <div className="setting-item">
              <label htmlFor="quantizer-max-colors">
                {t('quantizer.maxColors', '目标颜色数')}: {activeMaxColors}
                {!isChibi && !hasUserTouchedMaxColors && (
                  <span style={{ marginLeft: 8, fontSize: 11, color: 'var(--text-muted)' }}>
                    （{t('quantizer.autoRecommended')}）
                  </span>
                )}
              </label>
              <input
                id="quantizer-max-colors"
                type="range"
                min="4"
                max={isChibi ? maxStyleColors : 96}
                value={activeMaxColors}
                onChange={e => {
                  const value = Number(e.target.value)
                  if (isChibi) setChibiMaxColors(value)
                  else {
                    setMaxColors(value)
                    setHasUserTouchedMaxColors(true)
                  }
                }}
                disabled={isProcessing}
              />
              <div className="range-labels">
                <span>4</span>
                <span>{isChibi ? maxStyleColors : 96}</span>
              </div>
              <span className="setting-hint">
                {t(isChibi ? 'quantizer.styleColorHint' : 'quantizer.colorHint')}
              </span>
            </div>

            {!isChibi && (
              <>
                <div className="setting-item">
                  <label htmlFor="quantizer-image-mode">{t('quantizer.imageMode')}</label>
                  <select
                    id="quantizer-image-mode"
                    value={imageMode}
                    onChange={e => setImageMode(e.target.value)}
                    disabled={isProcessing}
                  >
                    <option value="auto">{t('quantizer.imageModes.auto')}</option>
                    <option value="portrait">{t('quantizer.imageModes.portrait')}</option>
                    <option value="illustration">{t('quantizer.imageModes.illustration')}</option>
                    <option value="logo">{t('quantizer.imageModes.logo')}</option>
                    <option value="landscape">{t('quantizer.imageModes.landscape')}</option>
                  </select>
                  <span className="setting-hint">{t('quantizer.imageModeHint')}</span>
                </div>

                <div className="setting-item">
                  <label htmlFor="quantizer-dithering">{t('quantizer.algorithm')}</label>
                  <select
                    id="quantizer-dithering"
                    value={dithering}
                    onChange={e => setDithering(e.target.value)}
                    disabled={isProcessing}
                  >
                    <option value="auto">{t('quantizer.dithering.auto')}</option>
                    <option value="none">{t('quantizer.dithering.none')}</option>
                    <option value="floyd-steinberg">{t('quantizer.dithering.floydSteinberg')}</option>
                    <option value="ordered">{t('quantizer.dithering.ordered')}</option>
                  </select>
                  <span className="setting-hint">{t('quantizer.algorithmHint')}</span>
                </div>

                <div className="setting-item">
                  <label htmlFor="quantizer-color-space">{t('quantizer.colorMatching')}</label>
                  <select
                    id="quantizer-color-space"
                    value={colorSpace}
                    onChange={e => setColorSpace(e.target.value)}
                    disabled={isProcessing}
                  >
                    <option value="lab">{t('quantizer.colorSpaces.lab')}</option>
                    <option value="oklab">{t('quantizer.colorSpaces.oklab')}</option>
                  </select>
                  <span className="setting-hint">{t('quantizer.colorMatchingHint')}</span>
                </div>

                <div className="setting-item">
                  <label htmlFor="quantizer-quality">{t('quantizer.quality')}</label>
                  <select
                    id="quantizer-quality"
                    value={qualityMode}
                    onChange={e => setQualityMode(e.target.value)}
                    disabled={isProcessing}
                  >
                    <option value="standard">{t('quantizer.qualityModes.standard')}</option>
                    <option value="fine">{t('quantizer.qualityModes.fine')}</option>
                    <option value="master">{t('quantizer.qualityModes.master')}</option>
                  </select>
                  <span className="setting-hint">{t('quantizer.qualityHint')}</span>
                </div>
              </>
            )}

            <div className="setting-item">
              <label className="toggle-label">
                <input
                  type="checkbox"
                  checked={removeBackground}
                  onChange={e => setRemoveBackground(e.target.checked)}
                  disabled={isProcessing}
                />
                <span>{t('quantizer.removeBackground')}</span>
              </label>
              <span className="setting-hint">
                {t(isChibi ? 'quantizer.styleBackgroundHint' : 'quantizer.removeBackgroundHint')}
              </span>
            </div>

            {isChibi && removeBackground && (
              <div className="setting-item">
                <label htmlFor="quantizer-background-tolerance">
                  {t('quantizer.backgroundTolerance')}: {Math.round(backgroundTolerance * 100)}
                </label>
                <input
                  id="quantizer-background-tolerance"
                  type="range"
                  min={Math.round(BACKGROUND_TOLERANCE_RANGE.min * 100)}
                  max={Math.round(BACKGROUND_TOLERANCE_RANGE.max * 100)}
                  step="1"
                  value={Math.round(backgroundTolerance * 100)}
                  onChange={e => setBackgroundTolerance(Number(e.target.value) / 100)}
                  disabled={isProcessing}
                />
                <span className="setting-hint">{t('quantizer.backgroundToleranceHint')}</span>
              </div>
            )}

            <div className="setting-item">
              <label htmlFor="quantizer-brightness">
                {t('quantizer.brightness')}: {brightness > 0 ? `+${brightness}` : brightness}
              </label>
              <input
                id="quantizer-brightness"
                type="range"
                min="-50"
                max="50"
                value={brightness}
                onChange={e => setBrightness(Number(e.target.value))}
                disabled={isProcessing}
              />
              <div className="range-labels">
                <span>-50</span>
                <span>+50</span>
              </div>
            </div>

            <div className="setting-item">
              <label htmlFor="quantizer-contrast">
                {t('quantizer.contrast')}: {contrast > 0 ? `+${contrast}` : contrast}
              </label>
              <input
                id="quantizer-contrast"
                type="range"
                min="-50"
                max="50"
                value={contrast}
                onChange={e => setContrast(Number(e.target.value))}
                disabled={isProcessing}
              />
              <div className="range-labels">
                <span>-50</span>
                <span>+50</span>
              </div>
            </div>
          </div>

          {isProcessing && (
            <div className="progress-section">
              <div
                className="progress-bar"
                role="progressbar"
                aria-label={t('quantizer.processing')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
              >
                <div className="progress-fill" style={{ width: `${progress}%` }} />
              </div>
              <span className="progress-text">
                {t('quantizer.processing', '处理中')}… {progress}%
                <br />
                <small>
                  {isChibi
                    ? t('quantizer.styleProcessing', {
                        style: t(`quantizer.pixelStyles.${pixelStyle}.title`),
                      })
                    : t('quantizer.processingAlgo')}
                </small>
              </span>
            </div>
          )}

          {(fileError || error) && (
            <div className="error-section" role="alert">
              <span className="error-text">{fileError || t('quantizer.generationFailed')}</span>
            </div>
          )}

          {result && (
            <div className="result-section reveal-in">
              <h3>
                <span className="result-sparkle" aria-hidden="true">
                  ✨
                </span>
                {t('quantizer.preview', '预览')}
                {stale && (
                  <span className="settings-changed-warning" role="status">
                    {t('quantizer.staleResult')}
                  </span>
                )}
              </h3>
              <div
                className={`result-preview${resultIsChibi ? ' result-preview-pixels' : ''}`}
                ref={resultPreviewRef}
              >
                <canvas
                  ref={resultCanvasRef}
                  role="img"
                  aria-label={t('quantizer.patternPreview', { width: result.width, height: result.height })}
                />
                {/* 放大查看:大尺寸纯色方块 + pixelated,放大后每颗珠子清晰锐利 */}
                <button
                  className="result-preview-zoom-btn"
                  onClick={() => setZoomPreview(true)}
                  title={t('quantizer.zoomPreview')}
                  aria-label={t('quantizer.zoomPreview')}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <circle cx="11" cy="11" r="7" />
                    <line x1="21" y1="21" x2="16.5" y2="16.5" />
                    <line x1="11" y1="8" x2="11" y2="14" />
                    <line x1="8" y1="11" x2="14" y2="11" />
                  </svg>
                </button>
              </div>
              <div className="color-summary">
                <span className="quantizer-style-badge">
                  {resultIsChibi
                    ? t(`quantizer.pixelStyles.${result.pixelStyle}.title`)
                    : t('quantizer.renderMode.photo.title')}
                </span>
                {result.detectedType && (
                  <span className="mode-badge">
                    {t(
                      result.requestedMode === 'auto'
                        ? 'quantizer.detectedPrefix'
                        : 'quantizer.modeAppliedPrefix',
                      {
                        type: t(`quantizer.imageModes.${result.detectedType}`),
                      }
                    )}
                  </span>
                )}
                <span>
                  {result.width} × {result.height}
                </span>
                <span>
                  {t('quantizer.colorsUsed')}: {resultColors.length}
                </span>
                {/* 总珠数与空白格两种模式都显示:照片量化的空白格同样影响备料与观感。 */}
                <span>{t('quantizer.beadTotal', { count: totalBeads })}</span>
                <span>{t('quantizer.blankTotal', { count: blankCells })}</span>
                {!resultIsChibi && ['ordered', 'floyd-steinberg'].includes(result.effectiveDithering) && (
                  <span className="dithering-badge">{t('quantizer.ditheringApplied')}</span>
                )}
              </div>
              {(emptyResult || (resultIsChibi && blankCells / (result.width * result.height) > 0.85)) && (
                <p className="quantizer-result-note" role="status">
                  {t(emptyResult ? 'quantizer.emptyPattern' : 'quantizer.mostlyBlankPattern')}
                </p>
              )}
              {resultIsChibi && result.background && !result.background.accepted && (
                <p className="quantizer-result-note" role="status">
                  {t(
                    result.background.reason === 'near-background-leftovers'
                      ? 'quantizer.backgroundKeptHint'
                      : 'quantizer.backgroundNotSimpleHint'
                  )}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="quantizer-footer">
          {!result ? (
            <>
              <button className="btn btn-secondary" onClick={isProcessing ? cancel : onClose}>
                {isProcessing ? t('quantizer.cancelGeneration') : t('common.cancel', '取消')}
              </button>
              <button
                className={`btn btn-primary btn-generate ${previewUrl && !isProcessing ? 'btn-generate-glow' : ''}`}
                onClick={handleGenerate}
                disabled={!previewUrl || isProcessing}
              >
                {!isProcessing && (
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M12 2l1.5 4.5L18 8l-4.5 1.5L12 14l-1.5-4.5L6 8l4.5-1.5L12 2z" />
                  </svg>
                )}
                {isProcessing
                  ? `${t('quantizer.processing', '处理中')}…`
                  : t('quantizer.generate', '生成图纸')}
              </button>
            </>
          ) : (
            <div className="quantizer-result-actions">
              {prioritizeRegenerate ? regenerateAction : editorAction}
              <button
                type="button"
                className="btn btn-secondary quantizer-more-actions"
                aria-expanded={moreActionsOpen}
                aria-controls="quantizer-secondary-actions"
                onClick={() => setMoreActionsOpen(open => !open)}
              >
                {t('quantizer.moreActions')}
              </button>
              <div
                id="quantizer-secondary-actions"
                className="quantizer-secondary-actions"
                data-expanded={moreActionsOpen}
              >
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleApply}
                  disabled={handoffDisabled}
                >
                  {t('quantizer.applyToCanvas', '应用到画布')}
                </button>
                {prioritizeRegenerate ? editorAction : regenerateAction}
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={handleFullReset}
                  disabled={isProcessing}
                >
                  {t('quantizer.reset', '重新上传')}
                </button>
              </div>
              {/* 触屏没有 hover,title 形同虚设:把「进入编辑器能做什么」写成可见说明。 */}
              {!prioritizeRegenerate && onEnterEditor && (
                <p className="quantizer-editor-hint">{t('quantizer.enterEditorHint')}</p>
              )}
            </div>
          )}
        </div>

        {/* 未保存更改对话框 —— portal 到 body(R5),避免 fixed 浮层嵌在页面滚动容器内 */}
        {showUnsavedDialog &&
          createPortal(
            <div className="modal-overlay">
              <div
                className="modal-content unsaved-dialog"
                ref={unsavedRef}
                {...unsavedDialogProps}
                onClick={e => e.stopPropagation()}
              >
                <h3>{t('quantizer.unsavedTitle')}</h3>
                <p>{t('quantizer.unsavedBody')}</p>
                <div className="unsaved-dialog-buttons">
                  <button className="btn btn-secondary" autoFocus onClick={() => setShowUnsavedDialog(false)}>
                    {t('quantizer.continueEditing')}
                  </button>
                  <button className="btn btn-primary" onClick={onClose}>
                    {t('quantizer.discardClose')}
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}

        {/* 放大查看 overlay:大尺寸纯色方块,点击任意处关闭 —— 同样 portal 到 body */}
        {zoomPreview &&
          result &&
          createPortal(
            <div
              className="quantizer-zoom"
              ref={zoomRef}
              {...zoomDialogProps}
              onClick={() => setZoomPreview(false)}
            >
              <button
                className="quantizer-zoom-close"
                onClick={() => setZoomPreview(false)}
                aria-label={t('common.close')}
              >
                ×
              </button>
              <ZoomPreviewCanvas result={result} resolveHex={resolveHex} />
              <p className="quantizer-zoom-hint">{t('quantizer.zoomHint')}</p>
            </div>,
            document.body
          )}
      </div>
    </div>
  )
}

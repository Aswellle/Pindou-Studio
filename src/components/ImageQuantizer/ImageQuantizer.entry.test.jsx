import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '../../i18n'
import { pixelStyleFingerprintForSettings } from '../../services/imageStyles/pixelStyleFingerprintForSettings.js'
import ImageQuantizer from './ImageQuantizer'

const { generate, cancelGeneration } = vi.hoisted(() => ({ generate: vi.fn(), cancelGeneration: vi.fn() }))

vi.mock('../../hooks/useImageQuantizer', async () => {
  const { useState, useCallback } = await import('react')
  return {
    useImageQuantizer() {
      const [result, setResult] = useState(null)
      const [isProcessing, setIsProcessing] = useState(false)
      const [error, setError] = useState(null)
      const reset = useCallback(() => {
        setResult(null)
        setError(null)
      }, [])
      return {
        result,
        isProcessing,
        error,
        reset,
        progress: 35,
        cancel() {
          cancelGeneration()
          setIsProcessing(false)
        },
        async quantize(file, settings) {
          setIsProcessing(true)
          setResult(null)
          try {
            const next = await generate(file, settings)
            setResult(next)
            return next
          } catch (e) {
            if (e.message !== 'CANCELLED') setError(e.message)
            throw e
          } finally {
            setIsProcessing(false)
          }
        },
      }
    },
  }
})

function resultFor({ gridWidth, gridHeight, renderMode, pixelStyle, ...settings }) {
  const canvasData = Array.from({ length: gridHeight }, () => Array(gridWidth).fill(null))
  canvasData[0][1] = 'P01'
  return {
    canvasData,
    width: gridWidth,
    height: gridHeight,
    renderMode,
    pixelStyle,
    settingsFingerprint:
      renderMode === 'chibi'
        ? pixelStyleFingerprintForSettings({
            styleId: pixelStyle,
            gridWidth,
            gridHeight,
            paletteId: settings.paletteId,
            maxColors: settings.maxColors,
            brightness: settings.brightness,
            contrast: settings.contrast,
            removeBackground: settings.removeBackground,
            backgroundTolerance: settings.backgroundTolerance,
          })
        : undefined,
    quantizedColors: [{ id: 'P01', hex: '#FFFFFF' }],
    colorStats: { P01: 1 },
    blankCells: gridWidth * gridHeight - 1,
    // Q 版结果带引擎版本与质量指标 —— 生成记录正是由这些字段 + 生成设置构造的。
    ...(renderMode === 'chibi'
      ? {
          engineVersion: 2,
          styleVersion: 1,
          statistics: {
            usedColorCount: 1,
            colorUsage: [{ colorId: 'P01', count: 1 }],
            blankCellCount: gridWidth * gridHeight - 1,
            singletonComponentCount: 1,
            smallComponentCellCount: 1,
            totalComponents: 1,
            meanColorErrorOklab: 0.05,
            percentile95ColorErrorOklab: 0.12,
          },
          background: null,
        }
      : {}),
  }
}

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
})
beforeEach(() => {
  generate.mockReset().mockImplementation((_file, settings) => resultFor(settings))
  cancelGeneration.mockReset()
  let next = 0
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => `blob:preview-${++next}`),
      revokeObjectURL: vi.fn(),
    })
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform() {},
    fillRect() {},
    beginPath() {},
    arc() {},
    fill() {},
    createRadialGradient: () => ({ addColorStop() {} }),
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderQuantizer() {
  const callbacks = { onApply: vi.fn(), onEnterEditor: vi.fn(), onClose: vi.fn() }
  render(<ImageQuantizer {...callbacks} />)
  return callbacks
}

const button = name => screen.getByRole('button', { name, exact: true })
const editor = () => button('进入编辑器')
const apply = () => button('应用到画布')
const radio = name => screen.getByRole('radio', { name, exact: true })
async function upload(name = 'fixture.png') {
  const file = new File(['fixture'], name, { type: 'image/png' })
  fireEvent.change(screen.getByLabelText('浏览文件'), { target: { files: [file] } })
  await screen.findByRole('img', { name: '原图预览' })
  return file
}
async function run(label = '生成图纸') {
  fireEvent.click(button(label))
  await screen.findByRole('button', { name: '进入编辑器' })
}

describe('ImageQuantizer · 生成和交接', () => {
  it('默认真实图像；进编辑器不触发返回，直接应用仍沿用原入口', async () => {
    const { onApply, onEnterEditor, onClose } = renderQuantizer()
    expect(radio('真实图像').checked).toBe(true)
    expect(screen.queryByRole('radio', { name: '精美像素风格' })).toBeNull()
    const source = await upload()
    await run()
    expect(generate).toHaveBeenCalledWith(source, expect.objectContaining({ renderMode: 'photo' }))
    fireEvent.click(editor())
    const [data, options] = onEnterEditor.mock.calls[0]
    expect(data[0].slice(0, 2)).toEqual([null, 'P01'])
    expect(options).toMatchObject({
      palette: 'perler',
      gridSize: 29,
      gridWidth: 29,
      gridHeight: 29,
      colorStats: { P01: 1 },
      renderMode: 'photo',
      pixelStyle: null,
      sourceKind: 'photo-quantized',
    })
    // 照片量化没有生成记录:交接时显式为 null,App 不会给作品挂空字段
    expect(options.generation).toBeNull()
    // 照片量化同样显示珠数与空白格:它们直接决定备料量和观感。
    expect(screen.getByText('1 颗拼豆')).toBeTruthy()
    expect(screen.getByText('840 个空白格')).toBeTruthy()
    // 进入编辑器的说明在触屏上也可见,不只挂在按钮 title 上。
    expect(screen.getByText(/修整轮廓、清理杂色/)).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(apply())
    expect(onApply).toHaveBeenCalledWith(data, options)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('色彩还原与处理质量是照片管线专属控件：photo 显示,Q 版隐藏', () => {
    renderQuantizer()
    // Q 版引擎不消费这两项(worker 忽略、指纹不含),不显示避免"改了没效果"的误导。
    expect(screen.getByLabelText('色彩还原')).toBeTruthy()
    expect(screen.getByLabelText('处理质量')).toBeTruthy()
    fireEvent.click(radio('Q 版像素画'))
    expect(screen.queryByLabelText('色彩还原')).toBeNull()
    expect(screen.queryByLabelText('处理质量')).toBeNull()
  })

  it('更换风格、模式、网格和色卡会阻止过期交接；新结果使用生成时的品牌和尺寸', async () => {
    const { onApply, onEnterEditor } = renderQuantizer()
    const file = await upload()
    const url = screen.getByRole('img', { name: '原图预览' }).src
    fireEvent.click(radio('Q 版像素画'))
    expect(radio('精美像素风格').checked).toBe(true)
    expect(screen.getAllByRole('radio')).toHaveLength(7)
    fireEvent.click(radio('复古游戏风格'))
    await run()
    expect(generate).toHaveBeenLastCalledWith(
      file,
      expect.objectContaining({ pixelStyle: 'retro', maxColors: 16 })
    )

    fireEvent.click(radio('像素小人风格'))
    expect(editor().disabled && apply().disabled).toBe(true)
    fireEvent.click(apply())
    fireEvent.click(editor())
    expect(onEnterEditor).not.toHaveBeenCalled()
    expect(onApply).not.toHaveBeenCalled()
    fireEvent.click(radio('真实图像'))
    expect(editor().disabled).toBe(true)
    fireEvent.click(radio('Q 版像素画'))
    fireEvent.change(screen.getByLabelText('画布尺寸'), { target: { value: '57x29' } })
    fireEvent.change(screen.getByLabelText('目标色卡'), { target: { value: 'mard' } })
    expect(editor().disabled).toBe(true)
    expect(screen.getByRole('img', { name: '原图预览' }).src).toBe(url)
    expect(screen.getByText('参数已变化，请重新生成。')).toBeTruthy()
    await run('按新设置重新生成')
    fireEvent.click(editor())
    expect(onEnterEditor).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        palette: 'mard',
        gridWidth: 57,
        gridHeight: 29,
        renderMode: 'chibi',
        pixelStyle: 'sprite',
        sourceKind: 'pixel-art-quantized',
      })
    )
    // 交接同时带出生成记录:风格/引擎版本来自结果,参数与色卡来自生成时的设置
    const [, handedOff] = onEnterEditor.mock.calls[0]
    expect(handedOff.generation).toMatchObject({
      styleId: 'sprite',
      engineVersion: 2,
      styleVersion: 1,
      gridWidth: 57,
      gridHeight: 29,
      paletteId: 'mard',
      statistics: { usedColorCount: 1, meanColorErrorOklab: 0.05 },
    })
  })

  it('Q 版的背景容差随请求发出，调整后旧结果过期；背景不可靠时给出可操作提示', async () => {
    renderQuantizer()
    const file = await upload()
    // 真实图像模式没有背景分离,也不显示容差滑杆。
    expect(screen.queryByLabelText(/背景容差/)).toBeNull()
    fireEvent.click(radio('Q 版像素画'))
    expect(generate).not.toHaveBeenCalled()
    await run()
    expect(generate).toHaveBeenLastCalledWith(
      file,
      expect.objectContaining({ renderMode: 'chibi', backgroundTolerance: 0.06, removeBackground: true })
    )
    fireEvent.change(screen.getByLabelText('背景容差: 6'), { target: { value: '12' } })
    expect(editor().disabled).toBe(true)
    expect(screen.getByText('参数已变化，请重新生成。')).toBeTruthy()
    await run('按新设置重新生成')
    expect(generate).toHaveBeenLastCalledWith(file, expect.objectContaining({ backgroundTolerance: 0.12 }))
    expect(editor().disabled).toBe(false)
    expect(screen.queryByText(/没有自动移除背景/)).toBeNull()

    generate.mockImplementationOnce((_file, settings) => ({
      ...resultFor(settings),
      background: {
        accepted: false,
        reason: 'near-background-leftovers',
        removedCells: 0,
        agreement: 0.9,
        tolerance: 0.12,
      },
    }))
    await run('重新生成')
    expect(screen.getByText(/没有自动移除背景/)).toBeTruthy()

    // 背景不是单一颜色时不能再说「颜色太接近」:给与原因相符的提示。
    generate.mockImplementationOnce((_file, settings) => ({
      ...resultFor(settings),
      background: {
        accepted: false,
        reason: 'border-mixed',
        removedCells: 0,
        agreement: 0.5,
        tolerance: 0.12,
      },
    }))
    await run('重新生成')
    expect(screen.getByText(/背景不是单一颜色/)).toBeTruthy()
    expect(screen.queryByText(/没有自动移除背景/)).toBeNull()
  })

  it('取消时恢复原图；Worker 错误只显示可操作提示，不显示堆栈', async () => {
    renderQuantizer()
    await upload()
    let rejectTask
    generate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectTask = reject
        })
    )
    cancelGeneration.mockImplementation(() => rejectTask(new Error('CANCELLED')))
    fireEvent.click(button('生成图纸'))
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('35')
    expect(radio('Q 版像素画').matches(':disabled')).toBe(true)
    await act(async () => fireEvent.click(button('取消生成')))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('img', { name: '原图预览' })).toBeTruthy()
    generate.mockRejectedValueOnce(new Error('Worker stack trace'))
    fireEvent.click(button('生成图纸'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('请重试')
    expect(alert.textContent).not.toContain('Worker stack trace')
  })

  it('换图、重新上传和卸载会各自回收预览 URL', async () => {
    renderQuantizer()
    await upload()
    await act(async () => {
      await upload('replacement.png')
    })
    expect(URL.revokeObjectURL.mock.calls).toEqual([['blob:preview-1']])
    await run()
    fireEvent.click(button('重新上传'))
    expect(URL.revokeObjectURL.mock.calls).toEqual([['blob:preview-1'], ['blob:preview-2']])
    await upload('last.png')
    cleanup()
    expect(URL.revokeObjectURL.mock.calls).toEqual([
      ['blob:preview-1'],
      ['blob:preview-2'],
      ['blob:preview-3'],
    ])
  })
})

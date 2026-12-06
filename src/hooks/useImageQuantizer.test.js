import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useImageQuantizer } from './useImageQuantizer'

let images, workers, ctx, file, createUrl, revokeUrl

beforeEach(() => {
  images = []
  workers = []
  ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
  }
  file = new File(['sample'], 'sample.png', { type: 'image/png' })
  createUrl = vi.fn(() => `blob:decode-${images.length}`)
  revokeUrl = vi.fn()
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: revokeUrl })
  )
  vi.stubGlobal(
    'Image',
    class {
      width = 4000
      height = 2000
      removeAttribute = vi.fn()
      constructor() {
        images.push(this)
      }
    }
  )
  vi.stubGlobal(
    'Worker',
    class {
      postMessage = vi.fn()
      terminate = vi.fn()
      constructor() {
        workers.push(this)
      }
    }
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function start(hook, options) {
  let result
  act(() => {
    result = hook.result.current.quantize(file, options).catch(error => error)
  })
  return result
}

async function decode(index = 0) {
  await act(async () => images[index].onload())
  return workers.at(-1)
}

function complete(worker, metadata = {}) {
  // 真实 Worker 会把请求里的 settingsFingerprint 原样带回;Hook 会校验两者一致。
  const request = worker.postMessage.mock.calls[0][0].payload
  act(() =>
    worker.onmessage({
      data: {
        type: 'COMPLETE',
        payload: {
          indexBuffer: new Uint16Array([0, 65535]).buffer,
          width: 2,
          height: 1,
          quantizedColors: [{ id: 'P01', hex: '#000000' }],
          colorStats: { P01: 1 },
          settingsFingerprint: request.settingsFingerprint,
          ...metadata,
        },
      },
    })
  )
}

describe('useImageQuantizer', () => {
  it('按模式缩放，在不改变输出网格的情况下传递缓冲和元数据', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const grid = { gridWidth: 114, gridHeight: 57 }
    const photo = start(hook, grid)
    const photoWorker = await decode()
    const [photoMessage, transfers] = photoWorker.postMessage.mock.calls[0]
    expect(photoMessage.payload).toMatchObject({
      ...grid,
      maxColors: 29,
      imageData: { width: 3000, height: 1500 },
      renderMode: 'photo',
      pixelStyle: null,
    })
    expect(transfers[0]).toBe(photoMessage.payload.imageData.data)
    complete(photoWorker, { renderMode: 'photo', pixelStyle: null })
    expect(await photo).toMatchObject({ canvasData: [['P01', null]], renderMode: 'photo' })

    const chibi = start(hook, { ...grid, renderMode: 'chibi', pixelStyle: 'retro' })
    const chibiWorker = await decode(1)
    expect(chibiWorker.postMessage.mock.calls[0][0].payload).toMatchObject({
      ...grid,
      imageData: { width: 1026, height: 513 },
      renderMode: 'chibi',
      pixelStyle: 'retro',
      maxColors: 16,
      paletteId: 'perler',
    })
    expect(typeof chibiWorker.postMessage.mock.calls[0][0].payload.settingsFingerprint).toBe('string')
    const metadata = {
      renderMode: 'chibi',
      pixelStyle: 'retro',
      blankCells: 1,
      styleDiagnostics: { sample: 1 },
    }
    complete(chibiWorker, metadata)
    expect(await chibi).toMatchObject(metadata)
    expect(hook.result.current.isProcessing).toBe(false)
    expect(revokeUrl.mock.calls).toEqual([['blob:decode-1'], ['blob:decode-2']])
  })

  it('取消尚未解码的任务会立即拒绝 Promise，释放 URL 且不启动 Worker', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, {})
    act(() => hook.result.current.cancel())
    expect(await pending).toMatchObject({ message: 'CANCELLED' })
    expect(revokeUrl).toHaveBeenCalledWith('blob:decode-1')
    expect(images[0].removeAttribute).toHaveBeenCalledWith('src')
    expect(workers).toHaveLength(0)
    expect(hook.result.current).toMatchObject({ isProcessing: false, progress: 0, error: null })
  })

  it('新任务接管后忽略旧进度和结果，卸载也会结束挂起任务', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const first = start(hook, {})
    const oldWorker = await decode()
    const second = start(hook, {})
    expect(await first).toMatchObject({ message: 'CANCELLED' })
    expect(oldWorker.terminate).toHaveBeenCalledOnce()
    act(() => oldWorker.onmessage({ data: { type: 'PROGRESS', progress: 90 } }))
    complete(oldWorker)
    expect(hook.result.current).toMatchObject({ result: null, progress: 0, isProcessing: true })
    const currentWorker = await decode(1)
    hook.unmount()
    expect(await second).toMatchObject({ message: 'CANCELLED' })
    expect(currentWorker.terminate).toHaveBeenCalledOnce()
  })

  it('Worker 失败会结束处理中状态；画布创建失败不会留下挂起 Promise', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, {})
    const worker = await decode()
    act(() => worker.onmessage({ data: { type: 'ERROR', error: 'worker failed' } }))
    expect(await pending).toMatchObject({ message: 'worker failed' })
    expect(hook.result.current).toMatchObject({ isProcessing: false, error: 'worker failed' })
    expect(worker.terminate).toHaveBeenCalledOnce()

    HTMLCanvasElement.prototype.getContext.mockReturnValue(null)
    const failedCanvas = start(hook, {})
    await decode(1)
    expect(await failedCanvas).toMatchObject({ message: 'Image canvas unavailable' })
    expect(hook.result.current.isProcessing).toBe(false)
    expect(workers).toHaveLength(1)
  })
})

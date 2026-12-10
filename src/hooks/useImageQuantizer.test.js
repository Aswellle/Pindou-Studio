import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CANCEL_GRACE_MS, useImageQuantizer } from './useImageQuantizer'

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

function complete(worker, metadata = {}, envelope = {}) {
  // 真实 Worker 会把请求里的任务身份与 settingsFingerprint 原样带回;Hook 会逐项核对。
  const request = worker.postMessage.mock.calls[0][0].payload
  act(() =>
    worker.onmessage({
      data: {
        type: 'COMPLETE',
        requestId: request.requestId ?? undefined,
        generationRevision: request.generationRevision,
        sourceRevision: request.sourceRevision,
        ...envelope,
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
    expect(photoMessage.payload).not.toHaveProperty('backgroundTolerance')
    complete(photoWorker, { renderMode: 'photo', pixelStyle: null })
    expect(await photo).toMatchObject({ canvasData: [['P01', null]], renderMode: 'photo' })

    const chibi = start(hook, {
      ...grid,
      renderMode: 'chibi',
      pixelStyle: 'retro',
      backgroundTolerance: 0.08,
    })
    const chibiWorker = await decode(1)
    expect(chibiWorker.postMessage.mock.calls[0][0].payload).toMatchObject({
      ...grid,
      imageData: { width: 1026, height: 513 },
      renderMode: 'chibi',
      pixelStyle: 'retro',
      maxColors: 16,
      paletteId: 'perler',
      backgroundTolerance: 0.08,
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

describe('Q 版任务的协作式取消', () => {
  const chibi = { renderMode: 'chibi', pixelStyle: 'chibi' }
  const identityOf = worker => {
    const { requestId, generationRevision, sourceRevision } = worker.postMessage.mock.calls[0][0].payload
    return { requestId, generationRevision, sourceRevision }
  }

  it('请求携带任务身份;重新生成时代次递增,同一文件的源图 revision 不变', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const jobs = []
    const workersByJob = []
    for (const pixelStyle of ['chibi', 'retro', 'chibi']) {
      jobs.push(start(hook, { ...chibi, pixelStyle }))
      workersByJob.push(await decode(workersByJob.length))
    }
    expect(await jobs[0]).toMatchObject({ message: 'CANCELLED' })
    expect(await jobs[1]).toMatchObject({ message: 'CANCELLED' })
    const [a, b, c] = workersByJob.map(identityOf)
    expect(new Set([a.requestId, b.requestId, c.requestId]).size).toBe(3)
    expect([a.generationRevision, b.generationRevision, c.generationRevision]).toEqual([1, 2, 3])
    expect(new Set([a.sourceRevision, b.sourceRevision, c.sourceRevision]).size).toBe(1)
    complete(workersByJob[2], { renderMode: 'chibi', pixelStyle: 'chibi' })
    expect(await jobs[2]).toMatchObject({ pixelStyle: 'chibi' })
  })

  it('取消先发 CANCEL,收到对应 CANCELLED 后才终止 Worker;迟到的结果被丢弃', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, chibi)
    const worker = await decode()
    const { requestId } = identityOf(worker)
    act(() => hook.result.current.cancel())
    expect(await pending).toMatchObject({ message: 'CANCELLED' })
    expect(worker.terminate).not.toHaveBeenCalled()
    expect(worker.postMessage.mock.calls[1][0]).toEqual({
      type: 'CANCEL',
      payload: { requestId },
    })
    // 回执错配:不是这次取消的回应,不终止。
    act(() => worker.onmessage({ data: { type: 'CANCELLED', requestId: 'another-job' } }))
    expect(worker.terminate).not.toHaveBeenCalled()
    // 迟到的完成结果:任务已被取消,不改任何状态。
    complete(worker, { renderMode: 'chibi' }, { requestId })
    expect(hook.result.current).toMatchObject({
      result: null,
      isProcessing: false,
      progress: 0,
      error: null,
    })
    expect(worker.terminate).not.toHaveBeenCalled()
    act(() => worker.onmessage({ data: { type: 'CANCELLED', requestId } }))
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('Worker 在宽限期内不回应时强制终止', async () => {
    vi.useFakeTimers()
    try {
      const hook = renderHook(() => useImageQuantizer())
      const pending = start(hook, chibi)
      const worker = await decode()
      act(() => hook.result.current.cancel())
      expect(await pending).toMatchObject({ message: 'CANCELLED' })
      expect(worker.terminate).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(CANCEL_GRACE_MS - 1))
      expect(worker.terminate).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(1))
      expect(worker.terminate).toHaveBeenCalledOnce()
      // 强制终止之后到达的回执不会再次终止。
      const { requestId } = identityOf(worker)
      act(() => worker.onmessage({ data: { type: 'CANCELLED', requestId } }))
      expect(worker.terminate).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('终态消息的任务身份或代次不符时不接受结果', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, chibi)
    const worker = await decode()
    complete(worker, { renderMode: 'chibi' }, { generationRevision: 99 })
    expect(await pending).toMatchObject({ message: 'Invalid quantization revision' })
    expect(hook.result.current).toMatchObject({ result: null, isProcessing: false })

    const misrouted = start(hook, chibi)
    const other = await decode(1)
    complete(other, { renderMode: 'chibi' }, { requestId: 'not-this-job' })
    expect(await misrouted).toMatchObject({ message: 'Invalid quantization request' })
    expect(hook.result.current.result).toBeNull()
  })

  it('非 0 randomSeed 进入指纹,结果不会因为 seed 被判为错配', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, { renderMode: 'chibi', pixelStyle: 'chibi', randomSeed: 424242 })
    const worker = await decode()
    const payload = worker.postMessage.mock.calls[0][0].payload
    expect(payload.settingsFingerprint).toContain('"seed":424242')
    complete(worker, { renderMode: 'chibi', pixelStyle: 'chibi' })
    expect(await pending).toMatchObject({ pixelStyle: 'chibi' })
  })

  it('正常完成仍然立即终止 Worker,不经过 CANCEL', async () => {
    const hook = renderHook(() => useImageQuantizer())
    const pending = start(hook, chibi)
    const worker = await decode()
    complete(worker, { renderMode: 'chibi', pixelStyle: 'chibi' })
    expect(await pending).toMatchObject({ renderMode: 'chibi' })
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(worker.postMessage.mock.calls).toHaveLength(1)
  })
})

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup, waitFor } from '@testing-library/react'

/**
 * useSavedWorks · 云端模式的生成记录列(迁移 0045)。
 *
 *   1. 生成记录随作品写进 works 行,重新读出后一字不差(换设备也能说明图纸怎么来的);
 *   2. 迁移 0045 尚未执行时(列不存在),保存**不得整体失败** —— 生成记录是溯源
 *      信息,作品本体必须照常落库。
 */

const cloud = {
  rows: [],
  missingColumns: new Set(),
  inserted: [],
}

const missingError = col => ({
  code: 'PGRST204',
  message: `Could not find the '${col}' column of 'works' in the schema cache`,
  details: null,
})

function applyRow(row) {
  for (const col of cloud.missingColumns) {
    if (Object.hasOwn(row, col)) return { error: missingError(col) }
  }
  return { row: { id: `row-${cloud.rows.length + 1}`, ...row } }
}

function makeBuilder(kind, payload) {
  const resolve = () => {
    if (kind === 'select') return { data: cloud.rows, error: null }
    cloud.inserted.push(payload)
    const res = applyRow(payload)
    if (res.error) return { data: null, error: res.error }
    cloud.rows.push(res.row)
    return { data: res.row, error: null }
  }
  const builder = {
    select: () => builder,
    eq: () => builder,
    order: () => Promise.resolve(resolve()),
    single: () => Promise.resolve(resolve()),
    then: (onFulfilled, onRejected) => Promise.resolve(resolve()).then(onFulfilled, onRejected),
  }
  return builder
}

vi.mock('../services/supabase', () => ({
  supabase: {
    from: () => ({
      select: () => makeBuilder('select'),
      insert: row => makeBuilder('insert', row),
      upsert: () => makeBuilder('upsert'),
      delete: () => makeBuilder('delete'),
    }),
  },
}))

const { useSavedWorks } = await import('./useSavedWorks')

const USER = { id: 'user-1' }
const generation = {
  version: 1,
  generatedAt: '2026-12-07T00:00:00.000Z',
  engineVersion: 2,
  styleId: 'chibi',
  styleVersion: 3,
  gridWidth: 9,
  gridHeight: 9,
  paletteId: 'perler',
  maxColors: 24,
  brightness: 0,
  contrast: 0,
  removeBackground: true,
  backgroundTolerance: 0.06,
  fingerprint: '1a2b3c4d',
  statistics: {
    usedColorCount: 15,
    blankCellCount: 4,
    singletonComponentCount: 19,
    smallComponentCellCount: 30,
    totalComponents: 88,
    meanColorErrorOklab: 0.0671,
    percentile95ColorErrorOklab: 0.172,
  },
  background: { accepted: true, reason: null, removedCells: 264, tolerance: 0.06 },
}
const work = extra => ({
  id: 1,
  name: '小猫',
  canvasData: Array.from({ length: 9 }, () => Array.from({ length: 9 }, () => '#F0B08A')),
  gridSize: 9,
  gridWidth: null,
  gridHeight: null,
  paletteId: 'perler',
  savedAt: '2026-12-07T00:00:00.000Z',
  sourceKind: 'pixel-art-quantized',
  ...extra,
})

beforeEach(() => {
  cloud.rows = []
  cloud.missingColumns = new Set()
  cloud.inserted = []
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('云端作品的生成记录', () => {
  it('生成记录写进 works 行,读回后与写入的一致', async () => {
    const hook = renderHook(() => useSavedWorks(USER))
    await waitFor(() => expect(hook.result.current.worksLoading).toBe(false))
    let saved
    await act(async () => {
      saved = await hook.result.current.saveWork(work({ generation }))
    })
    expect(cloud.inserted[0].generation).toEqual(generation)
    expect(saved.generation).toEqual(generation)
    // 重新拉取(模拟换设备 / 刷新后读列表)。
    cloud.rows = [cloud.rows[0]]
    const reloaded = renderHook(() => useSavedWorks(USER))
    await waitFor(() => expect(reloaded.result.current.worksLoading).toBe(false))
    expect(reloaded.result.current.works[0].generation).toEqual(generation)
  })

  it('没有生成记录的作品不带这一列;行里没有该列时读出 null', async () => {
    const hook = renderHook(() => useSavedWorks(USER))
    await waitFor(() => expect(hook.result.current.worksLoading).toBe(false))
    await act(async () => {
      await hook.result.current.saveWork(work())
    })
    expect(cloud.inserted[0]).not.toHaveProperty('generation')
    expect(hook.result.current.works[0].generation).toBeNull()
  })

  it('行里的记录形状不对时当作没有,不让脏值进状态', async () => {
    cloud.rows = [
      {
        id: 'row-1',
        ...work(),
        canvas_data: work().canvasData,
        generation: { ...generation, styleVersion: 'x' },
      },
    ]
    const hook = renderHook(() => useSavedWorks(USER))
    await waitFor(() => expect(hook.result.current.worksLoading).toBe(false))
    expect(hook.result.current.works[0].generation).toBeNull()
  })

  it('迁移 0045 尚未执行(缺 generation 列)时去掉元数据重试,作品本体照常落库', async () => {
    cloud.missingColumns.add('generation')
    const hook = renderHook(() => useSavedWorks(USER))
    await waitFor(() => expect(hook.result.current.worksLoading).toBe(false))
    let saved
    await act(async () => {
      saved = await hook.result.current.saveWork(work({ generation }))
    })
    expect(cloud.inserted).toHaveLength(2)
    expect(cloud.inserted[0].generation).toEqual(generation)
    expect(cloud.inserted[1]).not.toHaveProperty('generation')
    expect(cloud.inserted[1]).not.toHaveProperty('source_kind')
    expect(saved).toMatchObject({ name: '小猫', sourceKind: null })
    expect(hook.result.current.saveState).toBe('saved')
  })
})

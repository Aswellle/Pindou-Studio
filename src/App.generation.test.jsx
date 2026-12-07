import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { HelmetProvider } from 'react-helmet-async'
import { IDBFactory } from 'fake-indexeddb'
import i18n from './i18n'
import App from './App'
import { listWorks, saveDraft, __resetForTests as resetWorksStore } from './services/project/worksStore'

/**
 * App · 生成记录的接线。
 *
 * 覆盖「记录从哪来、到哪去」在 App 层的三个接缝:
 *   1. 草稿里带着生成记录,恢复后显式保存要把它写进作品;
 *   2. 没有记录的草稿保存后不凭空多出字段;
 *   3. 打开一件带记录的作品再保存,记录原样保留(不会被当成手绘丢掉)。
 *
 * 记录本身的形状校验在 generationRecord.test.js,作品/文件的往返在
 * generationRecord.roundtrip.test.js —— 这里只验证 App 没有把它弄丢。
 */

const { canvasProps } = vi.hoisted(() => ({ canvasProps: { current: null } }))

vi.mock('./services/supabase', async importOriginal => {
  const actual = await importOriginal()
  return { ...actual, supabase: null, SUPABASE_URL: '', SUPABASE_DIRECT_URL: '', SUPABASE_PROXIED: false }
})

const generation = {
  version: 1,
  generatedAt: '2026-12-07T00:00:00.000Z',
  engineVersion: 2,
  styleId: 'chibi',
  styleVersion: 3,
  gridWidth: 2,
  gridHeight: 2,
  paletteId: 'perler',
  maxColors: 16,
  brightness: 0,
  contrast: 0,
  removeBackground: true,
  backgroundTolerance: 0.06,
  fingerprint: '1a2b3c4d',
  statistics: {
    usedColorCount: 2,
    blankCellCount: 2,
    singletonComponentCount: 2,
    smallComponentCellCount: 2,
    totalComponents: 2,
    meanColorErrorOklab: 0.05,
    percentile95ColorErrorOklab: 0.12,
  },
  background: null,
}

vi.mock('./components/Canvas', async () => {
  const React = await import('react')
  const MockCanvas = React.forwardRef(function MockCanvas(props, ref) {
    canvasProps.current = props
    React.useImperativeHandle(ref, () => ({
      cancelStroke: () => {},
      resetTransform: () => {},
      fitToScreen: () => {},
    }))
    // 保存入口在画布 HUD:有 onSave 就渲染同名按钮,供保存流程测试点击
    return React.createElement(
      'div',
      { className: 'mock-canvas' },
      props.onSave
        ? React.createElement('button', { 'aria-label': '保存作品', onClick: props.onSave }, 'save')
        : null
    )
  })
  return { default: MockCanvas }
})

// 个人中心只留「打开作品」入口,触发 App.handleLoadWork
vi.mock('./components/ProfilePage', async () => {
  const React = await import('react')
  const savedWork = {
    id: 'w-gen',
    name: '带记录的图纸',
    canvasData: [
      ['#E53935', '#43A047'],
      [null, null],
    ],
    gridSize: 2,
    gridWidth: null,
    gridHeight: null,
    paletteId: 'perler',
    savedAt: '2026-12-07T00:00:00.000Z',
    sourceKind: 'pixel-art-quantized',
    generation,
  }
  return {
    default: ({ onLoadWork }) =>
      React.createElement(
        'button',
        { 'data-testid': 'load-work', onClick: () => onLoadWork(savedWork) },
        'load work'
      ),
  }
})

function installMatchMedia() {
  const orig = window.matchMedia
  window.matchMedia = query => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
  return () => {
    window.matchMedia = orig
  }
}

let restoreMedia

beforeAll(async () => {
  window.scrollTo = () => {}
  await i18n.changeLanguage('zh-CN')
})

beforeEach(() => {
  localStorage.clear()
  globalThis.indexedDB = new IDBFactory()
  resetWorksStore()
  restoreMedia = installMatchMedia()
})

afterEach(() => {
  cleanup()
  restoreMedia()
  localStorage.clear()
})

function renderApp(initialEntries = ['/']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <HelmetProvider>
        <App />
      </HelmetProvider>
    </MemoryRouter>
  )
}

async function restoreDraft() {
  await waitFor(() => expect(document.body.querySelector('.draft-restore-dialog')).toBeTruthy())
  const restoreBtn = [...document.body.querySelectorAll('.draft-restore-actions button')].find(
    b => b.textContent === i18n.t('autosave.restore')
  )
  await act(async () => {
    fireEvent.click(restoreBtn)
  })
}

/** 画布 HUD 的保存按钮 → 弹层 → 确认(名称留空,沿用 designName) */
async function saveViaDialog() {
  const saveBtn = document.body.querySelector('button[aria-label="保存作品"]')
  expect(saveBtn).toBeTruthy()
  await act(async () => {
    fireEvent.click(saveBtn)
  })
  await waitFor(() => expect(document.body.querySelector('.save-dialog')).toBeTruthy())
  const confirmBtn = [...document.body.querySelectorAll('.save-dialog-actions button')].find(
    b => b.textContent === i18n.t('gallery.saveConfirm')
  )
  await act(async () => {
    fireEvent.click(confirmBtn)
  })
}

describe('App · 生成记录的保存与还原', () => {
  it('恢复带生成记录的草稿后保存,记录随作品落库', async () => {
    await saveDraft({
      canvasData: [
        ['#E53935', '#43A047'],
        [null, null],
      ],
      gridSize: 2,
      paletteId: 'perler',
      sourceKind: 'pixel-art-quantized',
      generation,
      savedAt: '2026-12-07T00:00:00.000Z',
    })
    resetWorksStore()

    renderApp()
    await restoreDraft()
    await waitFor(() => expect(canvasProps.current?.committedData?.[0]?.[0]).toBe('#E53935'))

    await saveViaDialog()
    await waitFor(async () => expect(await listWorks()).toHaveLength(1))
    const [work] = await listWorks()
    expect(work.sourceKind).toBe('pixel-art-quantized')
    expect(work.generation).toEqual(generation)
  })

  it('没有生成记录的手绘作品保存后不带这一字段', async () => {
    renderApp()
    await waitFor(() => expect(canvasProps.current?.committedData).toBeTruthy())

    await act(async () => {
      canvasProps.current.onCanvasChange([
        ['#E53935', null],
        [null, null],
      ])
    })
    await waitFor(() => expect(canvasProps.current.committedData[0][0]).toBe('#E53935'))

    await saveViaDialog()
    await waitFor(async () => expect(await listWorks()).toHaveLength(1))
    const [work] = await listWorks()
    expect('generation' in work).toBe(false)
  })

  it('打开带记录的作品再保存,记录不会丢', async () => {
    const { findByTestId } = renderApp(['/profile'])
    fireEvent.click(await findByTestId('load-work'))
    await waitFor(() => expect(canvasProps.current?.committedData?.[0]?.[0]).toBe('#E53935'))

    await saveViaDialog()
    await waitFor(async () => expect(await listWorks()).toHaveLength(1))
    const [work] = await listWorks()
    expect(work.generation).toEqual(generation)
  })
})

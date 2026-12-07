import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { HelmetProvider } from 'react-helmet-async'
import { IDBFactory } from 'fake-indexeddb'
import i18n from './i18n'
import App from './App'

import { MARD291_PALETTE } from './data/palettes/mard'
import { PERLER_PALETTE } from './data/palettes/perler'
import { listWorks, __resetForTests as resetWorksStore } from './services/project/worksStore'

/**
 * App · 量化结果应用到画布 / 进入编辑器 的边界。
 *
 * 覆盖交接数据的三种边界:品牌色号与 HEX 混合、行宽不一致的矩阵、进入编辑器
 * 的导航。JSON 里出现 `P18` 这类品牌 ID 是正常输入(Worker 输出),App 必须
 * 解析成 HEX 再进 canvasData;行宽不一致则整次拒绝,不能半张图纸进画布。
 */

const { canvasProps } = vi.hoisted(() => ({ canvasProps: { current: null } }))
// 目标色卡是 MARD(221 色),交接数据里的 P18 只在 MARD291 扩展里有、P01 只有 Perler 有:
// 解析顺序是目标色卡 → 其余品牌,两条兜底都要走通。
const mardHex = id => MARD291_PALETTE.colors.find(color => color.id === id).hex
const perlerHex = id => PERLER_PALETTE.colors.find(color => color.id === id).hex

vi.mock('./services/supabase', async importOriginal => {
  const actual = await importOriginal()
  return { ...actual, supabase: null, SUPABASE_URL: '', SUPABASE_DIRECT_URL: '', SUPABASE_PROXIED: false }
})

vi.mock('./components/Canvas', async () => {
  const React = await import('react')
  const MockCanvas = React.forwardRef(function MockCanvas(props, ref) {
    canvasProps.current = props
    React.useImperativeHandle(ref, () => ({
      cancelStroke: () => {},
      resetTransform: () => {},
      fitToScreen: () => {},
    }))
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

// 转换页只留三个入口,直接驱动 App 的 handleQuantizerApply / handleQuantizerToEditor
vi.mock('./components/CreateImagePage', async () => {
  const React = await import('react')
  const { useNavigate } = await import('react-router-dom')
  const valid = [
    ['P18', '#123456'],
    [null, 'P01'],
  ]
  const handoff = { gridSize: 2, gridWidth: 2, gridHeight: 2, palette: 'mard', renderMode: 'chibi' }
  return {
    default: ({ onApply, onEnterEditor }) => {
      // 生产里「应用到画布」由转换页的 onClose 回到画布;这里用导航模拟同一路径,
      // 让 App 的 Canvas 挂载后可以直接读画布状态。
      const navigate = useNavigate()
      const apply = (data, options) => {
        onApply(data, options)
        navigate('/')
      }
      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            'data-testid': 'apply-chibi',
            onClick: () => apply(valid, { ...handoff, sourceKind: 'pixel-art-quantized' }),
          },
          'apply chibi'
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'apply-photo',
            onClick: () => apply(valid, { ...handoff, renderMode: 'photo', sourceKind: 'photo-quantized' }),
          },
          'apply photo'
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'apply-irregular',
            onClick: () =>
              apply([['P01'], ['P01', 'P02']], {
                ...handoff,
                palette: 'perler',
                renderMode: 'photo',
                sourceKind: 'photo-quantized',
              }),
          },
          'apply irregular'
        ),
        React.createElement(
          'button',
          {
            'data-testid': 'to-editor',
            onClick: () => onEnterEditor(valid, { ...handoff, sourceKind: 'pixel-art-quantized' }),
          },
          'to editor'
        )
      )
    },
  }
})

function installMatchMedia() {
  const orig = window.matchMedia
  window.matchMedia = query => ({
    matches: false,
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

function renderApp() {
  return render(
    <MemoryRouter initialEntries={['/create/image']}>
      <HelmetProvider>
        <App />
      </HelmetProvider>
    </MemoryRouter>
  )
}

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

describe('App · 量化结果应用到画布', () => {
  it('品牌色号与 HEX 混合的矩阵解析成 HEX,来源随保存落库', async () => {
    const { findByTestId } = renderApp()
    fireEvent.click(await findByTestId('apply-chibi'))
    await waitFor(() => expect(canvasProps.current?.committedData?.[0]?.[0]).toBe(mardHex('P18')))

    const data = canvasProps.current.committedData
    expect(data[0][0]).toBe(mardHex('P18'))
    expect(data[0][1]).toBe('#123456')
    expect(data[1][0]).toBeNull()
    expect(data[1][1]).toBe(perlerHex('P01'))

    await saveViaDialog()
    await waitFor(async () => expect(await listWorks()).toHaveLength(1))
    expect((await listWorks())[0].sourceKind).toBe('pixel-art-quantized')
  })

  it('行宽不一致的矩阵被整次拒绝,画布保持默认空白', async () => {
    const { findByTestId } = renderApp()
    fireEvent.click(await findByTestId('apply-irregular'))
    await waitFor(() => expect(canvasProps.current?.committedData).toBeTruthy())
    // 没有半张图纸进画布:仍是 29×29 的默认空画布,而不是 2×1 的残片。
    const data = canvasProps.current.committedData
    expect(data).toHaveLength(29)
    expect(data.every(row => row.every(cell => cell === null))).toBe(true)
  })

  it('照片量化保存为 photo-quantized 来源', async () => {
    const { findByTestId } = renderApp()
    fireEvent.click(await findByTestId('apply-photo'))
    await waitFor(() => expect(canvasProps.current?.committedData?.[0]?.[0]).toBe(mardHex('P18')))
    expect(canvasProps.current.committedData[1][1]).toBe(perlerHex('P01'))
    await saveViaDialog()
    await waitFor(async () => expect(await listWorks()).toHaveLength(1))
    expect((await listWorks())[0].sourceKind).toBe('photo-quantized')
  })

  it('「进入编辑器」导航到 /editor 并渲染编辑器外壳', async () => {
    const { findByTestId } = renderApp()
    fireEvent.click(await findByTestId('to-editor'))
    await waitFor(() => expect(document.querySelector('.editor-page')).toBeTruthy(), { timeout: 10000 })
    expect(canvasProps.current.committedData[0][0]).toBe(mardHex('P18'))
  })
})

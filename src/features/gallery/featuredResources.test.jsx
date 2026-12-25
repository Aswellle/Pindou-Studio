import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import GalleryPage from './GalleryPage'
import i18n from '../../i18n'

/**
 * 精选资源区块(0032):人工策展关系按 sort_order 解析到前台。
 *
 * useGalleryContent 整体 mock:关系表由后台管理,这里只验证公开侧的
 * 解析与展示契约 —— 保序、跳过不可读 id、无关系时整段隐藏。
 */

const galleryContentState = {
  enabled: true,
  loading: false,
  error: '',
  themes: [],
  collections: [],
  homeSections: [],
  themeTemplateIds: new Map(),
  collectionTemplateIds: new Map(),
  featuredTemplateIds: [],
}

vi.mock('../../hooks/useGalleryContent', () => ({
  useGalleryContent: () => galleryContentState,
}))

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN')
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    fillRect: () => {},
    strokeRect: () => {},
    clearRect: () => {},
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fill: () => {},
    arc: () => {},
    save: () => {},
    restore: () => {},
    clip: () => {},
    translate: () => {},
    scale: () => {},
    drawImage: () => {},
    setTransform: () => {},
    fillText: () => {},
    createRadialGradient: () => ({ addColorStop: () => {} }),
  }
  HTMLCanvasElement.prototype.getContext = () => ctx
})

afterEach(() => {
  cleanup()
  galleryContentState.featuredTemplateIds = []
  galleryContentState.themes = []
  galleryContentState.collections = []
  galleryContentState.themeTemplateIds = new Map()
  galleryContentState.collectionTemplateIds = new Map()
  localStorage.clear()
})

const templates = [
  {
    id: 'tpl-1',
    name: '鸭子',
    nameZh: '鸭子',
    category: 'animal',
    difficulty: 'easy',
    size: 2,
    pattern: [[null]],
  },
  {
    id: 'tpl-2',
    name: '猫',
    nameZh: '猫',
    category: 'animal',
    difficulty: 'easy',
    size: 2,
    pattern: [[null]],
  },
  {
    id: 'tpl-3',
    name: '房子',
    nameZh: '房子',
    category: 'icon',
    difficulty: 'easy',
    size: 2,
    pattern: [[null]],
  },
]

const cloudStore = {
  enabled: true,
  loading: false,
  error: null,
  templates,
  categories: [],
  refresh: vi.fn(),
  loadAll: vi.fn(),
}

const setup = (initialEntries = ['/gallery']) =>
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <GalleryPage onLoadTemplate={vi.fn()} cloudStore={cloudStore} />
    </MemoryRouter>
  )

describe('GalleryPage · 精选资源区块', () => {
  it('默认最新 feed 不展示策展区块(精选只在显式 feed=featured 时出现)', () => {
    galleryContentState.featuredTemplateIds = ['tpl-2', 'tpl-1']
    const { container } = setup()
    expect(document.getElementById('gallery-tab-latest').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByText('精选资源')).toBeNull()
    expect(container.querySelector('.gallery-section')).toBeNull()
  })

  it('按后台顺序展示精选资源,关系外的模板不出现', () => {
    galleryContentState.featuredTemplateIds = ['tpl-2', 'tpl-1']
    const { container } = setup(['/gallery?feed=featured'])
    const section = container.querySelector('.gallery-section')
    expect(section).toBeTruthy()
    expect(screen.getByText('精选资源')).toBeTruthy()
    const names = [...section.querySelectorAll('.template-name')].map(el => el.textContent)
    // featuredTemplateIds 顺序即展示顺序;tpl-3 未被精选,不在区块里
    expect(names).toEqual(['猫', '鸭子'])
    // 策展视图不显示「共 N 张图纸」——那个数字统计的是全库网格,与屏幕内容无关
    expect(screen.queryByText(/共 \d+ 张图纸/)).toBeNull()
  })

  it('关系中引用了不存在/已删除的模板时跳过,不渲染断链卡片', () => {
    galleryContentState.featuredTemplateIds = ['tpl-gone', 'tpl-1', 'tpl-3']
    const { container } = setup(['/gallery?feed=featured'])
    const names = [...container.querySelectorAll('.gallery-section .template-name')].map(el => el.textContent)
    expect(names).toEqual(['鸭子', '房子'])
  })

  it('侧栏「全部图纸」绕过策展视图,展示关系外的全部模板', () => {
    galleryContentState.featuredTemplateIds = ['tpl-2', 'tpl-1']
    const { container } = setup(['/gallery?feed=featured'])
    // 精选视图只展示人工策展的两张
    expect(container.querySelectorAll('.template-card').length).toBe(2)

    fireEvent.click(screen.getByRole('button', { name: '全部图纸' }))
    // 浏览态:精选资源区块隐藏,全量网格(含未精选的 tpl-3)出现
    expect(screen.queryByText('精选资源')).toBeNull()
    expect(container.querySelectorAll('.template-card').length).toBe(3)
    expect(screen.getByText('浏览资源全集，可用搜索与筛选缩小范围')).toBeTruthy()
  })

  it('云端模板降级时即使策展内容可读,也回退到本地模板网格而不是空白面板', () => {
    // cloudDown 只取决于模板拉取;内容表(主题)可能已经加载成功。
    // 此时策展区块不会渲染(discoveryEnabled=false),不能因此进入策展视图。
    galleryContentState.themes = [
      {
        id: 'th1',
        slug: 'spring',
        title: '春',
        description: '',
        coverUrl: '',
        status: 'published',
        isFeatured: false,
        sortOrder: 0,
        translations: {},
      },
    ]
    galleryContentState.themeTemplateIds = new Map([['th1', []]])

    const { container } = render(
      <MemoryRouter initialEntries={['/gallery?feed=featured']}>
        <GalleryPage
          onLoadTemplate={vi.fn()}
          cloudStore={{
            enabled: true,
            loading: false,
            error: 'timeout',
            templates: [],
            categories: [],
            refresh: vi.fn(),
            loadAll: vi.fn(),
          }}
        />
      </MemoryRouter>
    )

    expect(container.querySelector('.cloud-offline-banner')).toBeTruthy()
    expect(container.querySelectorAll('.template-card').length).toBeGreaterThan(0)
    expect(screen.queryByText('精选资源')).toBeNull()
  })

  it('没有精选关系时整段隐藏,不渲染空标题', () => {
    const { container } = setup(['/gallery?feed=featured'])
    expect(screen.queryByText('精选资源')).toBeNull()
    expect(container.querySelector('.gallery-section')).toBeNull()
    // 精选视图无策展资源(主题/合集也为空)→ 回退完整模板网格
    expect(container.querySelectorAll('.template-card').length).toBe(3)
    // 网格视图继续显示真实结果数
    expect(screen.getByText('共 3 张图纸')).toBeTruthy()
  })
})

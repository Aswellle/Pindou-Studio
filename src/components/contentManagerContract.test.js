import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 内容运营样式归属契约。
 *
 * 背景:`ContentManager` 的样式一度写在 `features/gallery/gallery.css` 里,
 * 而后台与图库页面分属不同的懒加载 chunk。生产构建下直接打开 /admin(没有先
 * 访问过图库)不会加载 gallery.css,内容运营板块的状态徽标、健康检查列表、
 * 表单与关联编辑器全部失去样式。样式必须跟着组件走、由组件自己导入。
 */

const COMPONENTS = join(process.cwd(), 'src', 'components')
const GALLERY_CSS = join(process.cwd(), 'src', 'features', 'gallery', 'gallery.css')

const MANAGER_JSX = readFileSync(join(COMPONENTS, 'ContentManager.jsx'), 'utf8')
const MANAGER_CSS = readFileSync(join(COMPONENTS, 'ContentManager.css'), 'utf8')
const GALLERY_CSS_TEXT = readFileSync(GALLERY_CSS, 'utf8')

describe('内容运营样式归属', () => {
  it('ContentManager 组件自己导入 ContentManager.css', () => {
    expect(MANAGER_JSX).toMatch(/import\s+['"]\.\/ContentManager\.css['"]/)
  })

  it('内容运营专属样式不再留在图库样式表里', () => {
    for (const selector of [
      '.content-kind-tabs',
      '.content-health-list',
      '.content-form-lang',
      '.content-link-row',
      '.admin-checkbox',
    ]) {
      expect(MANAGER_CSS).toContain(selector)
      expect(GALLERY_CSS_TEXT).not.toContain(selector)
    }
  })
})

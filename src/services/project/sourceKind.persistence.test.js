import { describe, expect, it } from 'vitest'
import { canvasToLegacyWork, legacyWorkToProject } from './adapters.js'
import { projectToImportWork } from './importProject.js'

/**
 * legacy-work 是读取旧数据时补的默认来源,不是真实来源。
 * works 表的来源约束不接受它:一旦写回,云端保存会被拒绝并降级成「无来源」,
 * 「保存 → 重开 → 再保存」就会丢掉真正的来源类别。
 */

const canvasData = [
  ['#E53935', null],
  [null, null],
]

describe('来源类别的持久化边界', () => {
  it('legacy-work 不会写进作品;真实来源原样保留', () => {
    expect(canvasToLegacyWork({ canvasData, sourceKind: 'legacy-work' })).not.toHaveProperty('sourceKind')
    expect(canvasToLegacyWork({ canvasData, sourceKind: 'gallery-copy' }).sourceKind).toBe('gallery-copy')
    expect(canvasToLegacyWork({ canvasData, sourceKind: 'pixel-art-quantized' }).sourceKind).toBe(
      'pixel-art-quantized'
    )
  })

  it('导入项目时 legacy-work 落为 native-file,其它白名单来源保留', () => {
    const project = kind => ({
      name: '图纸',
      grid: { width: 2, height: 2, cells: canvasData },
      palette: { paletteId: 'perler' },
      source: { kind },
    })
    expect(projectToImportWork(project('legacy-work')).sourceKind).toBe('native-file')
    expect(projectToImportWork(project('chart-import')).sourceKind).toBe('chart-import')
    expect(projectToImportWork(project('not-a-kind')).sourceKind).toBe('native-file')
  })

  it('旧作品读取时仍然把缺失来源补成 legacy-work(读取默认值不受影响)', () => {
    expect(legacyWorkToProject({ canvasData }).source.kind).toBe('legacy-work')
  })
})

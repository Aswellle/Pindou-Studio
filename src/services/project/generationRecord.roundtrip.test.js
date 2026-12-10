import { describe, expect, it } from 'vitest'
import { canvasToLegacyWork, legacyWorkToProject, projectToLegacyWork } from './adapters.js'
import { createGenerationRecord } from './generationRecord.js'
import { parseImportText, projectToImportWork } from './importProject.js'
import { projectToFileObject, projectToFileText } from './exportProject.js'
import { normalizeProject } from './projectModel.js'

const result = {
  renderMode: 'chibi',
  pixelStyle: 'chibi',
  width: 21,
  height: 16,
  engineVersion: 2,
  styleVersion: 3,
  settingsFingerprint: '{"engineVersion":2,"styleId":"chibi"}',
  effectiveMaxColors: 24,
  statistics: {
    usedColorCount: 15,
    blankCellCount: 4,
    singletonComponentCount: 19,
    smallComponentCellCount: 30,
    totalComponents: 88,
    meanColorErrorOklab: 0.0671,
    percentile95ColorErrorOklab: 0.172,
  },
  background: { accepted: false, reason: 'border-mixed', removedCells: 0, agreement: 0.4 },
}
const settings = {
  paletteId: 'perler',
  maxColors: 24,
  brightness: 0,
  contrast: 0,
  removeBackground: true,
  backgroundTolerance: 0.06,
}
const generation = createGenerationRecord(result, settings, { generatedAt: '2026-12-07T00:00:00.000Z' })
const canvasData = Array.from({ length: 16 }, () => Array.from({ length: 21 }, () => '#F0B08A'))

describe('生成记录随作品往返', () => {
  it('画布 → 作品 → 项目:记录原样带到 source.generation', () => {
    const work = canvasToLegacyWork({
      canvasData,
      name: '小猫',
      sourceKind: 'pixel-art-quantized',
      generation,
    })
    expect(work.generation).toEqual(generation)
    const project = legacyWorkToProject(work)
    expect(project.source.kind).toBe('pixel-art-quantized')
    expect(project.source.generation).toEqual(generation)
  })

  it('没有生成记录的作品不会凭空多出字段', () => {
    const work = canvasToLegacyWork({ canvasData, name: '手绘' })
    expect('generation' in work).toBe(false)
    expect('generation' in projectToLegacyWork(legacyWorkToProject(work))).toBe(false)
    const exported = projectToFileObject(legacyWorkToProject(work))
    expect(exported.source.generation).toBeNull()
  })

  it('项目文件带着生成记录,重新导入后一字不差', () => {
    const project = legacyWorkToProject(
      canvasToLegacyWork({ canvasData, name: '小猫', sourceKind: 'pixel-art-quantized', generation })
    )
    const text = projectToFileText(project)
    const parsed = parseImportText(text, { allowTemplate: false })
    expect(parsed.ok).toBe(true)
    expect(parsed.projects[0].source.generation).toEqual(generation)
    expect(projectToImportWork(parsed.projects[0]).generation).toEqual(generation)
  })

  it('项目文件里的生成记录同样只收白名单字段', () => {
    const project = legacyWorkToProject(canvasToLegacyWork({ canvasData, generation }))
    const file = projectToFileObject(project)
    expect(file.source.generation).toEqual(generation)
    const tampered = JSON.parse(projectToFileText(project))
    tampered.source.generation.injected = 'drop me'
    const parsed = parseImportText(JSON.stringify(tampered), { allowTemplate: false })
    expect(parsed.ok).toBe(true)
    expect('injected' in parsed.projects[0].source.generation).toBe(false)
  })

  it('对不上形状的记录在每一条写入路径上都被丢弃,而不是带进模型或文件', () => {
    const broken = { ...generation, styleVersion: 'three' }
    expect(canvasToLegacyWork({ canvasData, generation: broken })).not.toHaveProperty('generation')
    expect(legacyWorkToProject({ canvasData, generation: broken }).source.generation).toBeNull()
    expect(
      projectToLegacyWork({ ...legacyWorkToProject({ canvasData }), source: { generation: broken } })
    ).not.toHaveProperty('generation')
    const file = projectToFileObject({
      ...legacyWorkToProject({ canvasData }),
      source: { generation: broken },
    })
    expect(file.source.generation).toBeNull()
    const parsed = parseImportText(
      JSON.stringify({ ...file, source: { ...file.source, generation: broken } }),
      {
        allowTemplate: false,
      }
    )
    expect(parsed.ok).toBe(true)
    expect(parsed.projects[0].source.generation).toBeNull()
  })

  it('normalizeProject 保留合法记录并复制为新对象', () => {
    const project = legacyWorkToProject(canvasToLegacyWork({ canvasData, generation }))
    const normalized = normalizeProject(project)
    expect(normalized.source.generation).toEqual(generation)
    expect(normalized.source.generation).not.toBe(project.source.generation)
  })
})

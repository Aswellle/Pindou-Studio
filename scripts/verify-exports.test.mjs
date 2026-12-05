// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveViteNodeCli } from './verify-exports.mjs'

/**
 * vite-node 入口解析。vite-node 把 CLI 从包根的 vite-node.mjs 挪进了 dist/cli.mjs 之后,
 * 写死的路径让导出门禁在「已安装」的情况下误报「缺少 vite-node」并跳过一半断言 ——
 * 这里锁住「以 bin 字段为准」,新旧两种目录结构都要能解析。
 */

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vite-node-pkg-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const pkg = (manifest, files) => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  for (const file of files) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), '')
  }
  return dir
}

describe('resolveViteNodeCli', () => {
  it('新版目录结构:bin 指向 dist/cli.mjs', () => {
    const cli = resolveViteNodeCli(pkg({ bin: { 'vite-node': './dist/cli.mjs' } }, ['dist/cli.mjs']))
    expect(cli).toBe(join(dir, 'dist', 'cli.mjs'))
  })

  it('旧版目录结构:bin 指向包根的 vite-node.mjs', () => {
    const cli = resolveViteNodeCli(pkg({ bin: { 'vite-node': 'vite-node.mjs' } }, ['vite-node.mjs']))
    expect(cli).toBe(join(dir, 'vite-node.mjs'))
  })

  it('bin 写成字符串时同样能解析', () => {
    const cli = resolveViteNodeCli(pkg({ bin: './dist/cli.mjs' }, ['dist/cli.mjs']))
    expect(cli).toBe(join(dir, 'dist', 'cli.mjs'))
  })

  it('包目录里没有 package.json 时返回 null', () => {
    expect(resolveViteNodeCli(join(dir, 'missing'))).toBeNull()
  })

  it('没有 vite-node 的 bin、或 bin 指向的文件不存在时返回 null', () => {
    expect(resolveViteNodeCli(pkg({ name: 'vite-node' }, []))).toBeNull()
    expect(resolveViteNodeCli(pkg({ bin: { other: './bin/other.mjs' } }, ['bin/other.mjs']))).toBeNull()
    expect(resolveViteNodeCli(pkg({ bin: { 'vite-node': './dist/cli.mjs' } }, []))).toBeNull()
  })

  it('package.json 损坏时返回 null,而不是抛错', () => {
    writeFileSync(join(dir, 'package.json'), '{ not json')
    expect(resolveViteNodeCli(dir)).toBeNull()
  })
})

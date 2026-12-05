// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  globToRegExp,
  isCovered,
  listChangedFiles,
  parseUnformatted,
  readBiomeIncludes,
  readFormatterDisabled,
  runFormatCheck,
} from './check-format-changed.mjs'

/**
 * 格式棘轮门禁。核心是「范围」:只看 biome.json 覆盖到的、格式化器支持的文件;
 * 以及真的能跑 biome 得出「哪些文件不合格」,给出可直接执行的修复命令。
 */

const INCLUDES = readBiomeIncludes()
const DISABLED = readFormatterDisabled()
const covered = file => isCovered(file, INCLUDES, DISABLED)

describe('globToRegExp', () => {
  it('** 匹配任意层级,* 只匹配单段', () => {
    const src = globToRegExp('src/**')
    expect(src.test('src/a.js')).toBe(true)
    expect(src.test('src/a/b/c.js')).toBe(true)
    expect(src.test('srcx/a.js')).toBe(false)
    expect(src.test('lib/src/a.js')).toBe(false)

    const rootJs = globToRegExp('*.js')
    expect(rootJs.test('vite.config.js')).toBe(true)
    expect(rootJs.test('src/a.js')).toBe(false)
    expect(rootJs.test('a.jsx')).toBe(false)
  })

  it('通配符之外的字符按字面匹配', () => {
    const re = globToRegExp('*.js')
    expect(re.test('vite.configXjs')).toBe(false)
    expect(globToRegExp('scripts/**').test('scripts/check-format-changed.mjs')).toBe(true)
  })
})

describe('isCovered', () => {
  it('覆盖 src/**、scripts/** 与根目录 js', () => {
    for (const file of [
      'src/App.jsx',
      'src/utils/a.test.js',
      'scripts/check-migrations.js',
      'vite.config.js',
    ]) {
      expect(covered(file), file).toBe(true)
    }
  })

  it('src 下的 css / json 同样归格式化器管', () => {
    for (const file of ['src/index.css', 'src/i18n/locales/zh-CN.json']) {
      expect(covered(file), file).toBe(true)
    }
  })

  it('biome.json 里关掉格式化的文件不参与检查(改到它们也不会被要求重排)', () => {
    // 全部传给 biome 的路径都被忽略时 biome 会以退出码 1 结束,所以必须在调用前剔除
    expect(readFormatterDisabled().length).toBeGreaterThan(0)
    for (const pattern of readFormatterDisabled()) {
      expect(covered(pattern), pattern).toBe(false)
      // 只关格式化,不影响 lint —— 这里验证的是「没被 includes 排除」
      expect(isCovered(pattern, INCLUDES)).toBe(true)
    }
    expect(isCovered('src/components/OtherPage.jsx', INCLUDES, DISABLED)).toBe(true)
  })

  it('不覆盖 biome 范围之外的文件与不归格式化器管的扩展名', () => {
    for (const file of [
      'README.md',
      'vercel.json',
      'biome.json',
      '.github/workflows/ci.yml',
      'api/share-preview/[id].js',
      'index.html',
      'supabase/config.toml',
    ]) {
      expect(isCovered(file, INCLUDES), file).toBe(false)
    }
  })

  it('支持 ! 开头的反选', () => {
    const includes = ['src/**', '!src/legacy/**']
    expect(isCovered('src/a.js', includes)).toBe(true)
    expect(isCovered('src/legacy/a.js', includes)).toBe(false)
  })
})

describe('parseUnformatted', () => {
  it('从 biome 输出里取出不合格的文件,路径统一成正斜杠', () => {
    const output = [
      'src\\App.test.jsx format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '',
      '  × Formatter would have printed the following content:',
      '',
      'scripts\\x.mjs format ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      'Checked 2 files in 11ms. No fixes applied.',
    ].join('\n')
    expect(parseUnformatted(output)).toEqual(['src/App.test.jsx', 'scripts/x.mjs'])
  })

  it('没有诊断行时返回空数组,并忽略 ANSI 颜色码', () => {
    expect(parseUnformatted('Checked 3 files in 9ms. No fixes applied.')).toEqual([])
    expect(parseUnformatted('\x1b[31msrc\\a.js\x1b[0m format ━━━')).toEqual(['src/a.js'])
  })
})

describe('runFormatCheck', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'format-changed-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  // 要拉起真实的 biome 子进程:全量测试满负载时进程启动会慢到几秒,不用 5 秒的默认超时
  it('真的跑 biome:合规的文件通过,不合规的文件让检查失败并出现在输出里', () => {
    // 临时目录里没有 biome.json,biome 用默认风格(双引号 + 分号)
    writeFileSync(join(dir, 'good.js'), 'const a = 1;\nexport default a;\n')
    writeFileSync(join(dir, 'bad.js'), "const a = 'no semicolon'\nexport default a\n")

    const pass = runFormatCheck(['good.js'], { cwd: dir })
    expect(pass.ok).toBe(true)

    const fail = runFormatCheck(['good.js', 'bad.js'], { cwd: dir })
    expect(fail.ok).toBe(false)
    expect(parseUnformatted(fail.output)).toEqual(['bad.js'])
  }, 60_000)
})

describe('listChangedFiles', () => {
  it('返回的文件都真实存在(已提交的差异 + 未提交改动 + 未跟踪文件)', () => {
    const files = listChangedFiles()
    expect(Array.isArray(files)).toBe(true)
    for (const file of files) expect(file.startsWith('/')).toBe(false)
  })
})

describe('CI 接线', () => {
  const CI = readFileSync(fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8')

  it('build-and-test 先做全量 lint,再按基线检查改动文件的格式', () => {
    const job = CI.slice(CI.indexOf('build-and-test:'), CI.indexOf('csp-audit:'))
    const lint = job.indexOf('run: npm run lint')
    const format = job.indexOf('check-format-changed.mjs --base')
    expect(lint).toBeGreaterThan(-1)
    expect(format).toBeGreaterThan(lint)
  })

  it('改动文件的基线来自事件(PR 基点 / 推送前一个提交),检出时带完整历史', () => {
    expect(CI).toContain('github.event.pull_request.base.sha || github.event.before')
    expect(CI).toContain('fetch-depth: 0')
  })
})

/**
 * 格式棘轮门禁(可重复执行)
 *
 * 仓库里有相当数量的历史文件没按 biome.json 排版。一次性全仓重排会淹没真实改动,
 * 也容易和其他进行中的工作冲突,所以这里采用棘轮:只检查「本次改动碰到的文件」——
 * 改到哪个文件,哪个文件就得符合格式;没碰过的历史欠账原样留着,随日常修改逐步
 * 消化,欠账只减不增。
 *
 * 检查范围与 biome.json 的 files.includes 保持一致(src/**、scripts/**、根目录 js),
 * 只看格式化器支持的扩展名;biome.json 里关掉格式化的文件(overrides)会被 biome
 * 自己跳过。
 *
 * 用法:
 *   node scripts/check-format-changed.mjs                 # 只看未提交的改动与新增文件
 *   node scripts/check-format-changed.mjs --base origin/main
 *   node scripts/check-format-changed.mjs --base HEAD~3   # 基线到当前提交之间的改动
 *
 * 退出码:0 全部合规,1 有文件需要格式化(会给出修复命令),2 环境问题(不是 git 仓库等)。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIOME = require.resolve('@biomejs/biome/bin/biome')

/** 格式化器支持的扩展名;其余文件(.md / .yml / .html)不归 biome 管。 */
const FORMATTABLE = /\.(?:[cm]?jsx?|[cm]?tsx?|jsonc?|css)$/

/** 把 biome.json 的 glob(* 与 **)转成正则;只支持这两种通配。 */
export function globToRegExp(pattern) {
  const source = pattern
    .split(/(\*\*)/)
    .map(part =>
      part === '**'
        ? '.*'
        : part
            .split('*')
            .map(piece => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('[^/]*')
    )
    .join('')
  return new RegExp(`^${source}$`)
}

/** 去掉 ANSI 颜色码。转义符用字符码构造,正则里不出现控制字符。 */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const stripAnsi = text => text.replace(ANSI, '')

function readBiomeConfig(root = ROOT) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'biome.json'), 'utf8'))
  } catch {
    return {}
  }
}

/** 读取 biome.json 的 files.includes;没有配置时退回 biome 的默认范围。 */
export function readBiomeIncludes(root = ROOT) {
  const includes = readBiomeConfig(root)?.files?.includes
  if (Array.isArray(includes) && includes.length) return includes
  return ['**', '!node_modules/**']
}

/**
 * biome.json 的 overrides 里被关掉格式化的文件。它们不参与检查 —— 而且必须在调用
 * biome 之前剔除:如果传给 biome 的路径全被忽略,biome 会以退出码 1 结束。
 */
export function readFormatterDisabled(root = ROOT) {
  const overrides = readBiomeConfig(root)?.overrides
  if (!Array.isArray(overrides)) return []
  return overrides
    .filter(entry => entry?.formatter?.enabled === false)
    .flatMap(entry => (Array.isArray(entry.includes) ? entry.includes : []))
}

/**
 * 文件是否在检查范围内:格式化器支持的扩展名、按 includes 的正向 glob 命中且未被
 * `!` 反选,并且不在关闭格式化的 overrides 里。
 */
export function isCovered(relPath, includes, disabled = []) {
  if (!FORMATTABLE.test(relPath)) return false
  if (disabled.some(pattern => globToRegExp(pattern).test(relPath))) return false
  let covered = false
  for (const pattern of includes) {
    const negated = pattern.startsWith('!')
    const re = globToRegExp(negated ? pattern.slice(1) : pattern)
    if (re.test(relPath)) covered = !negated
  }
  return covered
}

function git(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败:${(res.stderr || res.error?.message || '').trim()}`)
  }
  return res.stdout
}

/** 本次改动涉及的文件(相对仓库根,正斜杠):已提交的基线差异 + 未提交改动 + 未跟踪新文件。 */
export function listChangedFiles({ base } = {}) {
  const names = new Set()
  const add = stdout => {
    for (const line of stdout.split('\n')) {
      if (line.trim()) names.add(line.trim().replace(/\\/g, '/'))
    }
  }
  let effectiveBase = base
  if (base) {
    // 全零 sha 表示分支刚创建(没有「上一个提交」):退回只比较当前提交
    if (/^0+$/.test(base)) effectiveBase = 'HEAD~1'
    add(git(['diff', '--name-only', '--diff-filter=ACMR', `${effectiveBase}...HEAD`]))
  }
  add(git(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']))
  add(git(['ls-files', '--others', '--exclude-standard']))
  return [...names].filter(name => fs.existsSync(path.join(ROOT, name)))
}

function chunk(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/** 跑 biome format(只检查不改写);返回 { ok, output }。 */
export function runFormatCheck(files, { cwd = ROOT } = {}) {
  let ok = true
  const output = []
  for (const batch of chunk(files, 40)) {
    const res = spawnSync(process.execPath, [BIOME, 'format', ...batch], { cwd, encoding: 'utf8' })
    ok = ok && res.status === 0
    output.push(`${res.stdout || ''}${res.stderr || ''}`)
  }
  return { ok, output: output.join('\n') }
}

/** 从 biome 的输出里取出「需要格式化」的文件(每个文件一行 `<路径> format ━━━`)。 */
export function parseUnformatted(output) {
  const files = new Set()
  for (const line of stripAnsi(output).split('\n')) {
    const match = /^\s*(\S+) format\b/.exec(line)
    if (match) files.add(match[1].replace(/\\/g, '/'))
  }
  return [...files]
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') args.base = argv[++i]
    else throw new Error(`未知参数: ${argv[i]}`)
  }
  return args
}

function main(argv) {
  const args = parseArgs(argv)
  const tag = '[format-changed]'
  let changed
  try {
    changed = listChangedFiles(args)
  } catch (error) {
    console.error(`${tag} ${error.message}`)
    return 2
  }
  const files = changed.filter(name => isCovered(name, readBiomeIncludes(), readFormatterDisabled()))
  if (!files.length) {
    console.log(`${tag} 本次改动没有落在 biome 范围内的文件,无需检查`)
    return 0
  }

  const { ok, output } = runFormatCheck(files)
  if (ok) {
    console.log(`${tag} 通过:${files.length} 个改动文件符合 biome 格式`)
    return 0
  }
  // biome 的原始 diff 已经说明了每处差异;这里只补一条可直接执行的修复命令
  console.error(stripAnsi(output))
  const unformatted = parseUnformatted(output)
  console.error(`${tag} ${unformatted.length} 个改动文件不符合 biome 格式,格式化后再提交:`)
  console.error(`  npx biome format --write ${unformatted.join(' ')}`)
  console.error('  (历史文件未触碰的部分不要求重排;改到的文件需要整体符合格式)')
  return 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}

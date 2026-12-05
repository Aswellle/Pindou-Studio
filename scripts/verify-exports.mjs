/**
 * 导出质量门禁(可重复执行)
 *
 * 把三条既有验证链路收成一个入口,并给出明确的退出码:
 *   1. `verify-export.mjs` — worker 量化 + V1 专业图纸 PNG/SVG;
 *   2. `verify-v2-png.mjs` — PatternDocument + RasterRenderer 的 14 条像素断言;
 *   3. `verify-ironing.mjs` — 高级熨烫效果的像素断言。
 *
 * 依赖 @napi-rs/canvas(devDependency,随 npm ci 安装)。后两条要经 vite-node 运行,
 * 它不在 package.json 里,按需 `npm i --no-save vite-node`。任一依赖缺失时给出
 * 安装命令并以退出码 1 结束 —— 门禁不因“工具没装”被当成通过。
 *
 * 用法:
 *   node scripts/verify-exports.mjs [图片路径] [宽] [高] [maxColors]
 * 未提供图片时使用仓库内置的合成样例(不依赖 testing-images/ 里的用户文件)。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')

/**
 * 解析 vite-node 的 CLI 入口 —— 以包的 bin 字段为准,不写死文件名。
 * vite-node ≤3 的入口在包根(vite-node.mjs),之后挪进了 dist/cli.mjs:写死路径会在
 * 升级后把「已安装」误报成「缺少」。找不到时返回 null,由调用方报错。
 */
export function resolveViteNodeCli(pkgDir) {
  const manifest = path.join(pkgDir, 'package.json')
  if (!fs.existsSync(manifest)) return null
  try {
    const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    const entry = typeof bin === 'string' ? bin : bin?.['vite-node']
    if (typeof entry !== 'string') return null
    const cli = path.join(pkgDir, entry)
    return fs.existsSync(cli) ? cli : null
  } catch {
    return null
  }
}

/**
 * 优先用本地 node_modules,其次复用 npx 缓存;都找不到时明确报错并给出安装命令,
 * 不静默跳过 V2 断言。
 */
function findViteNode() {
  const local = resolveViteNodeCli(path.join(ROOT, 'node_modules', 'vite-node'))
  if (local) return local
  const npxCache = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'npm-cache', '_npx')
    : path.join(process.env.HOME || '', '.npm', '_npx')
  try {
    for (const dir of fs.readdirSync(npxCache)) {
      const candidate = resolveViteNodeCli(path.join(npxCache, dir, 'node_modules', 'vite-node'))
      if (candidate) return candidate
    }
  } catch {
    /* 缓存目录不存在 */
  }
  return null
}

const run = (label, cmd, args) => {
  console.log(`\n=== ${label} ===`)
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT })
  if (res.status !== 0) {
    console.error(`${label} 失败(退出码 ${res.status})`)
    process.exit(res.status || 1)
  }
}

function main() {
  try {
    require.resolve('@napi-rs/canvas')
  } catch {
    console.error('缺少 @napi-rs/canvas。请先运行: npm ci')
    process.exit(1)
  }

  // 默认样例:用 V2 验证脚本同一套合成图,避免依赖用户本地图片
  const SAMPLE = path.join(ROOT, 'verify-output', 'samples', 'sample.png')
  const ensureSample = () => {
    if (fs.existsSync(SAMPLE)) return SAMPLE
    fs.mkdirSync(path.dirname(SAMPLE), { recursive: true })
    const { createCanvas } = require('@napi-rs/canvas')
    const N = 64
    const canvas = createCanvas(N * 8, N * 8)
    const ctx = canvas.getContext('2d')
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const hue = ((x + y) * 360) / (N * 2)
        ctx.fillStyle = `hsl(${hue}, 70%, ${35 + ((x * y) % 40)}%)`
        ctx.fillRect(x * 8, y * 8, 8, 8)
      }
    }
    fs.writeFileSync(SAMPLE, canvas.toBuffer('image/png'))
    return SAMPLE
  }

  const imgPath = process.argv[2] || ensureSample()
  const gridW = process.argv[3] || '57'
  const gridH = process.argv[4] || '57'
  const maxColors = process.argv[5] || '24'

  run('V1 量化 + 专业图纸导出', process.execPath, [
    path.join(ROOT, 'scripts', 'verify-export.mjs'),
    imgPath,
    gridW,
    gridH,
    maxColors,
  ])

  const viteNode = findViteNode()
  if (!viteNode) {
    console.error('缺少 vite-node。请先运行: npm i --no-save vite-node')
    process.exit(1)
  }
  run('V2 PatternDocument 像素断言', process.execPath, [
    viteNode,
    path.join(ROOT, 'scripts', 'verify-v2-png.mjs'),
  ])
  run('高级熨烫效果像素断言', process.execPath, [viteNode, path.join(ROOT, 'scripts', 'verify-ironing.mjs')])

  console.log('\n导出质量门禁通过。')
}

// 仅作为命令执行时才跑门禁;被测试 import 时只暴露解析函数
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

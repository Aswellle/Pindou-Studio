/**
 * 构建产物泄密扫描(可重复执行)
 *
 * 浏览器包里只能有公开配置。部署环境里服务端机密与公开配置并存(Supabase Secret
 * key、service_role key、数据库口令……),任何一处误读 import.meta.env.<机密>、
 * 把 envPrefix 放宽,或某个构建脚本把 process.env 写进 HTML,都会把机密打进 dist/。
 * 这一层在构建**之后**兜底,按两种方式查:
 *
 *   1. 哨兵值 —— CI 构建前把 SENTINEL_ENV_NAMES 里的变量设成 SENTINEL_ 开头的
 *      假值(`--write-github-env`),构建后逐字节比对产物里有没有出现这些值;
 *   2. 密钥特征 —— 只收「正常业务代码不会出现」的高置信形态(service_role JWT、
 *      sb_secret_ / sbp_ 前缀、PEM 私钥块、云厂商 token、带口令的连接串)。anon /
 *      publishable key 本来就是公开信息,不会被误报。
 *
 * 输出只包含变量名、特征名与文件位置,**任何情况下都不打印命中的内容**。
 *
 * 用法:
 *   node scripts/check-build-secrets.mjs                       扫描 dist/(只按特征)
 *   node scripts/check-build-secrets.mjs --require-sentinels   CI:哨兵必须齐全且为假值
 *   node scripts/check-build-secrets.mjs --env-file .env.local 另比对本地 env 文件里的机密值
 *   node scripts/check-build-secrets.mjs --write-github-env    输出 >> $GITHUB_ENV 的环境块
 *   可选:--dist <目录>
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

export const SENTINEL_PREFIX = 'SENTINEL_'

/** 与公开配置并存的服务端 / 旧命名变量。CI 用哨兵值注入,任何值都不得进入产物。 */
export const SENTINEL_ENV_NAMES = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SECRET_KEYS',
  'SUPABASE_ACCESS_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'POSTGRES_PASSWORD',
  'POSTGRES_URL',
  'TURNSTILE_SECRET_KEY',
]

/** env 文件里除上面清单之外,名字本身就像机密的变量(--env-file 时一并比对)。 */
const SECRET_LIKE_NAME = /(SECRET|SERVICE_ROLE|PASSWORD|PRIVATE_KEY|ACCESS_TOKEN|API_KEY)/
const PUBLIC_PREFIX = /^(VITE_|NEXT_PUBLIC_)/

/**
 * 名字本身就像机密的变量。非严格模式下只比对这些:URL / anon key 是公开值,
 * 本来就该出现在包里,按值比对只会得到假阳性。
 */
const isSecretLikeName = name => SECRET_LIKE_NAME.test(name) && !PUBLIC_PREFIX.test(name)

/**
 * 高置信度的密钥特征。命中即失败,所以宁缺毋滥:只收正常业务代码不会出现的形态。
 * 字节偏移以 latin1 解码后的位置计,仅用于定位。
 */
export const SECRET_PATTERNS = [
  { id: 'supabase-secret-key', re: /\bsb_secret_[A-Za-z0-9]{8,}/ },
  { id: 'supabase-access-token', re: /\bsbp_[A-Za-z0-9]{8,}/ },
  { id: 'private-key-block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: 'stripe-live-key', re: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'url-credentials', re: /\bpostgres(?:ql)?:\/\/[^/\s:@"']+:[^@\s"']+@/ },
]

/** PostgREST JWT:anon / publishable key 也是这个形态,只拦带特权角色的。 */
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}\b/g
const PRIVILEGED_JWT_ROLES = new Set(['service_role', 'supabase_admin'])

function* privilegedJwtOffsets(text) {
  for (const match of text.matchAll(JWT_LIKE)) {
    try {
      const payload = JSON.parse(Buffer.from(match[0].split('.')[1], 'base64url').toString('utf8'))
      if (payload && PRIVILEGED_JWT_ROLES.has(payload.role)) yield match.index
    } catch {
      // 不是合法 JSON:只是长得像 JWT 的普通字符串
    }
  }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/**
 * 解析 env 文件(只认 NAME=value,不展开变量),只取机密类变量。
 * 占位符(如 Vercel 拉下来写的 "[SENSITIVE]")与过短的值跳过,并按名字记一笔。
 */
export function readSecretValuesFromEnvFile(content) {
  const values = new Map()
  const skipped = []
  for (const line of content.split(/\r?\n/)) {
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match) continue
    const [, name, raw] = match
    if (!isSecretLikeName(name)) continue
    let value = raw.trim()
    if (/^".*"$/.test(value)) {
      try {
        value = JSON.parse(value)
      } catch {
        value = value.slice(1, -1)
      }
    } else if (/^'.*'$/.test(value)) {
      value = value.slice(1, -1)
    }
    if (typeof value !== 'string' || value.length < 12 || value.startsWith('[')) {
      skipped.push(name)
      continue
    }
    values.set(name, value)
  }
  return { values, skipped }
}

/**
 * 汇总要参与比对的哨兵值。
 *
 * requireAll 为 true(CI):清单里的变量必须齐全且都是 SENTINEL_ 假值 —— 既防止环境块
 * 被删后扫描空转,也防止真实密钥被当成哨兵配进 CI。此时所有变量都比对(假值不该
 * 出现在产物的任何位置)。
 * requireAll 为 false(本地):真实值只可能来自机密类变量,URL / anon key 不参与。
 * envFile 是可选的本地 env 文件,用来比对开发机上的真实机密值。
 */
export function collectSentinels({ env = process.env, envFile, requireAll = false } = {}) {
  const sentinels = new Map()
  const problems = []
  const notes = []
  for (const name of SENTINEL_ENV_NAMES) {
    const value = env[name]
    if (typeof value !== 'string' || value.trim() === '') {
      if (requireAll) problems.push(`${name} 未设置:CI 必须先用 --write-github-env 注入哨兵`)
      continue
    }
    if (requireAll) {
      if (!value.startsWith(SENTINEL_PREFIX)) {
        problems.push(`${name} 的值不是哨兵:CI 里不应出现真实密钥`)
        continue
      }
    } else if (!isSecretLikeName(name)) {
      continue
    }
    sentinels.set(name, value)
  }
  if (envFile) {
    const { values, skipped } = readSecretValuesFromEnvFile(fs.readFileSync(envFile, 'utf8'))
    for (const [name, value] of values) {
      // 真实环境变量优先于文件里的值
      if (!sentinels.has(name)) sentinels.set(name, value)
    }
    if (skipped.length) notes.push(`已跳过占位符或过短的值: ${skipped.join(', ')}`)
  }
  return { sentinels, problems, notes }
}

/** 扫描目录。返回的 findings 只含文件名、类别与偏移,绝不含命中内容。 */
export function scanBuild({ distDir, sentinels = new Map(), patterns = SECRET_PATTERNS }) {
  const findings = []
  let files = 0
  let bytes = 0
  for (const file of walk(distDir)) {
    const buf = fs.readFileSync(file)
    files += 1
    bytes += buf.length
    const rel = path.relative(distDir, file).split(path.sep).join('/')
    for (const [name, value] of sentinels) {
      // 字面量进包时是 JSON 编码的:值里含引号/反斜杠时两种拼写都要查
      for (const needle of new Set([value, JSON.stringify(value).slice(1, -1)])) {
        const at = buf.indexOf(needle)
        if (at !== -1) findings.push({ file: rel, kind: 'sentinel', id: name, offset: at })
      }
    }
    const text = buf.toString('latin1')
    for (const { id, re } of patterns) {
      const match = re.exec(text)
      if (match) findings.push({ file: rel, kind: 'pattern', id, offset: match.index })
    }
    for (const offset of privilegedJwtOffsets(text)) {
      findings.push({ file: rel, kind: 'pattern', id: 'privileged-jwt', offset })
    }
  }
  return { files, bytes, findings }
}

export function githubEnvBlock() {
  return SENTINEL_ENV_NAMES.map(name => `${name}=${SENTINEL_PREFIX}${name}_DO_NOT_SHIP`).join('\n')
}

function formatMb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function parseArgs(argv) {
  const args = { requireSentinels: false, writeGithubEnv: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--require-sentinels') args.requireSentinels = true
    else if (arg === '--write-github-env') args.writeGithubEnv = true
    else if (arg === '--dist') args.dist = argv[++i]
    else if (arg === '--env-file') args.envFile = argv[++i]
    else throw new Error(`未知参数: ${arg}`)
  }
  return args
}

function main(argv) {
  const tag = '[build-secrets]'
  const args = parseArgs(argv)
  if (args.writeGithubEnv) {
    process.stdout.write(`${githubEnvBlock()}\n`)
    return 0
  }
  const distDir = path.resolve(ROOT, args.dist || 'dist')
  if (!fs.existsSync(distDir)) {
    console.error(`${tag} 找不到构建产物目录 ${path.relative(ROOT, distDir) || '.'},请先执行 npm run build`)
    return 2
  }

  const { sentinels, problems, notes } = collectSentinels({
    envFile: args.envFile && path.resolve(ROOT, args.envFile),
    requireAll: args.requireSentinels,
  })
  for (const note of notes) console.log(`${tag} ${note}`)
  if (problems.length) {
    for (const problem of problems) console.error(`${tag} ${problem}`)
    return 2
  }

  const { files, bytes, findings } = scanBuild({ distDir, sentinels })
  console.log(
    `${tag} 扫描 ${files} 个文件(${formatMb(bytes)});比对哨兵 ${sentinels.size} 个,密钥特征 ${SECRET_PATTERNS.length + 1} 条`
  )
  if (findings.length) {
    console.error(`${tag} 发现 ${findings.length} 处服务端机密进入构建产物:`)
    for (const finding of findings) {
      console.error(`  LEAK  ${finding.file}  ${finding.kind}:${finding.id}  @${finding.offset}`)
    }
    console.error(`${tag} 机密不得以 VITE_ 前缀命名或被客户端代码读取,见 .env.example`)
    return 1
  }
  console.log(`${tag} 通过:未发现服务端机密进入构建产物`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}

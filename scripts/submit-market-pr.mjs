#!/usr/bin/env node
/**
 * 自动向 awesome-dsh-plugin 提交市场条目 PR。
 *
 * 为什么用 API 而不是 git：只需要新增一个文件，API 更稳、可重入、不需要处理
 * 上游 README 快照不一致（README 由维护者合并时重新生成）。
 *
 * 幂等性：
 *   · 已存在同名条目文件 → 报「已存在」，不重复提交
 *   · 已有同名开放 PR → 报「PR 已开」，给出链接
 *   · 分支已存在 → 复用（覆盖文件内容）
 *
 * 凭证：从 Git Credential Manager 现取现用，不落盘、不打印明文。
 *
 * 用法：
 *   node scripts/submit-market-pr.mjs            # 正式提交
 *   node scripts/submit-market-pr.mjs --dry-run  # 只体检，不写任何东西
 *   node scripts/submit-market-pr.mjs --force    # 跳过「仓库满 1 天」检查（不建议）
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OWNER = 'Qthinoyy'
const REPO = 'dsh-heixin-baogongtou'
const UPSTREAM = { owner: 'awesome-dsh-plugin', repo: 'awesome-dsh-plugin' }
const GCM_CANDIDATES = [
  'C:/Program Files/Git/mingw64/bin/git-credential-manager.exe',
  'git-credential-manager',
]

const args = process.argv.slice(2)
const DRY = args.includes('--dry-run')
const FORCE = args.includes('--force')
const NO_PR = args.includes('--no-pr')

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}
const log = (m) => console.log(m)
const ok = (m) => log(`${c.green('ok')}   ${m}`)
const bad = (m) => log(`${c.red('FAIL')} ${m}`)
const warn = (m) => log(`${c.yellow('warn')} ${m}`)
const step = (m) => log(`\n${c.bold(m)}`)

/* --------------------------------------------------------------- 凭证 */

function getToken() {
  for (const bin of GCM_CANDIDATES) {
    const r = spawnSync(bin, ['get'], { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' })
    if (r.error || r.status !== 0) continue
    const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('password='))
    if (line) return line.slice('password='.length).trim()
  }
  return null
}

const TOKEN = getToken()
if (!TOKEN) {
  bad('拿不到 GitHub 凭证（Git Credential Manager 未登录）')
  log('  修复：在终端执行一次 git push，用浏览器登录 GitHub，之后凭证会被记住')
  process.exit(2)
}

/* --------------------------------------------------------------- API */

function api(path, { method = 'GET', body } = {}) {
  const script = `
    const init = { method: ${JSON.stringify(method)}, headers: {
      'User-Agent': 'dsh-market-submit',
      Accept: 'application/vnd.github+json',
    } }
    init.headers.Authorization = 'Bearer ' + process.env.T
    if (process.env.B) { init.headers['Content-Type'] = 'application/json'; init.body = process.env.B }
    fetch(${JSON.stringify('https://api.github.com' + path)}, init)
      .then(async (r) => {
        const text = await r.text()
        process.stdout.write(JSON.stringify({ status: r.status, body: text }))
      })
      .catch((e) => process.stdout.write(JSON.stringify({ status: 0, body: String(e.message) })))
  `
  const r = spawnSync(process.execPath, ['--use-system-ca', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, T: TOKEN, B: body === undefined ? '' : JSON.stringify(body) },
    maxBuffer: 64 * 1024 * 1024,
  })
  const raw = String(r.stdout || '').trim()
  if (!raw) return { status: 0, json: null, text: String(r.stderr || '').slice(0, 200) }
  try {
    const parsed = JSON.parse(raw)
    let json = null
    try { json = JSON.parse(parsed.body) } catch { /* 非 JSON */ }
    return { status: parsed.status, json, text: parsed.body }
  } catch {
    return { status: 0, json: null, text: raw.slice(0, 200) }
  }
}

/* ------------------------------------------------------------ 条目内容 */

/** 从 docs/awesome-entry.yml 读，去掉注释与空行（提交的条目不允许注释） */
function readEntryTemplate() {
  const file = join(ROOT, 'docs', 'awesome-entry.yml')
  const raw = readFileSync(file, 'utf8')
  const lines = raw
    .split(/\r?\n/)
    .filter((l) => !l.trimStart().startsWith('#'))
    .filter((l) => l.trim() !== '')
  return `${lines.join('\n')}\n`
}

const ENTRY_PATH = `data/plugins/${OWNER}__${REPO}.yml`
const BRANCH = `add-${REPO}`

/* ----------------------------------------------------------------- 主流程 */

async function main() {
  step('1. 前置检查')

  /* 1.1 目标仓库存在且声明 dsh.bundle */
  const mine = api(`/repos/${OWNER}/${REPO}`)
  if (mine.status !== 200) {
    bad(`读不到 ${OWNER}/${REPO}（HTTP ${mine.status}）`)
    process.exit(1)
  }
  ok(`仓库 ${mine.json.full_name} 可读（分支 ${mine.json.default_branch}）`)

  const pkgRes = api(`/repos/${OWNER}/${REPO}/contents/package.json`)
  if (pkgRes.status !== 200) {
    bad(`读不到 package.json（HTTP ${pkgRes.status}）`)
    process.exit(1)
  }
  const pkg = JSON.parse(Buffer.from(pkgRes.json.content, 'base64').toString('utf8'))
  if (!(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch)) {
    bad('package.json 没声明 dsh.bundle.patch —— 这是 CI 第一道硬门槛，必被拒')
    process.exit(1)
  }
  ok(`package.json 声明了 dsh.bundle.patch（${pkg.dsh.bundle.patch}）`)

  /* 1.2 topic 检查（CI 不强制，但维护者会看） */
  if (!Array.isArray(mine.json.topics) || !mine.json.topics.includes('dsh-plugin')) {
    warn(`仓库缺少 dsh-plugin topic（当前：${JSON.stringify(mine.json.topics || [])}）—— 建议补上`)
  } else {
    ok('仓库带 dsh-plugin topic')
  }

  /* 1.3 仓库年龄 ≥ 1 天 */
  const createdAt = new Date(mine.json.created_at)
  const ageMs = Date.now() - createdAt.getTime()
  const dayMs = 24 * 3600 * 1000
  const ageHours = (ageMs / 3600000).toFixed(1)
  if (ageMs < dayMs) {
    const left = ((dayMs - ageMs) / 3600000).toFixed(1)
    if (FORCE) warn(`仓库仅 ${ageHours} 小时（< 24h），--force 已跳过检查；CI 仍会拒绝`)
    else {
      bad(`仓库仅 ${ageHours} 小时，未满 1 天 —— CI 会拒绝。还需 ${left} 小时`)
      log('  本次不做任何写操作。过一天再跑，或加 --force 预览其余步骤。')
      process.exit(3)
    }
  } else {
    ok(`仓库年龄 ${ageHours} 小时，满足「满 1 天」`)
  }

  step('2. 目标仓库与条目')
  const up = api(`/repos/${UPSTREAM.owner}/${UPSTREAM.repo}`)
  if (up.status !== 200) {
    bad(`读不到上游仓库（HTTP ${up.status}）`)
    process.exit(1)
  }
  ok(`上游 ${up.json.full_name}，默认分支 ${up.json.default_branch}`)

  const existing = api(`/repos/${UPSTREAM.owner}/${UPSTREAM.repo}/contents/${ENTRY_PATH}`)
  if (existing.status === 200) {
    ok(`条目已存在：${ENTRY_PATH}（无需重复提交）`)
    const html = `https://github.com/${UPSTREAM.owner}/${UPSTREAM.repo}/blob/${up.json.default_branch}/${ENTRY_PATH}`
    log(`  ${html}`)
    process.exit(0)
  }
  if (existing.status !== 404) {
    bad(`查询条目状态异常（HTTP ${existing.status}）`)
    process.exit(1)
  }
  ok(`条目尚不存在，准备新增 ${ENTRY_PATH}`)

  const entry = readEntryTemplate()
  log(c.dim('  条目内容：'))
  for (const line of entry.trimEnd().split('\n')) log(c.dim(`    ${line}`))

  if (DRY) {
    log('')
    ok('--dry-run：前置检查全部通过，未做任何写操作')
    log(c.dim('  去掉 --dry-run 即会执行：同步 fork → 建分支 → 提交文件 → 开 PR'))
    process.exit(0)
  }

  step('3. 同步 fork 到上游最新')
  const merge = api(`/repos/${OWNER}/${UPSTREAM.repo}/merge-upstream`, {
    method: 'POST',
    body: { branch: up.json.default_branch },
  })
  if (merge.status === 200 || merge.status === 204) ok('fork 已同步（或本来就最新）')
  else if (merge.status === 409) warn('fork 合并冲突，继续用当前 fork 内容')
  else warn(`同步返回 ${merge.status}：${String(merge.text).slice(0, 120)}（继续）`)

  const headBase = api(`/repos/${OWNER}/${UPSTREAM.repo}/git/ref/heads/${up.json.default_branch}`)
  if (headBase.status !== 200) {
    bad(`读不到 fork 的 ${up.json.default_branch} 分支（HTTP ${headBase.status}）`)
    process.exit(1)
  }
  const baseSha = headBase.json.object.sha
  ok(`fork 基线 commit ${baseSha.slice(0, 7)}`)

  if (NO_PR) {
    log('')
    ok('--no-pr：前置检查通过，未做任何写操作（不建分支、不提交、不开 PR）')
    process.exit(0)
  }

  step('4. 建分支并提交条目')
  const ref = api(`/repos/${OWNER}/${UPSTREAM.repo}/git/ref/heads/${BRANCH}`)
  if (ref.status === 200) {
    ok(`分支 ${BRANCH} 已存在，复用`)
  } else {
    const created = api(`/repos/${OWNER}/${UPSTREAM.repo}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${BRANCH}`, sha: baseSha },
    })
    if (created.status !== 201) {
      bad(`建分支失败（HTTP ${created.status}）：${String(created.text).slice(0, 200)}`)
      process.exit(1)
    }
    ok(`已建分支 ${BRANCH}`)
  }

  /* 幂等：分支上已有同样内容就不再提交，避免空提交 */
  const onBranch = api(`/repos/${OWNER}/${UPSTREAM.repo}/contents/${ENTRY_PATH}?ref=${BRANCH}`)
  if (onBranch.status === 200 && onBranch.json && onBranch.json.content) {
    const current = Buffer.from(onBranch.json.content, 'base64').toString('utf8')
    if (current.trim() === entry.trim()) {
      ok(`分支上已是最新内容，跳过提交（${ENTRY_PATH}）`)
      return openPr()
    }
  }

  const put = api(`/repos/${OWNER}/${UPSTREAM.repo}/contents/${ENTRY_PATH}`, {
    method: 'PUT',
    body: {
      message: `Add ${OWNER}/${REPO} to the plugin list`,
      content: Buffer.from(entry, 'utf8').toString('base64'),
      branch: BRANCH,
      ...(onBranch.status === 200 && onBranch.json && onBranch.json.sha ? { sha: onBranch.json.sha } : {}),
    },
  })
  if (put.status !== 200 && put.status !== 201) {
    bad(`提交文件失败（HTTP ${put.status}）：${String(put.text).slice(0, 300)}`)
    process.exit(1)
  }
  ok(`已提交 ${ENTRY_PATH}（commit ${String(put.json.commit.sha).slice(0, 7)}）`)

  return openPr()

  function openPr() {
  step('5. 开 PR')
  const openPrs = api(`/repos/${UPSTREAM.owner}/${UPSTREAM.repo}/pulls?state=open&head=${OWNER}:${BRANCH}`)
  if (openPrs.status === 200 && Array.isArray(openPrs.json) && openPrs.json.length) {
    ok(`PR 已存在：#${openPrs.json[0].number}`)
    log(`  ${openPrs.json[0].html_url}`)
    process.exit(0)
  }

  const title = `Add ${OWNER}/${REPO}`
  const bodyText = [
    `Adds [${OWNER}/${REPO}](https://github.com/${OWNER}/${REPO}) to the plugin list.`,
    '',
    '**What it does**',
    '',
    'Tracks every agent (main session and subagents) while they work: phase, current tool, idle time, failure count and token usage. Periodically health-checks the ledger, reports agents that look stalled, and can inject one reminder into a stuck agent so it reports back. Observation is read-only; the only write path is an explicit reminder, injected as one user message.',
    '',
    '**Manifest**',
    '',
    `- \`package.json\` declares \`dsh.bundle.patch\` → \`${pkg.dsh.bundle.patch}\``,
    `- npm: \`https://www.npmjs.com/package/${pkg.name}\` (v${pkg.version})`,
    '- Panel strings are localised (zh/en); host-side tool output follows the UI language as well.',
    '',
    '**Scope**',
    '',
    '- Local only: no network calls, records live in memory.',
    '- Optional desktop notification via `@local/dsh-desktop-kit`; without it alerts fall back to the log.',
  ].join('\n')

  const pr = api(`/repos/${UPSTREAM.owner}/${UPSTREAM.repo}/pulls`, {
    method: 'POST',
    body: {
      title,
      head: `${OWNER}:${BRANCH}`,
      base: up.json.default_branch,
      body: bodyText,
    },
  })
  if (pr.status !== 201) {
    bad(`开 PR 失败（HTTP ${pr.status}）：${String(pr.text).slice(0, 400)}`)
    log('  分支已推好，可手动开 PR：')
    log(`  https://github.com/${UPSTREAM.owner}/${UPSTREAM.repo}/compare/${up.json.default_branch}...${OWNER}:${BRANCH}?expand=1`)
    process.exit(1)
  }
  ok(`PR #${pr.json.number} 已创建`)
  log(`  ${c.bold(pr.json.html_url)}`)
  log(c.dim('\n  后续：等 CI 变绿 → 维护者读代码 → 合并 → 次日进市场'))
  return 0
  }
}

await main()

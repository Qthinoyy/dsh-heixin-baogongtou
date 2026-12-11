#!/usr/bin/env node
/**
 * 发布工具：把本地开发形态打成可发布的包。
 *
 * 为什么需要：`dsh-foreman` 这个名字在 npm 上已被他人占用（功能也撞车），
 * 发布版必须用 scoped 名（`@<你的npm名>/dsh-foreman`）。包名散落在
 * package.json / cordis.patch.yml / client.js 模块 id / index.js 的 clientModules 查询里，
 * 手改容易漏。本脚本只改「必须跟包名一致」的 4 处，不动 CSS keyframes、
 * localStorage key、临时日志名（those 改了会丢用户已保存的面板位置）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_FILE = join(ROOT, 'package.json')
const DEV_NAME = 'dsh-heixin-baogongtou'

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
}
const ok = (msg) => console.log(`${c.green('ok')}   ${msg}`)
const bad = (msg) => { console.log(`${c.red('FAIL')} ${msg}`); process.exitCode = 1 }
const info = (msg) => console.log(`${c.dim('·')}    ${msg}`)

const args = process.argv.slice(2)
const command = args[0] || 'help'
const flag = (name) => {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  const eq = hit.indexOf('=')
  return eq === -1 ? true : hit.slice(eq + 1)
}

/**
 * 定位 npm：Windows 上它是 npm.cmd，Node 的 execFileSync 不做 PATHEXT 解析，
 * 直接 spawn('npm') 会 ENOENT。优先用 node 同目录的 npm-cli.js（最稳，无 shell），
 * 再退到 npm.cmd，最后才用 shell（会有 DEP0190 警告，仅兜底）。
 */
const resolveNpmCommand = () => {
  const nodeDir = process.execPath.replace(/[\\/][^\\/]+$/, '')
  const cliCandidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const cli of cliCandidates) {
    if (existsSync(cli)) return { bin: process.execPath, prefix: [cli] }
  }
  return null
}

const runNpm = (args) => {
  const direct = resolveNpmCommand()
  if (direct) {
    const result = spawnSync(direct.bin, [...direct.prefix, ...args], { cwd: ROOT, encoding: 'utf8' })
    if (!result.error) return result
  }
  const bins = process.platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm']
  for (const bin of bins) {
    const result = spawnSync(bin, args, { cwd: ROOT, encoding: 'utf8' })
    if (!result.error) return result
  }
  throw new Error('找不到可用的 npm（请确认 Node.js 安装完整）')
}

const BACKUP_DIR = join(ROOT, '.release-backup')
const BACKUP_FILES = ['package.json', 'cordis.patch.yml', 'client.js', 'index.js']

/** 改名前的快照，打包后用它还原本地开发形态（否则 profile 的 link: 会失效） */
const snapshot = () => {
  mkdirSync(BACKUP_DIR, { recursive: true })
  for (const name of BACKUP_FILES) copyFileSync(join(ROOT, name), join(BACKUP_DIR, name))
  ok(`已备份 ${BACKUP_FILES.length} 个文件到 .release-backup/`)
}

const restore = () => {
  if (!existsSync(BACKUP_DIR)) {
    bad('没有 .release-backup/：当前可能已经是开发形态')
    return
  }
  for (const name of BACKUP_FILES) {
    const from = join(BACKUP_DIR, name)
    if (existsSync(from)) copyFileSync(from, join(ROOT, name))
  }
  rmSync(BACKUP_DIR, { recursive: true, force: true })
  const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'))
  ok(`已还原本地开发形态（package.json name = ${pkg.name}）`)
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const readText = (file) => readFileSync(file, 'utf8')

/* ------------------------------------------------------------------ whoami */

function whoami() {
  try {
    const result = runNpm(['whoami'])
    const user = String(result.stdout || '').trim()
    if (result.status === 0 && user) {
      ok(`npm 已登录：${c.bold(user)}`)
      return user
    }
    const detail = String(result.stderr || '').split('\n').find((l) => l.trim()) || ''
    bad('npm 未登录（无法确定发布 scope）')
    info(detail)
    info('先执行一次：npm login')
    return null
  } catch (error) {
    bad(`调不动 npm：${error?.message ?? error}`)
    return null
  }
}

/* ---------------------------------------------------------------- prepare */

/** 只改「必须跟包名一致」的位置；运行时标识保持不动 */
const NAME_SITES = [
  { file: 'cordis.patch.yml', from: `name: '${DEV_NAME}'`, to: (n) => `name: '${n}'` },
  { file: 'client.js', from: `id: '${DEV_NAME}'`, to: (n) => `id: '${n}'` },
  { file: 'index.js', from: `clientModules.artifactBaseline('${DEV_NAME}')`, to: (n) => `clientModules.artifactBaseline('${n}')` },
  { file: 'index.js', from: `clientModules.rebuilt('${DEV_NAME}')`, to: (n) => `clientModules.rebuilt('${n}')` },
  { file: 'index.js', from: `clientModules.clientPath('${DEV_NAME}')`, to: (n) => `clientModules.clientPath('${n}')` },
]

function prepare() {
  const dryRun = flag('dry-run') === true
  const explicitName = flag('name')
  const user = explicitName ? null : whoami()
  const name = String(flag('name') || (user ? `@${user}/${DEV_NAME}` : ''))
  if (!name) {
    bad('拿不到发布名：请先 npm login，或显式传 --name=@someone/dsh-foreman')
    return
  }
  const TAKEN = {
    'dsh-foreman': 'nechao',
    'dsh-baogongtou': 'xiaotaiyang993',
  }
  if (TAKEN[name]) {
    bad(`包名 ${name} 已被 npm 用户 ${TAKEN[name]} 占用，publish 会 403`)
    return
  }

  if (!dryRun && !existsSync(BACKUP_DIR)) snapshot()

  const pkg = readJson(PKG_FILE)
  const oldName = pkg.name
  pkg.name = name
  if (!pkg.author || pkg.author === 'local') pkg.author = String(flag('author') || user || 'local')
  const github = String(flag('github') || user || '').trim()
  const repo = name.split('/').pop()
  if (github) {
    pkg.repository = { type: 'git', url: `https://github.com/${github}/${repo}.git` }
    pkg.homepage = `https://github.com/${github}/${repo}`
    pkg.bugs = { url: `https://github.com/${github}/${repo}/issues` }
  }
  if (dryRun) info(`[dry-run] package.json：${oldName} → ${name}（不写入）`)
  else {
    writeFileSync(PKG_FILE, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    ok(`package.json：${oldName} → ${c.bold(name)}`)
  }

  let touched = 0
  for (const site of NAME_SITES) {
    const file = join(ROOT, site.file)
    const source = readText(file)
    if (!source.includes(site.from)) {
      bad(`${site.file} 找不到 ${site.from}`)
      continue
    }
    if (dryRun) info(`[dry-run] ${site.file}：${site.from} → ${site.to(name)}`)
    else writeFileSync(file, source.split(site.from).join(site.to(name)), 'utf8')
    touched += 1
  }
  ok(`同步模块 id ${touched}/${NAME_SITES.length} 处（CSS/localStorage 等运行时标识未动）`)
  info('README 里的包名是文档，未自动改')
}

/* ----------------------------------------------------------------- verify */

function runNode(script) {
  try {
    const out = execFileSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { okRun: true, out }
  } catch (error) {
    return { okRun: false, out: `${error?.stdout || ''}${error?.stderr || ''}` }
  }
}

async function verify() {
  const tests = [
    'test/i18n.test.mjs',
    'test/unit-ledger.mjs',
    'test/unit-ui-bridge.mjs',
    'test/client-smoke.mjs',
    'test/client-whip.mjs',
    'test/drag-panel.mjs',
    'test/integration.mjs',
    'test/whip-motion.mjs',
    'test/fuzz-ledger.mjs',
  ]
  let failed = 0
  for (const script of tests) {
    if (!existsSync(join(ROOT, script))) { bad(`缺测试 ${script}`); failed += 1; continue }
    const result = runNode(script)
    const tail = result.out.trim().split('\n').filter(Boolean).pop() || ''
    if (result.okRun) ok(`${script}  ${c.dim(tail)}`)
    else { bad(script); info(tail); failed += 1 }
  }

  // 上架审计：调用独立的 plugin_audit CLI（本仓库不依赖审计插件的源码）
  const auditCli = [
    process.env.DSH_PLUGIN_AUDIT_CLI,
    join(ROOT, '..', 'dsh-plugin-audit', 'bin', 'audit.mjs'),
  ].filter(Boolean).find((p) => p && existsSync(p))
  if (!auditCli) {
    info('未找到 plugin_audit CLI（可设 DSH_PLUGIN_AUDIT_CLI 指定），跳过审计')
  } else {
    const result = spawnSync(process.execPath, [auditCli, ROOT, '--quiet'], { cwd: ROOT, encoding: 'utf8' })
    const line = String(result.stdout || '').trim()
    if (result.status === 0) ok(`上架审计：${line}`)
    else {
      failed += 1
      bad(`上架审计未通过：${line || String(result.stderr || '').trim()}`)
      const detail = spawnSync(process.execPath, [auditCli, ROOT], { cwd: ROOT, encoding: 'utf8' })
      for (const l of String(detail.stdout || '').split('\n').filter((x) => x.includes('[阻塞]')).slice(0, 6)) info(l.trim())
    }
  }

  if (failed) { bad(`共 ${failed} 组未通过`); process.exitCode = 1 }
  else ok('全部检查通过')
}

/* ------------------------------------------------------- manifest / pack */

function packManifest() {
  const result = runNpm(['pack', '--dry-run', '--json'])
  if (result.status !== 0) throw new Error(`npm pack 失败：${String(result.stderr || '').slice(0, 300)}`)
  const [first] = JSON.parse(result.stdout)
  const files = first.files.map((f) => f.path).sort()
  const bytes = first.files.reduce((sum, f) => sum + (f.size || 0), 0)
  console.log(`${c.bold('打包清单')}（${files.length} 个文件，约 ${(bytes / 1024).toFixed(1)} KiB）`)
  for (const file of files) console.log(`  ${file}`)

  const required = ['index.js', 'cordis.patch.yml', 'icon.svg', 'package.json']
  const missing = required.filter((f) => !files.includes(f))
  const expected = ['client.js', 'locale/', 'docs/', 'README.md', 'LICENSE']
  const absent = expected.filter((p) => !files.some((f) => f.startsWith(p)))
  const junk = files.filter((f) => /(^|\/)(test|node_modules|\.git)\//.test(f) || f.endsWith('.map'))
  if (missing.length) bad(`缺必需文件：${missing.join(', ')}`)
  if (absent.length) bad(`缺预期产物：${absent.join(', ')}`)
  if (junk.length) bad(`混入不该发布的文件：${junk.join(', ')}`)
  if (!missing.length && !absent.length && !junk.length) ok('打包清单完整且干净')
  return { files, bytes }
}

function pack() {
  packManifest()
  const result = runNpm(['pack', '--json'])
  if (result.status !== 0) throw new Error(`npm pack 失败：${String(result.stderr || '').slice(0, 300)}`)
  const [first] = JSON.parse(result.stdout)
  const file = join(ROOT, first.filename)
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex')
  console.log('')
  ok(`已生成 ${first.filename}`)
  console.log(`  sha256: ${sha}`)
  console.log(`  下一步：npm publish ${first.filename}`)
}

/* ------------------------------------------------------------------ main */

switch (command) {
  case 'whoami':
    whoami()
    break
  case 'prepare':
    prepare()
    break
  case 'verify':
    await verify()
    break
  case 'restore':
    restore()
    break
  case 'manifest':
    packManifest()
    break
  case 'pack':
    pack()
    break
  default:
    console.log(`用法：
  node scripts/release.mjs whoami
  node scripts/release.mjs prepare [--name=@user/dsh-foreman] [--github=user]
  node scripts/release.mjs verify
  node scripts/release.mjs manifest
  node scripts/release.mjs restore          # 打包后还原本地开发形态
  node scripts/release.mjs pack`)
}
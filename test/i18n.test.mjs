/**
 * i18n 回归：中英字典必须完整对齐、语言解析优先级正确、英文输出真的没有中文。
 * 只读被测文件。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DICTS, makeT, normalizeLang, resolveLang, systemLang, LANGS } from '../lib/i18n.js'
import { newRecord, formatRecord, formatStatus, formatEndNotice } from '../lib/ledger.js'

const results = []
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const test = (name, fn) => {
  try { fn(); results.push({ name, ok: true }); console.log(`ok   ${name}`) }
  catch (e) { results.push({ name, ok: false, error: e }); console.log(`FAIL ${name} — ${e && e.message}`) }
}

const CJK = /[\u4e00-\u9fff]/
const PRODUCT_NAME = /包工头|Foreman/g

/* ------------------------------------------------------------ 字典完整性 */

test('中英字典键集合完全一致（新增文案不能只写一种语言）', () => {
  const zh = Object.keys(DICTS.zh).sort()
  const en = Object.keys(DICTS.en).sort()
  const missEn = zh.filter((k) => !en.includes(k))
  const missZh = en.filter((k) => !zh.includes(k))
  assert(!missEn.length, `英文缺键：${missEn.join(', ')}`)
  assert(!missZh.length, `中文缺键：${missZh.join(', ')}`)
  assert(zh.length > 50, `键太少：${zh.length}`)
})

test('每种语言都有词典，且没有空值', () => {
  for (const lang of LANGS) {
    assert(DICTS[lang], `缺 ${lang} 词典`)
    const empty = Object.entries(DICTS[lang]).filter(([, v]) => !String(v).trim()).map(([k]) => k)
    assert(!empty.length, `${lang} 有空文案：${empty.join(', ')}`)
  }
})

test('英文词典里不应出现中文（产品名除外）', () => {
  const bad = Object.entries(DICTS.en)
    .filter(([, v]) => CJK.test(String(v).replace(PRODUCT_NAME, ''))).map(([k]) => k)
  assert(!bad.length, `英文里还有中文：${bad.join(', ')}`)
})

test('中英占位符必须一致（避免替换后漏参）', () => {
  const placeholders = (v) => (String(v).match(/\{[a-zA-Z]+\}/g) || []).sort().join(',')
  const bad = Object.keys(DICTS.zh).filter((k) => placeholders(DICTS.zh[k]) !== placeholders(DICTS.en[k]))
  assert(!bad.length, `占位符不一致：${bad.join(', ')}`)
})

/* -------------------------------------------------------------- 语言解析 */

test('normalizeLang：zh 系→zh，其余→en，空→null', () => {
  assert(normalizeLang('zh-CN') === 'zh')
  assert(normalizeLang('zh-Hans') === 'zh')
  assert(normalizeLang('en-US') === 'en')
  assert(normalizeLang('ja-JP') === 'en')
  assert(normalizeLang('') === null)
  assert(normalizeLang(undefined) === null)
})

test('resolveLang：配置 > 客户端上报 > 系统', () => {
  assert(resolveLang('zh', 'en-US') === 'zh', '显式配置应压过上报')
  assert(resolveLang('en', 'zh-CN') === 'en', '显式配置应压过上报')
  assert(resolveLang('auto', 'en-US') === 'en', '未配置时跟客户端上报')
  assert(resolveLang(undefined, 'zh-CN') === 'zh')
  assert(resolveLang('auto', '') === systemLang(), '都没有时回落系统语言')
})

/* ------------------------------------------------------------ 实际输出 */

const rec = () => {
  const r = newRecord({ id: 'abcdef123456', header: { origin: 'subagent', delegationDepth: 2 } })
  r.phase = 'tool'
  r.turn = 3
  r.step = 7
  r.toolCalls = 5
  r.failures = 1
  r.llmCalls = 4
  r.tokensIn = 1200
  r.tokensOut = 340
  r.currentTool = 'ops_bash'
  r.preset = 'cordis'
  r.lastActivityAt = Date.now() - 5000
  return r
}

test('英文记录行：用英文标签且无中文（产品名除外）', () => {
  const line = formatRecord(rec(), Date.now(), { lang: 'en' })
  assert(/subagent/.test(line), `缺 subagent 标签：${line}`)
  assert(/tools 5 \(1 failed\)/.test(line), `工具段不对：${line}`)
  assert(/silent/.test(line), `缺 silent：${line}`)
  assert(!CJK.test(line.replace(PRODUCT_NAME, '')), `还有中文：${line}`)
})

test('中文记录行保持原措辞（不因 i18n 改动回归失败）', () => {
  const line = formatRecord(rec(), Date.now())
  assert(line.includes('子代理') && line.includes('工具 5(失败1)'), line)
})

test('英文状态表：表头与行都是英文', () => {
  const out = formatStatus([rec()], { hideEnded: true }, Date.now(), { lang: 'en' })
  assert(/^Ruthless Foreman:/.test(out), `表头不是英文：${out.split('\n')[0]}`)
  assert(!CJK.test(out.replace(PRODUCT_NAME, '')), `状态表还有中文：${out}`)
})

test('英文结束通知：标题与正文都是英文', () => {
  const r = rec()
  r.ended = true
  r.endedAt = Date.now()
  const notice = formatEndNotice(r, Date.now(), { lang: 'en' })
  assert(/Ruthless Foreman/.test(notice.title), notice.title)
  assert(/ran for/.test(notice.body), notice.body)
  assert(!CJK.test(notice.title.replace(PRODUCT_NAME, '')), notice.title)
})

test('未知语言回落中文，未知键回落键名（不抛）', () => {
  assert(makeT('fr')('phase.idle') === DICTS.zh['phase.idle'])
  assert(makeT('en')('no.such.key') === 'no.such.key')
})

test('插值替换所有同名占位符', () => {
  const t = makeT('en')
  assert(t('row.turn', { turn: 2, step: 5 }) === 'turn 2/5')
  assert(t('status.whip', { queued: 1, delivered: 3 }) === 'Whip: 1 queued, 3 delivered')
})

/* --------------------------------------------------- 客户端字典（面板文案） */

test('面板 zh/en 字典键完全一致且没有未翻译项', () => {
  const target = fileURLToPath(new URL('../client.js', import.meta.url))
  const src = readFileSync(target, 'utf8')
  const block = (name) => {
    const start = src.indexOf(`const ${name} = {`)
    assert(start > 0, `找不到 ${name} 字典`)
    const end = src.indexOf('\n    }', start)
    return src.slice(start, end)
  }
  const keys = (text) => [...text.matchAll(/'([^']+)':/g)].map((m) => m[1]).sort()
  const zhBlock = block('zh')
  const enBlock = block('en')
  const zh = keys(zhBlock)
  const en = keys(enBlock)
  const missEn = zh.filter((k) => !en.includes(k))
  assert(!missEn.length, `面板英文缺键：${missEn.join(', ')}`)
  const same = zh.filter((k) => {
    const get = (text, key) => (text.match(new RegExp(`'${key}':\\s*'([^']*)'`)) || [])[1]
    return get(zhBlock, k) === get(enBlock, k)
  })
  assert(same.length <= 2, `疑似未翻译：${same.join(', ')}`)
})

const failed = results.filter((r) => !r.ok)
console.log(`\n汇总：passed ${results.length - failed.length}/${results.length}，FAIL ${failed.length}`)
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}: ${f.error && f.error.message}`)
  process.exitCode = 1
}
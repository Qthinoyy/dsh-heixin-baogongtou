/**
 * 黑心包工头账本 · 随机化模糊测试（fuzz）
 *
 * 目标：找出崩溃（throw）与不变式破坏（phase 非法 / 数值字段为负、NaN、Infinity）。
 * 只 import ../lib/ledger.js 里的纯函数，不修改插件源码；单文件、零依赖。
 *
 * 运行：
 *   node test/fuzz-ledger.mjs               # 固定默认种子，结果可复现
 *   FUZZ_SEED=12345 node test/fuzz-ledger.mjs
 *
 * 约定：
 *   - 所有失败先收集（不第一个失败就退出），最后统一输出；
 *   - 每个失败给出「输入摘要 + 失败断言 + 可执行最小复现 + 判定」；
 *   - 随机事件流的失败会做自动测试用例最小化（贪心删除事件，仍能复现才算）；
 *   - 有任何失败 → 退出码 1。
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  newRecord,
  applySessionEvent,
  applyStreamFrame,
  computeStall,
  formatRecord,
  formatStatus,
  fmtDur,
  summarizeTiming,
  shouldNotifyEnd,
  formatEndNotice,
} from '../lib/ledger.js'

// 被测源码指纹：lib/ 可能被并行改动，报告里必须能对上具体版本
const LIB_URL = new URL('../lib/ledger.js', import.meta.url)
const LIB_SRC = readFileSync(LIB_URL)
const LIB_MD5 = createHash('md5').update(LIB_SRC).digest('hex')

// ---------------------------------------------------------------- 固定种子

const DEFAULT_SEED = 20251210
const SEED = (() => {
  const raw = process.env.FUZZ_SEED
  if (raw === undefined || raw.trim() === '') return DEFAULT_SEED >>> 0
  const n = Number(raw)
  return Number.isFinite(n) ? n >>> 0 : DEFAULT_SEED >>> 0
})()

/** mulberry32：32 位、可复现的伪随机数发生器 */
function mulberry32(a) {
  return function next() {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 每个 (测试, 迭代) 一条独立且确定的序列，保证失败可复现 */
const seedFor = (testId, iter) =>
  (SEED ^ Math.imul(testId + 1, 0x9e3779b1) ^ Math.imul(iter + 1, 0x85ebca6b)) >>> 0

function makeRng(seed) {
  const next = mulberry32(seed)
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    chance: (p) => next() < p,
  }
}

// ---------------------------------------------------------------- 常量

const PHASES = new Set(['idle', 'thinking', 'tool', 'ended'])
const NUM_FIELDS = ['toolCalls', 'failures', 'llmCalls', 'tokensIn', 'tokensOut', 'turn', 'step']

// 规格里的 type 列表（`step/start` 写了两遍，第二处按 `step/end` 补，走 default 分支）
const EV_TYPES = [
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
  'assistant/message',
  'assistant/attempt',
  'request/header',
  'user/message',
  'weird/unknown',
]

const WEIRD_NUM = [
  -3, -1, 0, 1.5, 7, NaN, Infinity, -Infinity, 1e308,
  '12', 'abc', '', null, undefined, true, {}, [],
]

// ---------------------------------------------------------------- 字面量渲染（用于最小复现）

function lit(v) {
  if (v === undefined) return 'undefined'
  if (v === null) return 'null'
  const t = typeof v
  if (t === 'number') {
    if (Number.isNaN(v)) return 'NaN'
    if (v === Infinity) return 'Infinity'
    if (v === -Infinity) return '-Infinity'
    return Object.is(v, -0) ? '-0' : String(v)
  }
  if (t === 'string') return JSON.stringify(v)
  if (t === 'boolean' || t === 'bigint') return String(v)
  if (Array.isArray(v)) return `[${v.map(lit).join(', ')}]`
  if (t === 'object') {
    const keys = Object.keys(v)
    if (!keys.length) return '{}'
    return `{ ${keys.map((k) => `${JSON.stringify(k)}: ${lit(v[k])}`).join(', ')} }`
  }
  return String(v)
}

// ---------------------------------------------------------------- 断言/收集

const AGG = new Map() // key -> 聚合失败
let currentTest = ''

function fail(sig, info) {
  const key = `${currentTest}::${sig}`
  let a = AGG.get(key)
  if (!a) {
    a = {
      key,
      test: currentTest,
      sig,
      count: 0,
      assertion: info.assertion,
      example: info.example,
      values: new Set(),
      repro: info.repro ?? null,
      minimize: info.minimize ?? null,
      minRepro: undefined,
    }
    AGG.set(key, a)
  }
  a.count++
  if (info.value !== undefined) a.values.add(String(info.value))
  if (!a.example && info.example) a.example = info.example
  return a
}

const SUITE = []
const test = (name, iters, fn) => SUITE.push({ name, iters, fn })
const stats = { checks: 0, calls: 0 }

function numericViolations(rec) {
  const out = []
  for (const f of NUM_FIELDS) {
    const v = rec?.[f]
    if (typeof v !== 'number') out.push({ f, kind: 'non-number', v })
    else if (Number.isNaN(v)) out.push({ f, kind: 'nan', v })
    else if (!Number.isFinite(v)) out.push({ f, kind: 'non-finite', v })
    else if (v < 0) out.push({ f, kind: 'negative', v })
  }
  return out
}

function streamViolations(rec, ev) {
  const out = []
  stats.checks++
  if (!PHASES.has(rec.phase)) {
    out.push({
      sig: `phase:${ev?.type}:${String(rec.phase)}`,
      assertion: 'rec.phase ∈ {idle,thinking,tool,ended}',
      detail: `事件 ${ev?.type} 后 phase=${String(rec.phase)}`,
      value: String(rec.phase),
    })
  }
  for (const bad of numericViolations(rec)) {
    out.push({
      sig: `num:${bad.f}:${bad.kind}`,
      assertion: `${NUM_FIELDS.join('/')} 永远 ≥0 且有限`,
      detail: `事件 ${ev?.type} 后 rec.${bad.f} = ${lit(bad.v)}`,
      value: lit(bad.v),
    })
  }
  return out
}

// ---------------------------------------------------------------- 事件流最小化

function replayStream(events, isTarget) {
  const rec = newRecord({ id: 'fuzz', now: 0 })
  for (let i = 0; i < events.length; i++) {
    let err = null
    try {
      applySessionEvent(rec, events[i].event, events[i].now)
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      const bad = {
        sig: `event-throw:${events[i]?.event?.type ?? '?'}`,
        assertion: 'applySessionEvent 永不抛异常',
        detail: `${err.name}: ${err.message}`,
      }
      if (isTarget(bad)) return { index: i, bad }
      continue
    }
    for (const bad of streamViolations(rec, events[i].event)) {
      if (isTarget(bad)) return { index: i, bad }
    }
  }
  return null
}

/** 贪心最小化：反复尝试删除单条事件，仍能复现同一失败就保留删除 */
function minimizeEvents(events, isTarget) {
  const probe = (evts) => replayStream(evts, isTarget)
  let hit = probe(events)
  if (!hit) return null
  let cur = events.slice()
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < cur.length; i++) {
      const cand = cur.slice(0, i).concat(cur.slice(i + 1))
      const h = probe(cand)
      if (h) {
        cur = cand
        hit = h
        changed = true
        break
      }
    }
  }
  return { events: cur, detail: hit.bad.detail, sig: hit.bad.sig }
}

function renderStreamRepro(events, detail) {
  const lines = [`const rec = newRecord({ id: 'fuzz' })`]
  for (const e of events) lines.push(`applySessionEvent(rec, ${lit(e.event)}, ${lit(e.now)})`)
  lines.push(`// ${detail}`)
  return lines.join('\n      ')
}

// ---------------------------------------------------------------- 随机数据

function randEventData(rng, testId) {
  const r = rng.int(100)
  if (r < 10) return {}
  if (r < 18) return null
  if (r < 26) return undefined
  const kind = rng.int(9)
  switch (kind) {
    case 0:
      return { turn: rng.pick(WEIRD_NUM), step: rng.pick(WEIRD_NUM) }
    case 1:
      return { turn: rng.pick([-1, -5, 0, 3]), step: rng.pick([-2, 0, 1]) }
    case 2:
      return { usage: { inputTokens: rng.pick(WEIRD_NUM), outputTokens: rng.pick(WEIRD_NUM) } }
    case 3:
      return { usage: rng.pick([null, 'abc', 42, {}, { inputTokens: -100 }, { outputTokens: 1e308 }]) }
    case 4:
      return { name: rng.pick([123, null, undefined, {}, ['x'], '']), callId: rng.pick([123, {}, null, 'c1']) }
    case 5:
      return {
        message: rng.pick([null, 'boom', 5, { isError: rng.pick([true, 'yes', 1]) }, { source: { callId: 123 } }]),
        error: rng.pick([undefined, null, {}, 'E']),
      }
    case 6:
      return { durationMs: rng.pick([-100, NaN, Infinity, '9', null, 0]), elapsedMs: rng.pick([-1, 'x']) }
    case 7:
      return { turn: rng.pick(WEIRD_NUM), usage: { inputTokens: rng.pick(WEIRD_NUM), outputTokens: rng.pick(WEIRD_NUM) }, name: 'wild' }
    default:
      return { callId: {}, id: [], message: { source: { callId: {} } }, turn: rng.pick(WEIRD_NUM) }
  }
}

function randStream(rng, testId, count = 200) {
  const events = []
  let t = 1_000_000_000 // 起点取大，倒退也不会踩到负数时间戳，最小复现更好读
  for (let i = 0; i < count; i++) {
    if (i > 0 && rng.chance(0.08)) t -= rng.int(100_000) + 1 // 偶尔时间倒退（乱序）
    else t += rng.int(5_000)
    events.push({ event: { type: rng.pick(EV_TYPES), data: randEventData(rng, testId) }, now: t })
  }
  return events
}

// ---------------------------------------------------------------- T0: newRecord / fmtDur 基础健壮性

test('T0 newRecord / fmtDur 随机入参不抛，且初始化字段合法', '500 次', () => {
  const idPool = [undefined, null, '', 'a', 0, 42, {}, [], true, 'x'.repeat(300)]
  const nowPool = [0, 1, -1, 1e15, NaN, Infinity, undefined, '1000']
  const headerPool = [
    undefined, null, {}, 5, 'str',
    { origin: 'subagent', delegationDepth: 3 },
    { origin: 'main', delegationDepth: 'x' },
    { delegationDepth: -2 },
    { agentPreset: 42, cwd: {} },
  ]
  for (let i = 0; i < 500; i++) {
    const rng = makeRng(seedFor(0, i))
    const args = { id: rng.pick(idPool), now: rng.pick(nowPool), header: rng.pick(headerPool) }
    let rec
    try {
      rec = newRecord(args)
    } catch (e) {
      fail('newRecord-throw', {
        assertion: 'newRecord 永不抛异常',
        example: `newRecord(${lit(args)})`,
        repro: `newRecord(${lit(args)}) // → ${e.name}: ${e.message}`,
        minimize: null,
      })
      continue
    }
    stats.calls++
    stats.checks++
    const expect = {
      phase: rec.phase === 'idle',
      idString: typeof rec.id === 'string',
      arrays: Array.isArray(rec.turnDurations) && Array.isArray(rec.toolPending),
      nums: numericViolations(rec).length === 0,
    }
    if (!expect.phase || !expect.idString || !expect.arrays || !expect.nums) {
      fail('newRecord-shape', {
        assertion: 'newRecord 返回 phase=idle、id 为字符串、计数为 0、数组字段为数组',
        example: `newRecord(${lit(args)}) → ${JSON.stringify({ phase: rec.phase, id: typeof rec.id, nums: numericViolations(rec) })}`,
        value: rec.phase,
      })
    }
    // 合法域（有限且 ≥0 的 number）→ 人类可读时长；非数字/负数/NaN/Infinity → 归一成 0s
    const ms = rng.pick([0, -1, -1e9, NaN, Infinity, -Infinity, 'abc', '5000', null, undefined, 90_000, 3_600_000, 999, 59_999, 3_599_999, 1e12])
    let s
    try {
      s = fmtDur(ms)
    } catch (e) {
      fail('fmtDur-throw', {
        assertion: 'fmtDur 永不抛异常',
        example: `fmtDur(${lit(ms)})`,
        repro: `fmtDur(${lit(ms)}) // → ${e.name}: ${e.message}`,
      })
      continue
    }
    stats.calls++
    stats.checks++
    // 刻意接受「数字字符串」：fmtDur 内部 Number() 归一是有意为之（展示层容错），
    // 因此判定域也用同一口径，避免把「容错」误判成「契约破坏」。
    const numeric = Number(ms)
    const inDomain = Number.isFinite(numeric) && numeric >= 0
    const shapeOk = typeof s === 'string' && /^(?:\d+s|\d+m(?:\d+s)?|\d+h(?:\d+m)?|\d+d(?:\d+h)?)$/.test(s)
    const zeroOk = typeof s === 'string' && s === '0s'
    if (!(inDomain ? shapeOk : zeroOk)) {
      fail('fmtDur-format', {
        assertion: 'fmtDur：有限 ≥0 输入 → /\\d+s|\\d+m(\\d+s)?|\\d+h(\\d+m)?|\\d+d(\\d+h)?/，其余 → "0s"',
        example: `fmtDur(${lit(ms)}) → ${lit(s)}`,
        value: s,
      })
    }
  }
})

// ---------------------------------------------------------------- T1: 随机事件流

test('T1 随机 session 事件流：不抛 / phase 合法 / 数值不变式', '60 条流 × 200 事件', () => {
  const STREAMS = 60
  const PER = 200
  for (let s = 0; s < STREAMS; s++) {
    const rng = makeRng(seedFor(1, s))
    const events = randStream(rng, 1, PER)
    const rec = newRecord({ id: 'fuzz-stream', now: 0 })
    for (let i = 0; i < events.length; i++) {
      const { event, now } = events[i]
      let err = null
      try {
        applySessionEvent(rec, event, now)
      } catch (e) {
        err = e
      }
      stats.calls++
      if (err) {
        const sig = `event-throw:${event?.type ?? '?'}`
        fail(sig, {
          assertion: 'applySessionEvent 永不抛异常',
          example: `applySessionEvent(rec, ${lit(event)}, ${lit(now)}) → ${err.name}: ${err.message}`,
          repro: `const rec = newRecord({ id: 'r' })\n      applySessionEvent(rec, ${lit(event)}, ${lit(now)}) // → ${err.name}: ${err.message}`,
          minimize: () => minimizeEvents(events, (bad) => bad.sig === sig),
        })
        continue
      }
      for (const bad of streamViolations(rec, event)) {
        fail(bad.sig, {
          assertion: bad.assertion,
          example: `${bad.detail}（流#${s} 第 ${i} 条）`,
          value: bad.value,
          minimize: () => minimizeEvents(events, (b) => b.sig === bad.sig),
        })
      }
    }
  }
})

// ---------------------------------------------------------------- T2: 随机流式帧

test('T2 随机流式帧（start/chunk/end/未知/null/字符串）：不抛', '2000 次', () => {
  const FRAMES = [
    null, undefined, 'start', 'chunk', 'end', 'weird', 42, true, {},
    { type: 'start' }, { type: 'chunk', chunk: {} }, { type: 'end' }, { type: 'weird' }, { type: 'start', data: null },
  ]
  for (let i = 0; i < 2000; i++) {
    const rng = makeRng(seedFor(2, i))
    const rec = rng.chance(0.5) ? newRecord({ id: `s-${i}`, now: rng.int(1e6) }) : newRecord({ id: 'reuse', now: 0 })
    rec.phase = rng.pick(['idle', 'thinking', 'tool', 'ended'])
    rec.ended = rng.chance(0.2)
    const frame = rng.pick(FRAMES)
    let err = null
    let ret
    try {
      ret = applyStreamFrame(rec, frame, rng.pick([0, 1e6, 1e15, -5]))
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      fail('stream-throw', {
        assertion: 'applyStreamFrame 永不抛异常',
        example: `applyStreamFrame(rec, ${lit(frame)}, ${lit(0)}) → ${err.name}: ${err.message}`,
        repro: `applyStreamFrame(newRecord({ id: 'r' }), ${lit(frame)}, 1) // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    if (!ret || typeof ret !== 'object') {
      fail('stream-return', {
        assertion: 'applyStreamFrame 返回记录对象',
        example: `applyStreamFrame(rec, ${lit(frame)}, 1) → ${lit(ret)}`,
        value: typeof ret,
      })
    }
    if (!PHASES.has(rec.phase)) {
      fail(`stream-phase:${String(rec.phase)}`, {
        assertion: 'applyStreamFrame 后 phase 仍合法',
        example: `applyStreamFrame(rec, ${lit(frame)}, 1) → phase=${lit(rec.phase)}`,
        value: rec.phase,
      })
    }
    for (const bad of numericViolations(rec)) {
      fail(`stream-num:${bad.f}:${bad.kind}`, {
        assertion: '数值字段 ≥0 且有限',
        example: `applyStreamFrame(rec, ${lit(frame)}, 1) → rec.${bad.f}=${lit(bad.v)}`,
        value: lit(bad.v),
      })
    }
  }
})

// ---------------------------------------------------------------- T3: computeStall 边界

test('T3 computeStall 边界（非法 cfg / now 倒退 / 极大时间）：不抛且不返回 age<0', '4000 次', () => {
  const THR = [0, -1, -1e9, NaN, undefined, 'abc', '300000', Infinity, -Infinity, 1e12, 180_000, null]
  for (let i = 0; i < 4000; i++) {
    const rng = makeRng(seedFor(3, i))
    const base = 1_000_000 + rng.int(1_000_000)
    const rec = newRecord({ id: `r-${i}`, now: rng.int(1e6) })
    rec.phase = rng.pick(['idle', 'thinking', 'tool', 'ended'])
    rec.ended = rec.phase === 'ended' || rng.chance(0.15)
    rec.lastStreamAt = rng.pick([0, base - rng.int(5000)])
    rec.lastActivityAt = rng.pick([base, base - rng.int(5000)])
    if (rec.phase === 'tool' && rng.chance(0.8)) rec.toolCallAt = base
    const since = rec.phase === 'tool' ? rec.toolCallAt ?? rec.lastActivityAt : Math.max(rec.lastActivityAt ?? 0, rec.lastStreamAt ?? 0)
    const now = rng.pick([
      since - rng.int(1_000_000) - 1, // 时间倒退
      since,                          // 相等
      since + rng.int(1_000_000),     // 正常
      0,
      1e15,
      Number.MAX_VALUE,
    ])
    const cfg = { toolStallMs: rng.pick(THR), thinkStallMs: rng.pick(THR) }
    let stall
    let err = null
    try {
      stall = computeStall(rec, cfg, now)
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      fail('stall-throw', {
        assertion: 'computeStall 永不抛异常',
        example: `computeStall(rec(phase=${rec.phase}), ${lit(cfg)}, ${lit(now)}) → ${err.name}: ${err.message}`,
        repro: `computeStall(newRecord({ id: 'r' }), ${lit(cfg)}, ${lit(now)}) // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    if (stall == null) continue
    if (typeof stall !== 'object' || !['tool-hung', 'think-hung'].includes(stall.kind) || typeof stall.age !== 'number' || typeof stall.since !== 'number') {
      fail('stall-shape', {
        assertion: '非 null 的 stall 必须形如 {kind:tool-hung|think-hung, since:number, age:number}',
        example: `computeStall(rec(phase=${rec.phase}), ${lit(cfg)}, ${lit(now)}) → ${lit(stall)}`,
        value: stall.kind,
      })
      continue
    }
    if (!(stall.age >= 0)) {
      const field = rec.phase === 'tool' ? 'toolStallMs' : 'thinkStallMs'
      const thr = cfg[field]
      const sane = typeof thr === 'number' && Number.isFinite(thr) && thr >= 0
      if (sane) stats.saneNegativeAge = (stats.saneNegativeAge ?? 0) + 1
      const sig = sane ? `negative-age-sane:${rec.phase}:${field}` : `negative-age:${rec.phase}:${field}`
      fail(sig, {
        assertion: 'now 倒退时不得返回 age<0 的 stall（未来时间戳怪值）',
        example: `computeStall(rec(phase=${rec.phase}, since=${lit(since)}), ${lit(cfg)}, now=${lit(now)}) → age=${lit(stall.age)}`,
        value: `${lit(cfg[field])}@now=${lit(now)}`,
        repro:
          `const rec = newRecord({ id: 'r', now: 0 })\n` +
          `      rec.phase = ${lit(rec.phase)}\n` +
          `      rec.lastActivityAt = ${lit(rec.lastActivityAt)}\n` +
          `      rec.lastStreamAt = ${lit(rec.lastStreamAt)}\n` +
          (rec.phase === 'tool' ? `      rec.toolCallAt = ${lit(rec.toolCallAt ?? null)}\n` : '') +
          `      computeStall(rec, ${lit(cfg)}, ${lit(now)}) // → ${lit(stall)}`,
      })
    }
  }
})

// ---------------------------------------------------------------- T4: formatStatus 随机 records

function randRecord(rng) {
  const k = rng.int(10)
  if (k === 0) return null
  if (k === 1) return undefined
  if (k === 2) return {} // 缺字段（含 id）
  if (k === 3) return { id: 42, phase: 'tool', lastActivityAt: 0 } // id 类型错误
  const r = newRecord({ id: `rec-${rng.int(1e6)}`, now: rng.int(1e6) })
  r.phase = rng.pick(['idle', 'thinking', 'tool', 'ended', 'weird-phase'])
  r.ended = rng.chance(0.3)
  r.stall = rng.chance(0.25)
    ? { kind: rng.pick(['tool-hung', 'think-hung', 'other']), since: rng.int(1e6), age: rng.pick([0, -5, 1e9]) }
    : null
  r.lastActivityAt = rng.pick([r.lastActivityAt, 'abc', undefined, 0])
  if (rng.chance(0.3)) delete r.toolCalls
  if (rng.chance(0.2)) delete r.origin
  if (rng.chance(0.2)) r.currentTool = rng.pick(['ops_bash', 42, null, ''])
  return r
}

function classifyStatusCrash(records, cfg) {
  const kept = cfg.hideEnded ? records.filter((r) => r && !r.ended) : records.slice()
  if (kept.some((r) => r === null)) return 'null-record'
  if (kept.some((r) => r === undefined)) return 'undefined-record'
  if (kept.some((r) => r && typeof r === 'object' && r.id === undefined)) return 'missing-id'
  if (kept.some((r) => r && typeof r === 'object' && typeof r.id !== 'string')) return 'id-not-string'
  return 'other'
}

test('T4 formatStatus 随机 records（null/undefined/缺字段/ended 混合）+ 随机 limit：不抛且返回字符串', '600 次', () => {
  const LIMITS = [0, -1, -5, NaN, 1, 3, 1e9, '5', undefined]
  for (let i = 0; i < 600; i++) {
    const rng = makeRng(seedFor(4, i))
    const records = []
    const n = rng.int(9)
    for (let j = 0; j < n; j++) records.push(randRecord(rng))
    const cfg = { hideEnded: rng.chance(0.5) }
    const now = rng.pick([0, 1e6, 1e15, -5])
    const limit = rng.pick(LIMITS)
    let out
    let err = null
    try {
      out = formatStatus(records, cfg, now, { limit })
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      const cause = classifyStatusCrash(records, cfg)
      const off = cfg.hideEnded ? records.filter((r) => r && !r.ended) : records.slice()
      const el = off.find((r) => r === null || r === undefined || (r && typeof r.id !== 'string'))
      const sig = `records:${cause}@hideEnded=${cfg.hideEnded}`
      fail(sig, {
        assertion: 'formatStatus 不抛异常（records 可含 null/undefined/缺字段）',
        example: `formatStatus(${lit(records)}, ${lit(cfg)}, ${lit(now)}, { limit: ${lit(limit)} }) → ${err.name}: ${err.message}`,
        value: cause,
        repro: `formatStatus([${lit(el)}], { hideEnded: ${cfg.hideEnded} }, ${lit(now)})\n      // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    if (typeof out !== 'string') {
      fail('status-return-type', {
        assertion: 'formatStatus 返回字符串',
        example: `formatStatus(records.length=${records.length}, ...) → typeof=${typeof out}`,
        value: typeof out,
      })
    }
  }
})

// ---------------------------------------------------------------- T5: 计时/通知纯逻辑

const DUR_POOL = [0, 0, 1000, -5, NaN, Infinity, -Infinity, 1e308, 1e15, '100', null, undefined, 3.7]

test('T5a summarizeTiming 随机（缺失 turnDurations / 全 0 / 负数 / NaN / 超大）：不抛且类型正确', '2000 次', () => {
  const recPool = [undefined, null, {}, { turnDurations: [] }, { turnDurations: 'nope' }, { turnDurations: 42 }, { turns: 3 }]
  for (let i = 0; i < 2000; i++) {
    const rng = makeRng(seedFor(5, i))
    let rec
    if (rng.chance(0.4)) rec = rng.pick(recPool)
    else {
      rec = { turnDurations: Array.from({ length: rng.int(60) }, () => rng.pick(DUR_POOL)) }
      rec.toolCount = rng.pick([0, 1, 3, -2, NaN, '5', 1e9, Infinity])
      rec.toolTotalMs = rng.pick([0, 1000, -1, NaN, Infinity, 1e308, '9'])
    }
    let s
    let err = null
    try {
      s = summarizeTiming(rec)
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      fail('timing-throw', {
        assertion: 'summarizeTiming 永不抛异常',
        example: `summarizeTiming(${lit(rec)?.slice(0, 200)}) → ${err.name}: ${err.message}`,
        repro: `summarizeTiming({ turnDurations: ${lit(rec?.turnDurations)} }) // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    const ok =
      s && typeof s === 'object' &&
      Number.isInteger(s.turns) && s.turns >= 0 &&
      typeof s.avgTurnMs === 'number' && typeof s.maxTurnMs === 'number' &&
      typeof s.lastTurnMs === 'number' && typeof s.toolAvgMs === 'number'
    if (!ok) {
      fail('timing-shape', {
        assertion: 'summarizeTiming 返回 {turns:int≥0, avgTurnMs, maxTurnMs, lastTurnMs, toolAvgMs} 全为 number',
        example: `summarizeTiming(${lit(rec)?.slice(0, 160)}) → ${lit(s)}`,
        value: lit(s?.turns),
      })
    }
    // 观测（不计失败）：求和溢出会让 avgTurnMs 变成 Infinity
    if (!Number.isFinite(s.avgTurnMs) && s.turns > 0) stats.observed = (stats.observed ?? 0) + 1
  }
})

test('T5b shouldNotifyEnd 随机：不抛且返回 boolean', '2000 次', () => {
  const recPool = [
    undefined, null, {}, { createdAt: 0 }, { createdAt: 1000 }, { createdAt: '1000' },
    { createdAt: -5 }, { createdAt: 1000, endNotifiedAt: 1 }, { createdAt: 1e15 },
  ]
  const cfgPool = [
    {}, { alertOnEnd: false }, { alertOnEnd: true, endAlertMinMs: 0 },
    { alertOnEnd: true, endAlertMinMs: -1 }, { alertOnEnd: true, endAlertMinMs: '30000' },
    { alertOnEnd: true, endAlertMinMs: NaN }, { alertOnEnd: true, endAlertMinMs: 1e9 },
    { alertOnEnd: true },
  ]
  for (let i = 0; i < 2000; i++) {
    const rng = makeRng(seedFor(6, i))
    const rec = rng.chance(0.5) ? rng.pick(recPool) : { createdAt: rng.int(1e6), endNotifiedAt: rng.pick([0, 1]) }
    const cfg = rng.pick(cfgPool)
    const now = rng.pick([0, 1000, -1000, 1e15, NaN])
    let v
    let err = null
    try {
      v = shouldNotifyEnd(rec, cfg, now)
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      fail('notify-end-throw', {
        assertion: 'shouldNotifyEnd 永不抛异常',
        example: `shouldNotifyEnd(${lit(rec)}, ${lit(cfg)}, ${lit(now)}) → ${err.name}: ${err.message}`,
        repro: `shouldNotifyEnd(${lit(rec)}, ${lit(cfg)}, ${lit(now)}) // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    if (typeof v !== 'boolean') {
      fail('notify-end-type', {
        assertion: 'shouldNotifyEnd 返回 boolean',
        example: `shouldNotifyEnd(${lit(rec)}, ${lit(cfg)}, ${lit(now)}) → ${lit(v)}`,
        value: typeof v,
      })
    }
  }
})

test('T5c formatEndNotice 随机：不抛且返回 {title,body} 字符串', '2000 次', () => {
  for (let i = 0; i < 2000; i++) {
    const rng = makeRng(seedFor(7, i))
    const rec = rng.chance(0.15) ? rng.pick([undefined, null, {}]) : {
      id: rng.pick(['abcdefgh-1', '', 42, null, undefined]),
      origin: rng.pick(['main', 'subagent', 'weird', undefined]),
      createdAt: rng.pick([0, 1000, -5, NaN, '1000', 1e15, undefined]),
      endedAt: rng.pick([0, 5000, NaN, '9000', undefined, 1e308]),
      toolCalls: rng.pick([0, 3, -1, NaN, '7', 1e308]),
      failures: rng.pick([0, 1, -2, NaN, 'x']),
      llmCalls: rng.pick([0, 2, -1, NaN]),
      tokensIn: rng.pick([0, 1200, -5, NaN, Infinity, '99']),
      tokensOut: rng.pick([0, 300, -1, NaN, Infinity]),
    }
    const now = rng.pick([0, 5000, 1e15, -5])
    let n
    let err = null
    try {
      n = formatEndNotice(rec, now)
    } catch (e) {
      err = e
    }
    stats.calls++
    if (err) {
      fail('end-notice-throw', {
        assertion: 'formatEndNotice 永不抛异常',
        example: `formatEndNotice(${lit(rec)}, ${lit(now)}) → ${err.name}: ${err.message}`,
        repro: `formatEndNotice(${lit(rec)}, ${lit(now)}) // → ${err.name}: ${err.message}`,
      })
      continue
    }
    stats.checks++
    if (!n || typeof n !== 'object' || typeof n.title !== 'string' || typeof n.body !== 'string') {
      fail('end-notice-shape', {
        assertion: 'formatEndNotice 返回 {title:string, body:string}',
        example: `formatEndNotice(${lit(rec)}, ${lit(now)}) → ${lit(n)}`,
        value: typeof n?.title,
      })
    }
  }
})

// ---------------------------------------------------------------- T6: 崩溃注入

test('T6 崩溃注入（turnDurations=字符串 / toolPending=null / stall=字符串）后跑全部函数：不抛', '4 组 × 11 个函数', () => {
  const INJECTIONS = [
    { name: 'turnDurations=string', apply: (r) => { r.turnDurations = 'nope' } },
    { name: 'toolPending=null', apply: (r) => { r.toolPending = null } },
    { name: 'stall=string', apply: (r) => { r.stall = 'x' } },
    { name: 'all-three', apply: (r) => { r.turnDurations = 'nope'; r.toolPending = null; r.stall = 'x' } },
  ]
  const cfg = { toolStallMs: 180_000, thinkStallMs: 240_000, hideEnded: false, alertOnEnd: true, endAlertMinMs: 0 }
  for (const inj of INJECTIONS) {
    const rec = newRecord({ id: 'inj-1', now: 0 })
    rec.phase = 'thinking'
    inj.apply(rec)
    const now = 10_000
    const ops = [
      ['applySessionEvent tool/call', () => applySessionEvent(rec, { type: 'tool/call', data: { name: 'x' } }, 5000)],
      ['applySessionEvent tool/result', () => applySessionEvent(rec, { type: 'tool/result', data: { message: { isError: true } } }, 6000)],
      ['applySessionEvent turn/start', () => applySessionEvent(rec, { type: 'turn/start', data: { turn: 1 } }, 7000)],
      ['applySessionEvent turn/end', () => applySessionEvent(rec, { type: 'turn/end', data: {} }, 8000)],
      ['applyStreamFrame chunk', () => applyStreamFrame(rec, { type: 'chunk' }, 8500)],
      ['computeStall', () => computeStall(rec, cfg, now)],
      ['formatRecord', () => formatRecord(rec, now)],
      ['formatRecord verbose', () => formatRecord(rec, now, { verbose: true })],
      ['formatStatus', () => formatStatus([rec], cfg, now)],
      ['summarizeTiming', () => summarizeTiming(rec)],
      ['shouldNotifyEnd', () => shouldNotifyEnd(rec, cfg, now)],
      ['formatEndNotice', () => formatEndNotice(rec, now)],
    ]
    for (const [opName, op] of ops) {
      let v
      let err = null
      try {
        v = op()
      } catch (e) {
        err = e
      }
      stats.calls++
      stats.checks++
      if (err) {
        fail(`inject:${inj.name}:${opName}`, {
          assertion: `注入 [${inj.name}] 后 ${opName} 不应抛异常`,
          example: `${opName}() → ${err.name}: ${err.message}`,
          repro:
            `const rec = newRecord({ id: 'inj-1' })\n` +
            `      rec.phase = 'thinking'\n` +
            `      ${inj.name === 'all-three' ? "rec.turnDurations = 'nope'; rec.toolPending = null; rec.stall = 'x'" : inj.name === 'turnDurations=string' ? "rec.turnDurations = 'nope'" : inj.name === 'toolPending=null' ? 'rec.toolPending = null' : "rec.stall = 'x'"}\n` +
            `      ${opName}() // → ${err.name}: ${err.message}`,
        })
        continue
      }
      const want = opName.startsWith('formatRecord') || opName === 'formatStatus' ? 'string' : opName === 'computeStall' || opName === 'shouldNotifyEnd' ? 'any' : 'object'
      if (want === 'string' && typeof v !== 'string') {
        fail(`inject-shape:${inj.name}:${opName}`, {
          assertion: `${opName} 注入后仍返回字符串`,
          example: `${opName}() → typeof ${typeof v}`,
          value: typeof v,
        })
      }
    }
  }
})

// ---------------------------------------------------------------- 额外观测（超出规格，不计入失败）

function extraProbes() {
  const out = []
  const probe = (name, fn) => {
    try {
      out.push({ name, result: fn() })
    } catch (e) {
      out.push({ name, threw: `${e.name}: ${e.message}` })
    }
  }
  probe('formatRecord(rec.id = 42)', () => typeof formatRecord({ ...newRecord({ id: 'x' }), id: 42 }, 1000))
  probe('formatStatus(records, cfg = null)', () => typeof formatStatus([newRecord({ id: 'x' })], null, 1000))
  probe('computeStall(rec, cfg = null)', () => String(computeStall(newRecord({ id: 'x' }), null, 1000)))
  probe('formatStatus(records = 非数组)', () => typeof formatStatus('nope', { hideEnded: false }, 1000))
  probe('fmtDur(1e308)（远超 ms 合理域）', () => fmtDur(1e308))
  probe('fmtDur(Number.MAX_VALUE)', () => fmtDur(Number.MAX_VALUE))
  probe('summarizeTiming(turnDurations 长度 20 万)', () => {
    const r = newRecord({ id: 'x' })
    r.turnDurations = new Array(200_000).fill(1)
    const s = summarizeTiming(r)
    return `turns=${s.turns} avg=${s.avgTurnMs}`
  })
  return out
}

// ---------------------------------------------------------------- 判定

function verdictFor(a) {
  const k = `${a.test}::${a.sig}`
  if (k.includes('::num:turn:') || k.includes('::num:step:')) {
    return {
      v: '插件 bug（低危）：case 分支绕过守卫',
      fix: "turn/start、step/start 用 `Number(data.turn) || rec.turn` 覆盖了前面「Number.isFinite(n) && n > 0」的守卫，负数/Infinity 直接落账；改成复用同一守卫或 `Math.max(0, …)` 归一。",
    }
  }
  if (k.includes('::num:tokensIn:') || k.includes('::num:tokensOut:')) {
    return {
      v: '插件 bug（低危）：token 累加无过滤',
      fix: "`rec.tokensIn += Number(usage.inputTokens) || 0` 不过滤负值/Infinity（`|| 0` 对 Infinity 无效）；改成 `const v = Number(...); if (Number.isFinite(v) && v > 0) rec.tokensIn += v`。",
    }
  }
  if (k.includes('::event-throw') || k.includes('::stream-throw') || k.includes('::stall-throw') || k.includes('::timing-throw') || k.includes('::notify-end-throw') || k.includes('::end-notice-throw')) {
    return { v: '插件 bug（高危）：抛异常', fix: '按失败示例在入口补空值/类型守卫。' }
  }
  if (k.includes('::negative-age:')) {
    return {
      v: '插件 bug（低危，需无效阈值触发）：返回 age<0',
      fix: "computeStall 未归一 cfg 阈值、也未夹紧 age；当阈值 < 0 且时间戳倒退时会返回负 age。建议 `const age = Math.max(0, now - since)`，阈值非有限数或 < 0 时按默认值或直接返回 null。",
    }
  }
  if (k.includes('::fmtDur-format')) {
    return {
      v: '插件 bug（低危）：fmtDur 对非法入参未归一',
      fix: '非数字/负数/NaN/Infinity 应一律返回 "0s"；当前依赖 `!Number.isFinite(ms)` 把非 number 也归一了，注意别把这种隐式归一当契约破坏。',
    }
  }
  if (k.includes('::records:null-record') || k.includes('::records:undefined-record')) {
    return {
      v: '插件 bug（中危潜伏）：filter 运算符优先级错误',
      fix: '`(r && !r.ended) || !cfg.hideEnded` 在默认 hideEnded=false 时后半句恒真，null/undefined 漏进 rank/formatRecord。应为 `r => r && (!r.ended || !cfg.hideEnded)`，并在格式化前过滤非对象。',
    }
  }
  if (k.includes('::records:missing-id') || k.includes('::records:id-not-string')) {
    return {
      v: '插件 bug（低危潜伏）：formatRecord 假设 rec.id 必为字符串',
      fix: "`rec.id.slice(0, 8)` 对缺 id / 非字符串 id 抛错；改成 `String(rec.id ?? '').slice(0, 8)`。",
    }
  }
  if (k.includes('::inject:')) {
    return { v: '插件 bug（高危）', fix: '按复现补防御。' }
  }
  return { v: '待判定', fix: '人工复核该失败示例。' }
}

// ---------------------------------------------------------------- 运行与报告

for (const t of SUITE) {
  currentTest = t.name
  try {
    t.fn()
  } catch (e) {
    fail('harness', {
      assertion: '测试自身不应抛异常（harness 错误，非插件 bug）',
      example: `${e.name}: ${e.message}`,
      repro: String(e.stack).split('\n').slice(0, 4).join('\n      '),
    })
  }
}

for (const a of AGG.values()) {
  if (a.minimize) {
    try {
      a.minRepro = a.minimize()
    } catch (e) {
      a.minRepro = null
    }
  }
}

const failedTests = new Set([...AGG.values()].map((a) => a.test))
const rows = [...AGG.values()]

console.log('黑心包工头账本模糊测试 (test/fuzz-ledger.mjs)')
console.log(`  被测 lib/ledger.js: md5=${LIB_MD5}  ${LIB_SRC.length}B`)
console.log(`  种子 seed = ${SEED} (0x${SEED.toString(16)})  ·  node ${process.version}`)
console.log(`  用例数: ${SUITE.length}  ·  通过: ${SUITE.length - failedTests.size}  ·  失败: ${failedTests.size}`)
console.log(`  函数调用 ${stats.calls} 次  ·  断言检查 ${stats.checks} 次  ·  失败类别 ${rows.length} 个`)
console.log(`  computeStall 返回负 age 且「阈值合法(≥0)」: ${stats.saneNegativeAge ?? 0} 次（>0 才是真·高危）`)
console.log('')
for (const t of SUITE) {
  const bad = rows.filter((a) => a.test === t.name)
  const times = bad.reduce((s, a) => s + a.count, 0)
  const mark = bad.length ? 'FAIL' : ' ok '
  console.log(`  [${mark}] ${t.name}  (${t.iters}${bad.length ? `, 失败类别 ${bad.length} / 命中 ${times} 次` : ''})`)
}

if (rows.length) {
  console.log('')
  console.log(`失败明细（聚合 ${rows.length} 类）：`)
  let n = 0
  for (const a of rows) {
    n++
    const vd = verdictFor(a)
    console.log('')
    console.log(`  #${n} [${a.test}]  ${a.sig}  ×${a.count}`)
    console.log(`     断言: ${a.assertion}`)
    console.log(`     输入: ${a.example}`)
    if (a.values.size) console.log(`     命中值: ${[...a.values].slice(0, 8).join(', ')}`)
    if (a.minRepro) {
      console.log(`     最小复现（自动最小化到 ${a.minRepro.events.length} 条事件，已验证可复现）:`)
      console.log(`      ${renderStreamRepro(a.minRepro.events, a.minRepro.detail)}`)
    } else if (a.minRepro === null && a.minimize) {
      console.log('     最小复现: 自动最小化失败（示例仍为真实命中）')
    } else if (a.repro) {
      console.log(`     最小复现:`)
      console.log(`      ${a.repro}`)
    }
    console.log(`     判定: ${vd.v}`)
    console.log(`     修复: ${vd.fix}`)
  }
}

const extras = extraProbes()
console.log('')
console.log('额外观测（超出本次规格、不计入失败，仅作参考）：')
for (const e of extras) {
  console.log(`  - ${e.name}: ${e.threw ? `抛 ${e.threw}` : `→ ${e.result}`}`)
}

console.log('')
console.log(rows.length ? `结果: FAIL（${rows.length} 类断言失败，退出码 1）` : '结果: PASS（无崩溃、无不变式破坏）')
if (rows.length) process.exitCode = 1

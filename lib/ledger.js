/**
 * 黑心包工头账本：把 agent 生命周期的原始事件折成「谁在干什么、多久没动、卡在哪」。
 * 纯函数、无 IO、无 DSH 依赖，便于单测。
 *
 * 阶段语义：
 *   thinking — 正在想/正在生成（有流式输出或刚开始一步）
 *   tool     — 工具调用已发出、结果未回
 *   idle     — 回合已结束，等用户
 *   ended    — agent 已销毁
 */
import { makeT } from './i18n.js'


/**
 * 可区分的短 id。DSH 的会话 id 形如 `session-<uuid>`，直接截前 8 位会全都显示成
 * `session-`，多会话时无法分辨——这里取「session- 之后那段」的前 8 位。
 */
export function shortId(id) {
  const raw = String(id ?? '')
  if (!raw) return '?'
  const parts = raw.split('-').filter(Boolean)
  const core = raw.startsWith('session-') && parts.length > 1 ? parts[1] : raw
  return core.length <= 8 ? core : `${core.slice(0, 8)}`
}

/** 上限：100 天。超过就按上限显示，避免 1e308 变成 `2.7e+301h28m`。 */
const MAX_DUR_MS = 100 * 24 * 3600 * 1000

export function fmtDur(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) {
    ms = 0
  } else {
    ms = Math.min(n, MAX_DUR_MS)
  }
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ''}`
  const h = Math.floor(m / 60)
  if (h >= 48) return `${Math.floor(h / 24)}d${h % 24 ? `${h % 24}h` : ''}`
  return `${h}h${m % 60 ? `${m % 60}m` : ''}`
}

/** 新建一条账本记录 */
export function newRecord({ id, now = Date.now(), header } = {}) {
  const h = header ?? {}
  const idText = String(id ?? '')
  return {
    id: idText,
    label: shortId(idText),
    ghost: false,
    origin: h.origin === 'subagent' ? 'subagent' : 'main',
    depth: Number(h.delegationDepth) || 0,
    preset: h.agentPreset,
    cwd: h.cwd,
    createdAt: now,
    lastActivityAt: now,
    lastStreamAt: 0,
    turn: 0,
    step: 0,
    phase: 'idle',
    currentTool: null,
    toolCalls: 0,
    failures: 0,
    llmCalls: 0,
    tokensIn: 0,
    tokensOut: 0,
    ended: false,
    endedAt: 0,
    stall: null,
    nudges: 0,
    lastNudgeAt: 0,
    alerts: 0,
    lastAlertAt: 0,
    endNotifiedAt: 0, // 结束通知的发送时刻（0 = 还没发过）
    // ---- 整回合耗时统计（纯数据，方便单测）----
    turnStartedAt: 0, // 收到 turn/start 的时刻
    turnDurations: [], // 已完成回合的耗时（最多 MAX_TURN_DURATIONS 个）
    toolTotalMs: 0, // 已配对成功的工具耗时合计
    toolCount: 0, // 参与计时的工具次数
    toolPending: [], // 已发出、等结果的工具调用（按 callId/FIFO 配时用）
  }
}

const bump = (rec, now) => {
  rec.lastActivityAt = now
}

/** 单条记录最多保留多少个回合耗时 / 多少个待配对的工具调用（防止长会话无限涨） */
export const MAX_TURN_DURATIONS = 50
export const MAX_PENDING_TOOLS = 64

/** 把一次工具耗时计进账本；非数字 / 负值一律丢弃 */
function addToolDuration(rec, ms) {
  const d = Number(ms)
  if (!Number.isFinite(d) || d < 0) return
  rec.toolTotalMs += d
  rec.toolCount += 1
}

/** 记一次「工具已发出」，供 tool/result 配时用 */
function pushPendingTool(rec, data, now) {
  if (!Array.isArray(rec.toolPending)) rec.toolPending = []
  rec.toolPending.push({ callId: String(data?.callId ?? data?.id ?? ''), at: now })
  if (rec.toolPending.length > MAX_PENDING_TOOLS) {
    rec.toolPending.splice(0, rec.toolPending.length - MAX_PENDING_TOOLS)
  }
}

/**
 * 配对一次工具结果并计时：
 * 1. 事件自带耗时（durationMs / elapsedMs）优先，直接用；
 * 2. 否则按 callId 精确配对（tool/result 的 data.message.source.callId ↔ tool/call 的 data.callId），
 *    并发工具调用乱序返回也能对上；
 * 3. 再拿不到就退化成 FIFO（先发出先配对）；
 * 4. 完全没有待配对的调用（比如插件热加载前发出的工具）就不计，避免算成 0ms 拉低均值。
 */
function pairToolDuration(rec, data, now) {
  if (!Array.isArray(rec.toolPending)) rec.toolPending = []
  const explicit = Number(data?.durationMs ?? data?.elapsedMs)
  const callId = String(data?.message?.source?.callId ?? data?.callId ?? '')
  let idx = -1
  if (callId) idx = rec.toolPending.findIndex((p) => p.callId && p.callId === callId)
  if (idx < 0) idx = rec.toolPending.length ? 0 : -1
  const paired = idx >= 0 ? rec.toolPending.splice(idx, 1)[0] : undefined
  if (Number.isFinite(explicit) && explicit >= 0) return addToolDuration(rec, explicit)
  if (paired) addToolDuration(rec, now - paired.at)
}

/**
 * 消费一条 session/event。
 * 注意：事件是「已提交」之后才来，所以这里只做统计与阶段推进，不追求毫秒级。
 */
export function applySessionEvent(rec, event, now = Date.now()) {
  if (!rec || !event?.type) return rec
  const data = event.data ?? {}
  bump(rec, now)
  // 多数事件都带 turn/step，顺手同步，避免只收到 step/start 时 turn 还是 0
  const turnN = Number(data.turn)
  const stepN = Number(data.step)
  if (Number.isFinite(turnN) && turnN > 0) rec.turn = turnN
  if (Number.isFinite(stepN) && stepN > 0) rec.step = stepN
  switch (event.type) {
    case 'turn/start':
      // turn 已由上方统一守卫赋值（finite && >0）；这里不再裸赋值，
      // 否则 -5 / Infinity 会绕过守卫（模糊测试实测命中 1014 次）
      rec.turnStartedAt = now
      rec.phase = 'thinking'
      break
    case 'turn/end': {
      rec.phase = 'idle'
      rec.currentTool = null
      rec.stall = null
      // 整回合耗时：只有真的见过 turn/start 才计，避免把默认 0 算成一个超大值
      if (rec.turnStartedAt > 0) {
        const dur = now - rec.turnStartedAt
        if (Number.isFinite(dur) && dur >= 0) {
          if (!Array.isArray(rec.turnDurations)) rec.turnDurations = []
          rec.turnDurations.push(dur)
          if (rec.turnDurations.length > MAX_TURN_DURATIONS) {
            rec.turnDurations.splice(0, rec.turnDurations.length - MAX_TURN_DURATIONS)
          }
        }
      }
      rec.turnStartedAt = 0
      break
    }
    case 'step/start':
      rec.phase = 'thinking'
      break
    case 'tool/call':
      rec.phase = 'tool'
      rec.currentTool = String(data.name ?? '')
      rec.toolCalls += 1
      rec.toolCallAt = now
      pushPendingTool(rec, data, now)
      break
    case 'tool/result': {
      rec.phase = 'thinking'
      rec.currentTool = null
      const isError = data.message?.isError === true || data.error !== undefined
      if (isError) rec.failures += 1
      pairToolDuration(rec, data, now)
      break
    }
    case 'assistant/message': {
      rec.phase = rec.phase === 'tool' ? 'tool' : 'thinking'
      rec.llmCalls += 1
      const usage = data.usage
      if (usage) {
        // 只累加有限正数，并在溢出前夹到安全上界：
        // 1e308 + 1e308 会变 Infinity，而 Infinity 会污染后续所有统计与展示。
        const acc = (target, value) => {
          const n = Number(value)
          if (!Number.isFinite(n) || n <= 0) return target
          const next = (Number.isFinite(target) ? target : 0) + n
          return Number.isFinite(next) ? next : Number.MAX_SAFE_INTEGER
        }
        rec.tokensIn = acc(rec.tokensIn, usage.inputTokens)
        rec.tokensOut = acc(rec.tokensOut, usage.outputTokens)
      }
      break
    }
    case 'assistant/attempt':
      rec.phase = 'thinking'
      break
    case 'request/header':
    case 'request/context':
    case 'user/message':
      rec.phase = rec.phase === 'tool' ? 'tool' : 'thinking'
      break
    default:
      break
  }
  return rec
}

/** 消费一条 agent/assistant-stream 帧（流式输出说明模型还在干活，不能判卡死） */
export function applyStreamFrame(rec, frame, now = Date.now()) {
  if (!rec || !frame?.type) return rec
  if (frame.type === 'start') {
    rec.phase = 'thinking'
    rec.lastStreamAt = now
    bump(rec, now)
  } else if (frame.type === 'chunk') {
    rec.lastStreamAt = now
    bump(rec, now)
  } else if (frame.type === 'end') {
    bump(rec, now)
  }
  return rec
}

/**
 * 判定是否卡住。
 * - tool 阶段：工具已经发出但没有结果 → 工具卡死（长工具如 batch 最长 130s，阈值要放宽）
 * - thinking 阶段：既没有流式输出、也没有新事件 → 模型/网络卡住
 * - idle / ended：不算卡
 */
const positiveMs = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
const DEFAULT_TOOL_STALL_MS = 180000
const DEFAULT_THINK_STALL_MS = 240000

export function computeStall(rec, cfg, now = Date.now()) {
  if (!rec || rec.ended) return null
  const t = Number(now)
  const clock = Number.isFinite(t) ? t : Date.now()
  if (rec.phase === 'tool') {
    const since = Number(rec.toolCallAt ?? rec.lastActivityAt) || 0
    // 夹紧：时钟倒退或时间戳异常时不得返回负的 age（否则「静默 -3s」这种鬼值会进面板）
    const age = Math.max(0, clock - since)
    if (age > positiveMs(cfg?.toolStallMs, DEFAULT_TOOL_STALL_MS)) {
      return { kind: 'tool-hung', since, age, tool: rec.currentTool }
    }
    return null
  }
  if (rec.phase === 'thinking') {
    const last = Math.max(Number(rec.lastActivityAt) || 0, Number(rec.lastStreamAt) || 0)
    const age = Math.max(0, clock - last)
    if (age > positiveMs(cfg?.thinkStallMs, DEFAULT_THINK_STALL_MS)) {
      return { kind: 'think-hung', since: last, age }
    }
    return null
  }
  return null
}

/** 一条记录的单行描述 */
export function formatRecord(rec, now = Date.now(), { verbose = false, lang = 'zh' } = {}) {
  const t = makeT(lang)
  const phaseLabel = t(`phase.${rec.phase}`) || rec.phase
  const idleFor = fmtDur(now - (rec.lastActivityAt || rec.createdAt))
  const flag = rec.ended
    ? t('phase.ended')
    : rec.stall
      ? t('row.stalled', { kind: rec.stall.kind === 'tool-hung' ? t('stall.tool') : t('stall.think') })
      : phaseLabel
  const bits = [
    rec.origin === 'subagent' ? `${t('row.subagent')}${rec.depth ? `(d${rec.depth})` : ''}` : t('row.main'),
    `${flag}`,
    t('row.turn', { turn: rec.turn, step: rec.step }),
    rec.failures
      ? t('row.toolsFailed', { n: rec.toolCalls, failed: rec.failures })
      : t('row.tools', { n: rec.toolCalls }),
    t('row.llm', { n: rec.llmCalls }),
  ]
  if (rec.tokensIn || rec.tokensOut) bits.push(t('row.tokens', { in: rec.tokensIn, out: rec.tokensOut }))
  bits.push(t('row.silent', { dur: idleFor }))
  if (rec.currentTool) bits.push(t('row.running', { tool: rec.currentTool }))
  if (verbose && rec.preset) bits.push(t('row.preset', { preset: rec.preset }))
  if (verbose) {
    const timing = summarizeTiming(rec)
    if (timing.turns) bits.push(t('row.avgTurn', { dur: fmtDur(timing.avgTurnMs) }))
  }
  return `${rec.label ?? shortId(rec.id)}  ${bits.join(' · ')}`
}

/** 状态表：按「最需要关注的排前面」排序（卡住的 > 在跑的 > 空闲的 > 已结束） */
export function formatStatus(records, cfg, now = Date.now(), { limit = 30, verbose = false, lang = 'zh' } = {}) {
  const t = makeT(lang)
  if (!Array.isArray(records)) records = []
  const list = [...records].filter((r) => r && (!r.ended || !cfg.hideEnded))
  const rank = (r) => {
    if (r.ended) return 4
    if (r.stall) return 0
    if (r.phase === 'tool' || r.phase === 'thinking') return 1
    return 2
  }
  list.sort((a, b) => rank(a) - rank(b) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0))
  const shown = list.slice(0, limit)
  const live = records.filter((r) => r && !r.ended)
  const busy = live.filter((r) => r.phase === 'thinking' || r.phase === 'tool').length
  const idle = live.filter((r) => r.phase === 'idle').length
  const stalled = live.filter((r) => r.stall).length
  const head = t('status.header', { total: records.length, active: busy, idle, stalled })
  if (!shown.length) return `${head}\n${t('status.empty')}`
  return [head, ...shown.map((r) => formatRecord(r, now, { verbose, lang }))].join('\n')
}

/**
 * 汇总整回合 / 工具耗时。
 * 纯函数、无 IO：坏数据（NaN / 负数 / 非数组）一律过滤，缺失按 0 处理。
 */
export function summarizeTiming(rec) {
  const raw = Array.isArray(rec?.turnDurations) ? rec.turnDurations : []
  // 只统计最近 MAX_TURN_DURATIONS 条，且绝不用 Math.max(...list)（大数组会爆栈）
  const list = raw
    .filter((d) => Number.isFinite(d) && d >= 0)
    .slice(-MAX_TURN_DURATIONS)
  const turns = list.length
  const sum = list.reduce((a, b) => a + b, 0)
  const toolCount = Number(rec?.toolCount)
  const toolTotal = Number(rec?.toolTotalMs)
  const hasTool = Number.isFinite(toolCount) && toolCount > 0 && Number.isFinite(toolTotal) && toolTotal >= 0
  return {
    turns,
    avgTurnMs: turns ? Math.round(sum / turns) : 0,
    maxTurnMs: turns ? list.reduce((a, b) => (b > a ? b : a), 0) : 0,
    lastTurnMs: turns ? list[turns - 1] : 0,
    toolAvgMs: hasTool ? Math.round(toolTotal / toolCount) : 0,
  }
}

/**
 * 结束后要不要发「完成」通知（纯逻辑，时长门槛也在这里判，方便单测）。
 * alertOnEnd 关着、已经通知过、或跑得比 endAlertMinMs 短，都不发。
 */
export function shouldNotifyEnd(rec, cfg, now = Date.now()) {
  if (!rec || !rec.createdAt) return false
  if (cfg?.alertOnEnd !== true) return false
  if (rec.endNotifiedAt) return false
  const minMs = Number(cfg?.endAlertMinMs)
  const min = Number.isFinite(minMs) && minMs > 0 ? minMs : 0
  return now - Number(rec.createdAt) >= min
}

/** 结束通知的标题与正文（纯逻辑，index.js 只负责把结果发出去） */
export function formatEndNotice(rec, now = Date.now(), { lang = 'zh' } = {}) {
  const t = makeT(lang)
  const started = Number(rec?.createdAt) || 0
  const stopped = Number(rec?.endedAt) || now
  const alive = Math.max(0, stopped - started)
  const title = t(rec?.origin === 'subagent' ? 'notice.end.subagent' : 'notice.end.session')
  const body = t('notice.end.body', {
    id: String(rec?.id ?? '').slice(0, 8),
    alive: fmtDur(alive),
    tools: Number(rec?.toolCalls) || 0,
    failed: Number(rec?.failures) || 0,
    llm: Number(rec?.llmCalls) || 0,
    in: Number(rec?.tokensIn) || 0,
    out: Number(rec?.tokensOut) || 0,
  })
  return { title, body }
}
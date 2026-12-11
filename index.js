/**
 * dsh-foreman —— 智能体进度黑心包工头
 *
 * 干三件事：
 * 1. 记账：把 agent 生命周期事件折成「谁在跑、当前工具、多久没动、失败几次、token 用量」
 * 2. 看守：定时体检，发现「工具发出但很久没结果」「思考很久且无流式输出」就报警
 * 3. 汇报：`foreman` 工具随时出状态表；报警走系统通知（装了 desktop-kit 时）
 *
 * 只读观测，不干预任何 agent 的行为。任何自身异常都被吞掉，绝不影响被观测的会话。
 */
import { registerUiRoutes } from './lib/ui-bridge.js'
import { appendFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { makeT, resolveLang } from './lib/i18n.js'
import { fileURLToPath } from 'node:url'

const CLIENT_FILE = fileURLToPath(new URL('./client.js', import.meta.url))
const UI_LOG = joinPath(tmpdir(), 'dsh-foreman-ui.log')
const uiLog = (line) => {
  try {
    let size = 0
    try { size = statSync(UI_LOG).size } catch { size = 0 }
    if (size > 32768) return
    appendFileSync(UI_LOG, `${new Date().toISOString()} pid=${process.pid} ${line}\n`)
  } catch { /* ignore */ }
}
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
} from './lib/ledger.js'

export const name = 'foreman'
export const inject = ['tools']

const BRIDGE_RETRY_MS = 500
const BRIDGE_MAX_ATTEMPTS = 120  // ≈60 秒：足够等启动期服务就绪

export const DEFAULTS = {
  enabled: true,
  watchIntervalMs: 5000,
  toolStallMs: 180000,
  thinkStallMs: 240000,
  alertCooldownMs: 600000,
  alertChannel: 'toast', // toast | log | none
  alertOnEnd: false, // agent 结束时也发一条「完成」通知（默认关，避免刷屏）
  endAlertMinMs: 60000, // 只有跑够这么久的 agent 才发结束通知
  hideEnded: false,
  keepEnded: 200,
  ghostTtlMs: 600000,
  allowNudge: true,
  nudgeCooldownMs: 5000,
  locale: 'auto', // auto | zh | en：Host 侧工具文案与通知的语言
}

const pickBool = (v, d) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : d)
const pickLang = (v) => (v === 'zh' || v === 'en' ? v : 'auto')
const pickInt = (v, d, min) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : d
}

export function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const cfg = { ...DEFAULTS }
  cfg.enabled = pickBool(raw.enabled, DEFAULTS.enabled)
  cfg.watchIntervalMs = pickInt(raw.watchIntervalMs, DEFAULTS.watchIntervalMs, 1000)
  cfg.toolStallMs = pickInt(raw.toolStallMs, DEFAULTS.toolStallMs, 200)
  cfg.thinkStallMs = pickInt(raw.thinkStallMs, DEFAULTS.thinkStallMs, 200)
  cfg.alertCooldownMs = pickInt(raw.alertCooldownMs, DEFAULTS.alertCooldownMs, 0)
  cfg.hideEnded = pickBool(raw.hideEnded, DEFAULTS.hideEnded)
  cfg.keepEnded = pickInt(raw.keepEnded, DEFAULTS.keepEnded, 0)
  cfg.ghostTtlMs = pickInt(raw.ghostTtlMs, DEFAULTS.ghostTtlMs, 30000)
  cfg.allowNudge = pickBool(raw.allowNudge, DEFAULTS.allowNudge)
  cfg.nudgeCooldownMs = pickInt(raw.nudgeCooldownMs, DEFAULTS.nudgeCooldownMs, 0)
  cfg.alertChannel = ['toast', 'log', 'none'].includes(raw.alertChannel) ? raw.alertChannel : DEFAULTS.alertChannel
  cfg.alertOnEnd = pickBool(raw.alertOnEnd, DEFAULTS.alertOnEnd)
  cfg.endAlertMinMs = pickInt(raw.endAlertMinMs, DEFAULTS.endAlertMinMs, 0)
  cfg.locale = pickLang(raw.locale)
  return cfg
}

const textOut = () => ({
  schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: true },
  render: (_a, v) => [{ type: 'text', text: String(v?.text ?? '') }],
})

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const logger = ctx.logger ?? console
  const records = new Map()
  const stats = { alerts: 0, stallsSeen: 0, endNotices: 0, uiHellos: 0, uiLastAt: 0, uiStateReqs: 0, nudgesQueued: 0, nudgesDelivered: 0, flashSeq: 0, stateWithFlash: 0, traces: 0, traceRing: [], clientLocale: null, stateMsRing: [], stateGapRing: [], lastStateAt: 0, instId: Math.random().toString(36).slice(2, 7) }

  /** 当前输出语言：配置 > 面板上报的界面语言 > 系统语言。
   *  必须在任何事件处理器之前定义：agent/disposed 会在 apply 期间就可能触发。 */
  const currentLang = () => resolveLang(cfg.locale, stats.clientLocale)
  const T = (key, vars) => makeT(currentLang())(key, vars)
  // 让面板抖一下（纯视觉，不发消息）：客户端轮询时看到 seq 变化就放动画
  let lastFlash = null
  // agentId -> { text, queuedAt }：等它下一次进入步骤时注入
  const pendingNudges = new Map()

  const optional = (k) => (typeof ctx.get === 'function' ? ctx.get(k) : undefined)
  const safe = (fn, label) => {
    try {
      return fn()
    } catch (error) {
      try {
        logger?.warn?.(`foreman: ${label} failed: ${error?.message ?? error}`)
      } catch {
        /* logger 本身也可能抛，绝不能冒出去 */
      }
      return undefined
    }
  }

  const headerOf = (agent) => {
    try {
      return agent?.session?.header ?? {}
    } catch {
      return {}
    }
  }

  const ensure = (agent) => {
    const id = String(agent?.id ?? '')
    if (!id) return undefined
    let rec = records.get(id)
    if (!rec) {
      rec = newRecord({ id, header: headerOf(agent) })
      records.set(id, rec)
    }
    return rec
  }

  const pruneEnded = () => {
    const ended = [...records.values()].filter((r) => r.ended).sort((a, b) => b.endedAt - a.endedAt)
    for (const r of ended.slice(Math.max(0, cfg.keepEnded))) records.delete(r.id)
  }

  // ---------- 通知（心跳告警与「完成」通知共用同一通道） ----------
  const sendNotice = async (title, body) => {
    if (cfg.alertChannel === 'toast') {
      const notifyDef = safe(() => ctx.tools.get('notify'), 'get notify')
      if (notifyDef && typeof notifyDef.execute === 'function') {
        const execStub = {
          callId: `foreman-alert-${Date.now()}`,
          name: 'notify',
          arguments: { title, body },
          signal: new AbortController().signal,
          deferContext() {},
          concludeTurn() {},
        }
        const out = await Promise.resolve(safe(() => notifyDef.execute({ title, body }, execStub), 'notify execute')).catch(() => undefined)
        if (out) return { channel: 'toast', title, body }
      }
      // 没装 desktop-kit 就退回日志，不假装通知成功
      logger?.warn?.(`foreman: ${title} — ${body}`)
      return { channel: 'log', title, body }
    }
    if (cfg.alertChannel === 'log') {
      logger?.warn?.(`foreman: ${title} — ${body}`)
      return { channel: 'log', title, body }
    }
    return { channel: 'none', title, body }
  }

  // ---------- 鞭子（nudge） ----------
  const PHASE_TEXT = { thinking: '思考中', tool: '工具中', idle: '空闲', ended: '已结束' }

  /** 默认鞭子文案：说清「你卡了」+ 要它给状态，而不是继续空转 */
  const buildNudgeText = (rec, custom) => {
    if (typeof custom === 'string' && custom.trim()) return custom.trim().slice(0, 800)
    const now = Date.now()
    const silent = fmtDur(now - (rec?.lastActivityAt || now))
    const phase = PHASE_TEXT[rec?.phase] ?? rec?.phase ?? '?'
    const where = rec?.currentTool ? `，正在跑 ${rec.currentTool}` : ''
    const times = rec ? `回合 ${rec.turn}/${rec.step}` : ''
    return [
      `【黑心包工头】你已经有 ${silent} 没有新进展（阶段：${phase}${where}${times ? `，${times}` : ''}）。`,
      '先停下来，用一两句话说清：现在在做什么、卡在哪里、下一步打算怎么做。',
      '如果被阻塞（缺权限/缺信息/工具一直失败）就直接说出来，不要继续重复无效操作。',
    ].join('')
  }

  /**
   * 给某个 agent 排一鞭子。返回结构化结果，供 UI 与工具共用。
   * 注意：鞭子只在它「下一次进入步骤」时生效——正卡在工具/模型调用里时，
   * 要等那一次返回才会落地，这不是 bug，是 pre-step 的语义。
   */
  const queueNudge = (rawId, customText) => {
    if (!cfg.enabled || !cfg.allowNudge) return { ok: false, error: '黑心包工头鞭子已关闭（allowNudge: false 或插件停用）' }
    const wanted = String(rawId ?? '').trim()
    if (!wanted) return { ok: false, error: '需要 id（可只给前 8 位）' }
    const hit = [...records.values()].find((r) => r.id === wanted || r.label === wanted || r.id.startsWith(wanted))
    if (!hit) return { ok: false, error: `没有找到 id 前缀为 ${wanted} 的 agent` }
    if (hit.ended) return { ok: false, error: '这个 agent 已经结束，鞭子无处可落' }

    const now = Date.now()
    if (pendingNudges.has(hit.id)) {
      // 已经排着一条：替换文案即可，不重复排队
      const last = pendingNudges.get(hit.id)
      last.text = buildNudgeText(hit, customText)
      return { ok: true, id: hit.id, label: hit.label, replaced: true, pending: true }
    }
    const cooled = now - (hit.lastNudgeAt || 0) < cfg.nudgeCooldownMs
    pendingNudges.set(hit.id, { text: buildNudgeText(hit, customText), queuedAt: now })
    stats.nudgesQueued += 1
    return {
      ok: true,
      id: hit.id,
      label: hit.label,
      pending: true,
      replaced: false,
      cooled,
      note: '已排队，它下一次进入步骤时注入（若正卡在工具/模型调用里，要等那次调用返回）',
    }
  }

  // 注入点：agent/pre-step 是 waterfall，返回 {kind:'enter', messages} 即可换掉进入下一步的消息
  ctx.on('agent/pre-step', async (payload, next) => {
    let base
    try {
      base = await next()
    } catch {
      return undefined
    }
    try {
      const id = String(payload?.agent?.id ?? '')
      const nudge = id ? pendingNudges.get(id) : undefined
      if (!nudge) return base
      if (!base || base.kind !== 'enter' || !Array.isArray(base.messages)) return base
      pendingNudges.delete(id)
      const rec = records.get(id)
      if (rec) {
        rec.nudges = (Number(rec.nudges) || 0) + 1
        rec.lastNudgeAt = Date.now()
      }
      stats.nudgesDelivered += 1
      const message = {
        id: `foreman-nudge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text: nudge.text }],
        source: { kind: 'user' },
      }
      uiLog(`NUDGE delivered agent=${id.slice(0, 12)}`)
      return { ...base, messages: [...base.messages, message] }
    } catch (error) {
      logger?.warn?.(`foreman: pre-step nudge failed: ${error?.message ?? error}`)
      return base
    }
  })

  // ---------- 报警 ----------
  const sendAlert = (rec, stall) => {
    const kindLabel = stall.kind === 'tool-hung' ? '工具卡住' : '思考卡住'
    const which = rec.origin === 'subagent' ? `子代理 ${rec.id.slice(0, 8)}` : `会话 ${rec.id.slice(0, 8)}`
    const detail =
      stall.kind === 'tool-hung'
        ? `工具 ${stall.tool || rec.currentTool || '?'} 已 ${fmtDur(stall.age)} 没有结果`
        : `已 ${fmtDur(stall.age)} 没有新的输出或事件`
    const title = `黑心包工头：${which}${kindLabel}`
    const body = `${detail}（回合 ${rec.turn}/${rec.step}）`
    return sendNotice(title, body)
  }

  // ---------- 体检 ----------
  let lastTickAt = 0
  let ticking = false
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      await tickOnce()
    } finally {
      ticking = false
    }
  }

  const tickOnce = async () => {
    lastTickAt = Date.now()
    if (!cfg.enabled) return
    const now = Date.now()
    for (const [id, rec] of records) {
      if (rec.ended) {
        continue
      }
      if (rec.ghost && rec.turn === 0 && rec.toolCalls === 0 && rec.llmCalls === 0 && now - (rec.lastActivityAt || rec.createdAt) > cfg.ghostTtlMs) {
        records.delete(id)
        continue
      }
      const stall = computeStall(rec, cfg, now)
      if (!stall) {
        rec.stall = null
        continue
      }
      if (!rec.stall) {
        rec.stall = { kind: stall.kind, since: stall.since, age: stall.age }
        stats.stallsSeen += 1
      } else {
        rec.stall.age = stall.age
      }
      const cooled = now - (rec.lastAlertAt || 0) > cfg.alertCooldownMs
      if (!cooled) continue
      rec.lastAlertAt = now
      rec.alerts += 1
      stats.alerts += 1
      const info = await Promise.resolve(sendAlert(rec, stall)).catch(() => undefined)
      if (info) rec.lastAlertChannel = info.channel
    }
  }

  let timer
  if (cfg.enabled) {
    timer = setInterval(() => {
      // 绝不把自身异常升级成宿主的 unhandledRejection
      void tick().catch((error) => logger?.warn?.(`foreman: tick failed: ${error?.message ?? error}`))
    }, cfg.watchIntervalMs)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  // ---------- 事件接线 ----------
  ctx.on('agent/created', (payload) => {
    safe(() => {
      const agent = payload?.agent ?? payload
      const rec = ensure(agent)
      if (rec) rec.phase = 'idle'
    }, 'agent/created')
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload
    const rec = safe(() => {
      const r = records.get(String(agent?.id ?? ''))
      if (!r) return undefined
      r.phase = 'ended'
      r.ended = true
      r.endedAt = Date.now()
      r.stall = null
      return r
    }, 'agent/disposed')
    if (!rec) return
    safe(() => pruneEnded(), 'agent/disposed prune')
    // 完成通知：默认关；跑够 endAlertMinMs 才发，避免刷屏
    safe(() => {
      const now = Date.now()
      if (!shouldNotifyEnd(rec, cfg, now)) return
      rec.endNotifiedAt = now
      const notice = formatEndNotice(rec, now, { lang: currentLang() })
      const sent = sendNotice(notice.title, notice.body)
      if (sent && typeof sent.catch === 'function') void sent.catch(() => undefined)
    }, 'agent/disposed notify')
  })

  ctx.on('session/event', (session, event) => {
    safe(() => {
      const id = String(session?.id ?? '')
      if (!id) return
      let rec = records.get(id)
      if (!rec) {
        // session/event 可能来自「agent 已销毁但会话仍派发」的尾巴：标成 ghost，
        // 由 tick 按静默时长回收，避免面板与状态表永远多一个假的「在跑」。
        rec = newRecord({ id, header: safe(() => session?.header, 'header') ?? {} })
        rec.ghost = true
        records.set(id, rec)
      }
      applySessionEvent(rec, event, Date.now())
    }, 'session/event')
  })

  ctx.on('agent/assistant-stream', (payload) => {
    safe(() => {
      const agent = payload?.agent
      const rec = agent ? records.get(String(agent.id ?? '')) : undefined
      if (rec) applyStreamFrame(rec, payload?.frame, Date.now())
    }, 'agent/assistant-stream')
  })

  // ---------- 工具 ----------
  let disposeTool = () => {}
  try {
    disposeTool = ctx.tools.register({
    name: 'foreman',
    description: T('tool.description'),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'detail', 'check', 'reset', 'ui', 'ui-reload', 'nudge', 'shake'], description: T('param.action') },
        id: { type: 'string', description: T('param.id') },
        hold: { type: 'string', description: T('param.hold') },
        limit: { type: 'string', description: T('param.limit') },
        verbose: { type: 'string', description: T('param.verbose') },
        text: { type: 'string', description: T('param.text') },
      },
      additionalProperties: false,
    },
    output: textOut(),
    isConcurrencySafe: () => true,
    async execute(args) {
      if (!cfg.enabled) return { text: T('tool.disabled') }
      const action = String(args?.action ?? 'status')
      const now = Date.now()

      if (action === 'reset') {
        records.clear()
        stats.alerts = 0
        stats.stallsSeen = 0
        return { text: T('reset.empty') }
      }

      if (action === 'check') {
        await tick()
        const stalled = [...records.values()].filter((r) => r.stall)
        if (!stalled.length) {
          return { text: `${T('check.clean', { time: new Date(now).toLocaleTimeString() })}\n${formatStatus([...records.values()], cfg, now, { limit: 10, lang: currentLang() })}` }
        }
        return {
          text: [
            T('check.stalledHead', { n: stalled.length }),
            ...stalled.map((r) => formatRecord(r, now, { verbose: true, lang: currentLang() })),
          ].join('\n'),
        }
      }

      if (action === 'detail') {
        const wanted = String(args?.id ?? '').trim()
        if (!wanted) return { text: T('detail.needId') }
        const hit = [...records.values()].find((r) => r.id === wanted || r.id.startsWith(wanted))
        if (!hit) return { text: T('detail.notFound', { id: wanted, total: records.size }) }
        const stall = hit.stall
        const timing = summarizeTiming(hit)
        const timedTools = Number(hit.toolCount) || 0
        const t = (key, vars) => T(key, vars)
        const phaseLabel = t(`phase.${hit.phase}`) || hit.phase
        const lines = [
          `${t('detail.l.agent')} ${hit.id}`,
          t('detail.l.source', { value: hit.origin === 'subagent' ? t('detail.l.sourceSub', { depth: hit.depth }) : t('detail.l.sourceMain') }),
          t('detail.l.phase', { value: phaseLabel }),
          t('detail.l.turn', { turn: hit.turn, step: hit.step }),
          t('detail.l.tools', { n: hit.toolCalls, failed: hit.failures }),
          t('detail.l.llm', { llm: hit.llmCalls, in: hit.tokensIn, out: hit.tokensOut }),
          t('detail.l.timing', { value: timing.turns ? t('detail.l.timingValue', { avg: fmtDur(timing.avgTurnMs), max: fmtDur(timing.maxTurnMs), turns: timing.turns }) : t('detail.l.noDataTurns') }),
          t('detail.l.toolAvg', { value: timedTools ? t('detail.l.toolAvgValue', { avg: fmtDur(timing.toolAvgMs), n: timedTools }) : t('detail.l.noDataTools') }),
          t('detail.l.last', { ago: fmtDur(now - hit.lastActivityAt) }) + (hit.lastStreamAt ? t('detail.l.lastStream', { ago: fmtDur(now - hit.lastStreamAt) }) : ''),
          t('detail.l.alerts', { n: hit.alerts }) + (hit.lastAlertChannel ? t('detail.l.alertsChannel', { channel: hit.lastAlertChannel }) : ''),
          t('detail.l.whip', { n: hit.nudges, state: pendingNudges.has(hit.id) ? t('detail.l.whipPending') : t('detail.l.whipNone') }),
          stall ? t('detail.l.stall', { kind: stall.kind, dur: fmtDur(now - stall.since) }) : t('detail.l.stallNone'),
        ]
        if (hit.preset) lines.push(t('detail.l.preset', { preset: hit.preset }))
        if (hit.cwd) lines.push(t('detail.l.cwd', { cwd: hit.cwd }))
        return { text: lines.join('\n') }
      }

      if (action === 'ui-reload') {
        const clientModules = optional('clientModules')
        if (!clientModules) return { text: T('ui.reload.disabled') }
        const lines = []
        try {
          const baseline = typeof clientModules.artifactBaseline === 'function'
            ? clientModules.artifactBaseline('dsh-heixin-baogongtou')
            : undefined
          let current = null
          try {
            const st = statSync(CLIENT_FILE)
            current = { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size }
          } catch {
            current = null
          }
          lines.push(`baseline=${baseline ? `mtime=${Math.round(baseline.mtimeMs)} size=${baseline.size}` : '无'}`)
          lines.push(`当前文件=${current ? `mtime=${Math.round(current.mtimeMs)} size=${current.size}` : '读不到'}`)
          const stale = baseline && current && (Math.abs(baseline.mtimeMs - current.mtimeMs) > 1 || baseline.size !== current.size)
          lines.push(stale ? '→ 模块图是旧的（文件已变但图没更新）' : '→ 模块图与文件一致')
          const rev = typeof clientModules.rebuilt === 'function' ? clientModules.rebuilt('dsh-heixin-baogongtou') : undefined
          lines.push(`已调用 rebuilt()，返回 rev=${String(rev ?? 'undefined')}`)
        } catch (error) {
          lines.push(`失败：${String(error?.message ?? error)}`)
        }
        return { text: lines.join('\n') }
      }

      if (action === 'shake') {
        const wanted = String(args?.id ?? '').trim()
        const hit = wanted
          ? [...records.values()].find((r) => r.id === wanted || r.label === wanted || r.id.startsWith(wanted))
          : [...records.values()].find((r) => !r.ended)
        if (!hit) return { text: wanted ? `没有找到 id 前缀为 ${wanted} 的 agent` : '当前没有可抖的 agent' }
        stats.flashSeq += 1
        const hold = Math.max(0, Math.min(20000, Number(args?.hold) || 0))
        lastFlash = { id: hit.id, seq: stats.flashSeq, at: Date.now(), by: 'tool', ...(hold ? { holdMs: hold } : {}) }
        return { text: `${T('shake.done', { label: hit.label, seq: stats.flashSeq, hold: hold ? T('shake.hold', { ms: hold }) : '' })}\n${T('shake.hint')}` }
      }

      if (action === 'nudge') {
        const result = queueNudge(args?.id, args?.text)
        if (!result.ok) return { text: T('nudge.rejected', { reason: result.error }) }
        const rec = [...records.values()].find((r) => r.id === result.id)
        const head = result.replaced
          ? `已更新给 ${result.label} 排队的鞭子（它还没进入下一步）。`
          : `已给 ${result.label} 排一鞭子。`
        return {
          text: [
            head,
            result.note ? `说明：${result.note}` : '',
            result.cooled ? '（注意：距上次抽鞭不久，可能有点密集）' : '',
            '',
            '鞭子文案：',
            `  ${(pendingNudges.get(result.id)?.text ?? '').slice(0, 400)}`,
            rec ? `当前状态：${(PHASE_TEXT[rec.phase] ?? rec.phase)} · 静默 ${fmtDur(now - (rec.lastActivityAt || now))}${rec.currentTool ? ` · 正在跑 ${rec.currentTool}` : ''}` : '',
          ].filter(Boolean).join('\n'),
        }
      }

      if (action === 'ui') {
        const clientModules = optional('clientModules')
        const lines = []
        if (!clientModules || typeof clientModules.graph !== 'function') {
          return { text: 'UI 诊断：clientModules 服务不可用（可能是 headless/非 Web 组合）。' }
        }
        try {
          const graph = clientModules.graph()
          const entries = Array.isArray(graph?.entries) ? graph.entries : []
          // 包名可能被改过（dsh-foreman → dsh-gongtou → dsh-heixin-baogongtou），
          // 不能只按 "foreman" 匹配 id，否则改名后诊断会误报"图里没有条目"。
          const CLIENT_ID_RE = /foreman|gongtou|baogongtou/i
          const mine = entries.filter((e) => CLIENT_ID_RE.test(String(e?.id ?? '')))
          lines.push(`模块图 rev=${graph?.rev ?? '?'}，共 ${entries.length} 个客户端模块`)
          if (mine.length === 0) {
            lines.push('❌ 图里没有本插件的客户端条目 —— 说明 dsh.client 声明没被扫到（检查 package.json 的 dsh.client 与 exports["./client"]，以及包名是否与 patch 的 name 一致）')
          } else {
            for (const e of mine) {
              lines.push(`✅ ${e.id}`)
              lines.push(`   url=${String(e.url ?? '')}`)
              lines.push(`   rev=${String(e.rev ?? '')} immediately=${String(e.immediately)} inject=${JSON.stringify(e.inject ?? [])}`)
            }
            const batches = Array.isArray(graph?.batches) ? graph.batches : []
            const inBatch = batches.filter((b) => (b?.entries ?? []).some((id) => CLIENT_ID_RE.test(String(id))))
            lines.push(`所在批次：${inBatch.map((b) => `${b.phase}:${String(b.url ?? '').slice(-28)}`).join(' , ') || '（无）'}`)
          }
          // 面板是否真的起来过
          lines.push(`HTTP 桥重试：已尝试 ${bridgeAttempts} 次${bridgeLastError ? `，最近错误=${bridgeLastError}` : ''}`)
          lines.push(bridge.available
            ? `HTTP 桥：已注册 ${JSON.stringify(bridge.registered ?? [])}${(bridge.failed ?? []).length ? ` 失败=${JSON.stringify(bridge.failed)}` : ''}`
            : 'HTTP 桥：未注册')
          lines.push(`实例=${stats.instId}  state 请求累计：${stats.uiStateReqs ?? 0} 次（其中带 flash：${stats.stateWithFlash ?? 0}）`)
          const pct = (list, q) => {
            if (!list.length) return 0
            const sorted = [...list].sort((a, b) => a - b)
            return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
          }
          if ((stats.stateMsRing ?? []).length) {
            const ms = stats.stateMsRing
            lines.push(`快照耗时：p50=${pct(ms, 0.5)}ms  p95=${pct(ms, 0.95)}ms  最大=${Math.max(...ms)}ms  （样本 ${ms.length}）`)
          }
          if ((stats.stateGapRing ?? []).length) {
            const gaps = stats.stateGapRing
            lines.push(`轮询间隔：p50=${pct(gaps, 0.5)}ms  p95=${pct(gaps, 0.95)}ms  最小=${Math.min(...gaps)}ms  （样本 ${gaps.length}）`)
          }
          lines.push(`最后一次 flash（本实例）：${lastFlash ? `seq=${lastFlash.seq} id=${String(lastFlash.id).slice(0, 8)} by=${lastFlash.by}` : '无'}`)
          lines.push(`客户端回执：${stats.traces} 条`)
          for (const item of stats.traceRing) lines.push(`  · ${fmtDur(now - item.at)} 前 [${item.kind}] ${item.detail}`)
          lines.push(stats.uiHellos > 0
            ? `面板自报：${stats.uiHellos} 次，最近 ${fmtDur(now - stats.uiLastAt)} 前，客户端版本=${stats.uiVersion ?? '?'}，UA=${String(stats.uiLastUa ?? '?').slice(0, 48)}`
            : '面板自报：0 次（模块还没在页面里执行）')
          const path = typeof clientModules.clientPath === 'function' ? clientModules.clientPath('dsh-heixin-baogongtou') : undefined
          lines.push(`bundle 路径：${path ?? '（未知）'}`)
        } catch (error) {
          lines.push(`读模块图失败：${String(error?.message ?? error)}`)
        }
        return { text: lines.join('\n') }
      }

      // status
      const limit = Math.max(1, Math.min(60, Number(args?.limit) || 30))
      const verbose = String(args?.verbose ?? '') === 'true'
      const lang = currentLang()
      const table = formatStatus([...records.values()], cfg, now, { limit, verbose, lang })
      const tail = [
        '',
        T('status.footer', {
          intervalMs: fmtDur(cfg.watchIntervalMs),
          toolMs: fmtDur(cfg.toolStallMs),
          thinkMs: fmtDur(cfg.thinkStallMs),
          alerts: stats.alerts,
        }),
        T('status.whip', { queued: stats.nudgesQueued, delivered: stats.nudgesDelivered }) + (cfg.allowNudge ? '' : ` ${T('status.whipOff')}`),
        bridge.available
          ? (stats.uiHellos > 0
            ? T('status.ui.mounted', { hellos: stats.uiHellos, ago: fmtDur(now - stats.uiLastAt) })
            : T('status.ui.ready'))
          : T('status.ui.unavailable'),
      ].join('\n')
      return { text: table + tail }
    },
  })
  } catch (error) {
    logger?.warn?.(`foreman: cannot register tool: ${error?.message ?? error}`)
  }

  // ---------- UI 桥：把账本暴露给客户端面板 ----------
  const snapshot = () => {
    const now = Date.now()
    const startedAt = Date.now()
    stats.uiStateReqs = (stats.uiStateReqs ?? 0) + 1
    if (lastFlash) stats.stateWithFlash += 1
    if (stats.lastStateAt) {
      stats.stateGapRing.push(startedAt - stats.lastStateAt)
      if (stats.stateGapRing.length > 40) stats.stateGapRing.shift()
    }
    stats.lastStateAt = startedAt
    if (stats.uiStateReqs === 1 || stats.uiStateReqs % 20 === 0) uiLog(`state req #${stats.uiStateReqs} agents=${records.size}`)
    const all = [...records.values()]
    const agents = all
      .filter((r) => !r.ended)
      .sort((a, b) => {
        const rank = (r) => (r.stall ? 0 : r.phase === 'tool' || r.phase === 'thinking' ? 1 : 2)
        return rank(a) - rank(b) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0)
      })
      .map((r) => ({
        id: r.id,
        label: r.label,
        origin: r.origin,
        depth: r.depth,
        phase: r.phase,
        turn: r.turn,
        step: r.step,
        currentTool: r.currentTool,
        toolCalls: r.toolCalls,
        failures: r.failures,
        llmCalls: r.llmCalls,
        tokensIn: r.tokensIn,
        tokensOut: r.tokensOut,
        silentMs: Math.max(0, now - (r.lastActivityAt || r.createdAt)),
        stall: r.stall ? { kind: r.stall.kind, age: Math.max(0, now - (r.stall.since || now)) } : null,
        nudges: r.nudges,
        pendingNudge: pendingNudges.has(r.id),
      }))
    const body = {
      generatedAt: now,
      counts: {
        total: all.length,
        active: all.filter((r) => !r.ended).length,
        busy: all.filter((r) => !r.ended && (r.phase === 'thinking' || r.phase === 'tool')).length,
        idle: all.filter((r) => !r.ended && r.phase === 'idle').length,
        stalled: all.filter((r) => !r.ended && r.stall).length,
      },
      agents,
      alerts: stats.alerts,
      allowNudge: cfg.enabled && cfg.allowNudge,
      flash: lastFlash,
      instId: stats.instId,
      nudges: { queued: stats.nudgesQueued, delivered: stats.nudgesDelivered },
      ui: { hellos: stats.uiHellos, lastAt: stats.uiLastAt || null },
    }

    // 记录本次快照生成耗时（面板轮询的"服务端耗时"，用于评估刷新体验）
    stats.stateMsRing.push(Date.now() - startedAt)
    if (stats.stateMsRing.length > 40) stats.stateMsRing.shift()
    return body
  }

  /**
   * UI 桥：connection 服务在启动时不一定已就绪。
   * 之前只在 apply() 时试一次，拿不到就永久 available:false —— 表现为
   * 「启动 DSH 后面板一直 404，手动重载插件才恢复」。现在改成重试注册。
   */
  const bridgeHooks = {
        getSnapshot: snapshot,
        onNudge: (body) => queueNudge(body?.id, body?.text),
        onTrace: (body) => {
          stats.traces += 1
          stats.traceRing.push({ at: Date.now(), kind: String(body?.kind ?? '?'), detail: String(body?.detail ?? '').slice(0, 60) })
          if (stats.traceRing.length > 8) stats.traceRing.shift()
        },
        onHello: (info) => {
          if (info && typeof info.locale === 'string' && info.locale) stats.clientLocale = info.locale
          stats.uiHellos += 1
          if (info?.version) stats.uiVersion = info.version
          stats.uiLastAt = info.at
          stats.uiLastUa = info.ua
          uiLog(`HELLO #${stats.uiHellos} ua=${String(info.ua).slice(0, 60)}`)
        },
  }

  let bridge = { available: false, registered: [], failed: ['尚未尝试'], dispose() {} }
  let bridgeAttempts = 0
  let bridgeTimer = null
  let bridgeLastError = ''

  const tryBridge = () => {
    if (bridge.available) return true
    bridgeAttempts += 1
    let next
    try {
      next = registerUiRoutes(ctx, bridgeHooks)
    } catch (error) {
      next = { available: false, registered: [], failed: [String(error?.message ?? error)], dispose() {} }
      bridgeLastError = String(error?.message ?? error)
    }
    bridge = next
    if (next.available) {
      if (bridgeTimer) clearInterval(bridgeTimer)
      bridgeTimer = null
      logger?.info?.(`foreman: UI 桥已注册（第 ${bridgeAttempts} 次尝试）`)
      return true
    }
    // 未就绪：0.5s 后重试，最多 120 次（约 1 分钟）；之后仍失败才放弃并留日志
    if (!bridgeTimer && bridgeAttempts < BRIDGE_MAX_ATTEMPTS) {
      bridgeTimer = setInterval(() => {
        if (tryBridge() || bridgeAttempts >= BRIDGE_MAX_ATTEMPTS) {
          if (bridgeTimer) clearInterval(bridgeTimer)
          bridgeTimer = null
          if (!bridge.available) logger?.warn?.(`foreman: UI 桥注册失败（已试 ${bridgeAttempts} 次）：${(bridge.failed ?? []).join('; ')}`)
        }
      }, BRIDGE_RETRY_MS)
      if (bridgeTimer && typeof bridgeTimer.unref === 'function') bridgeTimer.unref()
    }
    return false
  }
  tryBridge()

  // 插件卸载时清定时器
  if (typeof ctx.effect === 'function') {
    safe(() => ctx.effect(() => () => {
      if (timer) clearInterval(timer)
      if (bridgeTimer) clearInterval(bridgeTimer)
      try {
        disposeTool?.()
      } catch {
        /* ignore */
      }
      bridge.dispose()
      pendingNudges.clear()
      records.clear()
    }), 'effect cleanup')
  }

  return { tick }
}
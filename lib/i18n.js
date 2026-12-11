/**
 * 极简 i18n：给 Host 侧「用户能看到的文本」用（工具返回、系统通知）。
 *
 * 为什么需要它：客户端面板走 `ctx.locale.register`，会按用户语言切换；
 * 但 Host 侧的工具输出与通知是纯字符串，没有语言服务可用，只能自己选。
 * 语言来源优先级：
 *   1) 插件配置 `locale: 'zh' | 'en'`（显式指令）
 *   2) 面板 hello 上报的客户端语言（用户真正在用的界面语言）
 *   3) 系统语言（Intl），非中文一律回落英文
 */

export const LANGS = ['zh', 'en']

/** 词典：键一律 snake/kebab 命名，值里用 {name} 占位 */
export const DICTS = {
  zh: {
    'tool.disabled': '黑心包工头已被配置关闭（enabled: false）。',
    'reset.empty': '黑心包工头账本已清空。',
    'check.stalledHead': '体检完成：发现 {n} 个卡住的 agent。',
    'detail.needId': 'detail 需要 id（可以只给前 8 位）。',
    'detail.l.agent': 'agent',
    'detail.l.source': '来源：{value}',
    'detail.l.sourceSub': '子代理（深度 {depth}）',
    'detail.l.sourceMain': '主会话',
    'detail.l.phase': '阶段：{value}',
    'detail.l.turn': '回合/步骤：{turn}/{step}',
    'detail.l.tools': '工具调用：{n}（失败 {failed}）',
    'detail.l.llm': 'LLM 调用：{llm}；token {in} 输入 / {out} 输出',
    'detail.l.timing': '回合耗时：{value}',
    'detail.l.timingValue': '平均 {avg} / 最长 {max}（共 {turns} 回合）',
    'detail.l.noDataTurns': '暂无数据（还没有完整回合）',
    'detail.l.toolAvg': '工具平均耗时：{value}',
    'detail.l.toolAvgValue': '{avg}（{n} 次）',
    'detail.l.noDataTools': '暂无数据（0 次）',
    'detail.l.last': '最后活动：{ago} 前',
    'detail.l.lastStream': '（流式输出 {ago} 前）',
    'detail.l.alerts': '告警：{n} 次',
    'detail.l.alertsChannel': '（{channel}）',
    'detail.l.whip': '鞭子：已注入 {n} 次；{state}',
    'detail.l.whipPending': '当前有一条排队中',
    'detail.l.whipNone': '无排队',
    'detail.l.stall': '⚠ 当前卡住：{kind}，持续 {dur}',
    'detail.l.stallNone': '未卡住',
    'detail.l.preset': 'agent 预设：{preset}',
    'detail.l.cwd': '工作目录：{cwd}',
    'ui.reload.disabled': 'UI 重载：clientModules 不可用。',
    'ui.reload.baseline': 'baseline={value}',
    'ui.reload.current': '当前文件={value}',
    'ui.reload.stale': '→ 模块图是旧的（文件已变但图没更新）',
    'ui.reload.same': '→ 模块图与文件一致',
    'ui.reload.done': '已调用 rebuilt()，返回 rev={rev}',
    'ui.reload.bundle': 'bundle 路径：{path}',
    'ui.readFail': '读模块图失败：{error}',
    'status.ui.ready': 'UI 面板：接口就绪，面板尚未自报（可能是页面还没同步到新模块）',
    'status.ui.unavailable': 'UI 面板：不可用（没有 connection 载体）',
    'nudge.message': '【黑心包工头】你已经有 {silent} 没有新进展（阶段：{phase}{where}{times}）。',
    'nudge.where': '，当前在跑 {tool}',
    'nudge.times': '，工具 {tools} 次（失败 {failed}）',
    'phase.thinking': '思考中',
    'phase.tool': '工具中',
    'phase.idle': '空闲',
    'phase.ended': '已结束',
    'stall.tool': '工具卡住',
    'stall.think': '思考卡住',
    'row.main': '主会话',
    'row.subagent': '子代理',
    'row.stalled': '⚠{kind}',
    'row.turn': '回合 {turn}/{step}',
    'row.tools': '工具 {n}',
    'row.toolsFailed': '工具 {n}(失败{failed})',
    'row.llm': 'LLM {n}',
    'row.tokens': 'token {in}↑/{out}↓',
    'row.silent': '静默 {dur}',
    'row.running': '正在跑 {tool}',
    'row.preset': '预设 {preset}',
    'row.avgTurn': '平均回合 {dur}',
    'status.header': '黑心包工头：{total} 个 agent（在跑 {active}，空闲 {idle}，卡住 {stalled}）',
    'status.empty': '（没有记录：还没有 agent 创建，或账本被 reset 过）',
    'status.footer': '体检间隔 {intervalMs}；判卡阈值：工具 {toolMs} / 思考 {thinkMs}；累计告警 {alerts} 次',
    'status.whipOff': '（已关闭）',
    'status.whip': '鞭子：排队 {queued} 次，已注入 {delivered} 次',
    'status.ui.mounted': 'UI 面板：已挂载（{hellos} 次自报，最近 {ago} 前）',
    'status.ui.unmounted': 'UI 面板：尚未自报（可能没打开界面，或客户端未加载）',
    'notice.end.session': '黑心包工头：会话结束',
    'notice.end.subagent': '黑心包工头：子代理完成',
    'notice.end.body': '{id} 跑了 {alive}，工具 {tools} 次（失败 {failed}），LLM {llm} 次，token {in}↑/{out}↓',
    'check.clean': '体检完成（{time}）：没有发现卡住的 agent。',
    'check.stalled': '体检完成（{time}）：发现 {n} 个卡住的 agent。',
    'detail.notFound': '没有找到 id 前缀为 {id} 的记录。当前有 {total} 条。',
    'detail.title': '{label}（{id}）',
    'nudge.queued': '已排队：{label} 下次发消息前会收到一条【黑心包工头】提醒。',
    'nudge.replaced': '已更新排队中的提醒：{label}（同一 agent 只排一条）。',
    'nudge.rejected': '抽鞭失败：{reason}',
    'shake.done': '已让面板抖 {label}（第 {seq} 次，纯视觉{hold}）。',
    'shake.hint': '面板每 2.5s 轮询一次状态，最迟下个轮询就能看到。',
    'shake.hold': '，保持 {ms}ms',
    'shake.notFound': '没有找到 id 前缀为 {id} 的记录。当前有 {total} 条。',
    'reset.done': '已清空账本（{n} 条记录）。',
    'ui.disabled': 'UI 诊断不可用。',
    'tool.description': '黑心包工头：查看所有智能体（主会话 + 子代理）的干活进度——谁在跑、当前在用什么工具、多久没动静、失败几次、token 用量、是否卡住。status 出状态表（卡住的排最前）；detail 看单个；check 立刻体检一次；reset 清空账本；ui 诊断客户端面板；nudge 给某个 agent 抽一鞭子（往它下一步插一条带【黑心包工头】标记的消息，让它汇报状态）；shake 只让面板抖一下（纯视觉，不发任何消息，用来核对动画或逗个乐）。',
    'param.action': 'status（默认）状态表；detail 单个 agent；check 立刻体检；reset 清空账本；ui 诊断客户端；ui-reload 重载客户端模块；nudge 抽鞭子；shake 纯视觉抖一下',
    'param.id': 'detail/nudge/shake 用：agent/session id（可只给前 8 位）',
    'param.limit': 'status 最多显示几行，默认 30',
    'param.text': 'nudge 用：自定义提醒文案；不给则自动带静默时长与阶段',
    'param.hold': 'shake 用：让动画保持多少毫秒再消失（调试用，默认 900）',
    'param.verbose': 'true 显示更多字段（预设、cwd）',
    'ui.instance': '实例={id}  state 请求累计：{requests} 次（其中带 flash：{withFlash}）',
    'ui.lastFlash': '最后一次 flash（本实例）：{value}',
    'ui.traces': '客户端回执：{n} 条',
    'ui.traceRow': '  · {ago} 前 [{kind}] {detail}',
    'ui.hello': '面板自报：{n} 次，最近 {ago} 前，客户端版本={version}，UA={ua}',
    'ui.helloNone': '面板自报：还没有（界面未打开或客户端未加载）',
  },
  en: {
    'tool.disabled': 'Ruthless Foreman is disabled in config (enabled: false).',
    'reset.empty': 'Ruthless Foreman ledger cleared.',
    'check.stalledHead': 'Health check: {n} stalled agent(s).',
    'detail.needId': 'detail needs an id (first 8 chars are enough).',
    'detail.l.agent': 'agent',
    'detail.l.source': 'origin: {value}',
    'detail.l.sourceSub': 'subagent (depth {depth})',
    'detail.l.sourceMain': 'main session',
    'detail.l.phase': 'phase: {value}',
    'detail.l.turn': 'turn/step: {turn}/{step}',
    'detail.l.tools': 'tool calls: {n} ({failed} failed)',
    'detail.l.llm': 'LLM calls: {llm}; tokens {in} in / {out} out',
    'detail.l.timing': 'turn time: {value}',
    'detail.l.timingValue': 'avg {avg} / max {max} ({turns} turns)',
    'detail.l.noDataTurns': 'no data yet (no completed turn)',
    'detail.l.toolAvg': 'tool time: {value}',
    'detail.l.toolAvgValue': '{avg} ({n} calls)',
    'detail.l.noDataTools': 'no data (0 calls)',
    'detail.l.last': 'last activity: {ago} ago',
    'detail.l.lastStream': ' (streaming {ago} ago)',
    'detail.l.alerts': 'alerts: {n}',
    'detail.l.alertsChannel': ' ({channel})',
    'detail.l.whip': 'whip delivered {n} time(s); {state}',
    'detail.l.whipPending': 'one reminder queued',
    'detail.l.whipNone': 'none queued',
    'detail.l.stall': '⚠ currently stalled: {kind} for {dur}',
    'detail.l.stallNone': 'not stalled',
    'detail.l.preset': 'agent preset: {preset}',
    'detail.l.cwd': 'working directory: {cwd}',
    'ui.reload.disabled': 'UI reload: clientModules unavailable.',
    'ui.reload.baseline': 'baseline={value}',
    'ui.reload.current': 'current file={value}',
    'ui.reload.stale': '-> module graph is stale (file changed, graph not updated)',
    'ui.reload.same': '-> module graph matches the file',
    'ui.reload.done': 'rebuilt() called, rev={rev}',
    'ui.reload.bundle': 'bundle path: {path}',
    'ui.readFail': 'failed to read module graph: {error}',
    'status.ui.ready': 'UI panel: endpoint ready, panel has not reported yet (page may not have the new module)',
    'status.ui.unavailable': 'UI panel: unavailable (no connection carrier)',
    'nudge.message': '[Ruthless Foreman] No progress for {silent} (phase: {phase}{where}{times}).',
    'nudge.where': ', running {tool}',
    'nudge.times': ', {tools} tool call(s) ({failed} failed)',
    'phase.thinking': 'thinking',
    'phase.tool': 'tool',
    'phase.idle': 'idle',
    'phase.ended': 'ended',
    'stall.tool': 'tool hung',
    'stall.think': 'thinking hung',
    'row.main': 'main session',
    'row.subagent': 'subagent',
    'row.stalled': '⚠{kind}',
    'row.turn': 'turn {turn}/{step}',
    'row.tools': 'tools {n}',
    'row.toolsFailed': 'tools {n} ({failed} failed)',
    'row.llm': 'LLM {n}',
    'row.tokens': 'tokens {in}↑/{out}↓',
    'row.silent': 'silent {dur}',
    'row.running': 'running {tool}',
    'row.preset': 'preset {preset}',
    'row.avgTurn': 'avg turn {dur}',
    'status.header': 'Ruthless Foreman: {total} agent(s) — {active} working, {idle} idle, {stalled} stalled',
    'status.empty': '(no records yet: no agent created, or the ledger was reset)',
    'status.footer': 'check every {intervalMs}; stall thresholds: tool {toolMs} / thinking {thinkMs}; alerts so far: {alerts}',
    'status.whipOff': '(disabled)',
    'status.whip': 'Whip: {queued} queued, {delivered} delivered',
    'status.ui.mounted': 'UI panel: mounted ({hellos} hello(s), last {ago} ago)',
    'status.ui.unmounted': 'UI panel: no hello yet (GUI closed or client not loaded)',
    'notice.end.session': 'Ruthless Foreman: session ended',
    'notice.end.subagent': 'Ruthless Foreman: subagent finished',
    'notice.end.body': '{id} ran for {alive}; {tools} tool call(s) ({failed} failed), {llm} LLM call(s), tokens {in}↑/{out}↓',
    'check.clean': 'Health check at {time}: no stalled agents.',
    'check.stalled': 'Health check at {time}: {n} stalled agent(s).',
    'detail.notFound': 'No record matching id prefix {id}. {total} record(s) tracked.',
    'detail.title': '{label} ({id})',
    'nudge.queued': 'Queued: {label} will receive a [Ruthless Foreman] reminder before its next message.',
    'nudge.replaced': 'Updated the queued reminder for {label} (one per agent).',
    'nudge.rejected': 'Whip failed: {reason}',
    'shake.done': 'Panel whipped {label} (#{seq}, visual only{hold}).',
    'shake.hint': 'The panel polls state every 2.5s, so it lands within the next poll.',
    'shake.hold': ', holding {ms}ms',
    'shake.notFound': 'No record matching id prefix {id}. {total} record(s) tracked.',
    'reset.done': 'Ledger cleared ({n} record(s)).',
    'ui.disabled': 'UI diagnostics unavailable.',
    'tool.description': 'Ruthless Foreman: watch how every agent (main session and subagents) is doing — who is running, which tool, how long it has been silent, failures, token usage and whether it is stalled. status prints the table (stalled first); detail inspects one; check runs a health check now; reset clears the ledger; ui diagnoses the client panel; nudge cracks the whip on one agent (injects a [Ruthless Foreman] reminder before its next step so it reports back); shake only animates the panel (pure visual, sends nothing).',
    'param.action': 'status (default) table; detail one agent; check run a health check; reset clear ledger; ui diagnose client; ui-reload reload client modules; nudge crack the whip; shake visual only',
    'param.id': 'for detail/nudge/shake: agent or session id (first 8 chars are enough)',
    'param.limit': 'status row limit, default 30',
    'param.text': 'for nudge: custom reminder text; defaults to the silent duration and phase',
    'param.hold': 'for shake: how long the animation stays (debug, default 900ms)',
    'param.verbose': 'true shows extra fields (preset, cwd)',
    'ui.instance': 'instance={id}  state requests: {requests} (with flash: {withFlash})',
    'ui.lastFlash': 'last flash (this instance): {value}',
    'ui.traces': 'client traces: {n}',
    'ui.traceRow': '  · {ago} ago [{kind}] {detail}',
    'ui.hello': 'panel hello: {n} time(s), last {ago} ago, client version={version}, UA={ua}',
    'ui.helloNone': 'panel hello: none yet (GUI closed or client not loaded)',
  },
}

/** 造一个翻译函数；未知键回落到中文，再回落键名本身 */
export function makeT(lang) {
  const dict = DICTS[lang] ?? DICTS.zh
  return (key, vars) => {
    let text = dict[key] ?? DICTS.zh[key] ?? key
    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value))
      }
    }
    return text
  }
}

/** 归一化语言标签：zh-CN / zh-Hans → zh；其余 → en */
export function normalizeLang(tag) {
  const value = String(tag ?? '').toLowerCase()
  if (!value) return null
  if (value.startsWith('zh')) return 'zh'
  return 'en'
}

/** 系统语言推断（Host 进程没有界面语言时用） */
export function systemLang() {
  try {
    const tag = Intl.DateTimeFormat().resolvedOptions().locale
    return normalizeLang(tag) ?? 'en'
  } catch {
    return 'en'
  }
}

/**
 * 解析最终语言：配置 > 客户端上报 > 系统。
 * @param {'auto'|'zh'|'en'} configured
 * @param {string|null} reported 客户端 hello 上报的 locale
 */
export function resolveLang(configured, reported) {
  if (configured === 'zh' || configured === 'en') return configured
  const fromClient = normalizeLang(reported)
  if (fromClient) return fromClient
  return systemLang()
}
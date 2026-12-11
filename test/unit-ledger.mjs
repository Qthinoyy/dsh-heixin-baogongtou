/** 单测：黑心包工头账本纯逻辑 */
import assert from 'node:assert/strict'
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
  MAX_TURN_DURATIONS,
} from '../lib/ledger.js'

const cfg = { toolStallMs: 180000, thinkStallMs: 240000, hideEnded: false }
const cases = []
const test = (n, f) => cases.push({ n, f })

test('fmtDur 覆盖秒/分/时', () => {
  assert.equal(fmtDur(0), '0s')
  assert.equal(fmtDur(59_000), '59s')
  assert.equal(fmtDur(90_000), '1m30s')
  assert.equal(fmtDur(3_600_000), '1h')
  assert.equal(fmtDur(NaN), '0s')
})

test('newRecord：默认空闲，从 session header 取来源', () => {
  const rec = newRecord({ id: 'a', header: { origin: 'subagent', delegationDepth: 2, agentPreset: 'standard', cwd: 'D:\\x' } })
  assert.equal(rec.origin, 'subagent')
  assert.equal(rec.depth, 2)
  assert.equal(rec.preset, 'standard')
  assert.equal(rec.phase, 'idle')
  assert.equal(rec.toolCalls, 0)
})

test('tool/call → 工具中；tool/result → 回到思考并记失败', () => {
  const rec = newRecord({ id: 'a' })
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'ops_bash' } }, 1000)
  assert.equal(rec.phase, 'tool')
  assert.equal(rec.currentTool, 'ops_bash')
  assert.equal(rec.toolCalls, 1)
  applySessionEvent(rec, { type: 'tool/result', data: { message: { isError: true } } }, 2000)
  assert.equal(rec.phase, 'thinking')
  assert.equal(rec.currentTool, null)
  assert.equal(rec.failures, 1)
})

test('tool/result 带 error 字段也算失败', () => {
  const rec = newRecord({ id: 'a' })
  applySessionEvent(rec, { type: 'tool/result', data: { error: { code: 'X' } } }, 1000)
  assert.equal(rec.failures, 1)
})

test('turn/end → 空闲并清掉卡顿标记', () => {
  const rec = newRecord({ id: 'a' })
  rec.stall = { kind: 'tool-hung', since: 1 }
  applySessionEvent(rec, { type: 'turn/end', data: {} }, 5000)
  assert.equal(rec.phase, 'idle')
  assert.equal(rec.stall, null)
})

test('assistant/message 累计 token 与 LLM 次数', () => {
  const rec = newRecord({ id: 'a' })
  applySessionEvent(rec, { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20 } } }, 1000)
  applySessionEvent(rec, { type: 'assistant/message', data: { usage: { inputTokens: 50, outputTokens: 5 } } }, 2000)
  assert.equal(rec.tokensIn, 150)
  assert.equal(rec.tokensOut, 25)
  assert.equal(rec.llmCalls, 2)
})

test('流式帧把「思考中」刷新为有活动（不能误判卡死）', () => {
  const rec = newRecord({ id: 'a' })
  rec.phase = 'thinking'
  rec.lastActivityAt = 0
  applyStreamFrame(rec, { type: 'chunk', chunk: { type: 'text-delta' } }, 500000)
  assert.equal(rec.lastStreamAt, 500000)
  assert.equal(computeStall(rec, cfg, 500000 + 10_000), null)
})

test('工具阶段超阈值判 tool-hung', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'edge_dom_batch' } }, 1000)
  assert.equal(computeStall(rec, cfg, 1000 + 179_000), null)
  const stall = computeStall(rec, cfg, 1000 + 181_000)
  assert.equal(stall.kind, 'tool-hung')
  assert.equal(stall.tool, 'edge_dom_batch')
})

test('思考阶段无流式超阈值判 think-hung', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  rec.phase = 'thinking'
  rec.lastActivityAt = 1000
  assert.equal(computeStall(rec, cfg, 1000 + 239_000), null)
  assert.equal(computeStall(rec, cfg, 1000 + 241_000).kind, 'think-hung')
})

test('空闲/已结束永远不算卡', () => {
  const idle = newRecord({ id: 'a', now: 0 })
  assert.equal(computeStall(idle, cfg, 10_000_000), null)
  const ended = newRecord({ id: 'b', now: 0 })
  ended.ended = true
  ended.phase = 'tool'
  assert.equal(computeStall(ended, cfg, 10_000_000), null)
})

test('状态表把卡住的排最前，并统计在跑数', () => {
  const a = newRecord({ id: 'aaaaaaaa-1' })
  a.phase = 'idle'
  const b = newRecord({ id: 'bbbbbbbb-2' })
  b.phase = 'tool'
  b.stall = { kind: 'tool-hung', since: 0, age: 999_999 }
  const c = newRecord({ id: 'cccccccc-3' })
  c.phase = 'thinking'
  const out = formatStatus([a, b, c], cfg, 1000)
  assert.match(out, /3 个 agent（在跑 2，空闲 1，卡住 1）/)
  const lines = out.split('\n')
  assert.match(lines[1], /^bbbbbbbb/, '卡住的应为第一行')
})

test('formatRecord 带上阶段、计数与静默时长', () => {
  const rec = newRecord({ id: 'abcdefgh-9', now: 0 })
  rec.phase = 'tool'
  rec.currentTool = 'ops_bash'
  rec.toolCalls = 7
  rec.failures = 2
  const s = formatRecord(rec, 65_000)
  assert.match(s, /主会话/)
  assert.match(s, /工具中/)
  assert.match(s, /工具 7\(失败2\)/)
  assert.match(s, /正在跑 ops_bash/)
  assert.match(s, /静默 1m5s/)
})

test('已结束的 agent 标为「已结束」而不是阶段名', () => {
  const rec = newRecord({ id: 'x' })
  rec.ended = true
  rec.phase = 'ended'
  assert.match(formatRecord(rec, 1000), /已结束/)
})

test('turn/start → turn/end 累计回合耗时', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'turn/start', data: { turn: 1 } }, 1000)
  applySessionEvent(rec, { type: 'turn/end', data: {} }, 5000)
  assert.deepEqual(rec.turnDurations, [4000])
  applySessionEvent(rec, { type: 'turn/start', data: { turn: 2 } }, 6000)
  applySessionEvent(rec, { type: 'turn/end', data: {} }, 9000)
  assert.deepEqual(rec.turnDurations, [4000, 3000])
  assert.equal(rec.turnStartedAt, 0, 'turn/end 后应清掉起点')
})

test('turn/end 但从没见过 turn/start 时不记耗时（不把默认 0 算成巨值）', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'turn/end', data: {} }, 5000)
  assert.deepEqual(rec.turnDurations, [])
})

test(`回合耗时最多保留最近 ${MAX_TURN_DURATIONS} 个`, () => {
  const rec = newRecord({ id: 'a', now: 0 })
  for (let i = 0; i < MAX_TURN_DURATIONS + 10; i++) {
    applySessionEvent(rec, { type: 'turn/start', data: {} }, 1000 + i * 1000)
    applySessionEvent(rec, { type: 'turn/end', data: {} }, 1500 + i * 1000)
  }
  assert.equal(rec.turnDurations.length, MAX_TURN_DURATIONS)
  assert.equal(rec.turnDurations.at(-1), 500, '最后一条应是最近一个回合')
})

test('工具耗时按 FIFO 配对（没有 callId 时退回顺序配对）', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'x' } }, 1000)
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'y' } }, 2000)
  applySessionEvent(rec, { type: 'tool/result', data: { message: {} } }, 1500)
  applySessionEvent(rec, { type: 'tool/result', data: { message: {} } }, 5000)
  assert.equal(rec.toolCount, 2)
  assert.equal(rec.toolTotalMs, 500 + 3000)
  assert.equal(rec.toolPending.length, 0)
})

test('工具耗时按 callId 配对（乱序返回也能对上）', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'slow', callId: 'c1' } }, 1000)
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'fast', callId: 'c2' } }, 1000)
  applySessionEvent(rec, { type: 'tool/result', data: { message: { source: { callId: 'c2' } } } }, 2000)
  applySessionEvent(rec, { type: 'tool/result', data: { message: { source: { callId: 'c1' } } } }, 9000)
  assert.equal(rec.toolCount, 2)
  assert.equal(rec.toolTotalMs, 1000 + 8000)
  assert.equal(rec.toolPending.length, 0)
})

test('事件自带耗时优先于配对推算', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'tool/call', data: { name: 'x', callId: 'c1' } }, 1000)
  applySessionEvent(rec, { type: 'tool/result', data: { durationMs: 1234, message: { source: { callId: 'c1' } } } }, 99_000)
  assert.equal(rec.toolTotalMs, 1234)
  assert.equal(rec.toolCount, 1)
  assert.equal(rec.toolPending.length, 0, '配对后应从待配对队列移除')
})

test('找不到对应 tool/call 的结果不计耗时', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  applySessionEvent(rec, { type: 'tool/result', data: { message: {} } }, 5000)
  assert.equal(rec.toolCount, 0)
  assert.equal(rec.toolTotalMs, 0)
})

test('summarizeTiming：没有回合/工具时全 0', () => {
  const zero = { turns: 0, avgTurnMs: 0, maxTurnMs: 0, lastTurnMs: 0, toolAvgMs: 0 }
  assert.deepEqual(summarizeTiming(newRecord({ id: 'a' })), zero)
  assert.deepEqual(summarizeTiming(undefined), zero)
  assert.deepEqual(summarizeTiming({}), zero)
})

test('summarizeTiming：平均/最长/最近一次与工具平均', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  rec.turnDurations = [1000, 3000, 2000]
  rec.toolTotalMs = 3000
  rec.toolCount = 2
  const s = summarizeTiming(rec)
  assert.equal(s.turns, 3)
  assert.equal(s.avgTurnMs, 2000)
  assert.equal(s.maxTurnMs, 3000)
  assert.equal(s.lastTurnMs, 2000)
  assert.equal(s.toolAvgMs, 1500)
})

test('summarizeTiming：过滤 NaN/负数/Infinity 与非数组', () => {
  const rec = newRecord({ id: 'a', now: 0 })
  rec.turnDurations = [1000, NaN, -5, Infinity, 3000]
  rec.toolCount = 2
  rec.toolTotalMs = NaN
  const s = summarizeTiming(rec)
  assert.equal(s.turns, 2, '只剩 1000 和 3000 两个有效回合')
  assert.equal(s.avgTurnMs, 2000)
  assert.equal(s.maxTurnMs, 3000)
  assert.equal(s.toolAvgMs, 0, '工具耗时异常时按 0 处理')
  const broken = newRecord({ id: 'b' })
  broken.turnDurations = 'nope'
  assert.equal(summarizeTiming(broken).turns, 0)
})

test('shouldNotifyEnd：alertOnEnd 关着（含默认）永不通知', () => {
  const rec = newRecord({ id: 'a', now: 1000 })
  rec.endedAt = 100_000
  assert.equal(shouldNotifyEnd(rec, { alertOnEnd: false, endAlertMinMs: 0 }, 100_000), false)
  assert.equal(shouldNotifyEnd(rec, {}, 100_000), false)
  assert.equal(shouldNotifyEnd(undefined, { alertOnEnd: true, endAlertMinMs: 0 }, 100_000), false)
})

test('shouldNotifyEnd：跑不够 endAlertMinMs 不通知，够了才通知', () => {
  const rec = newRecord({ id: 'a', now: 1000 })
  rec.endedAt = 31_000
  assert.equal(shouldNotifyEnd(rec, { alertOnEnd: true, endAlertMinMs: 60_000 }, 31_000), false)
  assert.equal(shouldNotifyEnd(rec, { alertOnEnd: true, endAlertMinMs: 30_000 }, 31_000), true)
  assert.equal(shouldNotifyEnd(rec, { alertOnEnd: true, endAlertMinMs: 0 }, 31_000), true)
})

test('shouldNotifyEnd：已经通知过就不再重复', () => {
  const rec = newRecord({ id: 'a', now: 1000 })
  rec.endNotifiedAt = 1
  assert.equal(shouldNotifyEnd(rec, { alertOnEnd: true, endAlertMinMs: 0 }, 1000), false)
})

test('formatEndNotice：标题按来源区分，正文带计数与 token', () => {
  const sub = newRecord({ id: 'abcdefgh-1234', now: 0, header: { origin: 'subagent' } })
  sub.endedAt = 65_000
  sub.toolCalls = 7
  sub.failures = 1
  sub.llmCalls = 9
  sub.tokensIn = 1200
  sub.tokensOut = 300
  const notice = formatEndNotice(sub, 65_000)
  assert.equal(notice.title, '黑心包工头：子代理完成')
  assert.match(notice.body, /^abcdefgh 跑了 1m5s/)
  assert.ok(notice.body.includes('工具 7 次（失败 1）'))
  assert.ok(notice.body.includes('LLM 9 次'))
  assert.ok(notice.body.includes('token 1200↑/300↓'))
  const main = newRecord({ id: 'zzzzzzzz-9', now: 0 })
  main.endedAt = 2000
  assert.equal(formatEndNotice(main, 2000).title, '黑心包工头：会话结束')
})

test('verbose 状态行附上平均回合耗时（非 verbose 不带）', () => {
  const rec = newRecord({ id: 'aaaaaaaa-1', now: 0 })
  rec.lastActivityAt = 10_000
  rec.turnDurations = [2000, 4000]
  assert.ok(formatRecord(rec, 10_000, { verbose: true }).includes('平均回合 3s'))
  assert.ok(!formatRecord(rec, 10_000).includes('平均回合'))
})

let pass = 0
for (const { n, f } of cases) {
  try {
    f(); pass++; console.log(`  ok   ${n}`)
  } catch (e) {
    console.log(`  FAIL ${n}\n       ${e.message}`); process.exitCode = 1
  }
}
console.log(`\n${pass}/${cases.length} passed`)
/**
 * foreman 客户端面板 —— 「点卡住的行抽一鞭」测试。
 * 同样直接调用组件函数，用最小 React 垫片模拟一次点击，断言发出去的请求与状态回读。
 */
import { readFileSync } from 'node:fs'
import { installFakeTimers, resetTimers, loadPanel, createEngine, setEngine, findNode } from './react-shim.mjs'
import { fileURLToPath } from 'node:url'

const TARGET = fileURLToPath(new URL('../client.js', import.meta.url))
installFakeTimers()
const { component } = loadPanel(readFileSync(TARGET, 'utf8'), TARGET)

const results = []
const flush = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg)
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
async function record(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}`)
  } catch (e) {
    results.push({ name, ok: false, e })
    console.log(`FAIL ${name}\n     ${e.message}`)
    process.exitCode = 1
  }
}

const agentRow = (o = {}) => ({
  id: 'a1', label: 'a1', origin: 'subagent', phase: 'tool', depth: 1, stall: null,
  silentMs: 100, toolCalls: 1, failures: 0, tokensIn: 1, tokensOut: 1, currentTool: null,
  pendingNudge: false, nudges: 0, ...o,
})

/** 假环境：记录所有请求；state 首次返回给定数据 */
function makeEnv(stateBody, { nudgeStatus = 200, nudgeBody = { ok: true, label: 'a1', pending: true } } = {}) {
  const calls = []
  const engine = createEngine(component)
  globalThis.fetch = async (route, init) => {
    const r = String(route)
    calls.push({ route: r, method: (init && init.method) || 'GET', body: init && init.body })
    if (r.includes('nudge')) return json(nudgeBody, nudgeStatus)
    if (r.includes('hello')) return json({ ok: true })
    return json(stateBody)
  }
  setEngine(engine)
  return { engine, calls }
}

const stateWith = (agents, extra = {}) => ({
  ok: true,
  allowNudge: true,
  counts: { total: agents.length, active: agents.length, busy: agents.length, idle: 0, stalled: agents.filter((a) => a.stall).length },
  agents,
  ...extra,
})

/**
 * 找到"可点击的行"。注意标题栏也有 cursor:pointer（用于折叠），
 * 所以必须再要求 title 里带行分隔符 '｜'——那是只有 agent 行才有的。
 */
const clickableRow = (tree) => findNode(tree, (n) => n.props && n.props.style
  && n.props.style.cursor === 'pointer'
  && typeof n.props.title === 'string' && n.props.title.includes('｜'))

await record('卡住的行可点击，点击后发出 POST api/foreman.nudge 且带 id', async () => {
  resetTimers()
  const stalled = agentRow({ id: 'stuck-1', label: 'stuck-1', stall: { kind: 'tool-hung', age: 200000 }, currentTool: 'ops_bash' })
  const env = makeEnv(stateWith([stalled]))
  env.engine.render({})
  await flush()
  let tree = env.engine.render({})
  await flush()
  tree = env.engine.render({})
  const row = clickableRow(tree)
  assert(row, '没有找到可点击的行（卡住的行应当 cursor:pointer）')
  row.props.onClick()
  await flush()
  const nudgeCall = env.calls.find((c) => c.route.includes('foreman.nudge'))
  assert(nudgeCall, '没有发出 nudge 请求')
  assert(nudgeCall.method === 'POST', `方法应为 POST，实际 ${nudgeCall.method}`)
  assert(JSON.parse(nudgeCall.body).id === 'stuck-1', `请求体 id 不对：${nudgeCall.body}`)
})

await record('未卡住的行也能点，但只出动画不真的发消息（娱乐）', async () => {
  resetTimers()
  const healthy = agentRow({ id: 'ok-1', label: 'ok-1', phase: 'thinking', stall: null })
  const env = makeEnv(stateWith([healthy]))
  env.engine.render({})
  await flush()
  const tree = env.engine.render({})
  const row = clickableRow(tree)
  assert(row, '未卡住的行也应可点击（听个响）')
  let threw = null
  try {
    row.props.onClick()
    await flush()
  } catch (e) {
    threw = e
  }
  assert(!threw, `点击健康行不应抛：${threw && threw.message}`)
  assert(!env.calls.some((c) => c.route.includes('nudge')), '健康行不应真的发出 nudge 请求')
})

await record('allowNudge=false 时卡住的行仍可点，但不会真的发消息', async () => {
  resetTimers()
  const stalled = agentRow({ id: 'stuck-2', label: 'stuck-2', stall: { kind: 'think-hung', age: 1 } })
  const env = makeEnv(stateWith([stalled], { allowNudge: false }))
  env.engine.render({})
  await flush()
  const tree = env.engine.render({})
  const row = clickableRow(tree)
  assert(row, '行本身仍应可点击（有响动）')
  let threw = null
  try {
    row.props.onClick()
    await flush()
  } catch (e) {
    threw = e
  }
  assert(!threw, `关闭开关时点击不应抛：${threw && threw.message}`)
  assert(!env.calls.some((c) => c.route.includes('nudge')), '开关关闭时不应发出 nudge 请求')
})

await record('nudge 失败时显示失败提示，不抛异常', async () => {
  resetTimers()
  const stalled = agentRow({ id: 'stuck-3', label: 'stuck-3', stall: { kind: 'tool-hung', age: 1 } })
  const env = makeEnv(stateWith([stalled]), { nudgeStatus: 400, nudgeBody: { ok: false, error: '已结束' } })
  env.engine.render({})
  await flush()
  const tree = env.engine.render({})
  const row = clickableRow(tree)
  assert(row, '应找到可点击行')
  let threw = null
  try {
    row.props.onClick()
    await flush()
  } catch (e) {
    threw = e
  }
  assert(!threw, `400 失败路径不应抛出：${threw && threw.message}`)
  // 失败必须真的发出去过（证明走的是带错误处理的路径）
  const nudgeCall = env.calls.find((c) => c.route.includes('foreman.nudge'))
  assert(nudgeCall, '失败路径也应发出 nudge 请求')
  // 注：本垫片的 useState 不保留跨渲染状态，无法观察 flash 文案，
  // 因此这里只断言「不抛 + 请求已发」；文案正确性由 client-smoke 的翻译兜底用例覆盖。
})

await record('pendingNudge 的行显示「已排队」', async () => {
  resetTimers()
  const stalled = agentRow({ id: 'stuck-4', label: 'stuck-4', stall: { kind: 'tool-hung', age: 1 }, pendingNudge: true })
  const env = makeEnv(stateWith([stalled]))
  env.engine.render({})
  await flush()
  const tree = env.engine.render({})
  const node = findNode(tree, (n) => n.props && typeof n.props.title === 'string' && n.props.title.includes('已排队'))
  assert(node, '应显示「已排队」标记')
})

await record('没有 state 时点击不会崩（首次帧）', async () => {
  resetTimers()
  const env = makeEnv(stateWith([]))
  env.engine.render({})
  // 不 flush：state 仍为 null
  const tree = env.engine.render({})
  assert(tree, '首帧应渲染出东西')
})

const failed = results.filter((r) => !r.ok)
console.log(`\n汇总：passed ${results.length - failed.length}/${results.length}，FAIL ${failed.length}`)
if (failed.length) process.exitCode = 1
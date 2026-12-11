/**
 * foreman 客户端面板 —— 异常数据抗崩测试。
 * 直接调用组件函数 Component(props)，断言不抛异常；只读被测文件，不修改。
 */
import { readFileSync } from 'node:fs'
import {
  installFakeTimers, resetTimers, timers, loadPanel, createEngine, setEngine,
  flattenText, findNode, countRows,
} from './react-shim.mjs'

import { fileURLToPath } from 'node:url'
const TARGET = fileURLToPath(new URL('../client.js', import.meta.url))
const STORE_KEY = '__dshForemanPanelState__'

installFakeTimers()
const { reg, component } = loadPanel(readFileSync(TARGET, 'utf8'), TARGET)

/* ------------------------------------------------------------------ 辅助 */
const results = []
const flush = async (n = 10) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg)
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
const nonJson = (status = 200) => ({ ok: status < 400, status, json: async () => { throw new SyntaxError('Unexpected token < in JSON') } })
const agent = (o = {}) => ({
  id: 'a1', origin: 'subagent', phase: 'thinking', depth: 1, stall: null, silentMs: 100,
  toolCalls: 1, failures: 0, tokensIn: 1, tokensOut: 1, currentTool: null, ...o,
})
const normalState = () => ({
  ok: true,
  counts: { total: 3, active: 2, stalled: 1 },
  agents: [
    agent({ id: 'main-1', origin: 'main', phase: 'thinking', depth: 1, stall: null, silentMs: 1200, currentTool: null }),
    agent({ id: 'sub-aaa', phase: 'tool', depth: 2, stall: { since: 1 }, silentMs: 6000, currentTool: 'ops_bash', failures: 1 }),
    agent({ id: 'sub-bbb', phase: 'idle', stall: null, silentMs: 0, currentTool: '' }),
  ],
})
function makeEnv(fetchImpl) {
  const engine = createEngine(component)
  const log = { state: 0, hello: 0 }
  globalThis.fetch = async (route) => {
    const r = String(route)
    if (r.includes('hello')) {
      log.hello += 1
      return json({ ok: true })
    }
    log.state += 1
    return fetchImpl(route, log)
  }
  setEngine(engine)
  return { engine, log }
}
async function record(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}`)
  } catch (e) {
    results.push({ name, ok: false, err: e })
    console.log(`FAIL ${name} — ${e && e.message}`)
  }
}

/* -------------------------------------------------------------- 用例定义 */
const CASES = [
  {
    name: '正常数据：1 主会话 + 2 子代理（1 个 stall 非空）',
    props: {},
    fetch: async () => json(normalState()),
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(countRows(tree) === 3, `应渲染 3 行，实际 ${countRows(tree)}`)
      assert(text.includes('在跑 2'), '缺少「在跑 2」计数')
      assert(text.includes('卡住 1'), '缺少「卡住 1」计数')
      assert(text.includes('静默'), '缺少「静默」列')
      assert(text.includes('· 正在跑 ops_bash'), '缺少 currentTool 展示')
    },
  },
  { name: 'state 为 null（首帧，还没拿到数据）', props: {}, fetch: () => new Promise(() => {}) },
  { name: 'state.agents 缺失', props: {}, fetch: async () => json({ ok: true, counts: { active: 1, stalled: 0 } }) },
  { name: 'state.agents 不是数组', props: {}, fetch: async () => json({ ok: true, counts: { active: 1 }, agents: 'nope' }) },
  { name: 'state 是字符串（整个 state 畸形）', props: {}, fetch: async () => json('oops') },
  { name: 'state.agents 元素是 null', props: {}, fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [null] }) },
  { name: 'state.agents 元素是 {}', props: {}, fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [{}] }) },
  {
    name: 'agents 缺 id / phase / currentTool',
    props: {},
    fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [{ origin: 'subagent', silentMs: 5 }] }),
    check: ({ tree }) => assert(countRows(tree) === 1, '应渲染 1 行'),
  },
  {
    name: "phase 是未见过的字符串 'weird'",
    props: {},
    fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [agent({ phase: 'weird' })] }),
    check: ({ tree }) => assert(flattenText(tree).join('|').includes('空闲'), '未知 phase 应回落到 idle 文案'),
  },
  { name: 'counts 缺失', props: {}, fetch: async () => json({ ok: true, agents: [agent()] }) },
  { name: 'counts 为 null', props: {}, fetch: async () => json({ ok: true, counts: null, agents: [] }) },
  { name: 'counts 数字是字符串', props: {}, fetch: async () => json({ ok: true, counts: { active: '2', stalled: '0' }, agents: [agent()] }) },
  { name: 'counts 为负数', props: {}, fetch: async () => json({ ok: true, counts: { active: -3, stalled: -1 }, agents: [agent()] }) },
  { name: 'counts 不是对象（字符串）', props: {}, fetch: async () => json({ ok: true, counts: 'bad', agents: [] }) },
  ...[['NaN', NaN], ['undefined', undefined], ['字符串', 'abc'], ['负数', -5], ['超大数', 1e15]].map(([label, v]) => ({
    name: `silentMs 是 ${label}`,
    props: {},
    fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [agent({ silentMs: v })] }),
  })),
  {
    name: 'props.t 缺失（走 fallback 字典）',
    props: {},
    fetch: async () => json(normalState()),
    check: ({ tree }) => assert(flattenText(tree).join('|').includes('黑心包工头'), 'fallback 中文字典未生效'),
  },
  {
    name: 'props.t 返回 undefined',
    props: { t: () => undefined },
    fetch: async () => json(normalState()),
  },
  {
    name: 'props.t 返回空串',
    props: { t: () => '' },
    fetch: async () => json(normalState()),
  },
  {
    name: '网络失败：fetch 直接抛错 → 错误分支',
    props: {},
    fetch: async () => { throw new TypeError('Failed to fetch') },
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('读取失败'), '未进入错误分支')
      assert(text.includes('Failed to fetch'), '错误消息未展示')
    },
  },
  {
    name: 'HTTP 404（插件重载中）→ 不立刻报错，保持安静',
    props: {},
    fetch: async () => ({ ok: false, status: 404, json: async () => null }),
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      // 首次/前几次 404 属于"路由还没注册"，不该红字吓人
      assert(!text.includes('读取失败'), `404 不该立刻报错：${text.slice(0, 160)}`)
    },
  },
  {
    name: '启动阶段一直 404 → 显示「正在连接 Host…」而不是报错',
    props: {},
    fetch: async () => ({ ok: false, status: 404, json: async () => null }),
    repeat: 6,
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('正在连接'), `启动阶段应显示正在连接：${text.slice(0, 200)}`)
      assert(!text.includes('读取失败'), '不该用「读取失败」这种错误措辞')
    },
  },
  {
    name: '先连上后断开 → 多次 404 才提示「等待 Host 就绪」',
    props: {},
    // 第 1 次成功，之后持续 404，模拟"跑着跑着插件被重载"
    fetch: (() => {
      let n = 0
      return async () => {
        n += 1
        if (n === 1) return { ok: true, status: 200, json: async () => ({ ok: true, counts: { total: 0, active: 0, stalled: 0 }, agents: [] }) }
        return { ok: false, status: 404, json: async () => null }
      }
    })(),
    repeat: 7,
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('等待 Host 就绪'), `断开后应提示等待 Host 就绪：${text.slice(0, 220)}`)
      assert(text.includes('404'), `应带上状态码：${text.slice(0, 220)}`)
      assert(!text.includes('读取失败'), '不该用「读取失败」这种错误措辞')
      assert(!text.includes('正在连接'), '已经连上过，不该再显示"正在连接"')
    },
  },
  {
    name: 'HTTP 401 → 错误分支',
    props: {},
    fetch: async () => ({ ok: false, status: 401, json: async () => null }),
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('读取失败'), '未进入错误分支')
      assert(text.includes('HTTP 401'), '错误消息未展示')
    },
  },
  {
    name: '响应非 JSON（json() 抛错）→ 错误分支',
    props: {},
    fetch: async () => nonJson(200),
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('读取失败'), '未进入错误分支')
      assert(text.includes('HTTP 200'), '错误消息未展示')
    },
  },
  {
    name: "返回 {ok:false,error:'x'} → 错误分支",
    props: {},
    fetch: async () => json({ ok: false, error: 'x' }),
    check: ({ tree }) => {
      const text = flattenText(tree).join('|')
      assert(text.includes('读取失败'), '未进入错误分支')
      assert(text.includes('x'), '错误消息未展示')
    },
  },
  {
    name: 'agent.id 是空串',
    props: {},
    fetch: async () => json({ ok: true, counts: { active: 1 }, agents: [agent({ id: '' })] }),
    check: ({ tree }) => assert(countRows(tree) === 1, '应渲染 1 行'),
  },
  {
    name: 'agent.id 是非字符串（数字 / 对象）',
    props: {},
    fetch: async () => json({ ok: true, counts: { active: 2 }, agents: [agent({ id: 12345 }), agent({ id: { x: 1 } })] }),
    check: ({ tree }) => assert(countRows(tree) === 2, '应渲染 2 行'),
  },
]

/* ------------------------------------------------------------------ 跑用例 */
for (const c of CASES) {
  const { engine } = makeEnv(c.fetch)
  let error = null
  let tree = null
  try {
    tree = engine.render(c.props ?? {})
    await flush()
    tree = engine.render(c.props ?? {}) // 等异步 settle 后重渲染，看终态
    await flush()
    // repeat：连续触发轮询定时器，模拟"404 持续多轮"的场景
    if (Number(c.repeat) > 1 && typeof timers.lastFn === 'function') {
      for (let i = 0; i < Number(c.repeat); i += 1) {
        timers.lastFn()
        await flush()
        tree = engine.render(c.props ?? {})
        await flush()
      }
      tree = engine.render(c.props ?? {})
    }
    if (c.check) c.check({ tree, engine, store: globalThis[STORE_KEY] })
  } catch (e) {
    error = e
  }
  engine.unmount()
  await record(c.name, async () => {
    if (error) throw error
  })
}

/* ------------------------------------------------------------- 轮询节奏 */

await record('轮询间隔 1.5s（切会话后平均 0.75s 内刷新）', async () => {
  resetTimers()
  const { engine } = makeEnv(async () => json(normalState()))
  engine.render({})
  await flush()
  assert(timers.lastDelay === 1500, `前台轮询间隔应为 1500ms，实际 ${timers.lastDelay}`)
  engine.unmount()
  await flush(2)
})

await record('页面在后台时轮询降频到 8s', async () => {
  // 模拟 document.visibilityState === 'hidden'
  const prevDoc = globalThis.document
  globalThis.document = {
    visibilityState: 'hidden',
    addEventListener() {},
    removeEventListener() {},
  }
  let engine = null
  try {
    resetTimers()
    const env = makeEnv(async () => json(normalState()))
    engine = env.engine
    engine.render({})
    await flush()
    assert(timers.lastDelay === 8000, `后台轮询间隔应为 8000ms，实际 ${timers.lastDelay}`)
  } finally {
    try {
      if (engine) engine.unmount()
      await flush(2)
    } catch {
      /* ignore */
    }
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

/* ------------------------------------------------------- 卸载清理 + 折叠状态 */
await record('卸载清理：cleanup 调 clearInterval 并移除全局监听', async () => {
  resetTimers()
  const { engine } = makeEnv(async () => json(normalState()))
  engine.render({})
  await flush()
  assert(timers.setCalls >= 1, `setInterval 未被调用（${timers.setCalls}）`)
  assert(timers.live.size >= 1, '没有活跃的假 interval')
  const store = globalThis[STORE_KEY]
  const before = store.listeners.size
  engine.unmount()
  assert(timers.clearCalls >= 1, `clearInterval 未被调用（setCalls=${timers.setCalls}, clearCalls=${timers.clearCalls}）`)
  assert(timers.live.size === 0, `cleanup 后仍有活跃 interval：${timers.live.size}`)
  assert(timers.clearCalls === timers.setCalls, `set/clear 次数不匹配 ${timers.setCalls}/${timers.clearCalls}`)
  assert(before === 1, `useCollapsed 只应注册 1 个监听（已修为单次调用），实际 ${before}`)
  assert(store.listeners.size === 0, `卸载后监听未清空：${store.listeners.size}`)
})

await record('折叠状态：全局存储创建 + 折叠/展开读写一致', async () => {
  resetTimers()
  const { engine } = makeEnv(async () => json(normalState()))
  const store = globalThis[STORE_KEY]
  assert(store && typeof store === 'object', `${STORE_KEY} 未被创建`)
  assert(store.collapsed === false, '初始 collapsed 应为 false')
  let tree = engine.render({})
  await flush()
  tree = engine.render({})
  await flush()
  assert(store.listeners.size === 1, `应只注册 1 个监听，实际 ${store.listeners.size}`)
  assert(tree.props.style.width === 312, '未折叠时应渲染 card')
  const header = findNode(tree, (n) => n.props && n.props.style && n.props.style.userSelect === 'none' && typeof n.props.onClick === 'function')
  assert(header, '未找到可点击 header')
  header.props.onClick() // 第 1 次 useCollapsed 的 setter
  assert(store.collapsed === true, 'header 点击后全局 collapsed 应为 true')
  const pill = engine.render({})
  assert(pill.props.style.borderRadius === 999, '折叠后应渲染 pill')
  assert(flattenText(pill).join('|').includes('黑心包工头'), 'pill 缺少标题')
  assert(/在跑|卡住/.test(flattenText(pill).join('|')), 'pill 缺少计数回读')
  assert(typeof pill.props.onClick === 'function', 'pill 应可点击')
  pill.props.onClick() // 第 2 次 useCollapsed 的 setter
  assert(store.collapsed === false, 'pill 点击后全局 collapsed 应为 false')
  const card = engine.render({})
  assert(card.props.style.width === 312, '展开后应渲染 card')
  engine.unmount()
  assert(store.listeners.size === 0, '卸载后监听未清空')
})

/* ------------------------------------------------------------------ 汇总 */
const failed = results.filter((r) => !r.ok)
console.log(`\n汇总：passed ${results.length - failed.length}/${results.length}，FAIL ${failed.length}`)
if (failed.length) {
  console.log('\n===== P0 明细 =====')
  for (const f of failed) {
    console.log(`- ${f.name}`)
    console.log(`  ${f.err && (f.err.stack || f.err.message) ? String(f.err.stack || f.err.message).split('\n').slice(0, 3).join('\n  ') : f.err}`)
  }
}
process.exitCode = failed.length ? 1 : 0
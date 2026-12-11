/** 集成：用假 ctx 跑通接线（事件 → 账本 → 工具输出 → 报警路径） */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

let pass = 0
const fails = []
async function test(name, fn) {
  try {
    await fn()
    pass++
    console.log(`  ok   ${name}`)
  } catch (e) {
    fails.push({ name, e })
    console.log(`  FAIL ${name}\n       ${e.message}`)
    process.exitCode = 1
  }
}

function mkCtx({ withConnection = false } = {}) {
  const handlers = new Map()
  const tools = new Map()
  const warnings = []
  const routes = new Map()
  const carrier = {
    register({ path, methods, fetch }) {
      routes.set(path, { methods, fetch })
      return () => routes.delete(path)
    },
  }
  const ctx = {
    logger: { warn: (m) => warnings.push(String(m)), info() {} },
    get: (k) => (withConnection && k === 'connection' ? { fetch: carrier } : undefined),
    tools: {
      get: (n) => tools.get(n),
      register(def) {
        if (tools.has(def.name)) throw new Error(`duplicate ${def.name}`)
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    effect(fn) {
      fn()
      return () => {}
    },
  }
  return { ctx, handlers, tools, warnings, routes }
}

const agentOf = (id, header = {}) => ({ id, session: { id, header } })
const emit = (handlers, name, ...args) => handlers.get(name)?.(...args)
const foreman = (tools) => tools.get('foreman')

await test('foreman 注册成功，schema 合法', async () => {
  const { ctx, tools } = mkCtx()
  apply(ctx, {})
  const def = foreman(tools)
  assert.ok(def)
  assert.equal(typeof def.execute, 'function')
  assert.equal(def.parameters.additionalProperties, false)
  assert.deepEqual(def.parameters.properties.action.enum, ['status', 'detail', 'check', 'reset', 'ui', 'ui-reload', 'nudge', 'shake'])
})

await test('agent/created + tool/call 后能显示「工具中 / 正在跑」', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-aaaa-1111', { origin: 'subagent', delegationDepth: 2 }) })
  emit(handlers, 'session/event', { id: 'sess-aaaa-1111' }, { type: 'tool/call', data: { name: 'ops_bash' } })
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /1 个 agent/)
  assert.match(out.text, /工具中/)
  assert.match(out.text, /正在跑 ops_bash/)
  assert.match(out.text, /子代理\(d2\)/)
})

await test('失败与 token 被累计', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-bbbb-2222') })
  emit(handlers, 'session/event', { id: 'sess-bbbb-2222' }, { type: 'tool/call', data: { name: 'edit' } })
  emit(handlers, 'session/event', { id: 'sess-bbbb-2222' }, { type: 'tool/result', data: { message: { isError: true } } })
  emit(handlers, 'session/event', { id: 'sess-bbbb-2222' }, { type: 'assistant/message', data: { usage: { inputTokens: 300, outputTokens: 40 } } })
  const detail = await foreman(tools).execute({ action: 'detail', id: 'sess-bbbb' })
  assert.match(detail.text, /工具调用：1（失败 1）/)
  assert.match(detail.text, /token 300 输入 \/ 40 输出/)
})

await test('turn/end 后回到空闲，不再出现在「在跑」计数里', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-cccc-3333') })
  emit(handlers, 'session/event', { id: 'sess-cccc-3333' }, { type: 'step/start', data: { turn: 1, step: 2 } })
  emit(handlers, 'session/event', { id: 'sess-cccc-3333' }, { type: 'turn/end', data: {} })
  const out = await foreman(tools).execute({ action: 'detail', id: 'sess-cccc' })
  assert.match(out.text, /阶段：空闲/)
  assert.match(out.text, /回合\/步骤：1\/2/)
})

await test('check 能发现卡住的 agent 并走报警路径（channel=none 时不弹通知）', async () => {
  const { ctx, tools, handlers, warnings } = mkCtx()
  apply(ctx, { thinkStallMs: 200, alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-dddd-4444') })
  emit(handlers, 'session/event', { id: 'sess-dddd-4444' }, { type: 'step/start', data: { turn: 1, step: 1 } })
  await new Promise((r) => setTimeout(r, 400))
  const out = await foreman(tools).execute({ action: 'check' })
  assert.match(out.text, /发现 1 个卡住的 agent/)
  assert.match(out.text, /思考卡住|think-hung/)
  assert.ok(warnings.some((w) => /foreman/.test(w)), '日志通道应留下告警')
})

await test('旋钮：toolStallMs 生效（工具卡住可被识别）', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, { toolStallMs: 200, alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-eeee-5555') })
  emit(handlers, 'session/event', { id: 'sess-eeee-5555' }, { type: 'tool/call', data: { name: 'edge_dom_batch' } })
  await new Promise((r) => setTimeout(r, 400))
  const out = await foreman(tools).execute({ action: 'check' })
  assert.match(out.text, /工具卡住|tool-hung/)
  assert.match(out.text, /edge_dom_batch/)
})

await test('detail 支持前 8 位前缀；找不到时明确说明', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('abcdefgh-0000') })
  assert.match((await foreman(tools).execute({ action: 'detail', id: 'abcdefgh' })).text, /agent abcdefgh-0000/)
  assert.match((await foreman(tools).execute({ action: 'detail', id: 'zzz' })).text, /没有找到/)
  assert.match((await foreman(tools).execute({ action: 'detail' })).text, /需要 id/)
})

await test('reset 清空账本', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-ffff-6666') })
  assert.match((await foreman(tools).execute({ action: 'status' })).text, /1 个 agent/)
  assert.match((await foreman(tools).execute({ action: 'reset' })).text, /已清空/)
  assert.match((await foreman(tools).execute({ action: 'status' })).text, /0 个 agent/)
})

await test('agent/disposed 标记已结束', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-gggg-7777') })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-gggg-7777') })
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /已结束/)
})

await test('enabled:false 时不启动体检、工具直接说明已关闭', async () => {
  const { ctx, tools } = mkCtx()
  apply(ctx, { enabled: false })
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /已被配置关闭/)
})

await test('agent/disposed 触发「子代理完成」通知（复用 log 通道，兼容字符串配置）', async () => {
  const { ctx, handlers, warnings } = mkCtx()
  apply(ctx, { alertOnEnd: 'true', endAlertMinMs: '0', alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-hhhh-8888', { origin: 'subagent' }) })
  emit(handlers, 'session/event', { id: 'sess-hhhh-8888' }, { type: 'tool/call', data: { name: 'ops_bash' } })
  emit(handlers, 'session/event', { id: 'sess-hhhh-8888' }, { type: 'tool/result', data: { message: {} } })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-hhhh-8888', { origin: 'subagent' }) })
  await new Promise((r) => setTimeout(r, 10))
  const hit = warnings.filter((w) => w.includes('黑心包工头：子代理完成'))
  assert.equal(hit.length, 1, `应恰好通知一次（实际日志 ${warnings.length} 条）`)
  assert.ok(hit[0].includes('sess-hhh'), '正文应带 id 前 8 位')
  assert.ok(hit[0].includes('工具 1 次（失败 0）'))
})

await test('主会话结束走「会话结束」标题', async () => {
  const { ctx, handlers, warnings } = mkCtx()
  apply(ctx, { alertOnEnd: true, endAlertMinMs: 0, alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-main-0001') })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-main-0001') })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(warnings.filter((w) => w.includes('黑心包工头：会话结束')).length, 1)
})

await test('endAlertMinMs 太高时不发结束通知', async () => {
  const { ctx, handlers, warnings } = mkCtx()
  apply(ctx, { alertOnEnd: true, endAlertMinMs: 600000, alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-iiii-9999', { origin: 'subagent' }) })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-iiii-9999', { origin: 'subagent' }) })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(warnings.filter((w) => w.includes('完成')).length, 0)
})

await test('alertOnEnd:false（默认）时结束不通知', async () => {
  const { ctx, handlers, warnings } = mkCtx()
  apply(ctx, { endAlertMinMs: 0, alertChannel: 'log' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-llll-7777', { origin: 'subagent' }) })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-llll-7777', { origin: 'subagent' }) })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(warnings.filter((w) => w.includes('黑心包工头：')).length, 0)
})

await test('detail 显示回合耗时与工具平均耗时', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-jjjj-0000') })
  emit(handlers, 'session/event', { id: 'sess-jjjj-0000' }, { type: 'turn/start', data: { turn: 1 } })
  await new Promise((r) => setTimeout(r, 30))
  emit(handlers, 'session/event', { id: 'sess-jjjj-0000' }, { type: 'turn/end', data: {} })
  emit(handlers, 'session/event', { id: 'sess-jjjj-0000' }, { type: 'tool/call', data: { name: 'ops_bash', callId: 'c1' } })
  emit(handlers, 'session/event', { id: 'sess-jjjj-0000' }, { type: 'tool/result', data: { message: { source: { callId: 'c1' } } } })
  const out = await foreman(tools).execute({ action: 'detail', id: 'sess-jjjj' })
  assert.ok(out.text.includes('回合耗时：平均'), out.text)
  assert.ok(out.text.includes('（共 1 回合）'), out.text)
  assert.ok(out.text.includes('工具平均耗时：'), out.text)
  assert.ok(out.text.includes('（1 次）'), out.text)
})

await test('结束通知走 toast 通道（装了 notify 工具时真的调 notify）', async () => {
  const { ctx, handlers, tools } = mkCtx()
  const calls = []
  tools.set('notify', { execute: (args) => { calls.push(args); return { ok: true } } })
  apply(ctx, { alertOnEnd: true, endAlertMinMs: 0, alertChannel: 'toast' })
  emit(handlers, 'agent/created', { agent: agentOf('sess-mmmm-6666', { origin: 'subagent' }) })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-mmmm-6666', { origin: 'subagent' }) })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].title, '黑心包工头：子代理完成')
  assert.ok(calls[0].body.includes('sess-mmm'), '正文应带 id 前 8 位')
})

await test('畸形事件不抛异常（fail-open）', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'session/event', undefined, undefined)
  emit(handlers, 'session/event', { id: 'x' }, { type: 'tool/call', data: null })
  emit(handlers, 'agent/created', undefined)
  emit(handlers, 'agent/assistant-stream', undefined)
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /黑心包工头：/)
})

await test('UI 桥：有 connection 时注册 state/hello 路由，status 报告接口就绪', async () => {
  const { ctx, tools, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  assert.deepEqual(new Set(routes.keys()), new Set(['/api/foreman.state', '/api/foreman.hello', '/api/foreman.nudge', '/api/foreman.trace']))
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /UI 面板：接口就绪/)
})

await test('UI 桥：state 路由返回活跃 agent 快照', async () => {
  const { ctx, tools, handlers, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-uiuu-9999', { origin: 'subagent', delegationDepth: 1 }) })
  emit(handlers, 'session/event', { id: 'sess-uiuu-9999' }, { type: 'tool/call', data: { name: 'ops_bash' } })
  const res = await routes.get('/api/foreman.state').fetch()
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.counts.active, 1)
  assert.equal(body.agents[0].id, 'sess-uiuu-9999')
  assert.equal(body.agents[0].currentTool, 'ops_bash')
  assert.equal(body.agents[0].origin, 'subagent')
  assert.ok(body.agents[0].silentMs >= 0)
})

await test('UI 桥：面板 hello 后 status 显示「已挂载」', async () => {
  const { ctx, tools, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  await routes.get('/api/foreman.hello').fetch({ headers: { get: () => 'test-agent' } })
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /已挂载（1 次自报/)
})

await test('UI 桥：connection 晚到会自动注册（修启动顺序问题）', async () => {
  const { ctx, routes } = mkCtx()
  let conn = undefined            // 一开始没有 connection（启动早期的真实情况）
  ctx.get = (k) => (k === 'connection' ? conn : undefined)
  const carrier = {
    register({ path, methods, fetch }) {
      routes.set(path, { methods, fetch })
      return () => routes.delete(path)
    },
  }
  apply(ctx, {})
  assert.equal(routes.size, 0, 'connection 未就绪时不该注册')

  conn = { fetch: carrier }        // 服务到位了
  await new Promise((r) => setTimeout(r, 700))   // 等一次 500ms 重试
  assert.deepEqual(
    new Set(routes.keys()),
    new Set(['/api/foreman.state', '/api/foreman.hello', '/api/foreman.nudge', '/api/foreman.trace']),
    '重试后应注册全部 4 条路由',
  )
})

await test('UI 桥：没有 connection 时降级为「不可用」', async () => {
  const { ctx, tools } = mkCtx()
  apply(ctx, {})
  const out = await foreman(tools).execute({ action: 'status' })
  assert.match(out.text, /UI 面板：不可用/)
})

// ---------------- 鞭子 ----------------
const preStep = (handlers) => handlers.get('agent/pre-step')
const baseEnter = (messages = []) => async () => ({ kind: 'enter', messages })
const userMsg = (text) => ({ id: `u-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

await test('nudge：给排队后，该 agent 的下一次 pre-step 会多一条【黑心包工头】消息', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-nnnn-1111') })
  const queued = await foreman(tools).execute({ action: 'nudge', id: 'sess-nnnn' })
  assert.match(queued.text, /已给/)
  assert.match(queued.text, /【黑心包工头】/)

  const decision = await preStep(handlers)({ agent: { id: 'sess-nnnn-1111' } }, baseEnter([userMsg('干活')]))
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  const injected = decision.messages[1]
  assert.equal(injected.role, 'user')
  assert.equal(injected.source.kind, 'user')
  assert.match(injected.content[0].text, /【黑心包工头】/)
  assert.match(injected.id, /^foreman-nudge-/)

  const detail = await foreman(tools).execute({ action: 'detail', id: 'sess-nnnn' })
  assert.match(detail.text, /鞭子：已注入 1 次；无排队/)
})

await test('nudge：一次性——注入后再来一次 pre-step 不再插', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-oooo-2222') })
  await foreman(tools).execute({ action: 'nudge', id: 'sess-oooo' })
  const h = preStep(handlers)
  const first = await h({ agent: { id: 'sess-oooo-2222' } }, baseEnter([]))
  assert.equal(first.messages.length, 1)
  const second = await h({ agent: { id: 'sess-oooo-2222' } }, baseEnter([]))
  assert.equal(second.messages.length, 0)
})

await test('nudge：下游 reject 时不注入，鞭子留到下次', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-pppp-3333') })
  await foreman(tools).execute({ action: 'nudge', id: 'sess-pppp' })
  const h = preStep(handlers)
  const rejected = await h({ agent: { id: 'sess-pppp-3333' } }, async () => ({ kind: 'reject' }))
  assert.equal(rejected.kind, 'reject')
  const ok = await h({ agent: { id: 'sess-pppp-3333' } }, baseEnter([]))
  assert.equal(ok.messages.length, 1)
})

await test('nudge：未知 id / 已结束 / 关闭开关都明确拒绝', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  assert.match((await foreman(tools).execute({ action: 'nudge', id: 'nope' })).text, /没有找到/)
  assert.match((await foreman(tools).execute({ action: 'nudge' })).text, /需要 id/)
  emit(handlers, 'agent/created', { agent: agentOf('sess-qqqq-4444') })
  emit(handlers, 'agent/disposed', { agent: agentOf('sess-qqqq-4444') })
  assert.match((await foreman(tools).execute({ action: 'nudge', id: 'sess-qqqq' })).text, /已经结束/)

  const off = mkCtx()
  apply(off.ctx, { allowNudge: false })
  emit(off.handlers, 'agent/created', { agent: agentOf('sess-rrrr-5555') })
  assert.match((await foreman(off.tools).execute({ action: 'nudge', id: 'sess-rrrr' })).text, /已关闭/)
})

await test('nudge：重复抽同一条只替换文案，不重复排队', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-ssss-6666') })
  await foreman(tools).execute({ action: 'nudge', id: 'sess-ssss', text: '第一鞭' })
  const second = await foreman(tools).execute({ action: 'nudge', id: 'sess-ssss', text: '第二鞭' })
  assert.match(second.text, /已更新/)
  const decision = await preStep(handlers)({ agent: { id: 'sess-ssss-6666' } }, baseEnter([]))
  assert.equal(decision.messages.length, 1)
  assert.match(decision.messages[0].content[0].text, /第二鞭/)
})

await test('nudge：自定义文案原样使用，默认文案带静默时长与阶段', async () => {
  const { ctx, tools, handlers } = mkCtx()
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-tttt-7777') })
  emit(handlers, 'session/event', { id: 'sess-tttt-7777' }, { type: 'tool/call', data: { name: 'ops_bash' } })
  const custom = await foreman(tools).execute({ action: 'nudge', id: 'sess-tttt', text: '别磨蹭' })
  assert.match(custom.text, /别磨蹭/)
  const auto = await foreman(tools).execute({ action: 'nudge', id: 'sess-tttt' })
  assert.match(auto.text, /工具中/)
  assert.match(auto.text, /正在跑 ops_bash/)
})

await test('UI 桥：POST nudge 能排队并返回 ok', async () => {
  const { ctx, tools, handlers, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-uuuu-8888') })
  const res = await routes.get('/api/foreman.nudge').fetch({
    json: async () => ({ id: 'sess-uuuu' }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.pending, true)
  // 未知 id -> 400
  const bad = await routes.get('/api/foreman.nudge').fetch({ json: async () => ({ id: 'zzz' }) })
  assert.equal(bad.status, 400)
})

await test('UI 桥：快照带 allowNudge 与鞭子计数', async () => {
  const { ctx, handlers, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-vvvv-9999') })
  const body = await (await routes.get('/api/foreman.state').fetch()).json()
  assert.equal(body.allowNudge, true)
  assert.deepEqual(body.nudges, { queued: 0, delivered: 0 })
  assert.equal(body.agents[0].pendingNudge, false)
})

await test('shake：只让面板抖一下，不动账本、不发消息', async () => {
  const { ctx, tools, handlers, routes } = mkCtx({ withConnection: true })
  apply(ctx, {})
  emit(handlers, 'agent/created', { agent: agentOf('sess-wwww-0000') })
  const out = await foreman(tools).execute({ action: 'shake', id: 'sess-wwww' })
  assert.match(out.text, /已让面板抖/)
  const body = await (await routes.get('/api/foreman.state').fetch()).json()
  assert.equal(body.flash.id, 'sess-wwww-0000')
  assert.equal(body.flash.seq, 1)
  assert.equal(body.flash.by, 'tool')
  // 再抖一次 seq 递增（客户端据此只放一次动画）
  await foreman(tools).execute({ action: 'shake', id: 'sess-wwww' })
  const body2 = await (await routes.get('/api/foreman.state').fetch()).json()
  assert.equal(body2.flash.seq, 2)
  // 不发消息：没有任何排队
  assert.equal(body2.nudges.queued, 0)
  assert.equal(body2.agents[0].pendingNudge, false)
})

await test('shake：未知 id 明确报错', async () => {
  const { ctx, tools } = mkCtx()
  apply(ctx, {})
  assert.match((await foreman(tools).execute({ action: 'shake', id: 'zzz' })).text, /没有找到/)
})

console.log(`\n${pass}/${pass + fails.length} passed`)
if (fails.length) for (const f of fails) console.log(`- ${f.name}: ${f.e.message}`)
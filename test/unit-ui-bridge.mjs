/** 单测：UI 桥路由注册（假 connection.fetch 载体） */
import assert from 'node:assert/strict'
import { registerUiRoutes, ROUTES } from '../lib/ui-bridge.js'

const cases = []
const test = (n, f) => cases.push({ n, f })

function mkCtx({ withCarrier = true } = {}) {
  const routes = new Map()
  const warnings = []
  const carrier = {
    register({ path, methods, requestBody, fetch }) {
      if (routes.has(path)) throw new Error('duplicate')
      routes.set(path, { methods, requestBody, fetch })
      return () => routes.delete(path)
    },
  }
  return {
    ctx: {
      logger: { warn: (m) => warnings.push(String(m)) },
      get: (k) => (withCarrier && k === 'connection' ? { fetch: carrier } : undefined),
    },
    routes,
    warnings,
  }
}

test('注册两条路由，方法 GET、请求体 buffered', () => {
  const { ctx, routes } = mkCtx()
  const bridge = registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  assert.equal(bridge.available, true)
  assert.deepEqual(new Set(routes.keys()), new Set([ROUTES.state, ROUTES.hello, ROUTES.nudge, ROUTES.trace]))
  assert.deepEqual(routes.get(ROUTES.state).methods, ['GET'])
  assert.deepEqual(routes.get(ROUTES.hello).methods, ['GET'])
  assert.deepEqual(routes.get(ROUTES.nudge).methods, ['POST'])
  assert.deepEqual(routes.get(ROUTES.trace).methods, ['POST'])
  for (const r of routes.values()) assert.equal(r.requestBody, 'buffered')
})

test('state 路由返回 ok + 快照 JSON', async () => {
  const { ctx, routes } = mkCtx()
  registerUiRoutes(ctx, { getSnapshot: () => ({ counts: { active: 2, stalled: 0 }, agents: [{ id: 'a' }] }), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  const res = await routes.get(ROUTES.state).fetch()
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /application\/json/)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.counts.active, 2)
  assert.equal(body.agents.length, 1)
})

test('快照抛错 → 500 + ok:false，不冒泡', async () => {
  const { ctx, routes } = mkCtx()
  registerUiRoutes(ctx, { getSnapshot: () => { throw new Error('boom') }, onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  const res = await routes.get(ROUTES.state).fetch()
  assert.equal(res.status, 500)
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.match(body.error, /boom/)
})

test('hello 路由上报 user-agent', async () => {
  const { ctx, routes } = mkCtx()
  const hellos = []
  registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello: (info) => hellos.push(info), onNudge: () => ({ ok: true }), onTrace: () => {} })
  const request = { headers: { get: (n) => (n.toLowerCase() === 'user-agent' ? 'Mozilla/5.0 test' : null) } }
  const res = await routes.get(ROUTES.hello).fetch(request)
  assert.equal(res.status, 200)
  assert.equal(hellos.length, 1)
  assert.match(hellos[0].ua, /Mozilla/)
  assert.ok(hellos[0].at > 0)
})

test('hello 的 onHello 抛错也不影响响应', async () => {
  const { ctx, routes } = mkCtx()
  registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello: () => { throw new Error('nope') }, onNudge: () => ({ ok: true }), onTrace: () => {} })
  const res = await routes.get(ROUTES.hello).fetch({ headers: { get: () => null } })
  assert.equal(res.status, 200)
})

test('没有 connection 时降级：available=false，不抛', () => {
  const { ctx } = mkCtx({ withCarrier: false })
  const bridge = registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  assert.equal(bridge.available, false)
  bridge.dispose()
})

test('dispose 收回两条路由', () => {
  const { ctx, routes } = mkCtx()
  const bridge = registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  assert.equal(routes.size, 4)
  bridge.dispose()
  assert.equal(routes.size, 0)
  bridge.dispose() // 幂等
})

test('注册冲突只 warn，不抛', () => {
  const { ctx, routes } = mkCtx()
  const bridge = registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  assert.equal(routes.size, 4)
  // 第二次注册同名路径 → carrier 抛 duplicate → 被吞成 warn
  const again = registerUiRoutes(ctx, { getSnapshot: () => ({}), onHello() {}, onNudge: () => ({ ok: true }), onTrace: () => {} })
  assert.equal(again.available, true)
  bridge.dispose()
  again.dispose()
})

let pass = 0
for (const { n, f } of cases) {
  try {
    await f()
    pass++
    console.log(`  ok   ${n}`)
  } catch (e) {
    console.log(`  FAIL ${n}\n       ${e.message}`)
    process.exitCode = 1
  }
}
console.log(`\n${pass}/${cases.length} passed`)
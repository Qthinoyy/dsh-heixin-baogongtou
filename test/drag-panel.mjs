/**
 * foreman 面板 —— 拖动交互回归：必须按住左键才移动、松开即停、位置记忆、双击复位。
 * 只读 client.js。window 监听被桩成可手动触发的注册表。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { installFakeTimers, loadPanel, createEngine, setEngine, findNode } from './react-shim.mjs'

const TARGET = fileURLToPath(new URL('../client.js', import.meta.url))
const STORE_KEY = '__dshForemanPanelState__'
const POS_KEY = 'dsh-foreman.panel-pos'

installFakeTimers()

/* localStorage 桩 */
const storage = new Map()
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
}

/* window 监听桩：记录当前注册的 drag 监听，供测试手动触发 */
const winListeners = new Map()
const realAdd = globalThis.addEventListener
const realRemove = globalThis.removeEventListener
globalThis.addEventListener = (type, fn) => { winListeners.set(type, fn) }
globalThis.removeEventListener = (type) => { winListeners.delete(type) }
const emitWin = (type, payload) => {
  const fn = winListeners.get(type)
  if (!fn) throw new Error(`window 上没有注册 ${type} 监听`)
  return fn(payload)
}

const results = []
const flush = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
const json = (body) => ({ ok: true, status: 200, json: async () => body })
const agent = (o = {}) => ({
  id: 'a1', origin: 'subagent', phase: 'thinking', depth: 1, stall: null, silentMs: 100,
  toolCalls: 1, failures: 0, tokensIn: 1, tokensOut: 1, currentTool: null, ...o,
})
const state = () => ({
  ok: true,
  counts: { total: 2, active: 1, stalled: 1 },
  allowNudge: true,
  agents: [agent({ id: 'main-1', origin: 'main', phase: 'thinking' }), agent({ id: 'sub-aaa', stall: { since: 1 }, currentTool: 'ops_bash' })],
})

const rect = { left: 900, top: 700, width: 312, height: 120, right: 1212, bottom: 820 }
const makeCard = () => ({
  style: {},
  getBoundingClientRect: () => rect,
  addEventListener() {},
  removeEventListener() {},
})
const makeHandle = (card) => ({
  closest: () => card,
  getBoundingClientRect: () => rect,
})

const findHeader = (tree) => findNode(tree, (n) => n.props && typeof n.props.onPointerDown === 'function'
  && typeof n.props.onClick === 'function'
  && n.props.style && n.props.style.userSelect === 'none')

async function boot() {
  storage.clear()
  delete globalThis[STORE_KEY]
  globalThis.fetch = async (route) => (String(route).includes('hello') ? json({ ok: true }) : json(state()))
  const { component } = loadPanel(readFileSync(TARGET, 'utf8'), TARGET)
  const engine = createEngine(component)
  setEngine(engine)
  await flush()
  return engine
}

async function run(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`ok   ${name}`) }
  catch (error) { results.push({ name, ok: false, error }); console.log(`FAIL ${name} — ${error && error.message}`) }
}

/** 按下 → 移动 → 抬起（btn 是抬起时 event.buttons 的值） */
async function pressDrag(engine, { dx = 60, dy = -40, up = true } = {}) {
  const card = makeCard()
  const header = findHeader(engine.render({ t: (k) => k }))
  assert(header, '找不到标题栏（需要 onPointerDown）')
  header.props.onPointerDown({ button: 0, clientX: 1000, clientY: 760, currentTarget: makeHandle(card) })
  emitWin('pointermove', { clientX: 1000 + dx, clientY: 760 + dy, buttons: 1, cancelable: true, preventDefault() {} })
  if (up) emitWin('pointerup', { clientX: 1000 + dx, clientY: 760 + dy, buttons: 0 })
  await flush(3)
  return { card, header }
}

const e1 = await boot()

await run('按住左键拖动才移动（悬停不动）', async () => {
  const { card } = await pressDrag(e1, { dx: 40, dy: -30 })
  const ui = globalThis[STORE_KEY]
  assert(ui.pos, '按下+移动后应有位置')
  assert(ui.pos.x === rect.left + 40 && ui.pos.y === rect.top - 30, `位置不对：${JSON.stringify(ui.pos)}`)
  assert(card.style.left === `${rect.left + 40}px`, `拖动中应直接写 DOM left，实际 ${card.style.left}`)
})

await run('没按下时鼠标移动不会带动面板', async () => {
  // 上一轮已抬起；再直接发一个 move（无 pointerdown）
  const ui = globalThis[STORE_KEY]
  const before = { ...ui.pos }
  try { emitWin('pointermove', { clientX: 500, clientY: 500, buttons: 0 }) } catch { /* 监听已摘掉，说明正确 */ }
  await flush(2)
  assert(JSON.stringify(ui.pos) === JSON.stringify(before), '未按下时移动不应改变位置')
})

await run('拖动中直接写 DOM，抬起才提交位置（避免每帧重渲染）', async () => {
  const engine = await boot()
  winListeners.clear()
  const card = makeCard()
  const header = findHeader(engine.render({ t: (k) => k }))
  header.props.onPointerDown({ button: 0, clientX: 1000, clientY: 760, currentTarget: makeHandle(card) })
  emitWin('pointermove', { clientX: 1030, clientY: 730, buttons: 1, cancelable: true, preventDefault() {} })
  assert(card.style.left === `${rect.left + 30}px`, `拖动中 DOM 应实时更新，实际 ${card.style.left}`)
  assert(globalThis[STORE_KEY].pos === null || globalThis[STORE_KEY].pos === undefined, '拖动中不该逐帧提交状态')
  emitWin('pointermove', { clientX: 1060, clientY: 700, buttons: 1, cancelable: true, preventDefault() {} })
  assert(card.style.left === `${rect.left + 60}px`, '第二次移动 DOM 未更新')
  emitWin('pointerup', { buttons: 0 })
  await flush(2)
  const pos = globalThis[STORE_KEY].pos
  assert(pos && pos.x === rect.left + 60, `抬起后应提交位置，实际 ${JSON.stringify(pos)}`)
  assert(!winListeners.has('pointermove') && !winListeners.has('pointerup'),
    `抬起后应摘掉拖拽监听，剩余 ${[...winListeners.keys()].join(',')}`)
})

await run('拖动中松开左键（只发 move）立即停止跟随', async () => {
  const engine = await boot()
  winListeners.clear()
  const card = makeCard()
  const header = findHeader(engine.render({ t: (k) => k }))
  header.props.onPointerDown({ button: 0, clientX: 1000, clientY: 760, currentTarget: makeHandle(card) })
  emitWin('pointermove', { clientX: 1040, clientY: 720, buttons: 1, cancelable: true, preventDefault() {} })
  // 松手但没收到 pointerup：buttons=0 的 move 必须被当成收尾
  emitWin('pointermove', { clientX: 1200, clientY: 600, buttons: 0 })
  await flush(2)
  assert(!winListeners.has('pointermove') && !winListeners.has('pointerup'), 'buttons=0 时应摘掉拖拽监听')
  const committed = JSON.parse(JSON.stringify(globalThis[STORE_KEY].pos))
  assert(committed && committed.x === rect.left + 40, `应以松开前的位置收尾，实际 ${JSON.stringify(committed)}`)
  // 之后凭空的 move 不应再动它（没有监听）
  let threw = false
  try { emitWin('pointermove', { clientX: 300, clientY: 300, buttons: 0 }) } catch { threw = true }
  assert(threw, '收尾后不应还有 pointermove 监听')
})

await run('位置持久化，重载后恢复', async () => {
  const saved = JSON.parse(storage.get(POS_KEY))
  assert(saved && Number.isFinite(saved.x), `localStorage 未写入位置：${storage.get(POS_KEY)}`)
  delete globalThis[STORE_KEY]
  winListeners.clear()
  const { component } = loadPanel(readFileSync(TARGET, 'utf8'), TARGET)
  const engine = createEngine(component)
  setEngine(engine)
  await flush()
  assert(globalThis[STORE_KEY].pos, '重载后没有从 localStorage 恢复位置')
  assert(globalThis[STORE_KEY].pos.x === saved.x, '恢复的位置与存储不一致')
})

await run('拖完立刻点击不折叠；双击复位清存储', async () => {
  const engine = await boot()
  const { header } = await pressDrag(engine)
  header.props.onClick()
  assert(globalThis[STORE_KEY].collapsed === false, '拖后立即点击不应折叠')
  await new Promise((r) => setTimeout(r, 400))
  header.props.onClick()
  assert(globalThis[STORE_KEY].collapsed === true, '隔一会儿点击应正常折叠')
  header.props.onDoubleClick({ stopPropagation() {} })
  assert(!globalThis[STORE_KEY].pos, '双击后位置应清空')
  assert(!storage.has(POS_KEY), '双击后 localStorage 应清除')
})

await run('拖出视口会被夹回来', async () => {
  const engine = await boot()
  winListeners.clear()
  const card = makeCard()
  const header = findHeader(engine.render({ t: (k) => k }))
  header.props.onPointerDown({ button: 0, clientX: 1000, clientY: 760, currentTarget: makeHandle(card) })
  emitWin('pointermove', { clientX: 99999, clientY: 99999, buttons: 1, cancelable: true, preventDefault() {} })
  const x = parseFloat(card.style.left)
  const y = parseFloat(card.style.top)
  assert(x < 1280 && y < 800, `未夹住：${card.style.left},${card.style.top}`)
  emitWin('pointerup', { buttons: 0 })
  await flush(2)
  const pos = globalThis[STORE_KEY].pos
  assert(pos && pos.x < 1280 && pos.y < 800, `提交的位置未夹住：${JSON.stringify(pos)}`)
})

await run('非左键不开始拖拽', async () => {
  const engine = await boot()
  winListeners.clear()
  const card = makeCard()
  const header = findHeader(engine.render({ t: (k) => k }))
  header.props.onPointerDown({ button: 2, clientX: 1000, clientY: 760, currentTarget: makeHandle(card) })
  assert(!winListeners.has('pointermove') && !winListeners.has('pointerup'), '右键不该注册拖拽监听')
  assert(!globalThis[STORE_KEY].pos, '右键不该移动面板')
})

await run('拖到窗口顶部会被挡在标题栏下方（不进入系统拖拽区）', async () => {
  const engine = await boot()
  const { card } = await pressDrag(engine, { dx: 0, dy: -700 })
  const ui = globalThis[STORE_KEY]
  assert(ui.pos, '应有位置')
  assert(ui.pos.y >= 44, `y 不能小于顶部安全区 44，实际 ${ui.pos.y}`)
  assert(card.style.top === `${ui.pos.y}px`, `DOM top 应与状态一致，实际 ${card.style.top}`)
})

globalThis.addEventListener = realAdd
globalThis.removeEventListener = realRemove

const failed = results.filter((r) => !r.ok)
console.log(`\n汇总：passed ${results.length - failed.length}/${results.length}，FAIL ${failed.length}`)
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}: ${f.error && f.error.message}`)
  process.exitCode = 1
}
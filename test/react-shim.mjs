/**
 * 最小 React 垫片 + __ModuleLoader__ 装载器 + 假定时器。
 * 只读被测 client.js，不做任何修改。目的是在 Node 里直接调用组件函数，
 * 断言「异常输入下渲染不抛」。
 */
import vm from 'node:vm'

/* ------------------------------------------------------------------ 假定时器 */
export const timers = { setCalls: 0, clearCalls: 0, nextId: 0, live: new Set(), lastFn: null }

export function installFakeTimers() {
  globalThis.setInterval = (fn, delay) => {
    timers.setCalls += 1
    timers.lastDelay = delay
    const id = ++timers.nextId
    timers.live.add(id)
    timers.lastFn = fn
    return id
  }
  globalThis.clearInterval = (id) => {
    timers.clearCalls += 1
    timers.live.delete(id)
  }
}

export function resetTimers() {
  timers.setCalls = 0
  timers.clearCalls = 0
  timers.live.clear()
  timers.lastFn = null
}

/* -------------------------------------------------------------- createElement */
function flatten(kids, out) {
  for (const k of kids) {
    if (Array.isArray(k)) flatten(k, out)
    else if (k === null || k === undefined || k === true || k === false) continue
    else out.push(k)
  }
  return out
}

/** 返回 {type, props, children} 普通对象树（children 已展平，null/布尔丢弃，同 React） */
export function createElement(type, props, ...children) {
  return { type, props: props || {}, children: flatten(children, []) }
}

/* ------------------------------------------------------------------ Hook 引擎 */
function depsEqual(a, b) {
  if (!a || !b) return false // 无 deps 等价 React 的「每次渲染都跑」
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
  return true
}

export function createEngine(component) {
  const engine = {
    component,
    hooks: [],
    hookIndex: 0,
    renders: 0,
    render(props) {
      engine.hookIndex = 0
      engine.renders += 1
      return engine.component(props)
    },
    unmount() {
      for (const slot of engine.hooks) {
        if (slot && typeof slot.cleanup === 'function') {
          const c = slot.cleanup
          slot.cleanup = null
          c()
        }
      }
    },
    useState(init) {
      const i = engine.hookIndex++
      let slot = engine.hooks[i]
      if (!slot || slot.kind !== 'state') {
        slot = engine.hooks[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      }
      // setValue 只记录，不触发重渲染（重渲染由测试显式调用 engine.render 驱动）
      const setValue = (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next
      }
      return [slot.value, setValue]
    },
    useEffect(fn, deps) {
      const i = engine.hookIndex++
      let slot = engine.hooks[i]
      if (!slot || slot.kind !== 'effect') slot = engine.hooks[i] = { kind: 'effect', mounted: false, deps: null, cleanup: null }
      const nextDeps = Array.isArray(deps) ? deps.slice() : null
      if (!slot.mounted || !depsEqual(slot.deps, nextDeps)) {
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = null
        slot.deps = nextDeps
        slot.mounted = true
        const ret = fn() // 挂载时立即执行一次
        slot.cleanup = typeof ret === 'function' ? ret : null
      }
    },
  }
  return engine
}

let currentEngine = null
export function setEngine(engine) {
  currentEngine = engine
}

const reactShim = {
  createElement,
  useState(init) {
    if (!currentEngine) throw new Error('垫片未绑定 hook 引擎（先 setEngine）')
    return currentEngine.useState(init)
  },
  useEffect(fn, deps) {
    if (!currentEngine) throw new Error('垫片未绑定 hook 引擎（先 setEngine）')
    return currentEngine.useEffect(fn, deps)
  },
}

/* ------------------------------------------------------------- 插件装载器 */
/**
 * 跑 client.js（vm.runInThisContext，共享 globalThis），捕获 factory，
 * 再 apply 假 ctx，把组件注册出来。
 */
export function loadPanel(source, filename = 'client.js') {
  const captured = { id: null, factory: null }
  globalThis.window = globalThis
  globalThis.__ModuleLoader__ = {
    load(spec) {
      captured.id = spec.id
      captured.factory = spec.factory
    },
  }
  vm.runInThisContext(source, { filename })
  if (typeof captured.factory !== 'function') throw new Error('__ModuleLoader__.load 未被调用')

  const requireFn = (name) => {
    if (name === 'react') return reactShim
    throw new Error(`未预期的 require: ${name}`)
  }

  const reg = {
    id: captured.id,
    locale: null,
    slot: null,
    injected: null,
    component: null,
    effectLabels: [],
    effectCleanups: [],
  }
  const plugin = captured.factory(requireFn)

  const ctx = {
    effect(fn, label) {
      reg.effectLabels.push(label)
      const c = fn()
      if (typeof c === 'function') reg.effectCleanups.push(c)
      return c
    },
    locale: {
      register(ns, dicts) {
        reg.locale = { ns, dicts }
        return () => {
          reg.locale = null
        }
      },
    },
    slots: {
      inject(slot, registerWith) {
        reg.injected = slot
        return registerWith()
      },
      register(options, Component) {
        reg.slot = options
        reg.component = Component
        return { id: options.id }
      },
    },
  }
  plugin.apply(ctx)

  return { plugin, reg, component: reg.component }
}

/* ------------------------------------------------------------- 树工具 */
export function flattenText(node, out = []) {
  if (typeof node === 'string') {
    if (node) out.push(node)
    return out
  }
  if (!node || typeof node !== 'object') return out
  for (const c of node.children || []) flattenText(c, out)
  return out
}

export function findNode(node, pred) {
  if (!node || typeof node !== 'object') return null
  if (pred(node)) return node
  for (const c of node.children || []) {
    if (c && typeof c === 'object') {
      const hit = findNode(c, pred)
      if (hit) return hit
    }
  }
  return null
}

export function countNodes(node, pred) {
  if (!node || typeof node !== 'object') return 0
  let n = pred(node) ? 1 : 0
  for (const c of node.children || []) n += countNodes(c, pred)
  return n
}

/** 结构行数：styles.row 展开后带 gridTemplateColumns 标记 */
export function countRows(tree) {
  return countNodes(tree, (n) => n.props && n.props.style && n.props.style.gridTemplateColumns === '58px 1fr auto')
}
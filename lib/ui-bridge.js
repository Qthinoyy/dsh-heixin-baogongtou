/**
 * UI 桥：把黑心包工头账本暴露成本机 HTTP 路由，供客户端面板读取/轮询。
 *
 * 为什么走 `connection.fetch` 而不是 Host remote：
 * - Client 的 `ctx.remote.*` 只能调用**编译期生成**的 namespace，纯 JS 动态插件无法新增；
 * - `connection.fetch.register` 是运行时可用、且**自带身份认证**的载体（回收站插件即此路），
 *   客户端用 `credentials:'same-origin'` 同源读取即可。
 *
 * 路由（客户端相对页面地址调用，不带前导斜杠）：
 *   GET  api/foreman.state  → 账本快照 JSON
 *   GET  api/foreman.hello  → 面板挂载自报（确认客户端真的起来了）
 *   POST api/foreman.nudge  → 给某个 agent 排一鞭子（body: {id, text?}）
 */

export const ROUTES = {
  state: '/api/foreman.state',
  hello: '/api/foreman.hello',
  nudge: '/api/foreman.nudge',
  trace: '/api/foreman.trace',
}

const jsonResponse = (status, payload) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

/**
 * @param {object} ctx 插件 context（connection 为可选依赖）
 * @param {{getSnapshot:()=>any, onHello:(info:any)=>void}} hooks
 * @returns {{dispose:() => void, available: boolean}}
 */
export function registerUiRoutes(ctx, hooks) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  const carrier = connection?.fetch
  if (!carrier || typeof carrier.register !== 'function') {
    return { dispose() {}, available: false, registered: [], failed: ['no connection.fetch'] }
  }

  const disposers = []
  const registered = []
  const failed = []
  const add = (path, methods, handler) => {
    try {
      const dispose = carrier.register({ path, methods, requestBody: 'buffered', fetch: handler })
      disposers.push(dispose)
      registered.push(path)
    } catch (error) {
      failed.push(`${path}: ${error?.message ?? error}`)
      ctx.logger?.warn?.(`foreman: cannot register ${path}: ${error?.message ?? error}`)
    }
  }

  add(ROUTES.state, ['GET'], async () => {
    try {
      return jsonResponse(200, { ok: true, ...hooks.getSnapshot() })
    } catch (error) {
      return jsonResponse(500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  add(ROUTES.hello, ['GET'], async (request) => {
    try {
      const ua = request?.headers?.get?.('user-agent') ?? ''
      let version = ''
      let locale = ''
      try {
        const url = new URL(String(request?.url ?? ''), 'http://localhost')
        version = url.searchParams.get('v') ?? ''
        locale = url.searchParams.get('locale') ?? ''
      } catch {
        version = ''
        locale = ''
      }
      hooks.onHello({ at: Date.now(), ua: String(ua).slice(0, 160), version, locale })
    } catch {
      /* ignore */
    }
    return jsonResponse(200, { ok: true })
  })

  add(ROUTES.nudge, ['POST'], async (request) => {
    try {
      const body = await (request && typeof request.json === 'function' ? request.json() : Promise.resolve({}))
      const result = hooks.onNudge(body && typeof body === 'object' ? body : {})
      return jsonResponse(result && result.ok === false ? 400 : 200, result ?? { ok: true })
    } catch (error) {
      return jsonResponse(500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  add(ROUTES.trace, ['POST'], async (request) => {
    try {
      const body = await (request && typeof request.json === 'function' ? request.json() : Promise.resolve({}))
      hooks.onTrace(body && typeof body === 'object' ? body : {})
      return jsonResponse(200, { ok: true })
    } catch (error) {
      return jsonResponse(500, { ok: false, error: String(error?.message ?? error) })
    }
  })

  return {
    available: true,
    registered,
    failed,
    dispose() {
      for (const dispose of disposers) {
        try {
          // 契约是 `register(...): () => Promise<void>`：异步注销也要接住 reject，
          // 否则卸载/HMR 时会变成宿主级 unhandledRejection。
          const result = dispose()
          if (result && typeof result.then === 'function') result.then(undefined, () => {})
        } catch {
          /* 同步异常同样忽略 */
        }
      }
      disposers.length = 0
    },
  }
}
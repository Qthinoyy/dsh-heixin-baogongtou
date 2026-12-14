/**
 * foreman 客户端面板：常驻右下角，轮询 Host 的 `api/foreman.state`。
 *
 * 数据通道说明：Client 的 `ctx.remote.*` 只认编译期生成的 namespace，纯 JS 动态插件
 * 无法新增；所以这里复用 `connection.fetch` 路由（自带身份认证），客户端相对页面地址
 * 同源读取即可——与回收站插件同一条路。
 */
window.__ModuleLoader__.load({
  id: 'dsh-heixin-baogongtou',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'foreman'
    /** 客户端代码版本：随包版本走。自报时带上，Host 侧就能看出页面跑的是哪一版 */
    const CLIENT_VERSION = '0.17.7'
    const POLL_INTERVAL_MS = 1500     // 前台轮询间隔
    const POLL_HIDDEN_MS = 8000       // 后台轮询间隔

    const zh = {
      'panel.title': '黑心包工头',
      'panel.running': '在跑 {n}',
      'panel.stalled': '卡住 {n}',
      'panel.idle': '空闲 {n}',
      'panel.empty': '当前没有活跃智能体',
      'panel.error': '读取失败：{message}',
      'panel.collapse': '收起',
      'panel.expand': '展开',
      'panel.main': '主会话',
      'panel.sub': '子代理',
      'panel.silent': '静默',
      'panel.tools': '工具',
      'panel.now': '正在跑',
      'panel.hint': '点击标题收起/展开',
      'panel.whipHint': '点这一行抽它一鞭（插一条【黑心包工头】消息让它汇报状态）',
      'panel.whipOk': '已抽 1 鞭 · 它下个步骤会收到',
      'panel.whipFail': '抽鞭失败：{message}',
      'panel.whipPending': '已排队',
      'panel.whipFooter': '卡住的行会真抽（插消息）；没卡的行也能抽，就是听个响',
      'panel.whipIdle': '啪！它没卡着，纯属娱乐',
      'panel.whipOff': '啪！鞭子已关闭，只有动静没有后果',
      'panel.whipAny': '任意一行都能点：卡住的真抽，没卡的听个响',
      'panel.soundOn': '出声',
      'panel.soundOff': '静音',
      'panel.whipShake': '黑心包工头：抖一下',
      'panel.waitHost': '等待 Host 就绪（HTTP {status}）—— 插件可能正在重载',
      'panel.connecting': '正在连接 Host…',
    }

    const en = {
      'panel.title': 'Foreman',
      'panel.running': '{n} running',
      'panel.stalled': '{n} stalled',
      'panel.idle': '{n} idle',
      'panel.empty': 'No active agents',
      'panel.error': 'Read failed: {message}',
      'panel.collapse': 'Collapse',
      'panel.expand': 'Expand',
      'panel.main': 'main',
      'panel.sub': 'subagent',
      'panel.silent': 'silent',
      'panel.tools': 'tools',
      'panel.now': 'running',
      'panel.hint': 'Click the title to collapse/expand',
      'panel.whipHint': 'Click this row to crack the whip (injects a Foreman message)',
      'panel.whipOk': 'Cracked · lands on its next step',
      'panel.whipFail': 'Failed: {message}',
      'panel.whipPending': 'queued',
      'panel.whipFooter': 'Stalled rows get a real whip; healthy ones just crack for fun',
      'panel.whipIdle': 'Crack! It is not stuck — purely for fun',
      'panel.whipOff': 'Crack! Whip is disabled — sound only',
      'panel.whipAny': 'Any row is clickable: real whip on stalled, just a crack otherwise',
      'panel.soundOn': 'Sound on',
      'panel.soundOff': 'Muted',
      'panel.whipShake': 'Foreman: nudge',
      'panel.waitHost': 'Waiting for host (HTTP {status}) — the plugin may be reloading',
      'panel.connecting': 'Connecting to host…',
    }

    const fallbackTranslate = (key) => zh[key] ?? key
    const translator = (props) => (typeof props.t === 'function' ? props.t : fallbackTranslate)

    // bundle 会被 HMR 反复热替换，折叠状态放 globalThis，避免新旧两代组件各持一份
    const STORE_KEY = '__dshForemanPanelState__'
    const POS_KEY = 'dsh-foreman.panel-pos'
    /** 面板位置：存 {x,y}（left/top，像素）。读不出来就是 null，退回右下角默认位 */
    const loadPos = () => {
      try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(POS_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return null
        const x = Number(parsed.x)
        const y = Number(parsed.y)
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null
      } catch {
        return null
      }
    }
    const savePos = (pos) => {
      try {
        if (typeof localStorage === 'undefined') return
        if (pos) localStorage.setItem(POS_KEY, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }))
        else localStorage.removeItem(POS_KEY)
      } catch {
        /* 隐私模式/配额满：忽略，位置只在本次会话有效 */
      }
    }
    /**
     * 顶部安全区：窗口标题栏 / 菜单栏（应用·编辑…）是系统的窗口拖拽区，
     * 面板一旦被拖进这块区域，指针事件会被窗口拖拽吃掉 —— 面板再也拖不动。
     * 所以位置下限不能是 4，必须让开这段高度。
     */
    const TOP_SAFE = 44
    /** 夹在视口内且避开顶部标题栏，别拖到看不见 / 拖不动的地方 */
    const clampPanelPos = (x, y, w, h) => {
      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
      const pad = 4
      const width = Number(w) > 0 ? Number(w) : 312
      const height = Number(h) > 0 ? Number(h) : 140
      const minX = pad
      const maxX = Math.max(minX, vw - Math.min(width, vw - pad * 2) - pad)
      const minY = TOP_SAFE
      const maxY = Math.max(minY, vh - Math.min(height, vh - TOP_SAFE - pad) - pad)
      return {
        x: Math.min(Math.max(minX, Math.round(x)), Math.round(maxX)),
        y: Math.min(Math.max(minY, Math.round(y)), Math.round(maxY)),
      }
    }
    /** 老版本存下的位置可能落在标题栏里（或屏幕外）：读回来先修一次 */
    const sanitizeStoredPos = (pos) => {
      if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return null
      return clampPanelPos(pos.x, pos.y, 312, 140)
    }

    const ui = globalThis[STORE_KEY] ?? (globalThis[STORE_KEY] = { collapsed: false, muted: false, listeners: new Set() })
    // 注意：这里不能预先塞 pos:null，否则 'pos' in ui 恒为 true，永远读不到上次的位置
    if (!('pos' in ui)) ui.pos = sanitizeStoredPos(loadPos())
    function useCollapsed() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const notify = () => force((n) => n + 1)
        ui.listeners.add(notify)
        return () => ui.listeners.delete(notify)
      }, [])
      const notify = () => {
        for (const fn of ui.listeners) fn()
      }
      return [ui, (patch) => {
        Object.assign(ui, patch)
        notify()
      }]
    }

    /**  whip 动画关键帧只注入一次；Node 环境（单测）没有 document，跳过 */
    const ensureWhipStyles = () => {
      try {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById('dsh-foreman-whip-style')) return
        const style = document.createElement('style')
        style.id = 'dsh-foreman-whip-style'
        style.textContent = [
          '@keyframes dsh-foreman-shake{0%{transform:translateX(0) scale(1)}18%{transform:translateX(-4px) scale(1.012)}36%{transform:translateX(4px)}54%{transform:translateX(-3px)}72%{transform:translateX(2px)}100%{transform:translateX(0) scale(1)}}',
          // 鞭子：从把手处甩开（顺时针压下去）再回弹，像甩腕
          '@keyframes dsh-foreman-unroll{0%{opacity:0;transform:rotate(-10deg) scale(.96)}12%{opacity:1}46%{transform:rotate(16deg) scale(1)}62%{transform:rotate(9deg)}78%{transform:rotate(12deg)}100%{opacity:0;transform:rotate(12deg)}}',
          // 鞭身从把手往鞭梢"长"出来
          '@keyframes dsh-foreman-draw{0%{stroke-dashoffset:1}50%{stroke-dashoffset:0}100%{stroke-dashoffset:0}}',
          // 鞭梢炸开
          '@keyframes dsh-foreman-burst{0%,44%{opacity:0;transform:scale(.15)}52%{opacity:1;transform:scale(1.25)}72%{opacity:.85;transform:scale(1.6)}100%{opacity:0;transform:scale(2.1)}}',
          '@keyframes dsh-foreman-pop{0%{opacity:0;transform:translateY(6px) scale(.5) rotate(-6deg)}25%{opacity:1;transform:translateY(-10px) scale(1.35) rotate(-6deg)}70%{opacity:.9;transform:translateY(-26px) scale(1.1)}100%{opacity:0;transform:translateY(-40px) scale(1)}}',
          '@keyframes dsh-foreman-flash{0%{opacity:0}12%{opacity:1}100%{opacity:0}}',
          '@keyframes dsh-foreman-lash-strong{0%{opacity:0;transform:rotate(-30deg) scaleX(.1)}20%{opacity:1}55%{opacity:1;transform:rotate(14deg) scaleX(1)}100%{opacity:0;transform:rotate(26deg) scaleX(1.05)}}',
        ].join('')
        document.head.appendChild(style)
      } catch {
        /* ignore */
      }
    }

    /**
     * 甩鞭音效：先一段上扬的"呼"（挥动的风声），到落点时接"啪"（鞭梢破音）+ 闷响。
     * 全部现场合成，不引任何音频文件。
     */
    let audioCtx = null
    const whipSound = (delay = 0.07) => {
      try {
        if (typeof window === 'undefined') return
        const Ctx = window.AudioContext || window.webkitAudioContext
        if (!Ctx) return
        if (ui.muted) return
        audioCtx = audioCtx || new Ctx()
        if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {}).catch(() => {})
        const rate = audioCtx.sampleRate
        const impact = audioCtx.currentTime + delay
        const now = Math.max(audioCtx.currentTime, impact - 0.16)
        const noise = (seconds, decay) => {
          const buf = audioCtx.createBuffer(1, Math.max(1, Math.floor(rate * seconds)), rate)
          const data = buf.getChannelData(0)
          for (let i = 0; i < data.length; i += 1) {
            const t = i / data.length
            data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay)
          }
          const src = audioCtx.createBufferSource()
          src.buffer = buf
          return src
        }

        // 1) 挥舞的"呼"：噪声 + 带通中心频率从 500Hz 上扬到 3200Hz
        const whoosh = noise(0.18, 2)
        const bpWho = audioCtx.createBiquadFilter()
        bpWho.type = 'bandpass'
        bpWho.Q.value = 0.9
        bpWho.frequency.setValueAtTime(480, now)
        bpWho.frequency.exponentialRampToValueAtTime(3200, now + 0.16)
        const gWho = audioCtx.createGain()
        gWho.gain.setValueAtTime(0.06, now)
        gWho.gain.linearRampToValueAtTime(0.16, now + 0.1)
        gWho.gain.exponentialRampToValueAtTime(0.001, now + 0.18)
        whoosh.connect(bpWho).connect(gWho).connect(audioCtx.destination)
        whoosh.start(now)

        // 2) 鞭梢破音"啪"：高频带通噪声，到落点时炸
        const at = impact
        const crack = noise(0.1, 7)
        const bpCrack = audioCtx.createBiquadFilter()
        bpCrack.type = 'bandpass'
        bpCrack.frequency.value = 2800
        bpCrack.Q.value = 1.2
        const gCrack = audioCtx.createGain()
        gCrack.gain.value = 0.5
        crack.connect(bpCrack).connect(gCrack).connect(audioCtx.destination)
        crack.start(at)

        // 3) 手腕的"闷响"：低频快速下滑，跟破音同时
        const osc = audioCtx.createOscillator()
        osc.type = 'triangle'
        osc.frequency.setValueAtTime(190, at)
        osc.frequency.exponentialRampToValueAtTime(68, at + 0.1)
        const gThump = audioCtx.createGain()
        gThump.gain.setValueAtTime(0.3, at)
        gThump.gain.exponentialRampToValueAtTime(0.001, at + 0.14)
        osc.connect(gThump).connect(audioCtx.destination)
        osc.start(at)
        osc.stop(at + 0.16)
      } catch {
        /* 音效失败绝不打扰主流程 */
      }
    }

    function transportFetch() {
      const transport = typeof window !== 'undefined' ? window.__DSH_TRANSPORT__ : undefined
      if (transport && typeof transport.fetch === 'function') return (route, init) => transport.fetch(route, init)
      return (route, init) => window.fetch(route, init)
    }

    /**
     * 读一次状态。404 单独标记：插件重载/宿主重启的那几秒路由不在，
     * 这不是错误，只该显示"正在等 Host 就绪"，不该红字报错。
     */
    async function getState() {
      const response = await transportFetch()('api/foreman.state', {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.ok === false) {
        const error = new Error((data && (data.error || data.message)) || `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return data
    }

    async function whip(id, text) {
      const response = await transportFetch()('api/foreman.nudge', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id, text }),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.ok === false) {
        throw new Error((data && (data.error || data.message)) || `HTTP ${response.status}`)
      }
      return data
    }

    async function trace(kind, detail) {
      try {
        await transportFetch()('api/foreman.trace', {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ kind, detail: String(detail ?? '') }),
        })
      } catch {
        /* 回执失败不影响任何东西 */
      }
    }

    /** 当前界面语言：随 hello 上报给 Host，让工具文案与通知也跟随界面语言 */
    function activeLocale() {
      try {
        const snapshot = ctx && ctx.locale && typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : null
        const id = snapshot && typeof snapshot.active === 'string' ? snapshot.active : ''
        return id || ''
      } catch {
        return ''
      }
    }

    async function sayHello() {
      try {
        const locale = activeLocale()
        const query = `api/foreman.hello?v=${encodeURIComponent(CLIENT_VERSION)}${locale ? `&locale=${encodeURIComponent(locale)}` : ''}`
        await transportFetch()(query, {
          method: 'GET',
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        })
      } catch {
        /* 自报失败不影响面板 */
      }
    }

    function fmtDur(ms) {
      const v = Number(ms) || 0
      const s = Math.floor(v / 1000)
      if (s < 60) return `${s}s`
      const m = Math.floor(s / 60)
      if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ''}`
      return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ''}`
    }

    const PHASE = {
      thinking: { zh: '思考中', en: 'thinking', color: 'var(--dsw-alias-state-info-primary, #4c9bf5)' },
      tool: { zh: '工具中', en: 'tool', color: 'var(--dsw-alias-state-warn-primary, #d9a129)' },
      idle: { zh: '空闲', en: 'idle', color: 'var(--dsw-alias-label-secondary, #888)' },
      ended: { zh: '已结束', en: 'ended', color: 'var(--dsw-alias-label-secondary, #888)' },
    }

    const styles = {
      card: {
        // 默认抬高到输入框上方：原 bottom:16 会盖住发送/停止按钮
        position: 'fixed', right: 16, bottom: 96, zIndex: 50,
        width: 312, pointerEvents: 'auto',
        background: 'var(--dsw-alias-bg-overlay, #1c1c1e)',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.12))',
        borderRadius: 12,
        boxShadow: '0 18px 48px rgba(0,0,0,.32)',
        color: 'var(--dsw-alias-label-primary, #eee)',
        font: 'inherit', fontSize: 12, overflow: 'visible', // 必须可见：鞭子要飞出卡片
        // 即便与窗口的拖拽区重叠，指针事件也要落在面板上（否则拖不动）
        WebkitAppRegion: 'no-drag'
      },
      pill: {
        position: 'fixed', right: 16, bottom: 96, zIndex: 50,
        pointerEvents: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6,
        height: 30, padding: '0 10px', borderRadius: 999, cursor: 'pointer',
        background: 'var(--dsw-alias-bg-overlay, #1c1c1e)',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.12))',
        color: 'var(--dsw-alias-label-secondary, #bbb)', font: 'inherit', fontSize: 12,
        WebkitAppRegion: 'no-drag',
      },
      header: {
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 10px', cursor: 'grab', userSelect: 'none', touchAction: 'none',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.08))',
      },
      dot: { width: 8, height: 8, borderRadius: 999, flex: 'none' },
      title: { fontWeight: 600, fontSize: 12 },
      counts: { marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary, #aaa)', fontSize: 11 },
      body: { maxHeight: 220, overflowY: 'auto', padding: '4px 0' },
      row: {
        display: 'grid', gridTemplateColumns: '58px 1fr auto',
        gap: 6, alignItems: 'center', height: 26, boxSizing: 'border-box', padding: '0 10px',
      },
      id: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, opacity: 0.85 },
      phase: { fontSize: 11, whiteSpace: 'nowrap' },
      meta: { color: 'var(--dsw-alias-label-secondary, #999)', fontSize: 11, whiteSpace: 'nowrap' },
      tour: { color: 'var(--dsw-alias-label-secondary, #999)', fontSize: 11, padding: '4px 10px 8px' },
      wait: {
        padding: '6px 10px', fontSize: 11, color: 'var(--dsw-alias-label-secondary, #999)',
      },
      err: { padding: '8px 10px', color: 'var(--dsw-alias-state-error-primary, #f36)' },
      version: {
        fontSize: 9, opacity: 0.45, letterSpacing: 0.4,
        fontFamily: 'ui-monospace, monospace', color: 'var(--dsw-alias-label-secondary, #999)',
      },
      soundBtn: {
        border: '1px solid transparent', background: 'transparent', cursor: 'pointer',
        fontSize: 12, lineHeight: 1, padding: '2px 4px', borderRadius: 6,
        color: 'var(--dsw-alias-label-secondary, #999)',
      },
      flashOverlay: {
        position: 'absolute', inset: 0, pointerEvents: 'none', borderRadius: 4,
        background: 'radial-gradient(circle at 88% 50%, rgba(255,86,86,.55), rgba(255,86,86,.12) 45%, transparent 72%)',
        animation: 'dsh-foreman-flash 460ms ease-out',
      },
      whip: {
        // 画在卡片层级（不是行内部）：避免被 body/行的 overflow 裁掉
        position: 'absolute', left: 0, pointerEvents: 'none',
        width: '100%', overflow: 'visible', zIndex: 6,
      },
      pop: {
        position: 'absolute', right: 6, top: -16, pointerEvents: 'none',
        fontSize: 14, fontWeight: 800, letterSpacing: 1,
        color: 'var(--dsw-alias-state-error-primary, #ff5b5b)',
        textShadow: '0 0 8px rgba(255,80,80,.75)',
        animation: 'dsh-foreman-pop 620ms ease-out',
      },
    }

    /**
     * 鞭子：一条从把手(232,112)甩到鞭梢(16,22)的 SVG。
     * - 鞭身用渐变 stroke 模拟「把手粗、鞭梢细」
     * - stroke-dasharray + dashoffset 动画 = 鞭子从把手往梢「长」出来
     * - 整组从把手处旋转 = 手腕甩动
     * - 鞭梢位置画一个炸开的花（圆 + 六道射线）
     */
    // ---------------------------------------------------------------
    // 鞭子：按「行波」模型每帧重算路径（不是 CSS 关键帧），所以会弯
    // ---------------------------------------------------------------
    // 画布用「像素坐标」（不设 viewBox）：坐标直接对应行内 CSS 像素，
    // 这样鼠标点在哪，手就从哪冒出来。
    const WHIP_HEADER_H = 33          // 卡片头部高度（按样式约值）
    const WHIP_TOP_PAD = 58           // 行上方留出的扬鞭空间
    const WHIP_ROW_H = 26             // 行高（近似，用于把点击点映射进来）
    const WHIP_SEGMENTS = 36
    const WHIP_DURATION = 720         // ms

    const easeOutCubic = (x) => 1 - Math.pow(1 - x, 3)
    const clamp01 = (x) => Math.max(0, Math.min(1, x))

    /** 落点：行的左段（agent 名字那一侧） */
    const whipTarget = () => ({ x: 26, y: WHIP_TOP_PAD + WHIP_ROW_H / 2 })

    /**
     * 卡通鞭子：手先扬起（鞭子拱成弧）→ 中段突然收拱、梢部"啪"地抽到目标 → 收尾余振。
     * @param {number} t 0..1
     * @param {{x:number,y:number}} hand 手在画布里的位置
     */
    function buildWhip(t, hand) {
      const S = { x: hand.x, y: hand.y }
      const T = whipTarget()

      const rise = clamp01(t / 0.55)
      const snap = clamp01((t - 0.55) / 0.2)
      const settle = clamp01((t - 0.75) / 0.25)
      let bulge = 70 * easeOutCubic(rise) * (1 - snap)
      bulge += 9 * Math.sin(settle * Math.PI * 3) * (1 - settle)

      const dx = T.x - S.x
      const dy = T.y - S.y
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      const nx = -uy
      const ny = ux
      // 鞭子先缩在手边（reach 小），抽的那一下才伸到目标——这样梢是"飞过去"的
      const reachT = clamp01((t - 0.3) / 0.45)
      const reach = 0.42 + 0.58 * (reachT < 0.5 ? 2 * reachT * reachT : 1 - Math.pow(-2 * reachT + 2, 2) / 2)
      const wigglePhase = t * Math.PI * 2 * 2.1

      const center = []
      const left = []
      const right = []

      for (let i = 0; i <= WHIP_SEGMENTS; i += 1) {
        const s = i / WHIP_SEGMENTS
        let x = S.x + ux * (len * reach) * s
        let y = S.y + uy * (len * reach) * s
        // 拱永远朝屏幕上方（与手在目标的哪一侧无关），摆动沿法线
        const arch = -bulge * Math.sin(Math.PI * s)
        const wave = 7 * Math.sin(wigglePhase - s * 5) * Math.sin(Math.PI * s) * (1 - s * 0.6)
        x += nx * wave
        y += arch + ny * wave
        center.push({ x, y, s })
      }

      for (let i = 0; i <= WHIP_SEGMENTS; i += 1) {
        const cur = center[i]
        const prev = center[Math.max(0, i - 1)]
        const next = center[Math.min(WHIP_SEGMENTS, i + 1)]
        const tx = next.x - prev.x
        const ty = next.y - prev.y
        const l = Math.hypot(tx, ty) || 1
        const hw = 5.6 * Math.pow(1 - cur.s, 1.25) + 0.35
        left.push({ x: cur.x + (-ty / l) * hw, y: cur.y + (tx / l) * hw })
        right.push({ x: cur.x - (-ty / l) * hw, y: cur.y - (tx / l) * hw })
      }

      const fmt = (pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`
      const dBody = `M${left.concat(right.slice().reverse()).map(fmt).join(' L')} Z`
      const dShine = `M${center.map(fmt).join(' L')}`
      const tipNow = center[center.length - 1]
      return { dBody, dShine, tip: { x: tipNow.x, y: tipNow.y }, snap, reach }
    }

    /**
     * 在 document.body 上挂一个 position:fixed 浮层，用纯 div 分段画鞭子。
     * 为什么不放组件里：面板有 body/card 多层 overflow 与 transform，SVG 实测落进 DOM
     * 却不绘制；body 级 fixed 浮层不受任何祖先影响，最稳。
     * 每段是一个小 div，按当前形状逐帧 set transform（不用 SVG、不触发 React）。
     */
    // Each link turns after its upstream neighbor: a wave travels from wrist to tip.
    const LASH_IMPACT = 0.68
    const LASH_DURATION = 760
    function sampleLash(t, H, T, count) {
      const side = T.x < H.x ? -1 : 1
      const dist = Math.hypot(T.x - H.x, T.y - H.y)
      const smooth = (x) => { const v = clamp01(x); return v * v * (3 - 2 * v) }
      const windup = smooth(t / 0.28)
      const strike = clamp01((t - 0.25) / (LASH_IMPACT - 0.25))
      const recoil = clamp01((t - LASH_IMPACT) / (1 - LASH_IMPACT))
      const vibration = Math.sin(Math.PI * recoil) * (1 - recoil)
      const wrist = {
        x: H.x + side * (-7 * windup * (1 - strike) + 4 * vibration),
        y: H.y - 12 * windup * (1 - strike) + 3 * vibration,
      }
      const base = Math.atan2(T.y - wrist.y, side * (T.x - wrist.x))
      const front = -0.12 + 1.12 * strike
      const fade = 1 - smooth((strike - 0.88) / 0.12)
      const linkLen = (0.78 + 0.22 * smooth(strike)) * dist / count
      const pts = [wrist]
      for (let i = 0; i < count; i += 1) {
        const u = (i + 0.5) / count
        const fold = smooth((front - u + 0.025) / 0.11)
        const crest = Math.exp(-Math.pow((u - front) / 0.12, 2))
        const slack = (1 - smooth(strike / 0.45)) * 0.18 * Math.sin(Math.PI * u)
        const bend = fade * (-1.22 * fold + 0.46 * crest + slack)
        const tail = 0.66 * vibration * u * u * Math.sin(16 * recoil - 9 * u)
        const angle = base + bend + tail
        const prev = pts[i]
        pts.push({ x: prev.x + side * Math.cos(angle) * linkLen, y: prev.y + Math.sin(angle) * linkLen })
      }
      if (t === LASH_IMPACT) pts[count] = { ...T }
      return { pts, tip: pts[count], cracked: t >= LASH_IMPACT }
    }

    function spawnWhip(handPoint, targetPoint, holdMs) {
      if (typeof document === 'undefined' || !document.body) return () => {}
      const NS_SEG = 40
      const DURATION = LASH_DURATION
      const hold = Math.max(200, Number(holdMs) || 900)

      const host = document.createElement('div')
      host.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;overflow:visible'
      document.body.appendChild(host)
      try {
        void trace('whip-spawn', `hand=${Math.round(handPoint.x)},${Math.round(handPoint.y)} target=${Math.round(targetPoint.x)},${Math.round(targetPoint.y)}`)
      } catch {
        /* ignore */
      }

      const H = { x: handPoint.x, y: handPoint.y }
      const T = { x: targetPoint.x, y: targetPoint.y }
      const dx = T.x - H.x
      const side = dx < 0 ? -1 : 1

      // ---------- 手：袖子 + 拳 + 拇指 + 握把 ----------
      const sleeve = document.createElement('div')
      sleeve.style.cssText = 'position:absolute;width:30px;height:24px;border-radius:10px;background:#4a6cf7;border:2.5px solid #15151a;box-sizing:border-box'
      const fist = document.createElement('div')
      fist.style.cssText = 'position:absolute;width:24px;height:24px;border-radius:50%;background:#ffcda8;border:2.5px solid #15151a;box-sizing:border-box'
      const thumb = document.createElement('div')
      thumb.style.cssText = 'position:absolute;width:12px;height:9px;border-radius:50%;background:#ffcda8;border:2px solid #15151a;box-sizing:border-box'
      const handle = document.createElement('div')
      handle.style.cssText = 'position:absolute;height:6px;width:20px;border-radius:3px;background:#3a2a24;border:1.5px solid #15151a;box-sizing:border-box;transform-origin:0 50%'
      host.appendChild(sleeve)
      host.appendChild(fist)
      host.appendChild(thumb)
      host.appendChild(handle)

      // ---------- 鞭身：细鞭身，逐段变细 ----------
      const segs = []
      for (let i = 0; i < NS_SEG; i += 1) {
        const el = document.createElement('div')
        const k = i / NS_SEG
        el.style.cssText = `position:absolute;height:${Math.max(0.65, 4.6 * Math.pow(1 - k, 1.35))}px;` +
          `border-radius:2px;background:${k < 0.86 ? '#ac6442' : '#f9ceb0'};transform-origin:0 50%;`
        host.appendChild(el)
        segs.push(el)
      }

      // ---------- 破音爆点 ----------
      const burst = document.createElement('div')
      burst.style.cssText = 'position:absolute;width:24px;height:24px;border-radius:50%;border:2px solid #ff8a7a;opacity:0;box-sizing:border-box'
      host.appendChild(burst)

      const easeOut = easeOutCubic
      const sample = (t) => sampleLash(t, H, T, NS_SEG)

      const apply = (t) => {
        const { pts, cracked } = sample(t)
        // 手：弹出 + 随着抽打上抬/下压
        const pop = clamp01(t / 0.1)
        const scale = 0.6 + 0.4 * easeOut(pop)
        // 手掌固定在点击时的手腕锚点；只抬手/缩放，不跟着鞭身的第一节折弯。
        // 真实发力应是「手腕带鞭」，而不是「鞭子把手拖着跑」。
        const wrist = pts[0]
        const fistX = wrist.x - 12
        const fistY = wrist.y - 12
        fist.style.left = `${fistX}px`
        fist.style.top = `${fistY}px`
        fist.style.transform = `scale(${scale.toFixed(2)}) rotate(${(side * -7 * Math.sin(Math.PI * clamp01(t / 0.55))).toFixed(1)}deg)`
        sleeve.style.left = `${wrist.x - (side < 0 ? 2 : 28)}px`
        sleeve.style.top = `${wrist.y - 12}px`
        sleeve.style.transform = `scale(${scale.toFixed(2)})`
        thumb.style.left = `${wrist.x - (side < 0 ? 8 : 4)}px`
        thumb.style.top = `${wrist.y - 16}px`
        // 握把由手腕按"扬起→挥下"转动，鞭身在握把外继续传播波形
        const gripAngle = Math.atan2(pts[1].y - wrist.y, pts[1].x - wrist.x) * 180 / Math.PI
        handle.style.left = `${wrist.x}px`
        handle.style.top = `${wrist.y - 3}px`
        handle.style.transform = `rotate(${gripAngle.toFixed(1)}deg) scale(${scale.toFixed(2)})`

        for (let i = 0; i < NS_SEG; i += 1) {
          const a = pts[i]
          const b = pts[i + 1]
          const ddx = b.x - a.x
          const ddy = b.y - a.y
          const len = Math.hypot(ddx, ddy)
          const ang = (Math.atan2(ddy, ddx) * 180) / Math.PI
          const el = segs[i]
          el.style.width = `${Math.max(0.8, len + 0.65)}px`
          el.style.left = `${a.x}px`
          el.style.top = `${a.y}px`
          el.style.transform = `translateY(-50%) rotate(${ang.toFixed(1)}deg)`
        }

        burst.style.left = `${T.x - 12}px`
        burst.style.top = `${T.y - 12}px`
        if (cracked) {
          const k = clamp01((t - LASH_IMPACT) / 0.23)
          burst.style.opacity = String(Math.max(0, 1 - k))
          burst.style.transform = `scale(${(0.6 + k * 1.6).toFixed(2)})`
        } else {
          burst.style.opacity = '0'
        }
      }

      const startAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      let raf = 0
      const frame = (now) => {
        const t = clamp01((now - startAt) / DURATION)
        apply(t)
        if (t < 1) {
          raf = requestAnimationFrame(frame)
        } else {
          setTimeout(() => {
            try {
              host.remove()
            } catch {
              /* ignore */
            }
          }, Math.max(0, hold - DURATION))
        }
      }
      apply(0)
      raf = requestAnimationFrame(frame)
      return () => {
        try {
          if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
          host.remove()
        } catch {
          /* ignore */
        }
      }
    }

    // 调试钩子：把鞭子形状函数暴露到 window，方便离线验证动画曲线
    try {
      if (typeof window !== 'undefined') {
        window.__dshForemanBuildWhip = sampleLash
        window.__dshForemanLash = sampleLash
      }
    } catch {
      /* ignore */
    }

    function ForemanPanel(props) {
      // props.t 由宿提供，理论上可能对缺失 key 返回 undefined；一律兜成字符串，
      // 否则下面的 .replace 会在渲染期抛错、导致整个 slot 条目被清空。
      const rawT = translator(props)
      const t = (key) => {
        let value
        try {
          value = rawT(key)
        } catch {
          value = undefined
        }
        return typeof value === 'string' ? value : String(fallbackTranslate(key) ?? key)
      }
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      // 等待态（HTTP 404/502 这类路由还没就绪）：用中性样式，不当错误报
      const [waiting, setWaiting] = React.useState('')
      const [shown, setShown] = React.useState(0)
      const [flash, setFlash] = React.useState('')
      const flashRef = React.useRef ? React.useRef(0) : { current: 0 }

      React.useEffect(() => {
        let alive = true
        let polls = 0
        let reported = false
        /** 连续软失败次数：404/502 这类"尚未就绪"不立刻报错，避免重载瞬间吓人 */
        let softFailures = 0
        let everOk = false
        const SOFT_FAILURE_ALERT_AFTER = 5   // 5 次 × 2.5s ≈ 12s 还没起来才提示

        const run = async () => {
          try {
            const data = await getState()
            if (!alive) return
            setState(data)
            setError('')
            setWaiting('')
            softFailures = 0
            everOk = true
            // Host 下发的“抖一下”指令（纯视觉）：seq 变了就放一次动画
            const flash = data && data.flash
            const flashAt = Number(flash && flash.at) || 0
            if (flash && flash.id && flashAt && flashAt > lastFlashAt.current) {
              void trace('crack-branch', `at=${flashAt}`)
              lastFlashAt.current = flashAt
              try {
                if (typeof window !== 'undefined') window.__dshForemanLastCrack = Date.now()
              } catch {
                /* ignore */
              }
              try {
                const rowEl = typeof document !== 'undefined'
                  ? document.querySelector(`[data-agent-id="${String(flash.id).replace(/"/g, '')}"]`)
                  : null
                const rect = rowEl && typeof rowEl.getBoundingClientRect === 'function' ? rowEl.getBoundingClientRect() : null
                if (rect && rect.width > 0) {
                  spawnWhip(
                    { x: rect.right + 6, y: rect.top - 10 },
                    { x: rect.left + 26, y: rect.top + rect.height / 2 },
                    flash.holdMs,
                  )
                }
              } catch {
                /* ignore */
              }
              showFlash(t('panel.whipShake'))
            }
            polls += 1
            // 自报要在「拿到 state」之后发：挂载瞬间路由可能还没就绪（会 404 且被静默吞掉）。
            // 每 20 次轮询补一次心跳，兼作面板存活凭证。
            if (!reported || polls % 20 === 0) {
              reported = true
              void sayHello()
            }
          } catch (e) {
            if (!alive) return
            const status = Number(e && e.status)
            const transient = status === 404 || status === 502 || status === 503 || status === 0
            if (transient) {
              // 插件正在重载 / 宿主重启：不报错，只累计次数
              softFailures += 1
              setError('')
              if (!everOk) {
                // 启动阶段：还没连上过，直接显示正在连接（不装死，也不报错）
                setWaiting('startup')
              } else if (softFailures >= SOFT_FAILURE_ALERT_AFTER) {
                setWaiting(status ? String(status) : '—')
              }
              return
            }
            softFailures = 0
            setWaiting('')
            setError(String(e && e.message ? e.message : e))
          }
        }
        void run()
        /**
         * 轮询节奏（只用 setInterval/clearInterval，便于单测用假定时器验证）：
         *  · 可见时 1.5s 一次（平均刷新延迟 0.75s、最坏 1.5s）
         *  · 页面在后台时降到 8s（不打扰、省资源）
         *  · 重新回到前台：立刻补一次并恢复 1.5s
         */
        const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
        let timer = null
        const startTimer = (delay) => {
          if (timer) clearInterval(timer)
          timer = setInterval(() => { void run() }, delay)
          if (timer && typeof timer.unref === 'function') timer.unref()
        }
        // 挂载时就按当前可见性选间隔（后台打开的面板不该高频轮询）
        startTimer(isHidden() ? POLL_HIDDEN_MS : POLL_INTERVAL_MS)

        const onVisibility = () => {
          if (!alive) return
          if (isHidden()) {
            startTimer(POLL_HIDDEN_MS)
            return
          }
          // 切回前台：立刻刷新一次，再恢复前台节奏
          void run()
          startTimer(POLL_INTERVAL_MS)
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
        const cleanup = () => {
          if (timer) clearInterval(timer)
          timer = null
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }
        return () => { alive = false; cleanup() }
      }, [])

      const [uiState, patchUi] = useCollapsed()
      const collapsed = uiState.collapsed
      const pos = uiState.pos || null
      // 拖拽：只有按住左键时才移动。不用 setPointerCapture（它会把 pointerup
      // 送到卡片上，标题栏收不到，dragRef 永远清不掉 → 鼠标一移就跟着跑）。
      // 改成按下时挂 window 监听、抬起时摘掉，且移动时校验 buttons。
      const dragRef = React.useRef ? React.useRef(null) : { current: null }
      const draggedAt = React.useRef ? React.useRef(0) : { current: 0 }
      const [grabbing, setGrabbing] = React.useState(false)

      const detachDragListeners = () => {
        try {
          if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return
          window.removeEventListener('pointermove', onWindowPointerMove, true)
          window.removeEventListener('pointerup', onWindowPointerUp, true)
          window.removeEventListener('pointercancel', onWindowPointerUp, true)
          window.removeEventListener('blur', onWindowBlur)
        } catch {
          /* ignore */
        }
      }

      /** 抬起/取消/失焦：一律收尾，绝不让拖拽状态残留 */
      const onWindowPointerUp = () => {
        const d = dragRef.current
        dragRef.current = null
        detachDragListeners()
        setGrabbing(false)
        if (!d) return
        if (d.moved && d.last) {
          draggedAt.current = Date.now()
          patchUi({ pos: d.last })
          savePos(d.last)
        }
      }
      const onWindowBlur = () => onWindowPointerUp()

      /** 只有左键仍按着才移动；松开就立即收尾（防"悬停跟随"） */
      const onWindowPointerMove = (event) => {
        const d = dragRef.current
        if (!d) return
        const buttons = Number(event && event.buttons)
        if (Number.isFinite(buttons) && buttons > 0 && (buttons & 1) === 0) {
          onWindowPointerUp()
          return
        }
        if (Number.isFinite(buttons) && buttons === 0) {
          onWindowPointerUp()
          return
        }
        const dx = (Number(event.clientX) || 0) - d.sx
        const dy = (Number(event.clientY) || 0) - d.sy
        if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return
        d.moved = true
        const next = clampPanelPos(d.ox + dx, d.oy + dy, d.w, d.h)
        d.last = next
        // 拖动中直接写 DOM，不走 React 重渲染：跟手且不抖
        try {
          const style = d.card && d.card.style
          if (style) {
            style.left = `${next.x}px`
            style.top = `${next.y}px`
            style.right = 'auto'
            style.bottom = 'auto'
          }
        } catch {
          /* ignore */
        }
        if (event.cancelable && typeof event.preventDefault === 'function') event.preventDefault()
      }

      const beginDrag = (event, cardEl, handleEl) => {
        try {
          if (event && event.button !== undefined && event.button !== 0) return
          const target = cardEl || handleEl
          const box = target && typeof target.getBoundingClientRect === 'function'
            ? target.getBoundingClientRect()
            : null
          if (!box || !box.width) return
          dragRef.current = {
            sx: Number(event.clientX) || 0,
            sy: Number(event.clientY) || 0,
            ox: box.left,
            oy: box.top,
            w: box.width,
            h: box.height,
            moved: false,
            last: null,
            card: target,
          }
          setGrabbing(true)
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pointermove', onWindowPointerMove, true)
            window.addEventListener('pointerup', onWindowPointerUp, true)
            window.addEventListener('pointercancel', onWindowPointerUp, true)
            window.addEventListener('blur', onWindowBlur)
          }
        } catch {
          /* ignore */
        }
      }
      /** 刚拖过就别当点击，否则一拖就折叠/展开 */
      const clickAfterDrag = () => Date.now() - draggedAt.current < 320
      React.useEffect(() => () => detachDragListeners(), [])

      // 视口变了要重新夹一次，否则缩小窗口后面板会跑到屏幕外
      React.useEffect(() => {
        const onResize = () => {
          if (!ui.pos) return
          const el = typeof document !== 'undefined' ? document.querySelector('[data-foreman-card]') : null
          const box = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
          patchUi({ pos: clampPanelPos(ui.pos.x, ui.pos.y, box ? box.width : 312, box ? box.height : 140) })
        }
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])
      const [lash, setLash] = React.useState(null) // { id, at, hand }
      // 幂等键用时间戳而不是序号：Host 插件重载会把序号重置为 1，
      // 而面板组件不会跟着重挂载（ref 还在），用序号会撞车导致“永远不触发”。
      const lastFlashAt = React.useRef ? React.useRef(0) : { current: 0 }
      const showFlash = (message) => {
        setFlash(message)
        const timer = setTimeout(() => setFlash(''), 5000)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }

      React.useEffect(() => {
        ensureWhipStyles()
      }, [])

      /** 抽鞭动画：任何一行都能抽，只有卡住的才真的发消息 */
      const crack = (id, hand, holdMs, playSound = true) => {
        void trace('crack-call', String(id ?? '').slice(0, 12))
        setLash({ id, at: Date.now(), hand: hand || null })
        if (playSound) whipSound()
        const timer = setTimeout(() => setLash(null), Math.max(200, Number(holdMs) || 900))
        if (timer && typeof timer.unref === 'function') timer.unref()
      }

      const onWhip = async (agent, event) => {
        const stalled = Boolean(agent && agent.stall)
        // 手出现在鼠标点的位置：把事件坐标换算成「这一行内」的像素坐标
        let hand = null
        try {
          const el = event && event.currentTarget
          const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
          if (rect && rect.width > 0) {
            hand = {
              x: Math.max(34, Math.min(rect.width - 18, (event.clientX || 0) - rect.left)),
              y: WHIP_TOP_PAD + Math.max(6, Math.min(rect.height - 4, (event.clientY || 0) - rect.top)),
            }
          }
        } catch {
          hand = null
        }
        let animated = false
        try {
          const el = event && event.currentTarget
          const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
          if (rect && rect.width > 0) {
            // 目标 = 鼠标实际点的位置（夹在行内），手放在**对面一侧**：
            // 点左半边 → 手在右；点右半边 → 手在左。行中点即分界。
            const clickX = Number(event.clientX) || rect.left + rect.width / 2
            const clickY = Number(event.clientY) || rect.top + rect.height / 2
            const target = {
              x: Math.max(rect.left + 6, Math.min(rect.right - 6, clickX)),
              y: Math.max(rect.top + 4, Math.min(rect.bottom - 4, clickY)),
            }
            const leftHalf = clickX < rect.left + rect.width / 2
            const hand = {
              x: leftHalf ? rect.right + 6 : rect.left - 6,
              y: rect.top - 10,
            }
            whipSound(LASH_DURATION * LASH_IMPACT / 1000)
            spawnWhip(hand, target, 900)
            animated = true
            if (!stalled) {
              showFlash(t('panel.whipIdle'))
              return
            }
          }
        } catch {
          /* ignore */
        }
        crack(agent && agent.id, hand, undefined, !animated)
        if (!stalled) {
          showFlash(t('panel.whipIdle'))
          return
        }
        if (!state || state.allowNudge === false) {
          showFlash(t('panel.whipOff'))
          return
        }
        try {
          showFlash(t('panel.whipPending'))
          await whip(agent.id)
          showFlash(t('panel.whipOk'))
        } catch (e) {
          showFlash(t('panel.whipFail').replace('{message}', String(e && e.message ? e.message : e)))
        }
        try {
          const data = await getState()
          setState(data)
        } catch {
          /* ignore */
        }
      }
      const counts = (state && state.counts) || { total: 0, active: 0, busy: 0, stalled: 0 }
      const busy = Number.isFinite(Number(counts.busy)) ? Number(counts.busy) : Number(counts.active) || 0
      const idle = Number.isFinite(Number(counts.idle)) ? Number(counts.idle) : 0
      // JSON 桥接可能出现 null/空洞；非对象元素必须在渲染前剔掉
      const agents = Array.isArray(state && state.agents)
        ? state.agents.filter((a) => a && typeof a === 'object')
        : []
      const dotColor = counts.stalled > 0
        ? 'var(--dsw-alias-state-error-primary, #f36)'
        : busy > 0
          ? 'var(--dsw-alias-state-warn-primary, #d9a129)'
          : 'var(--dsw-alias-state-success-primary, #35c46a)'

      const runningText = t('panel.running').replace('{n}', String(busy))
      const idleText = t('panel.idle').replace('{n}', String(idle))
      const summary = counts.stalled > 0
        ? t('panel.stalled').replace('{n}', String(counts.stalled))
        : busy > 0 ? runningText : idleText

      if (collapsed) {
        const pillStyle = pos
          ? { ...styles.pill, left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' }
          : styles.pill
        return h('div', {
          style: grabbing ? { ...pillStyle, cursor: 'grabbing' } : pillStyle,
          onClick: () => { if (!clickAfterDrag()) patchUi({ collapsed: false }) },
          onPointerDown: (event) => beginDrag(event, event && event.currentTarget, event && event.currentTarget),
          onDoubleClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            savePos(null)
            patchUi({ pos: null })
          },
          title: t('panel.hint'),
        }, h('span', { style: { ...styles.dot, background: dotColor } }), t('panel.title'), ` · ${summary}`)
      }

      const body = error
        ? h('div', { style: styles.err }, t('panel.error').replace('{message}', error))
        : waiting
          ? h('div', { style: styles.wait }, waiting === 'startup'
            ? t('panel.connecting')
            : t('panel.waitHost').replace('{status}', waiting))
        : agents.length === 0
          ? h('div', { style: styles.tour }, t('panel.empty'))
          : agents.slice(0, shown > 0 ? 24 : 6).map((a) => {
            const phase = PHASE[a.phase] ?? PHASE.idle
            const stalled = a.stall !== null && a.stall !== undefined
            const realWhip = stalled && state && state.allowNudge !== false
            const hit = lash && lash.id === a.id
            if (hit) {
              try {
                if (typeof window !== 'undefined' && window.__dshForemanLastHit !== lash.at) {
                  window.__dshForemanLastHit = lash.at
                  void trace('row-hit', `${String(a.id).slice(0, 12)} at=${lash.at}`)
                }
              } catch {
                /* ignore */
              }
            }
            return h('div', {
              key: a.id,
              'data-agent-id': a.id,
              onClick: (event) => void onWhip(a, event),
              style: {
                ...styles.row,
                position: 'relative',
                cursor: 'pointer',
                background: stalled ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #f36) 12%, transparent)' : 'transparent',
                animation: hit ? 'dsh-foreman-shake 420ms ease-in-out' : undefined,
              },
              title: [
                `${a.id}｜${phase.zh}｜工具 ${a.toolCalls}（失败 ${a.failures}）｜token ${a.tokensIn}↑/${a.tokensOut}↓`,
                t('panel.whipAny'),
                stalled ? t('panel.whipHint') : '',
                a.pendingNudge ? t('panel.whipPending') : '',
              ].filter(Boolean).join(' — '),
            },
              hit ? h('span', { style: styles.flashOverlay }, '') : null,
              hit ? h('span', { style: styles.pop }, '啪!') : null,
              h('span', { style: styles.id }, String(a.label ?? a.id ?? '?').slice(0, 10)),
              h('span', { style: styles.meta },
                a.origin === 'subagent' ? `${t('panel.sub')}${a.depth > 1 ? ` d${a.depth}` : ''}` : t('panel.main'),
                ' · ',
                h('span', { style: { color: stalled ? 'var(--dsw-alias-state-error-primary, #f36)' : phase.color } },
                  stalled ? t('panel.stalled').replace('{n}', '') || 'stalled' : phase.zh),
                a.currentTool ? ` · ${t('panel.now')} ${a.currentTool}` : ''),
              h('span', { style: styles.meta },
                realWhip ? '⚡ ' : '',
                a.pendingNudge ? `${t('panel.whipPending')} · ` : '',
                `${t('panel.silent')} ${fmtDur(a.silentMs)}`),
            )
          })

      const cardStyle = pos
        ? { ...styles.card, left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' }
        : styles.card

      return h('div', { style: cardStyle, 'data-foreman-card': '1' },
        h('div', {
          style: grabbing ? { ...styles.header, cursor: 'grabbing' } : styles.header,
          onClick: () => { if (!clickAfterDrag()) patchUi({ collapsed: true }) },
          onPointerDown: (event) => {
            const card = event && event.currentTarget && event.currentTarget.closest
              ? event.currentTarget.closest('[data-foreman-card]')
              : null
            beginDrag(event, card, event && event.currentTarget)
          },
          onDoubleClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            savePos(null)
            patchUi({ pos: null })
          },
          title: t('panel.hint'),
        },
          h('span', { style: { ...styles.dot, background: dotColor } }),
          h('span', { style: styles.title }, t('panel.title')),
          h('span', { style: styles.version }, CLIENT_VERSION),
          h('span', { style: styles.counts },
            `${busy > 0 ? runningText : idleText}${counts.stalled > 0 ? ` · ${t('panel.stalled').replace('{n}', String(counts.stalled))}` : ''}`),
          h('button', {
            type: 'button',
            title: uiState.muted ? t('panel.soundOn') : t('panel.soundOff'),
            'aria-label': uiState.muted ? t('panel.soundOn') : t('panel.soundOff'),
            style: styles.soundBtn,
            onClick: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              patchUi({ muted: !uiState.muted })
            },
          }, uiState.muted ? '🔇' : '🔊'),
        ),
        // 平时保留 overflowY:auto 以便多行滚动；鞭子已提升到卡片层级，不受它影响
        h('div', { style: styles.body }, body),
        flash
          ? h('div', { style: { ...styles.tour, color: 'var(--dsw-alias-state-success-primary, #35c46a)' } }, flash)
          : null,
        agents.length > 6
          ? h('div', {
            style: { ...styles.tour, cursor: 'pointer', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,.08))' },
            onClick: () => setShown(shown > 0 ? 0 : 1),
          }, shown > 0 ? t('panel.collapse') : `${t('panel.expand')}（${agents.length}）`)
          : (agents.some((a) => a.stall) ? h('div', { style: styles.tour }, t('panel.whipFooter')) : null),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'foreman: dictionaries')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'foreman.panel',
          order: 35,
          locale: NS,
        }, ForemanPanel))
      },
    }
  },
})
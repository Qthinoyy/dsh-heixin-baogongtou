# 黑心包工头（dsh-heixin-baogongtou）—— 智能体进度监控

作者：[ouyangqiusheng](https://github.com/Qthinoyy)（npm：[~ouyangqiusheng](https://www.npmjs.com/~ouyangqiusheng)）· 仓库：[Qthinoyy/dsh-heixin-baogongtou](https://github.com/Qthinoyy/dsh-heixin-baogongtou)

> 本包用的是 npm 上**无 scope 的全局唯一名** `dsh-heixin-baogongtou`（`dsh-foreman`、`dsh-baogongtou` 已被他人占用）。
> 同作者的其它插件在 [`@ouyangqiusheng`](https://www.npmjs.com/~ouyangqiusheng) scope 下，例如 `@ouyangqiusheng/dsh-browser-control-edge`。

[![npm](https://img.shields.io/npm/v/dsh-heixin-baogongtou)](https://www.npmjs.com/package/dsh-heixin-baogongtou)

![面板：黑心包工头在盯 5 个 agent](docs/panel-shot.png)

```bash
npm i -g dsh-heixin-baogongtou   # 或装进 DSH profile
```

盯住所有智能体（主会话 + 子代理）在干什么：**谁在跑、当前在用什么工具、多久没动静、失败几次、烧了多少 token、是不是卡住了**。卡住时主动报警。

只读观测，不干预任何 agent 的行为。

## 安装

```bash
# profile 目录下加依赖并安装（本地开发用 link:）
# C:\Users\<你>\.dsh\profiles\desktop\package.json
"dsh-heixin-baogongtou": "link:D:/agentWork/dsh-foreman"
```

```bash
pnpm install
```

再把 `dsh-heixin-baogongtou` 加进 `dsh.profile.bundles`，重启 DSH 生效。
也可以用 `plugin_manager` 在「设置 → 插件」里启用/停用，无需改文件。

## 两个用法

**1. 随时问它**（`status` 默认）：

```
foreman                         # 状态表，卡住的排最前
foreman detail id="a1b2c3d4"    # 单个 agent 详情（id 可只给前 8 位）
foreman check                   # 立刻体检一次，返回发现的卡顿
foreman reset                   # 清空账本
foreman ui                      # 诊断：客户端模块图里有没有面板、面板有没有自报
```

输出长这样：

```
黑心包工头：3 个 agent（在跑 2，空闲 0，卡住 1）
a1b2c3d4  子代理(d1) · ⚠工具卡住 · 回合 4/7 · 工具 12(失败2) · LLM 5 · 静默 3m41s · 正在跑 edge_dom_batch
e5f6a7b8  主会话 · 思考中 · 回合 1/2 · 工具 3 · LLM 1 · token 1200↑/180↓ · 静默 8s
c9d0e1f2  主会话 · 空闲 · 回合 9/1 · 工具 44 · LLM 9 · 静默 12m
```

**2. 抽鞭子（push 它干活，也能纯娱乐）**

面板上**任何一行都能点**：

| 行状态 | 点下去发生什么 |
|---|---|
| 卡住（⚡） | **真抽**：整行抖一下 + 红色闪光 + 鞭影扫过 + "啪!" + 甩鞭声，同时给它排一条 `【黑心包工头】` 消息，它下一次进入步骤时会收到"汇报状态"的要求 |
| 没卡住 | **听个响**：同样的动画和音效，只有一句提示「啪！它没卡着，纯属娱乐」，**不发任何消息** |
| 鞭子已关闭（`allowNudge:false`） | 只有动画与提示「鞭子已关闭，只有动静没有后果」 |

- **鞭身是柔性皮鞭的行波动效**：手腕先带动，弯折沿鞭身逐段传向梢尖（40 段采样，每帧重算）；不再把整条弧线像硬棍一样一起转。鞭梢在命中时精确落到鼠标点，然后回弹。
  - 点左半边：手在右侧，抽向左边的点击点；点右半边则镜像。
  - 锥形轮廓从握把处约 4.6px 收细到 0.65px，梢尖命中时才发出鞭响和爆点。
- 音效是用 **Web Audio 现场合成**的（带通噪声"啪" + 低频快速下滑的"闷响"），不需要任何音频文件，也没网络请求
- 面板标题栏右侧有 🔊/🔇 开关，静音状态记在 `globalThis`，HMR 换代也不会丢
- 动画是注入到 `document.head` 的一段 keyframes（`dsh-foreman-shake / lash / pop / flash`），只注入一次

```
foreman nudge id="a1b2c3d4"                    # 也能用工具抽（工具路径永远是真抽，不做娱乐模式）
foreman nudge id="a1b2c3d4" text="别磨蹭"       # 自定义文案
foreman shake id="a1b2c3d4"                    # 只让面板抖一下（纯视觉，不发消息）
```

关键语义：鞭子插在 `agent/pre-step` 这个 waterfall 上，只能**在它下一次进入步骤时**落地。
如果它正卡在一次工具/模型调用里，要等那次调用返回 —— 这不是 bug，是 pre-step 的时机决定的。
已结束的 agent、重复排队（会替换文案）、关掉开关（`allowNudge:false`）都会被明确拒绝。

**3. 它自己盯**（定时体检，默认每 5 秒）：

发现异常就发系统通知（装了 `desktop-kit` 时）：

```
黑心包工头：子代理 a1b2c3d4 工具卡住
工具 edge_dom_batch 已 3m41s 没有结果（回合 4/7）
```

## 判卡规则

| 类型 | 条件 | 默认阈值 |
|---|---|---|
| `tool-hung` | 工具已发出、结果没回 | 180s |
| `think-hung` | 思考中，既无新事件也无流式输出 | 240s |
| 空闲 / 已结束 | 永远不算卡 | — |

**为什么要区分两种**：`edge_dom_batch` 自己的超时上限就是 130s，把工具阈值设小了会把正常的长批次当卡死。而模型正在生成时只有流式帧、没有 session 事件——**不接 `agent/assistant-stream` 就会把写长回答的 agent 误报成卡住**。

卡住恢复后再次卡住会重新计时；同一 agent 同类卡顿 10 分钟内只报一次。

## 数据来源（全部只读）

`agent/created` · `session/event`（turn/step/tool/assistant，含 token usage）· `agent/assistant-stream` · `agent/disposed`

刻意**不**挂 `tools/pre-execute`：`tool/call` 事件已覆盖工具调用，多一个 waterfall 监听就多一份影响别人调用的风险。

## 客户端面板（右下角）

装了就会在页面右下角常驻一块小卡片，不用打开工具、不用刷新页面：

```
● 黑心包工头                        在跑 1
session-   主会话 · 思考中           静默 0s
ab1f2a2c   子代理 d1 · ⚠卡住        静默 3m41s
```

- 点标题收起成胶囊（`● 黑心包工头 · 在跑 N`），点胶囊展开
- 红点/红底行 = 卡住；黄点 = 有活跃 agent；绿点 = 全空闲
- 每 2.5 秒轮询 `api/foreman.state`（后台窗口下浏览器会自动节流，属正常）

**数据通道**：Client 的 `ctx.remote.*` 只认编译期生成的 namespace，纯 JS 动态插件加不了；所以改用
`ctx.connection.fetch.register`（自带身份认证的 RPC 载体，回收站插件同款），客户端同源 `credentials:'same-origin'` 读取。
两条路由：

| 路由 | 用途 |
|---|---|
| `GET api/foreman.state` | 账本快照（活跃 agent、阶段、当前工具、静默时长、卡顿） |
| `GET api/foreman.hello` | 面板挂载自报（`foreman ui` 里能看到「已挂载 N 次」） |
| `POST api/foreman.nudge` | 点行抽鞭子：`{id, text?}` |

**注意**：装完/改完客户端代码后，桌面壳可能不会自动同步模块图 —— 需要**刷新一次窗口**（Ctrl+R）。
之后 HMR 的 `/plugins/events` 会接手增量更新。

## 配置

```yaml
- insert:
    - id: foreman
      name: 'dsh-heixin-baogongtou'
      config:
        enabled: true
        watchIntervalMs: 5000
        toolStallMs: 180000      # 工具卡住阈值，要大于最慢工具的正常耗时
        thinkStallMs: 240000     # 思考卡住阈值
        alertCooldownMs: 600000  # 同一 agent 同类告警的限流间隔
        alertChannel: toast      # toast（要装 desktop-kit）| log | none
        alertOnEnd: false        # agent 结束时也通知（只对跑得久的发）
        endAlertMinMs: 60000     # 结束通知的时长门槛
        ghostTtlMs: 600000       # 幽灵记录（只由会话事件造出、从未活跃过）的回收时限
        allowNudge: true         # 面板点行抽鞭子 / foreman nudge 的总开关
        nudgeCooldownMs: 5000    # 提醒用（不做硬拦截）
        hideEnded: false         # 状态表里隐藏已结束的 agent
        keepEnded: 200           # 保留多少条已结束记录
```

## 为什么不做「自动催」

`agent/pre-step` 确实能往下一步塞消息（技术上能自己下场催），但那条消息会以 **user 消息**身份进入会话历史，等于伪造用户发言。风险远大于收益，所以 v1 只做「看见 + 喊出来」；要不要干预由人决定。

## 自测

```bash
node test/unit-ledger.mjs   # 13 项：阶段机、判卡、状态表排序、token 累计
node test/integration.mjs   # 11 项：事件接线、detail、reset、报警通道、畸形事件 fail-open
```

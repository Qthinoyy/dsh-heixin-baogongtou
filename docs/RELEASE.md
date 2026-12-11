# 发布与上架步骤

「黑心包工头」（npm 包 `dsh-heixin-baogongtou`）从本地开发形态到被社区市场收录的完整操作单。

> **先说清一件事**：DSH **没有**"提交给官方、由官方审核进内置商店"的通道 —— 官方文档原文是
> "DSH ships no index source"。实际在用的市场是第三方的 `dshmarket`，它的数据来自社区仓库
> [`awesome-dsh-plugin`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)；
> 被那个仓库收录 = 被市场收录。`npm publish` **不会**被自动索引，它只影响安装速度与下载量排序。

## 0. 前置条件

| 条件 | 怎么满足 | 卡点 |
|---|---|---|
| npm 已登录 | `node scripts/release.mjs whoami` → 401 就 `npm login` | 需要浏览器 + 验证码 |
| GitHub 仓库 | 建 `github.com/<你>/dsh-heixin-baogongtou` 并把本地仓库推上去 | `gh` 本机没装，得网页建仓 |
| **仓库创建满 1 天** | 建完等一天 | CI 会查仓库年龄，当天提 PR 必挂 |
| 仓库加 `dsh-plugin` topic | GitHub 仓库 Settings → Topics | 硬门槛，缺了会被打回 |

> 包名 **不能用** `dsh-foreman`、`dsh-baogongtou`：这两个名字已被他人占用（前者功能还和我们撞车），
> `npm publish` 会 403。当前用 `dsh-heixin-baogongtou`（已确认可用）。

## 1. 建仓库并推送

```bash
git remote add origin https://github.com/<你>/dsh-heixin-baogongtou.git
git push -u origin main
git tag v0.16.0 && git push --tags
```

建完后去网页把 topic 加上：`dsh-plugin`（可再加 `deepseek-harness`）。

## 2. 改包名（只有要用 scoped 名发布时才需要）

```bash
npm run release:prepare -- --name=@<你的npm名>/dsh-heixin-baogongtou --github=<你的GitHub名>
```

做三件事：

1. 备份 `package.json` / `cordis.patch.yml` / `client.js` / `index.js` 到 `.release-backup/`；
2. 把包名写到「必须跟包名一致」的 5 处（package.json `name`、patch `name`、client 模块 id、
   index 里 3 处 `clientModules` 查询）；
3. 按 `--github` 生成 `repository` / `homepage` / `bugs`。

**不会动** CSS keyframes 名、`localStorage` key（`dsh-foreman.panel-pos`）、临时日志名 ——
这些是运行时标识，改了会丢用户已保存的面板位置。

只看会改什么：加 `--dry-run`。如果就用 `dsh-heixin-baogongtou` 这个名字发布，**跳过本节和最后一节**。

## 3. 校验

```bash
npm run release:check
```

跑 9 组测试 + 上架审计（`plugin_audit` CLI），必须 0 阻塞。任何一项失败都是非 0 退出。

## 4. 打包

```bash
npm run release:pack
```

给出 16 个文件的清单（应不含 `test/`、`node_modules/`、`.map`）、`.tgz` 与 **sha256**。

## 5. 发布到 npm（可选，但建议）

```bash
npm publish dsh-heixin-baogongtou-0.16.0.tgz
npm access public dsh-heixin-baogongtou        # scoped 包必须显式公开
npm view dsh-heixin-baogongtou version         # 核对
```

> 注意：收录**不依赖** npm，`dshmarket` 也会从 GitHub tarball 安装。
> 如果只想被收录、不想发 npm，可以只做第 6 步，并在条目里给 `tarball`。

## 6. 提 PR 进社区市场（真正的"上架"）

### 6.1 准备条目文件

仓库里 `docs/awesome-entry.yml` 是现成模板，**只有 4 个键**，复制后改值即可：

```yaml
url: https://github.com/<你>/dsh-heixin-baogongtou
name: <你>/dsh-heixin-baogongtou
category: tools
description:
  en: Tracks every agent's progress (phase, current tool, idle time, failures, tokens), reports stalled agents, and can inject a reminder into a stuck agent.
  zh: 记录所有智能体（主会话与子代理）的进度——阶段、当前工具、静默时长、失败次数与 token；卡住时告警，并可向该智能体注入一条提醒。
```

字段约束（来自 `awesome-dsh-plugin/contributing.md`，违反会被 CI 或维护者打回）：

| 规则 | 说明 |
|---|---|
| 文件名 | `data/plugins/<owner>__<repo>.yml`，必须能由 `url` 推出同一 slug |
| `url` | 只能是 `https://github.com/owner/repo` 形状 |
| `description.en` | **必填**、单行、以句号结尾；值里含 `": "` 时整行加引号 |
| `category` | 从枚举里选最贴合的：`agi ui usage theme model identity session memory tools wsl browser vision voice docs skill workflow git notify dev security remote market fun` |
| `icon` | 可选；必须是 GitHub 托管的**位图**（png/jpg/jpeg/webp），**不收 SVG**、不收第三方图床 |
| `tarball` | 可选；必须是 GitHub Release 上的 `https` `.tgz` |
| `npm:` 字段 | **禁止手写**（会自动从 registry 采集，写了被校验拒） |
| 注释 | **不要写**（YAML 里不要出现 `#` 说明） |
| 一个 PR | 最多 3 条条目 |

### 6.2 提 PR

1. fork `awesome-dsh-plugin/awesome-dsh-plugin`；
2. 新增 `data/plugins/<owner>__<repo>.yml`（内容用 6.1 的模板）；
3. 提 PR，标题写清新增的插件名；
4. CI 依次检查：条目数 ≤3 → 从你仓库 `package.json` 读 `dsh.bundle` → 仓库满 1 天 → awesome-lint 与站点构建；
5. 绿了之后维护者人工读源码（核对描述与实现是否一致、是否真实可跑、是否重复），合并后次日自动进市场。

### 6.3 截图（可选、推荐）

在自己仓库放 `screenshots.json`（与 `package.json` 同目录）：

```json
["assets/screenshot-1.png", "assets/screenshot-2.png"]
```

1–8 张；相对路径不得以 `/` 开头或含 `..`；用绝对 URL 则必须 GitHub 托管的 https。
不声明的话市场会从 README 自动抽图。

## 7. 还原本地开发形态（做了第 2 步才需要）

```bash
npm run release:restore
```

否则本机 profile 的 `link:` 会指向不存在的包名，**DSH 下次启动加载不到这个插件**。

## 8. 发布后自检

```bash
foreman status        # 应输出「黑心包工头：N 个 agent…」
```

- [ ] `plugin_audit` 对包目录仍报「可以上架」
- [ ] 面板标题「黑心包工头」，切英文显示 `Ruthless Foreman`
- [ ] 点行甩鞭、拖面板、重启后位置还在
- [ ] `engines.dsh` 与目标 DSH 版本兼容（当前 `>=0.2.2-rc.5 <0.3.0`）

## 附：常见失败

| 现象 | 原因 | 处理 |
|---|---|---|
| `npm publish` 403 | 包名被别人占用 | `--name` 换 scoped 名 |
| `npm publish` 402 | scoped 包未公开 | `npm access public <pkg>` |
| PR CI 红：仓库太新 | 仓库创建不满 1 天 | 等一天 |
| PR CI 红：找不到 bundle | `package.json` 没写 `dsh.bundle.patch` | 本项目已写，注意别被改名脚本破坏 |
| PR 被人工打回 | 描述与代码不符 / 纯聚合包 / 依赖指向别人 | 描述逐条对照实现改 |
| 装完插件不加载 | tarball 里 patch 文件缺失 | `npm run release:manifest` 看清单 |
| 市场详情页空白 | `meta.detail` 指向的文件不在包里 | 同上 |
| 本机 profile 启动报找不到 bundle | 忘了第 7 步还原 | `npm run release:restore` |

# 发布与上架步骤

本文是「包工头」（npm 包 `dsh-gongtou`）从本地开发形态到进入 DSH 市场的完整操作单。
每一步都可以单独重跑，不会产生半成品。

## 0. 前置条件（一次性）

| 条件 | 检查命令 | 说明 |
|---|---|---|
| npm 账号已登录 | `node scripts/release.mjs whoami` | 未登录会 401；需要 `npm login`（浏览器 + 验证码） |
| 有 GitHub 仓库 | 打开 `https://github.com/<你>/dsh-gongtou` | 市场的 `url` 字段要用它；没有仓库可以先只发 npm |
| 认领 scope（可选） | `npm view @<你>/dsh-gongtou` 返回 404 | 用 scoped 名更安全，不会被别人抢注 |

> **包名不能用 `dsh-foreman` 和 `dsh-baogongtou`**：这两个名字已被他人占用（前者功能还和我们撞车），`npm publish` 会 403。当前用的是 `dsh-gongtou`（已确认可用）。

## 1. 改包名（scoped 发布时）

```bash
npm run release:prepare -- --name=@<你的npm名>/dsh-gongtou --github=<你的GitHub名>
```

它会做三件事：

1. 备份 `package.json` / `cordis.patch.yml` / `client.js` / `index.js` 到 `.release-backup/`；
2. 把包名写到「必须跟包名一致」的 5 个位置（package.json 的 `name`、patch 的 `name`、client 的模块 id、index 的 3 处 `clientModules` 查询）；
3. 用 `--github` 生成 `repository` / `homepage` / `bugs`。

**不会动**：CSS keyframes 名（`dsh-foreman-shake` 等）、`localStorage` key（`dsh-foreman.panel-pos`）、临时日志名 —— 这些是运行时标识，改了会让用户已保存的面板位置丢失。

只想看会改什么：加 `--dry-run`。

## 2. 校验（改名后必须跑一次）

```bash
npm run release:check
```

依次执行：

- 9 组测试（i18n / 账本 / UI 桥 / 客户端抗崩 / 鞭子交互 / 拖拽 / 集成 / 鞭身动力学 / 模糊）；
- 上架审计（调用 `plugin_audit` 的 CLI）—— 必须 0 阻塞。

任何一项失败都会以非 0 退出，不要继续。

## 3. 打包

```bash
npm run release:pack
```

输出：

- 打包清单（应为 16 个文件、约 157 KiB，且**不含** `test/`、`node_modules/`、`.map`）；
- `.tgz` 文件名与 **sha256**（发给别人安装时可用 `file:` 指定并核对哈希）。

本地验证装包：

```bash
npm install -g ./dsh-gongtou-0.16.0.tgz     # 或解包看内容
```

## 4. 发布到 npm

```bash
npm publish dsh-gongtou-0.16.0.tgz
```

- 首次发布用 tarball 或 `npm publish`（在包目录里）都可以；
- 发布后设置公开：`npm access public dsh-gongtou`（scoped 包默认私有，必须显式公开，否则别人装不到）；
- 核对：`npm view dsh-gongtou version` 与 `npm view dsh-gongtou dist.tarball`。

## 5. 还原本地开发形态（重要）

```bash
npm run release:restore
```

把 4 个文件从 `.release-backup/` 还原，让 `package.json` 回到 `dsh-gongtou`（开发名），
否则你本机 profile 的 `link:` 会指向一个不存在的包名，**DSH 下次启动会加载不到这个插件**。

> 如果发布名就是 `dsh-gongtou`（不换 scope），第 1 步和第 5 步可以跳过。

## 6. 进市场

### 6.1 准备条目

仓库里已带 `market-entry.json` 模板，填好这几项：

| 字段 | 必填 | 要求 |
|---|---|---|
| `name` | 是 | 插件显示名（市场里唯一） |
| `url` | 是 | `https://` 开头的仓库或主页地址 |
| `category` | 是 | 分类（如 `monitoring` / `productivity`） |
| `screenshots` | 否 | 最多 6 条，**每条必须 `https://`**；建议 16:9 |
| `npm` | 否 | npm 包名，市场据此安装 |
| `description` | 否 | 字符串，或 `{ zh, en }` 双语对象 |

截图建议直接放仓库：`https://raw.githubusercontent.com/<你>/dsh-gongtou/main/docs/preview.svg`
（SVG 能用，但不少市场只渲染 PNG/JPG，稳妥起见再导一张 PNG）。

### 6.2 提交

按调研结论，市场条目走「向市场仓库提一条条目」的方式：把 `market-entry.json` 的内容
按市场仓库的格式并入其索引文件，然后提 PR。**具体仓库地址与字段名以市场仓库当前 README 为准**
（本文不写死，避免过期误导）。

### 6.3 审核与展示

- 包内 `locale/*.json` 的 `meta.title/description/detail` 决定列表与详情页文案，中英各一份；
- 详情页展示 `meta.detail` 指向的 Markdown（中文 `docs/DETAIL.md`、英文 `docs/DETAIL.en.md`）；
- 详情图要求 **640×300**，`docs/preview.svg` 已按此尺寸绘制。

## 7. 发布后自检

```bash
# 装回本机（模拟用户）
npm install -g dsh-gongtou
# 在 DSH 里启用后
foreman status          # 应输出「包工头：N 个 agent…」
```

检查清单：

- [ ] `plugin_audit` 对发布包目录仍报「可以上架」
- [ ] 面板标题显示「包工头」，语言切英文后显示 `Foreman`
- [ ] 点行能甩鞭、能拖面板、重启后位置还在
- [ ] `engines.dsh` 与目标 DSH 版本兼容（当前 `>=0.2.2-rc.5 <0.3.0`）

## 附：常见失败

| 现象 | 原因 | 处理 |
|---|---|---|
| `npm publish` 403 | 包名被别人占用 | 换名（`--name`）或改用 scoped 名 |
| `npm publish` 402 | scoped 包未付费/未公开 | `npm access public <pkg>` |
| 装完插件不加载 | tarball 里 `dsh.bundle.patch` 指向的文件缺失 | 跑 `npm run release:manifest` 看清单 |
| 市场详情页空白 | `meta.detail` 指向的文件不在包里 | 同上 |
| 本机 profile 启动报找不到 bundle | 忘了第 5 步还原 | `npm run release:restore` |

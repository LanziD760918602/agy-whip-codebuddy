<p align="center">
  <img src="./assets/logo.svg" width="76" height="76" alt="CodeBuddy 监工 Logo" />
</p>

<h1 align="center">CodeBuddy 监工（agy-whip-codebuddy）</h1>

<p align="center">
  让 <strong>Antigravity</strong> 原生调度本地 <strong>CodeBuddy Code CLI / WorkBuddy Code CLI</strong>（<code>codebuddy</code> / <code>cbc</code>）的轻量监工插件：<br/>
  支持<strong>子代理派活施工</strong>、<strong>平级双向讨论</strong>、<strong>Git Worktree 并行隔离</strong>、<strong>官方模型下拉菜单</strong>与<strong>右侧栏协作黑板</strong>。
</p>

> 本项目基于 **kingrichsound** 开发的开源项目 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)（MIT License）进行二次开发与适配。保留其高稳定工程骨架（文件锁、双 fork 后台 Runner、心跳回收、事件驱动等待、协作黑板与 Git Worktree 隔离），将底层执行引擎替换为 CodeBuddy Code CLI 的无头 `stream-json` 协议，并精简移除了 Codex 专属能力。

---

## 界面预览

> 以下为脱敏演示数据在真实侧边栏界面中的渲染效果，自动跟随 Antigravity 浅色 / 深色主题。

<table>
  <tr>
    <td align="center" width="34%">
      <img src="./assets/preview-models.png" alt="模型下拉选择与权限配置" /><br/>
      <sub><b>模型与权限配置</b>（模型搜索/最近使用、横向点选即存、积分统计）</sub>
    </td>
    <td align="center" width="33%">
      <img src="./assets/preview-monitor.png" alt="任务监控与实时事件流" /><br/>
      <sub><b>任务监控</b>（Worktree 并行、实时事件、抽鞭子返工）</sub>
    </td>
    <td align="center" width="33%">
      <img src="./assets/preview-board.png" alt="协作黑板深色主题" /><br/>
      <sub><b>协作黑板</b>（置顶契约、双向留言流、深色自适应）</sub>
    </td>
  </tr>
</table>

---

## 核心特性

- **原生零侵入集成**：严格遵循 Antigravity 标准插件清单（`plugin.json`、`mcp_config.json`、`skills/`）与开放 MCP Apps 标准（`text/html;profile=mcp-app`），**不改 `app.asar`、不改宿主配置**。
- **子代理施工 + 平级双向沟通**：既能让 Antigravity 派活写代码、审 `git diff` 并抽鞭子返工（`--resume` 续接会话记忆），也支持只读模式下通过协作黑板进行多轮平级方案评审与交叉审查。
- **官方模型下拉菜单**：自动解析本机 `codebuddy --help` 的实时模型列表，并白名单读取官方目录展示名、积分倍率与 `~/.codebuddy/models.json` 自定义模型元数据（绝不读取任何 API Key / Token），支持搜索过滤、右侧独立 **「最近使用」浮栏**（最多 4 个，不改变官方列表顺序）、一键刷新与自定义模型 ID 兜底。
- **横向分段点选 + 即选即存**：思考强度、默认权限与最高权限上限全部采用横向点选按钮，点击立即自动保存（无需额外点保存按钮）；超出权限上限的默认权限档位自动灰显锁定，调低上限时自动钳位默认权限。
- **本地积分消耗统计**：顶部状态栏直接展示本机 CodeBuddy CLI 账本（`~/.codebuddy/projects/*/*.jsonl`）按官方去重口径统计的 **今日 / 7日积分消耗**（10 分钟增量缓存自动刷新 + 点击立即刷新），并在任务卡片与详情头部展示单任务积分消耗与 Token 缓存命中率。
- **自动检查更新**：每 6 小时在后台静默检查 GitHub Releases 新版本（支持点击跳转发布页或一键忽略当前版本，可通过环境变量 `CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK=1` 关闭）。
- **4 档权限 + 权限上限锁**：侧边栏提供默认权限与最高权限上限两级控制，同时内置同目录写互斥与非 Git 回退写冲突拦截。
- **长流程稳健运行**：双 fork 脱离宿主进程树（重开侧边栏不中断施工）、事件驱动唤醒（`wait-job.mjs` 监听信号文件，无空轮询）、多轮思考事件与实时用量可观测。
- **严格按需触发**：仅在你明确提到使用 **CodeBuddy / WorkBuddy Code CLI / `cbc`** 时才激活，日常对话完全隐身不污染上下文。

---

## 前置要求

1. **Node.js `>= 20`**（与本机 `codebuddy` 兼容即可）。
2. 已全局安装并完成登录的 **CodeBuddy Code CLI（WorkBuddy Code CLI）**（包名 `@tencent-ai/codebuddy-code`，命令 `codebuddy` / `cbc`，**非 WorkBuddy 桌面版应用**）：
   ```bash
   npm install -g @tencent-ai/codebuddy-code
   codebuddy --version
   ```
   - 请先在终端正常运行一次 `codebuddy` 完成登录验证，确保本机登录态可用。
   - Windows 下插件默认自动查找 `%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\dist\codebuddy.js` 并直接以 Node 拉起；macOS / Linux 默认调用 `PATH` 中的 `codebuddy`。如安装路径特殊，可通过环境变量 `CODEBUDDY_BINARY_PATH` 指定（支持 `.js` / `.mjs` / `.cjs` / `.exe` / `.cmd`）。
3. **Antigravity** 桌面端（已支持自定义插件与侧边栏 MCP Apps 面板）。

---

## 安装指南

### 方式一：Git 克隆一键部署（推荐）

```bash
git clone https://github.com/LanziD760918602/agy-whip-codebuddy.git
cd agy-whip-codebuddy
npm install
npm run deploy
```

### 方式二：从 Releases 下载压缩包安装

1. 前往本仓库右侧 **[Releases](https://github.com/LanziD760918602/agy-whip-codebuddy/releases)** 下载最新版源码压缩包并解压。
2. 在解压目录打开终端执行：
   ```bash
   npm install
   npm run deploy
   ```

> **`npm run deploy` 做了什么？**  
> 1. 构建单文件侧边栏界面 `dist/monitor.html`；  
> 2. 安全同步插件运行文件至 `~/.gemini/config/plugins/agy-whip-codebuddy`（仅更新该目录，绝不触碰其他插件或全局配置）；  
> 3. 在部署目录安装 3 个精简生产依赖（`@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps`、`zod`）。

---

## 在 Antigravity 中启用与使用

1. 打开 Antigravity 的 **Customizations（自定义 / 插件管理）**，启用 **`agy-whip-codebuddy`**（如果刚装完未显示，重载一次 Antigravity 窗口即可）。
2. 点击右侧辅助栏 **`+` → `CodeBuddy 监工`** 打开监控与配置面板。
3. 首次打开建议点一下设置区右上角的 **「刷新模型」**，确认模型下拉列表已拉取到你本机 CLI 的最新模型，然后按需点选默认模型、思考强度与权限上限（所有选项均**即选即存**，下一单自动生效）。

### 日常对话示例

在 Antigravity 主对话中直接点名 CodeBuddy / WorkBuddy Code 即可触发：

- **只读审查（不改文件、可写黑板）**  
  > 「让 CodeBuddy 只读审查一下当前目录的改动，重点检查并发和边界条件。」
- **派活施工 + 主代理验收**  
  > 「让 CodeBuddy 实现这个需求并补全单元测试，完成后你帮我审查 git diff 并复跑测试验收。」
- **多任务 Git Worktree 并行施工**  
  > 「把前后端拆分一下，用 worktree 让 CodeBuddy 并行施工，先在协作黑板置顶接口契约。」
- **平级双向讨论 / 方案会诊**  
  > 「以只读模式拉 CodeBuddy 一起讨论一下这个架构方案的取舍，把结论同步到协作黑板。」
- **抽鞭子返工**  
  > 在对话中说「让 CodeBuddy 按这几点意见返工」，或直接在侧边栏任务卡片底部输入整改要求点 **「发回对话抽鞭子」**。

---

## 权限档位说明

| 界面档位 | 底层 CLI 参数 | 适用场景 |
| --- | --- | --- |
| `read-only`（只读） | `--permission-mode dontAsk --tools Read,Grep,Glob[,ToolSearch,DeferExecuteTool] --strict-mcp-config` | 并行 Code Review、只读排查与平级讨论；开启黑板时可正常读写黑板双向沟通，同时隔绝本机其他外部 MCP |
| `acceptEdits`（常规编辑） | `--permission-mode acceptEdits` | 常规文件编辑自动放行；无头 Shell 命令仍受限 |
| `auto`（自动审批，默认） | `--permission-mode auto` | 写代码与跑测试；由 CodeBuddy 内置 AI reviewer 自动审批常规操作，保留本机原有 MCP |
| `bypassPermissions`（完全权限） | `--permission-mode bypassPermissions` | 跳过所有常规工具/命令审批弹窗（保留 CLI 内置 HIGH/CRITICAL 极高危防护）；需在侧边栏将「最高权限上限」调至 `bypassPermissions` 后生效 |

- **权限上限锁（`permissionCeiling`）**：侧边栏设定的上限会在派单与后台 Runner 两端强制生效，超出上限的请求会被自动降级；调低上限时前端自动钳位默认权限。
- **同目录写互斥**：同一工作目录下最多同时运行一个非 worktree 的写任务；只读任务可任意并行；多写并行请开启 `worktree: true`。

### 工作区（`cwd`）选择规则

- **强制绝对路径**：`codebuddy_dispatch` 强制要求传入绝对路径 `cwd`，默认与当前 Antigravity 对话工作区一致，杜绝漏传时落到 MCP 进程未知目录。
- **未开启完全权限（`read-only` / `acceptEdits` / `auto`）**：优先保持与当前对话同一工作区；若任务明确只涉及单一外部目录，可显式指定该目录为 `cwd`；若需跨多个不同目录，默认在当前同一对话内按目录拆分为多个独立派发任务，通过同一个协作黑板汇总上下文。
- **已开启完全权限（`bypassPermissions`）**：无需为跨目录读写切换 `cwd` 或拆单，统一保持与当前 Antigravity 对话相同的工作区即可（仅在需要对外部 Git 仓库启用 `worktree: true` 或采集该外部仓库 diff 时才切到对应仓库根）。

---

## 常见问题（FAQ）

<details>
<summary><b>1. 提示「未找到 CodeBuddy Code CLI」怎么办？</b></summary>

确认终端能运行 `codebuddy --version`。如果你使用 nvm、fnm、pnpm 或自定义全局路径，可设置系统环境变量 `CODEBUDDY_BINARY_PATH` 指向实际的 `codebuddy.js`、`codebuddy.exe` 或 `codebuddy` 可执行文件路径，然后重启 Antigravity。
</details>

<details>
<summary><b>2. 报错 <code>Authentication required</code> 怎么办？</b></summary>

说明本机 CodeBuddy CLI 尚未登录，或运行环境（如安全软件/沙箱）拦截了凭证目录读取。请在普通终端运行 `codebuddy` 确认登录态正常并能正常对话后再通过插件调用。
</details>

<details>
<summary><b>3. 升级 CodeBuddy CLI 后新模型没出现怎么办？</b></summary>

点击侧边栏设置区右上角的 **「刷新模型」** 按钮即可立即重新读取新版本 CLI 的模型列表（内存缓存默认 5 分钟，强制刷新立即生效）。
</details>

<details>
<summary><b>4. 如何更新或卸载插件？</b></summary>

- **更新**：在本仓库目录运行 `git pull && npm install && npm run deploy`，然后关闭并重开侧边栏面板。
- **卸载**：在 Antigravity Customizations 中禁用/移除 `agy-whip-codebuddy`，并删除 `~/.gemini/config/plugins/agy-whip-codebuddy`（如需一并清理历史任务与黑板记录，可删除对应 `${PLUGIN_DATA}` 目录；不会影响 `~/.codebuddy` 及其他插件）。
</details>

---

## 本地开发与测试

```bash
npm test           # 运行全部自动化单元与集成测试（纯本地 fake CLI，不消耗额度）
npm run build:ui   # 仅重新打包侧边栏 dist/monitor.html
npm run deploy     # 构建并同步部署到本地 Antigravity 插件目录
```

---

## 许可、致谢与免责声明

- **二次开发致谢**：本项目基于 **kingrichsound** 开发的开源项目 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)（MIT License）进行二次开发与适配。衷心感谢原作者开源分享如此稳健优雅的工程架构，并以 MIT 协议允许社区进行二次开发与公开发布。
- **开源协议**：本项目沿用 MIT License，见 [LICENSE](./LICENSE)（保留原作者 `Copyright (c) 2026 kingrichsound` 版权声明，并附衍生作者 `Copyright (c) 2026 LanziD`）；打包内联的第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- **非官方免责声明**：本项目为社区个人开源插件，与腾讯 CodeBuddy / WorkBuddy 及 Google Antigravity 官方无关。

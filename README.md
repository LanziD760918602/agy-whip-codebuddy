# CodeBuddy 监工（codebuddy-overseer）

一个轻量、稳定优先的 **Antigravity 原生插件**：把本机已登录的 **CodeBuddy Code CLI**（WorkBuddy Code CLI，命令 `codebuddy` / `cbc`，不是 WorkBuddy 桌面应用）作为无头子代理（`codebuddy -p`）来派活、并行审查、Git worktree 并行施工和抽鞭子返工，并提供右侧栏「任务监控 + 协作黑板」面板。

> 本项目是 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)（MIT License）的派生改造版本，保留了其任务面板、协作黑板、双 fork 后台 Runner、文件锁/心跳/僵尸回收、`wait-job` 文件信号唤醒和 Worktree 设计，将底层执行引擎替换为 CodeBuddy CLI 的 `stream-json` 无头协议，并移除了 Codex 专属能力（额度条、速度档、GitHub 更新检查、龙语、缓存保活）。

## 设计特点（少维护、不脆弱）

- **不改 `app.asar`、不改宿主配置**：只用 Antigravity 标准插件结构（`plugin.json`、`mcp_config.json`、`skills/`）与开放 MCP Apps 标准（`_meta.ui.resourceUri`、`text/html;profile=mcp-app`）。
- **无长驻引擎连接**：每次派单/返工独立拉起一个 `codebuddy -p` 子进程，跑完即退；双 fork 脱离 MCP 宿主进程树，重开侧边栏不会杀掉施工中的任务。返工通过 `--resume <sessionId>` 续接原会话上下文。
- **事件驱动等待**：主代理用 `wait-job.mjs`（`fs.watch` + 慢速兜底）等待完成信号文件，不空轮询、不做 4 分钟缓存保活烧 token。
- **按需隐藏**：只有用户在对话里明确点名 CodeBuddy / WorkBuddy Code CLI / cbc 派活或打开面板时，`codebuddy-overseer` skill 才触发；平时不占用上下文。

## 前置要求

1. Node.js `>= 20`（与本机 `codebuddy` 兼容的 Node 版本即可）。
2. 已全局安装并登录 CodeBuddy Code CLI（`@tencent-ai/codebuddy-code`）。
   - 默认在 Windows 下自动查找 `%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\dist\codebuddy.js` 并用当前 Node 拉起（绕过 `reg.exe` 等包装开销）。
   - 其他位置可用环境变量 `CODEBUDDY_BINARY_PATH` 指定，支持 `.js`/`.mjs`/`.cjs` 入口、`.exe` 或 `.cmd` 包装路径。
3. 确保运行 `codebuddy` 时用户登录态与 `.codebuddy` 日志目录可读（若系统/沙箱拦截了凭证文件读取导致报 `Authentication required`，请放行该 CLI 运行）。

## 权限档位与模型选择

| 界面参数 | CLI 实际参数 | 适用场景 |
| --- | --- | --- |
| `read-only`（只读） | `--permission-mode dontAsk --tools Read,Grep,Glob[,ToolSearch,DeferExecuteTool] --strict-mcp-config` | 并行 Code Review、只读排查与平级讨论；开启黑板时可正常读写黑板双向沟通，同时隔绝本机其他外部 MCP |
| `acceptEdits`（编辑放行） | `--permission-mode acceptEdits` | 仅自动放行文件编辑；无头 Bash 仍需审批，非必要不选 |
| `auto`（自动施工，默认） | `--permission-mode auto` | 写代码/跑命令；由 CodeBuddy 内置 AI reviewer 自动审批常规操作，保留本机原有 MCP |
| `bypassPermissions`（完全权限） | `--permission-mode bypassPermissions` | 跳过所有常规工具/命令审批弹窗（保留 CLI 内置 HIGH/CRITICAL 极高危拦截）；需侧边栏权限上限解锁 |

- **官方模型下拉菜单**：侧边栏自动解析 `codebuddy --help` 官方与本地自定义模型，并白名单读取 `~/.codebuddy/models.json` 补全上下文窗口与默认思考强度（绝不读取 API Key/Token），支持搜索过滤、一键刷新和自定义模型 ID 兜底。
- 侧边栏「最高权限上限」（`permissionCeiling`）会强制压低超出的派单权限；调低上限低于默认权限时前端自动钳位。
- **同目录写互斥**：同一 `cwd` 下若有非 worktree 的施工任务正在运行，再派写任务会直接拒绝（提示改用 `read-only` 或 `worktree: true`）；非 Git 目录 `worktree: true` 回退直写前也会二次检查写互斥。只读任务之间不互斥。
- 每个任务强制附带系统提示：禁止进入 plan mode、禁止写计划文件、禁止调用 `ExitPlanMode`。

## 本地构建、测试与部署

```powershell
npm install
npm test
npm run deploy
```

`npm run deploy` 会先执行 `scripts/build-ui.mjs` 生成单文件 `dist/monitor.html`，然后安全同步到 `~/.gemini/config/plugins/agy-whip-codebuddy`（只清理该目录下的 `src/scripts/skills/dist` 子目录并复制清单文件，绝不触碰其他插件），最后安装生产依赖。

部署后在 Antigravity 中：

1. 打开 Customizations（自定义/插件）启用 `agy-whip-codebuddy`（若列表未刷新可重载窗口）。
2. 点击右侧辅助栏 `+` → **CodeBuddy 监工** 打开面板。
3. 在主对话直接说：
   - 「让 CodeBuddy 只读审查一下当前目录的改动」（自动走 `read-only`）
   - 「让 CodeBuddy 修一下 xxx 并跑测试，你负责验收 diff」
   - 面板底部输入整改意见点「发回对话抽鞭子」，或在对话里直接要求返工（走 `codebuddy --resume`）。
4. 多个写任务并行时，在对话中明确要求「用 worktree 并行施工」，主代理会传 `worktree: true`、用 `board_pin` 写契约并在合并验证后清理 worktree。

## 卸载

1. 在 Antigravity Customizations 中关闭/移除该插件。
2. 删除目录 `%USERPROFILE%\.gemini\config\plugins\agy-whip-codebuddy`。
3. 若使用了 Antigravity 管理的 `${PLUGIN_DATA}` 数据目录，可一并删除对应插件数据目录（不影响 `%USERPROFILE%\.codebuddy` 配置和 Codex 监工）。

## 许可、致谢与免责声明

- **二次开发致谢**：本项目基于 **kingrichsound** 开发的开源项目 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)（MIT License）进行二次开发与适配。衷心感谢原作者开源分享如此稳健优雅的工程架构，并以 MIT 协议允许社区进行二次开发与公开发布。
- **开源协议**：本项目沿用 MIT License，见 [LICENSE](./LICENSE)（保留原作者 `Copyright (c) 2026 kingrichsound` 版权声明，并附衍生作者 `Copyright (c) 2026 LanziD`）；打包内联的第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- **非官方免责声明**：本项目为社区个人开源插件，与腾讯 CodeBuddy / WorkBuddy 及 Google Antigravity 官方无关。

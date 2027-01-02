<p align="center">
  <img src="./assets/logo.svg" width="76" height="76" alt="CodeBuddy 监工 Logo" />
</p>

<h1 align="center">CodeBuddy 监工（agy-whip-codebuddy）</h1>

<p align="center">
  让 <strong>Antigravity</strong> 直接调度本机 <strong>CodeBuddy Code CLI</strong>（<code>codebuddy</code> / <code>cbc</code>，<strong>非桌面端应用</strong>）干活的原生插件：<br/>
  主代理拆任务派活、审 <code>git diff</code> 并返工，侧边栏实时看进度、管模型权限、查本地积分消耗、开协作黑板。
</p>

> 基于 **kingrichsound** 的 MIT 开源项目 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex) 二次开发，保留其稳健的后台任务与 Worktree 骨架，将底层引擎替换为 CodeBuddy Code CLI 无头协议。

---

## 界面预览

> 脱敏演示截图，自动跟随 Antigravity 浅色 / 深色主题。

<table>
  <tr>
    <td align="center" width="34%">
      <img src="./assets/preview-models.png" alt="模型下拉选择与权限配置" /><br/>
      <sub><b>模型与权限配置</b>（搜索/最近使用、即选即存、积分胶囊）</sub>
    </td>
    <td align="center" width="33%">
      <img src="./assets/preview-monitor.png" alt="多模型任务监控、上下文长度与实时事件流" /><br/>
      <sub><b>任务监控与动态配置</b>（思考强度适配、上下文长度、多模型并行）</sub>
    </td>
    <td align="center" width="33%">
      <img src="./assets/preview-board.png" alt="协作黑板深色主题" /><br/>
      <sub><b>协作黑板</b>（置顶契约、双向留言流、深色自适应）</sub>
    </td>
  </tr>
</table>

---

## 快速安装

### 1. 准备环境

- **Node.js `>= 20`**
- **Antigravity** 桌面端
- **CodeBuddy Code CLI**（`@tencent-ai/codebuddy-code`，如未安装或未登录，首次打开侧边栏也会自动提示并提供一键复制命令）：
  ```bash
  npm install -g @tencent-ai/codebuddy-code
  codebuddy          # 在终端完成一次登录即可
  ```
  > Windows 自动查找默认 npm 全局目录与 `PATH` 中的 `codebuddy` / `cbc`；特殊安装路径可用环境变量 `CODEBUDDY_BINARY_PATH` 指定。

### 2. 安装插件

**方式一：Git 克隆部署（推荐）**

```bash
git clone https://github.com/LanziD760918602/agy-whip-codebuddy.git
cd agy-whip-codebuddy
npm install
npm run deploy
```

**方式二：从 [Releases](https://github.com/LanziD760918602/agy-whip-codebuddy/releases) 下载压缩包**

解压后在目录内打开终端执行 `npm install && npm run deploy` 即可。

> `npm run deploy` 会自动打包轻量侧边栏界面、同步插件到 `~/.gemini/config/plugins/agy-whip-codebuddy` 并安装精简依赖，不修改宿主配置及其他插件。

---

## 如何在 Antigravity 中使用

### 启用插件

1. 打开 Antigravity 的 **Customizations（自定义 / 插件管理）**，启用 **`agy-whip-codebuddy`**（刚安装未出现时重载一次窗口即可）。
2. 点击右侧辅助栏 **`+` → `CodeBuddy 监工`** 打开侧边栏面板。
3. 面板会自动检测本机 CLI 是否已安装与登录；就绪后点选默认模型、思考强度与权限上限即可（所有设置**即选即存**，下一单自动生效）。

### 日常对话怎么叫它

只有在对话里**明确点名 CodeBuddy / WorkBuddy Code / `cbc`** 时才会触发，平时完全隐身、不消耗额外上下文：

- **只读审查**：`让 CodeBuddy 只读审查一下当前目录的改动，重点检查并发和边界条件。`
- **派活施工 + 验收**：`让 CodeBuddy 实现这个需求并补全测试，完成后你帮我审 git diff 并复跑测试验收。`
- **多任务并行**：支持同时派发任务给多个模型。用法举例：做一个全栈任务，Gemini 主导方向、规划和验收，让 MiniMax M4 负责处理前端任务，让 DeepSeek V4.1 Flash 负责后端任务。
- **平级讨论**：`以只读模式拉 CodeBuddy 一起讨论这个方案的取舍，结论同步到协作黑板。`
- **返工（抽鞭子）**：直接说 `让 CodeBuddy 按这几点意见返工`，或在侧边栏任务卡片底部输入整改要求点 **「发回对话抽鞭子」**。

---

## 核心特性

- **原生零侵入 & 按需触发**：遵循 Antigravity 标准插件与 MCP Apps 协议，不改 `app.asar`；平时零上下文注入，未安装/未登录引导仅在侧边栏按需显示。
- **轻量秒开**：零外部运行时依赖的前端面板（单文件约 220 KB）+ 非阻塞 MCP 握手，打开面板先出状态再后台异步刷新 CLI 与账本。
- **施工 + 会诊双模式**：支持子代理写代码、`--resume` 连续返工、Git Worktree 并行隔离，也支持只读模式通过协作黑板多轮双向讨论。
- **官方模型目录 & 动态配置即选即存**：动态读取 `codebuddy --help`、官方模型名称/倍率与 `~/.codebuddy/models.json` 自定义模型（白名单读取，绝不触碰 Key/Token）；支持多子任务按模型分工与自然语言别名消歧，思考强度与上下文长度（`--context-window`）按所选模型动态适配、不适配时自动回退 CLI 默认。
- **本地积分消耗统计**：顶部胶囊条直接展示本机 CLI 账本（`~/.codebuddy/projects/*/*.jsonl`）精确去重后的今日 / 近 7 日积分消耗，以及单任务积分与缓存命中率。
- **稳健运行 & 自动查更新**：后台双 fork 脱离宿主（重开面板不中断任务）、事件驱动唤醒、权限上限锁 + 同目录写互斥，并每 6 小时静默检查 GitHub Releases 新版本（可设 `CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK=1` 关闭）。

---

## 权限档位与工作区规则

| 界面档位 | 底层 CLI 参数 | 适用场景 |
| --- | --- | --- |
| `只读`（`read-only`） | `--permission-mode dontAsk --tools Read,Grep,Glob[,黑板] --strict-mcp-config` | 只读审查、排查与平级讨论；可读写黑板，隔绝本机其他外部 MCP |
| `常规编辑`（`acceptEdits`） | `--permission-mode acceptEdits` | 自动放行常规文件编辑，无头 Shell 仍受限 |
| `自动审批`（`auto`，默认） | `--permission-mode auto` | 日常写代码与跑测试，由 CLI 内置 AI 自动审批常规操作 |
| `完全权限`（`bypassPermissions`） | `--permission-mode bypassPermissions` | 跳过常规审批（保留 CLI HIGH/CRITICAL 防护）；需调高侧边栏权限上限 |

- **权限上限锁**：侧边栏设定的「最高权限上限」在派单与后台 Runner 两端强制兜底，超限自动降级。
- **同目录写互斥**：同一目录最多同时跑一个非 worktree 写任务；多写并行请开启 `worktree: true`，只读任务可任意并行。
- **工作区（`cwd`）规则**：派单强制传入绝对路径，默认与当前 Antigravity 工作区一致；非完全权限下跨多目录时自动拆单共用黑板，完全权限下保持当前工作区即可。

---

## 常见问题（FAQ）

<details>
<summary><b>1. 提示「CLI 未安装」或「未找到 CodeBuddy Code CLI」怎么办？</b></summary>

侧边栏引导卡会直接给出可一键复制的安装命令（Windows PowerShell 受限时可展开使用 `npm.cmd` 版本）。确认终端能运行 `codebuddy --version` 后点击「重新检测」即可；若安装在非标准路径，可设置系统环境变量 `CODEBUDDY_BINARY_PATH` 指向 `codebuddy.js` / `codebuddy.exe` / `codebuddy` 并重启 Antigravity。
</details>

<details>
<summary><b>2. 提示「CLI 未登录」或报错 <code>Authentication required</code> 怎么办？</b></summary>

在终端运行 `codebuddy` 按提示完成登录，确认可正常对话后回到侧边栏点「重新检测」即可。
</details>

<details>
<summary><b>3. 升级 CodeBuddy CLI 后新模型没出现怎么办？</b></summary>

点击侧边栏设置区右上角的 **「刷新模型」** 即可立即重新拉取（内存缓存默认 5 分钟）。
</details>

<details>
<summary><b>4. 如何更新或卸载插件？</b></summary>

- **更新**：先结束所有任务并备份工作树，停用插件，把原安装目录改名备份（部署会拒绝覆盖已有目录），再在仓库目录运行 `git pull && npm install && npm run deploy`，然后在 Antigravity 插件管理中关闭再重新开启 `agy-whip-codebuddy`（或重载窗口）重启后台 MCP 进程。
- **卸载**：在 Antigravity Customizations 中禁用/移除 `agy-whip-codebuddy`，并删除 `~/.gemini/config/plugins/agy-whip-codebuddy`（不会影响 `~/.codebuddy` 及其他插件）。
</details>

---

## 本地开发与测试

```bash
npm test               # 运行全部自动化测试（纯本地 fake CLI，不消耗额度）
npm run build:ui       # 重新打包侧边栏 dist/monitor.html
npm run preview:assets # 一键重新生成 README 3 张高清脱敏预览图（详见 docs/readme-preview/）
npm run deploy         # 构建并同步部署到本地 Antigravity 插件目录
```

---

## 许可、致谢与免责声明

- **二次开发致谢**：本项目基于 **kingrichsound** 开发的开源项目 [kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)（MIT License）进行二次开发与适配。衷心感谢原作者开源分享稳健优雅的工程架构。
- **开源协议**：沿用 MIT License，见 [LICENSE](./LICENSE)（保留原作者 `Copyright (c) 2026 kingrichsound` 版权声明，并附衍生作者 `Copyright (c) 2026 LanziD`）；第三方组件许可声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- **非官方免责声明**：本项目为社区个人开源插件，与腾讯 CodeBuddy / WorkBuddy 及 Google Antigravity 官方无关。

## 团队调度与恢复（0.3.0）

用户明确指定 CodeBuddy 协作时，简单任务沿用单任务流程。复杂任务优先使用 codebuddy_batch。主控负责决策、证据核对和测试，工具只按依赖与预算执行。未授权禁止开工、发布、外发资料或使用付费模型。

1. 首派前、恢复和定时唤醒时用无界面的 `codebuddy_status(include_context=true)` 核对宿主对话 ID、默认配置和权限上限，按宿主要求传 session_id。标识缺失或不符时停止并核对。需要核对模型精确 ID 时加 `include_models=true`。仅用户明确要求查看监工面板时调用 `open_codebuddy_monitor`。确认项目绝对路径后查 codebuddy_batch 的 status，已有活动批次须核对身份和工作区再续跑。同一对话一次一个批次。多个独立项目可用独立对话或分别用单任务接口并行。无 Git 时只读可组队，写任务按目录串行，禁止假设有快照保护。
2. create 传 session_id、全新 batch_id、cwd、model、parallel、minutes、retries 和按拓扑顺序排列的 tasks。每项有 role、prompt，可加 depends 数组。写角色明确列出互斥的仓库相对文件 files，使用 acceptEdits。其他角色只读。复审用 review_of 指定写角色，工具自动加入依赖。先在黑板固定接口约定、验收标准与禁区。根据独立工作数量选择并发，默认 4，需要十路时指定 10。先用小批确认资源和结果，随后扩量。不得为凑数派工。
3. 每次变更带最新 revision 和原 batch_id。advance 派满就绪角色。用 codebuddy_status 按 job 等待并检查结果、实际 diff、测试和黑板，逐项 accept 附 note 记录证据。写角色 accept 冻结交付版本，复审另行验收。每验收一项就 advance 补位。需要返工时用 rework 加 role、note 续接原会话，重审关联结果。已启动的下游不可静默作废。失败时继续独立分支，禁止跳过失败依赖。
4. 有写入时必须先核查所有交付和授权，再 integrate 到原干净仓库。主控在用户项目执行约定测试、检查状态与实际差异，通过才 finish 并在 note 提供命令与结果。只读批次直接凭证据 finish。未通过保留工作树和补丁，报告失败，另开修复批次前先核对现场。禁止自动提交、推送、覆盖或清理用户文件。
5. 断线或响应丢失先 status，按 job 核对既有轮次。遇 uncertain、check-integration、基准漂移、超时、权限或模型变化、连续无进展时停止自动写入并报告。用户叫停立即 cancel 后查询至 cancelled。终态停止跟进。支持同线程唤醒且已获授权时可按预算跟进，先重新核对身份、目录、任务、工具、模型与时间；否则当前回合持续等待或在原会话手动恢复。绝不承诺离线唤醒。

文件清单限制自动集成范围，Git 工作树不能隔离系统访问。仅在可信项目上使用。时间预算按批次计算，返工上限按角色计算，均不等于计费封顶。

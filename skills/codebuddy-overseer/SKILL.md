---
name: codebuddy-overseer
description: >-
  On-demand overseer workflow for delegating coding, refactoring, debugging,
  testing, read-only code review, or peer discussion tasks to the local CodeBuddy
  Code CLI (WorkBuddy Code CLI, command `codebuddy` / `cbc`) via this plugin's
  MCP tools and sidebar monitor. Trigger ONLY when the user explicitly asks to
  send a task to or use CodeBuddy / WorkBuddy Code CLI / cbc, follow up
  (返工/抽鞭子) on an existing CodeBuddy job, hold a peer discussion with
  CodeBuddy, or open the CodeBuddy 监工 monitor panel. Never trigger proactively
  on ordinary tasks when the user does not mention CodeBuddy or WorkBuddy Code
  CLI. Refers ONLY to the CodeBuddy CLI, NOT the WorkBuddy desktop application.
---

# CodeBuddy Overseer Workflow

## 团队调度与恢复（0.3.0）

用户明确指定 CodeBuddy 协作时，简单任务沿用单任务流程。复杂任务优先使用 codebuddy_batch。主控负责决策、证据核对和测试，工具只按依赖与预算执行。未授权禁止开工、发布、外发资料或使用付费模型。

1. 首派前、恢复和定时唤醒时用无界面的 `codebuddy_status(include_context=true)` 核对宿主对话 ID、默认配置和权限上限，按宿主要求传 session_id。标识缺失或不符时停止并核对。需要核对模型精确 ID 时加 `include_models=true`。仅用户明确要求查看监工面板时调用 `open_codebuddy_monitor`。确认项目绝对路径后查 codebuddy_batch 的 status，已有活动批次须核对身份和工作区再续跑。同一对话一次一个批次。多个独立项目可用独立对话或分别用单任务接口并行。无 Git 时只读可组队，写任务按目录串行，禁止假设有快照保护。
2. create 传 session_id、全新 batch_id、cwd、model、parallel、minutes、retries 和按拓扑顺序排列的 tasks。每项有 role、prompt，可加 depends 数组。写角色明确列出互斥的仓库相对文件 files，使用 acceptEdits。其他角色只读。复审用 review_of 指定写角色，工具自动加入依赖。先在黑板固定接口约定、验收标准与禁区。根据独立工作数量选择并发，默认 4，需要十路时指定 10。先用小批确认资源和结果，随后扩量。不得为凑数派工。
3. 每次变更带最新 revision 和原 batch_id。advance 派满就绪角色。用 codebuddy_status 按 job 等待并检查结果、实际 diff、测试和黑板，逐项 accept 附 note 记录证据。写角色 accept 冻结交付版本，复审另行验收。每验收一项就 advance 补位。需要返工时用 rework 加 role、note 续接原会话，重审关联结果。已启动的下游不可静默作废。失败时继续独立分支，禁止跳过失败依赖。
4. 有写入时必须先核查所有交付和授权，再 integrate 到原干净仓库。主控在用户项目执行约定测试、检查状态与实际差异，通过才 finish 并在 note 提供命令与结果。只读批次直接凭证据 finish。未通过保留工作树和补丁，报告失败，另开修复批次前先核对现场。禁止自动提交、推送、覆盖或清理用户文件。
5. 断线或响应丢失先 status，按 job 核对既有轮次。遇 uncertain、check-integration、基准漂移、超时、权限或模型变化、连续无进展时停止自动写入并报告。用户叫停立即 cancel 后查询至 cancelled。终态停止跟进。支持同线程唤醒且已获授权时可按预算跟进，先重新核对身份、目录、任务、工具、模型与时间；否则当前回合持续等待或在原会话手动恢复。绝不承诺离线唤醒。

文件清单限制自动集成范围，Git 工作树不能隔离系统访问。仅在可信项目上使用。时间预算按批次计算，返工上限按角色计算，均不等于计费封顶。


Use this skill ONLY when the user explicitly asks to send a task to or use
**CodeBuddy** / **WorkBuddy Code** (CLI `codebuddy`/`cbc`, **NOT the WorkBuddy
desktop application**), follow up (返工/抽鞭子) on an existing CodeBuddy job,
hold a peer discussion with CodeBuddy, or open the CodeBuddy 监工 monitor panel.
Do NOT proactively use this plugin on ordinary tasks when the user has not
explicitly requested CodeBuddy / WorkBuddy Code CLI.

使用本插件挂载的 MCP 工具。Antigravity 会按插件安装目录名给工具加命名空间（如 `agy-whip-codebuddy`），在当前工具列表中按下方工具短名查找即可。插件为每次任务独立拉起无头进程 `codebuddy -p --input-format stream-json --output-format stream-json`，返工用 `--resume` 续接同一 CLI 会话，每次任务强制应用侧边栏权限上限，并通过文件信号实时汇报进度。

## Mounted MCP Tools

- 打开面板、派单、查询时都传当前 Antigravity 会话 ID（`<user_information>` 里的 `Conversation ID`）作为 `session_id`，保证侧边栏与黑板按当前会话隔离。
- 通过 `codebuddy_status(session_id=<Conversation ID>, include_context=true)` 核对 `structuredContent.activeSessionId`。
- 首派前、恢复、检查权限上限、选模型和定时唤醒时，一律用上述无界面核验。会话 ID 缺失或不符时停止派工并核对，禁止猜最近活跃会话。仅查模型表时加 `include_models=true`。定时检查可带 `job_id` 查看 Runner 存活状态和最近心跳。
- 仅当用户明确要求打开或查看监工面板时调用 `open_codebuddy_monitor(session_id=<Conversation ID>)`。
- `codebuddy_dispatch`：新起一个 CodeBuddy 任务。入参：
  - `prompt`（必填，结构化任务书）、`session_id`（必填，当前 Conversation ID）、`cwd`（**必填绝对路径**，按下方「Workspace Selection Rules」传入，严禁省略或传相对路径）
  - `title`、`agent_name`（角色名）、`enable_board`（默认 true）
  - `permission_mode`（4 档，省略时用侧边栏默认权限，并受侧边栏权限上限约束）：
    - `read-only`：只读审查/讨论（CLI `dontAsk` + `Read,Grep,Glob` + `--strict-mcp-config`）。带黑板时额外放行 `ToolSearch`/`DeferExecuteTool` 与黑板 MCP 工具，因此**只读 worker 也能读写黑板进行双向沟通**，同时隔绝本机其他带写能力的外部 MCP。
    - `acceptEdits`：自动放行文件编辑，无头 Bash 仍需审批（非必要不用）。
    - `auto`：默认施工档，AI 自动审批常规写/Bash 请求，保留本机原有 MCP。
    - `bypassPermissions`：完全权限档，传给 CLI `--permission-mode bypassPermissions`（跳过常规审批，保留 CLI 内置 HIGH/CRITICAL 极高危防护）。仅在用户明确要求且侧边栏「最高权限上限」已调到 `bypassPermissions` 时可用，否则会被上限降级。
  - `model`、`reasoning_effort`（`minimal|low|medium|high|xhigh|max`）：仅在用户要求临时覆盖时传；省略即使用侧边栏默认（默认留空 = 跟随 CodeBuddy CLI 默认模型与强度）。侧边栏模型下拉菜单可实时刷新 CLI 官方与本地自定义模型，也可输入自定义模型 ID 兜底。
  - `context_window`（可选，透传 `--context-window`）：如 `300k`、`600k`、`1m`、`max` 或正整数字符串；仅在用户明确要求临时覆盖上下文长度时传，省略即沿用侧边栏默认（目标模型不适配时后端自动回退 CLI 默认）。
  - `max_turns`（可选整数 1–200）：透传 `--max-turns`，限制单轮最大代理循环轮数，适合防止开放式讨论或探索失控。
  - `autocompact`（可选字符串，最大 32 字符）：非空且非 `"auto"` 时透传 `--autocompact`（如上下文阈值配置）；默认不传跟随 CLI。
  - `worktree`（默认 false）：为 true 时从仓库 `HEAD` 创建独立 detached worktree 施工，适合多个写任务并行。
  - `wait_seconds`（默认取设置，通常 25，上限 50）。
- `codebuddy_whip`：在已有任务上返工或发起下一轮讨论（底层 `codebuddy --resume <cbSessionId>`）。入参 `job_id`、`session_id`、`prompt`，可选 `permission_mode`、`model`、`reasoning_effort`、`context_window`（可选，透传 `--context-window`）、`max_turns`、`autocompact`、`wait_seconds`。任务仍在运行时不能返工，需先完成或中止。`session_id` 与任务所属会话不一致（或任务开了黑板却漏传 `session_id`）时会返回明确报错，不会误当作任务不存在。
- `codebuddy_status`：读取任务状态、最终回复、`git diff --stat` 与 `changed_files`（含 `??` 新建未跟踪文件列表）。默认省略 `job_id` 列出最近任务，核验模式下只返回摘要；可传 `wait_seconds` 短等。
- `codebuddy_trace(job_id, session_id, types?, offset?, limit?)`：按需读取带时间戳的执行事件。核查执行过程时传 `types: ["cmd","patch","tool","search","error"]`；用返回的 `next_offset` 作为下一页 `offset`（`limit` 默认 30，最大 100）。深度思考阶段会产生节流后的 `think` 事件，可用于确认长思考未卡死。
- `codebuddy_abort(job_id, session_id, reason?)`：向后台 Runner 发送急停信号并杀掉 CodeBuddy 子进程树，`reason` 会保留在任务错误信息中。
- `codebuddy_worktree_cleanup(job_id, session_id, force?)`：主代理合并并验证完成果后清理终态任务的独立 worktree。只有用户明确授权丢弃未提交改动时才传 `force: true`。
- 黑板：`board_pin(session_id, key, title, content)` 发布共享契约；`board_read(session_id, since_seq?, limit?)` 读契约与消息；`board_post(session_id, body, type?, to?, from?)` 发消息（`type` 可取 `note|contract|question|blocker|handoff|review`）；`board_clear(...)` 清理。所有黑板调用都必须带当前 `session_id`。

## Workspace Selection Rules（工作区选择与跨目录拆分规则）

派单前先通过 `codebuddy_status(session_id=<Conversation ID>, include_context=true)` 确认当前默认权限与权限上限（判断本次有效权限是否为完全权限 `bypassPermissions`），再按以下 4 条规则选择 `cwd`：

1. **规则 1｜默认同工作区（基础原则）**：`cwd` 为必填绝对路径，默认优先传入 `<user_information>` 中的当前 Antigravity 对话工作区（`Active Workspaces` / `Command Working Directory`），保持双方处于同一工作区。
2. **规则 2｜单外部目标显式指定工作区（仅未开启完全权限时适用）**：在受限权限档（`read-only` / `acceptEdits` / `auto`）下，若任务明确只针对当前对话工作区之外的**单一特定目录**（例如独立配置目录或另一个项目目录），可在明确说明目标目录的前提下，将 `cwd` 设为该目标目录的绝对路径。
3. **规则 3｜跨多目录拆单分派（仅未开启完全权限时适用）**：在受限权限档下（尤其 `read-only` 严格锁死在 `cwd` 内，即便 `--add-dir` 也无法跨目录读取），若一个需求同时涉及**多个不同目录/工作区**，不要硬塞进同一个 `cwd`：
   - 默认在**当前同一个 Antigravity 主对话内**按目录边界拆分为多个独立的 CodeBuddy 派发任务（不同 `job_id` / `agent_name`，各自独立的 CLI 会话），分别传入各自对应的 `cwd`；
   - 所有拆出的子任务共用当前 `session_id` 与**协作黑板**（`board_pin` 定契约、`board_post` 交接结果），最后由主代理统一整合验收（无需用户另开窗口；若需彻底隔离上下文也可由用户自行分对话执行）。
4. **规则 4｜完全权限极简规则（开启 `bypassPermissions` 时适用）**：当本次任务以完全权限（`bypassPermissions`）执行时，**仅遵守规则 1**——`cwd` 固定保持为当前 Antigravity 对话所选工作区，无需为跨目录读写切换 `cwd` 或按目录拆单，直接让 CodeBuddy 凭绝对路径访问其他目标目录即可。（仅当明确需要对某个外部 Git 仓库开启 `worktree: true` 或在侧边栏采集该外部仓库的 `git diff` 时，才说明后切至该外部仓库根。）

## Multi-Model Routing Rules（多模型分派规则）

1. **默认不乱换**：用户未提模型时，严禁传 `model` 或 `include_models: true`，直接沿用侧边栏默认模型。
2. **用户点名模型 → 查表精准分派**：用户明确指定模型（含多子任务异构分派，如前端用 A 模型、后端用 B 模型）时，先调 `codebuddy_status(session_id=<Conversation ID>, include_context=true, include_models=true)` 查精确 ID（严禁自己跑 shell `codebuddy --help` 猜），再分别调 `codebuddy_dispatch` 传准确 `model`（同仓库多写者配 `worktree: true` 与 `board_pin` 契约）；官方与本地自定义同名时默认选官方，除非用户明确指定本地模型。
3. **用户授权自主搭配 → 看定位与倍率选型**：仅当用户明确要求按任务专长帮忙挑/搭配模型时，调 `codebuddy_status(session_id=<Conversation ID>, include_context=true, include_models=true)` 参考官方定位（描述）与积分倍率（credits）选型，并在派单说明中向用户明示所选模型与倍率。
4. **强度与上下文不擅自指定**：除非用户明确指定思考强度（`reasoning_effort`）或上下文长度（`context_window`），严禁主 Agent 擅自传这两个参数（省略即沿用侧边栏默认；目标模型不适配时后端会自动回退为 CLI 默认并在 note 中说明）。

## 并发写冲突规则

- 同一个 `cwd` 下，非 worktree 且非只读的运行中任务最多一个：重复派单会被拒绝并返回 `同一工作目录已有施工任务正在运行`。
- 遇到冲突：等前一个任务完成，或改用 `permission_mode: "read-only"`（只读并行），或改用 `worktree: true`（在 git 仓库里隔离施工）。
- 非 Git 目录下 `worktree: true` 会跳过隔离并回退直写原目录；Runner 会在实际开工前按回退后的目录二次检查写互斥，冲突时直接判失败而不并发覆盖。

## Parallel Delegation

1. 拆分独立工作面，用 `board_pin` 写清接口契约、文件归属与各自验证命令。
2. 用相同 `session_id`、不同 `agent_name`、`wait_seconds: 0` 并行派发。多个写者传 `worktree: true`（非 git 目录与只读任务会自动跳过 worktree）；不同子任务可按 Multi-Model Routing Rules 分别传入不同 `model`。任务书里提醒 worker 先读黑板契约，完成后发 `handoff`，有疑问发 `question` 或 `blocker` 给 `overseer`。
3. 需要同时等待多个任务时，用返回的 `<waiter-path>` 与 `<data-dir>` 合并成一条命令（`--jobs id1:0,id2:0 --mode any|all`）。也可追加 `--board-session <Conversation ID> --board-since <seq>` 在收到给 overseer 的新消息/提问/阻塞时唤醒；收到 `board_alert` 后读黑板处理并推进游标。
4. 黑板留言是异步的，不会自动唤醒已空闲的 worker。需要空闲 worker 响应留言时，用 `codebuddy_whip` 带上它的 `job_id` 让它读黑板。自动 handoff 默认最多 2 跳、硬上限 3 跳，到顶由主代理接手或向用户报告阻塞。
5. 主代理逐个检查各 worktree 的改动（注意新建未跟踪文件只在 `changedFiles` 中出现，不在 `git diff` 正文里）、合并回原仓库并亲自验证后，调用 `codebuddy_worktree_cleanup`。

## Wait for Completion

1. 若 `codebuddy_dispatch` 或 `codebuddy_whip` 返回 `status: running`，从返回文本复制完整的 `node .../scripts/wait-job.mjs --data-dir ... --job ... --whip ...` 命令（whip 数字对应当前轮次）。
2. 用 Antigravity 的 `run_command` 后台运行该命令，参数 `WaitMsBeforeAsync=500`、`NotificationTimeoutSeconds=600`。
3. 停止调用其他工具，等待 Antigravity 的反应式完成通知。
4. 收到终态通知后只调用一次 `codebuddy_status(job_id, session_id)` 读取最终结果。本插件没有 keepalive 输出，无需处理 `{"keepalive":1}`。
5. **超时续等协议（退出码 2）**：`wait-job.mjs` 超时退出码为 2 时，stderr 末尾会附带仍在运行任务的摘要（已运行秒数、最后心跳时间、最新一条事件文本）。先读这段摘要，必要时用一次 `codebuddy_status(job_id, session_id)` 或 `codebuddy_trace` 核实：
   - 心跳/事件在推进（包括长思考的 `think` 事件）→ 说明仍在正常干活，**重新运行同一条 wait-job 命令继续等**，不要急停或重复派单。
   - 心跳明显停滞或状态已是终态 → 状态为终态直接读结果；确认 Runner 已死再考虑 `codebuddy_abort` 后重派。
   - 长流程可设 `max_turns` 收敛单轮范围，或拆小任务分阶段派发。

## Choose the Right Track

### Track A: Read-Only Code Review / Investigation（只读审查/排查）
1. 按「Workspace Selection Rules」确定绝对路径 `cwd`（单外部目录显式指定，跨多目录则拆单共用黑板）、要查的文件、关注点和「严禁修改任何文件」的要求；多个独立排查点可用不同 `agent_name` 并行派发。
2. 调 `codebuddy_dispatch` 传 `permission_mode: "read-only"` 与绝对路径 `cwd`。只读任务不写文件，无需 `worktree`；开启黑板（默认）时只读 worker 仍可正常 `board_read` / `board_post`。
3. 未完成时按上面「Wait for Completion」等待。
4. 自己对照源码核实关键结论，向用户给出按优先级排序的简要总结。**用户没让修就停在这里，不要直接改文件。**

### Track B: Implementation / Refactoring / Bug Fixing（施工/修 Bug）
1. **先读后派**：主代理先自己读相关代码，写清任务书（目标、范围/涉及文件、约束、验证命令）。
2. **派单**：按「Workspace Selection Rules」确定绝对路径 `cwd`，调 `codebuddy_dispatch`（`permission_mode` 省略即 `auto`），带清晰 `title` 和 `cwd`；多个写者并行时加 `worktree: true` 并 `board_pin` 契约。未完成时按上面流程后台等待。
3. **独立验收**：绝不盲信 CodeBuddy 自报结果。主代理亲自审 `git diff` 和 `changed_files`（worktree 任务到返回的 `worktreePath` 里审，别漏掉 `??` 新文件）、读改动文件并亲自跑测试/构建/lint。
4. **有限返工（Bounded Whip）**：发现问题用 `codebuddy_whip` 给出具体文件/行号、报错输出与验收标准；后台轮次继续用 wait-job 等待。
   - **止损线**：最多返工 **2–3 轮**（`whip_count <= 3`）。3 轮仍不过就停止抽鞭子，改由主代理自己接手修或向用户说明卡点。
5. **收尾合并**：worktree 成果由主代理合并回原仓库、验证通过后调 `codebuddy_worktree_cleanup`。
6. **交付**：向用户说明改了什么、返工了几轮、验证证据是什么。

### Track C: Peer Discussion / Bidirectional Collaboration（平级会诊 / 双向讨论）

适合架构评审、方案对拍、交叉审查或需要 CodeBuddy 主动向你提问的多轮讨论，而不是单向派活：

1. **发起会诊**：以 `permission_mode: "read-only"` 派单（只读会诊同时支持黑板，不会改文件；只有讨论结论需要 CodeBuddy 直接落地修改时才改用 `auto` 并确保无同目录写冲突）。`prompt` 写明背景、争议点、希望它给出的判断，并要求它先 `board_read`、有疑问用 `board_post`（`type: "question"`，`to: "overseer"`）提问。可给较大的思考强度（如 `reasoning_effort: "high"`）和合理的 `max_turns`。
2. **定锚契约与议题**：主代理先用 `board_pin` 写下议题边界、已知事实和决策约束，避免多轮讨论跑偏。
3. **边等边聊（双向唤醒）**：
   - 主代理等待时，把 `wait-job.mjs` 加上 `--board-session <Conversation ID> --board-since <当前seq>` 一起运行（与 `--job` 可同时传），这样 CodeBuddy 在黑板给 `overseer` 发问题/阻塞时会提前唤醒你（输出 `board_alert`）。
   - 被 `board_alert` 唤醒后：调 `board_read(session_id, since_seq)` 读新消息 → 直接用 `board_post(session_id, body, to: "<worker角色名>", type: "note"|"review")` 回复 → 更新 `--board-since` 游标后继续等待。
   - **注意**：CodeBuddy 只在进程活着运行本轮时看黑板；如果它的本轮已经结束（`completed`），黑板留言不会自动唤醒它。此时用 `codebuddy_whip(job_id, session_id, prompt: "请读取黑板最新回复并继续讨论，把结论写到黑板")`（底层 `--resume` 保留完整讨论记忆）开启下一轮。
4. **收敛结论**：讨论达到一致或轮次到顶（建议 2–3 轮）后，用 `codebuddy_whip` 让它输出一份最终结论摘要；主代理综合双方观点向用户汇报，需要转入施工时再切到 Track B。

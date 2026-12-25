---
name: codebuddy-overseer
description: >-
  On-demand overseer workflow for delegating coding, refactoring, debugging,
  testing, or read-only code review tasks to the local CodeBuddy Code CLI
  (WorkBuddy Code CLI, command `codebuddy` / `cbc`) via this plugin's MCP tools
  and sidebar monitor. Trigger ONLY when the user explicitly asks to use
  CodeBuddy / WorkBuddy Code CLI / cbc for a task, follow up (返工/抽鞭子) on an
  existing CodeBuddy job, or open the CodeBuddy 监工 monitor panel. Refers ONLY
  to the CodeBuddy CLI, NOT the WorkBuddy desktop application. Stay completely
  inactive when the user does not mention CodeBuddy / WorkBuddy Code CLI.
---

# CodeBuddy Overseer Workflow

仅在用户明确要求使用 **CodeBuddy**、**WorkBuddy Code**（指 CLI `codebuddy`/`cbc`，**不是 WorkBuddy 桌面版应用**）、**cbc** 派活、返工/抽鞭子、审查，或要求打开 CodeBuddy 监工面板时使用本技能。用户没点名 CodeBuddy 时不要主动调用本插件工具。

使用本插件挂载的 MCP 工具。Antigravity 会按插件安装目录名给工具加命名空间（如 `agy-whip-codebuddy`），在当前工具列表中按下方工具短名查找即可。插件为每次任务独立拉起无头进程 `codebuddy -p --input-format stream-json --output-format stream-json`，返工用 `--resume` 续接同一 CLI 会话，每次任务强制应用侧边栏权限上限，并通过文件信号实时汇报进度。

## Mounted MCP Tools

- 打开面板、派单、查询时都传当前 Antigravity 会话 ID（`<user_information>` 里的 `Conversation ID`）作为 `session_id`，保证侧边栏与黑板按当前会话隔离。
- `open_codebuddy_monitor`：打开或刷新侧边栏「CodeBuddy 监工」面板。入参 `session_id`、可选 `job_id`。
  - 首次准备派单前建议先调用一次 `open_codebuddy_monitor(session_id=<Conversation ID>)` 绑定侧边栏面板；用户想看实时进度时也调它。
- `codebuddy_dispatch`：新起一个 CodeBuddy 任务。入参：
  - `prompt`（必填，结构化任务书）、`session_id`（必填，当前 Conversation ID）
  - `title`、`cwd`（工作目录绝对路径，默认进程 cwd）、`agent_name`（角色名）、`enable_board`（默认 true）
  - `permission_mode`：`read-only`（只读审查/排查，走 `dontAsk` + `Read,Grep,Glob`，不写文件）、`auto`（默认施工档，AI 自动审批需要确认的 Bash/编辑）、`acceptEdits`（仅自动放行文件编辑，无头 Bash 仍需审批，非必要不用）。省略时用侧边栏默认权限，并受侧边栏权限上限约束。
  - `model`、`reasoning_effort`（`minimal|low|medium|high|xhigh|max`）：仅在用户要求临时覆盖时传；省略即使用侧边栏默认（默认留空 = 跟随 CodeBuddy CLI 默认模型与强度）。
  - `worktree`（默认 false）：为 true 时从仓库 `HEAD` 创建独立 detached worktree 施工，适合多个写任务并行。
  - `wait_seconds`（默认取设置，通常 25，上限 50）。
- `codebuddy_whip`：在已有任务上返工（底层 `codebuddy --resume <cbSessionId>`）。入参 `job_id`、`session_id`、`prompt`，可选 `permission_mode`、`model`、`reasoning_effort`、`wait_seconds`。任务仍在运行时不能返工，需先完成或中止。
- `codebuddy_status`：读取任务状态、最终回复与冻结的 `git diff --stat`。省略 `job_id` 列出最近任务；可传 `wait_seconds` 短等。
- `codebuddy_trace(job_id, session_id, types?, offset?, limit?)`：按需读取带时间戳的执行事件。核查执行过程时传 `types: ["cmd","patch","tool","search","error"]`；用返回的 `next_offset` 作为下一页 `offset`（`limit` 默认 30，最大 100）。
- `codebuddy_abort(job_id, session_id, reason?)`：向后台 Runner 发送急停信号并杀掉 CodeBuddy 子进程树。
- `codebuddy_worktree_cleanup(job_id, session_id, force?)`：主代理合并并验证完成果后清理终态任务的独立 worktree。只有用户明确授权丢弃未提交改动时才传 `force: true`。
- 黑板：`board_pin(session_id, key, title, content)` 发布共享契约；`board_read(session_id, since_seq?, limit?)` 读契约与消息；`board_post(session_id, body, type?, to?, from?)` 发消息（`type` 可取 `note|contract|question|blocker|handoff|review`）；`board_clear(...)` 清理。所有黑板调用都必须带当前 `session_id`。

## 并发写冲突规则

- 同一个 `cwd` 下，非 worktree 且非只读的运行中任务最多一个：重复派单会被拒绝并返回 `同一工作目录已有施工任务正在运行`。
- 遇到冲突：等前一个任务完成，或改用 `permission_mode: "read-only"`（只读并行），或改用 `worktree: true`（在 git 仓库里隔离施工）。

## Parallel Delegation

1. 拆分独立工作面，用 `board_pin` 写清接口契约、文件归属与各自验证命令。
2. 用相同 `session_id`、不同 `agent_name`、`wait_seconds: 0` 并行派发。多个写者传 `worktree: true`（非 git 目录与只读任务会自动跳过 worktree）。任务书里提醒 worker 先读黑板契约，完成后发 `handoff`，有疑问发 `question` 或 `blocker` 给 `overseer`。
3. 需要同时等待多个任务时，用返回的 `<waiter-path>` 与 `<data-dir>` 合并成一条命令（`--jobs id1:0,id2:0 --mode any|all`）。也可追加 `--board-session <Conversation ID> --board-since <seq>` 在收到给 overseer 的新消息/提问/阻塞时唤醒；收到 `board_alert` 后读黑板处理并推进游标。
4. 黑板留言是异步的，不会自动唤醒已空闲的 worker。需要空闲 worker 响应留言时，用 `codebuddy_whip` 带上它的 `job_id` 让它读黑板。自动 handoff 默认最多 2 跳、硬上限 3 跳，到顶由主代理接手或向用户报告阻塞。
5. 主代理逐个检查各 worktree 的改动、合并回原仓库并亲自验证后，调用 `codebuddy_worktree_cleanup`。

## Wait for Completion

1. 若 `codebuddy_dispatch` 或 `codebuddy_whip` 返回 `status: running`，从返回文本复制完整的 `node .../scripts/wait-job.mjs --data-dir ... --job ... --whip ...` 命令（whip 数字对应当前轮次）。
2. 用 Antigravity 的 `run_command` 后台运行该命令，参数 `WaitMsBeforeAsync=500`、`NotificationTimeoutSeconds=600`。
3. 停止调用其他工具，等待 Antigravity 的反应式完成通知。
4. 收到终态通知后只调用一次 `codebuddy_status(job_id, session_id)` 读取最终结果。若 wait-job 以退出码 2 超时退出，用 `codebuddy_status` 查一次，若仍在运行则重新起同一个等待命令。本插件没有 keepalive 输出，无需处理 `{"keepalive":1}`。

## Choose the Right Track

### Track A: Read-Only Code Review / Investigation（只读审查/排查）
1. 明确 `cwd`、要查的文件、关注点和「严禁修改任何文件」的要求；多个独立排查点可用不同 `agent_name` 并行派发。
2. 调 `codebuddy_dispatch` 传 `permission_mode: "read-only"`。只读任务不写文件，无需 `worktree`。
3. 未完成时按上面「Wait for Completion」等待。
4. 自己对照源码核实关键结论，向用户给出按优先级排序的简要总结。**用户没让修就停在这里，不要直接改文件。**

### Track B: Implementation / Refactoring / Bug Fixing（施工/修 Bug）
1. **先读后派**：主代理先自己读相关代码，写清任务书（目标、范围/涉及文件、约束、验证命令）。
2. **派单**：调 `codebuddy_dispatch`（`permission_mode` 省略即 `auto`），带清晰 `title` 和 `cwd`；多个写者并行时加 `worktree: true` 并 `board_pin` 契约。未完成时按上面流程后台等待。
3. **独立验收**：绝不盲信 CodeBuddy 自报结果。主代理亲自审 `git diff`（worktree 任务到返回的 `worktreePath` 里审）、读改动文件并亲自跑测试/构建/lint。
4. **有限返工（Bounded Whip）**：发现问题用 `codebuddy_whip` 给出具体文件/行号、报错输出与验收标准；后台轮次继续用 wait-job 等待。
   - **止损线**：最多返工 **2–3 轮**（`whip_count <= 3`）。3 轮仍不过就停止抽鞭子，改由主代理自己接手修或向用户说明卡点。
5. **收尾合并**：worktree 成果由主代理合并回原仓库、验证通过后调 `codebuddy_worktree_cleanup`。
6. **交付**：向用户说明改了什么、返工了几轮、验证证据是什么。

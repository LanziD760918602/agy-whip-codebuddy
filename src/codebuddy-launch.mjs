import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BOARD_SERVER_NAME = "codebuddy_board";
export const BOARD_TOOL_NAMES = ["board_read", "board_post", "board_pin"]
  .map((name) => `mcp__${BOARD_SERVER_NAME}__${name}`);

export const PERMISSION_MODES = ["read-only", "acceptEdits", "auto", "bypassPermissions"];

export function isRegularFile(filePath) {
  try {
    return Boolean(filePath && fs.statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

export function normalizePermissionMode(value, fallback = "auto") {
  const mode = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (!PERMISSION_MODES.includes(mode)) {
    throw new Error(`Unsupported permission_mode: ${mode}`);
  }
  return mode;
}

export function findCodebuddyInPath({ env = process.env, platform = process.platform } = {}) {
  const rawPath = env.PATH || env.Path || "";
  const dirs = String(rawPath).split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const isWin = platform === "win32";
  const names = isWin ? ["codebuddy.cmd", "codebuddy.exe", "cbc.cmd", "cbc.exe"] : ["codebuddy", "cbc"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!isRegularFile(candidate)) continue;
      if (!isWin) {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return null;
}

export function resolveCodebuddyLaunchSpec({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const wrapJs = (jsPath) => ({ command: execPath, prefixArgs: [jsPath], label: jsPath });

  const override = typeof env.CODEBUDDY_BINARY_PATH === "string" && env.CODEBUDDY_BINARY_PATH.trim();
  if (override) {
    const resolved = path.resolve(env.CODEBUDDY_BINARY_PATH.trim());
    if (!isRegularFile(resolved)) throw new Error(`CODEBUDDY_BINARY_PATH 文件不存在: ${resolved}`);
    if (/\.(mjs|cjs|js)$/i.test(resolved)) return wrapJs(resolved);
    if (platform === "win32" && /\.cmd$/i.test(resolved)) {
      const siblingJs = path.join(path.dirname(resolved), "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
      if (isRegularFile(siblingJs)) return wrapJs(siblingJs);
      return { command: "cmd.exe", prefixArgs: ["/d", "/s", "/c", resolved], label: resolved };
    }
    return { command: resolved, prefixArgs: [], label: resolved };
  }

  if (platform === "win32") {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const defaultJs = path.join(appData, "npm", "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
    if (isRegularFile(defaultJs)) return wrapJs(defaultJs);

    const found = findCodebuddyInPath({ env, platform });
    if (found) {
      if (/\.cmd$/i.test(found)) {
        const siblingJs = path.join(path.dirname(found), "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
        if (isRegularFile(siblingJs)) return wrapJs(siblingJs);
        return { command: "cmd.exe", prefixArgs: ["/d", "/s", "/c", found], label: found };
      }
      return { command: found, prefixArgs: [], label: found };
    }
  }
  if (platform !== "win32") {
    return { command: "codebuddy", prefixArgs: [], label: "codebuddy" };
  }
  throw new Error("未找到 CodeBuddy Code CLI（@tencent-ai/codebuddy-code）。请安装 codebuddy 或设置 CODEBUDDY_BINARY_PATH 指向 codebuddy.js / codebuddy.exe。");
}

export function buildBoardMcpConfig({ dataDir, sessionId, agentName, jobId, nodePath = process.execPath, boardScriptPath }) {
  const args = [boardScriptPath, "--data-dir", dataDir, "--session-id", sessionId, "--agent-name", agentName];
  if (jobId) args.push("--job-id", jobId);
  return JSON.stringify({
    mcpServers: { [BOARD_SERVER_NAME]: { command: nodePath, args } },
  });
}

export function buildCodebuddyTurnArgs(job, turn, { boardScriptPath, nodePath = process.execPath }) {
  const permissionMode = normalizePermissionMode(turn.permissionMode || job.permissionMode, "auto");
  const args = ["-p", "--output-format", "stream-json", "--input-format", "stream-json"];

  if (permissionMode === "read-only") {
    args.push(
      "--permission-mode", "dontAsk",
      "--tools", turn.enableBoard ? "Read,Grep,Glob,ToolSearch,DeferExecuteTool" : "Read,Grep,Glob",
      "--strict-mcp-config",
    );
  } else {
    args.push("--permission-mode", permissionMode);
  }

  if (turn.isWhip) args.push("--resume", job.cbSessionId);
  else args.push("--session-id", job.cbSessionId);

  const model = (typeof turn.model === "string" && turn.model.trim()) || (typeof job.model === "string" && job.model.trim()) || "";
  const effort = (typeof turn.reasoningEffort === "string" && turn.reasoningEffort.trim()) || (typeof job.reasoningEffort === "string" && job.reasoningEffort.trim()) || "";
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);

  const rawContextWindow = turn.contextWindow ?? job.contextWindow;
  const ctxLower = typeof rawContextWindow === "string" ? rawContextWindow.trim().toLowerCase() : "";
  const contextWindow = ctxLower === "auto" || ctxLower === "default" ? "" : ctxLower;
  if (contextWindow && /^(?:max|\d+(?:\.\d+)?[km]?)$/.test(contextWindow) && (contextWindow === "max" || parseFloat(contextWindow) > 0)) {
    args.push("--context-window", contextWindow);
  }

  const maxTurns = Number(turn.maxTurns ?? turn.max_turns);
  if (Number.isInteger(maxTurns) && maxTurns > 0) args.push("--max-turns", String(maxTurns));
  if (typeof turn.autocompact === "string" && turn.autocompact.trim() && turn.autocompact.trim() !== "auto") {
    args.push("--autocompact", turn.autocompact.trim());
  }

  const role = turn.agentName || job.agentName || "worker";
  if (turn.enableBoard) {
    const allowed = permissionMode === "read-only"
      ? ["Read", "Grep", "Glob", "ToolSearch", "DeferExecuteTool", ...BOARD_TOOL_NAMES]
      : ["ToolSearch", "DeferExecuteTool", ...BOARD_TOOL_NAMES];
    args.push(
      "--mcp-config",
      buildBoardMcpConfig({
        dataDir: turn.dataDir,
        sessionId: turn.boardSessionId || job.sessionId,
        agentName: role,
        jobId: job.jobId,
        nodePath,
        boardScriptPath,
      }),
      "--allowedTools",
      ...allowed,
    );
  }

  const instructions = [
    `You are worker "${role}" executing a delegated task or collaborating as a peer with Antigravity headlessly.`,
    "Never enter plan mode, never write plan files, and never call ExitPlanMode.",
    "Do not ask the human user interactive questions. When done or blocked, reply directly in concise engineering Chinese (or the language of the task prompt) with results, changed files, verification evidence, and remaining blockers.",
    turn.enableBoard
      ? `Your board role name is ${JSON.stringify(role)}. If board tools are deferred, call ToolSearch first to load them and invoke them via DeferExecuteTool. Use ${BOARD_SERVER_NAME} MCP tools (${BOARD_TOOL_NAMES.join(", ")}) to read pinned contracts and post notes/handoffs/questions/blockers; address urgent messages or questions to role "overseer". Read the board first if the task mentions pinned contracts or teammates.`
      : "",
  ].filter(Boolean).join(" ");
  args.push("--append-system-prompt", instructions);

  return args;
}

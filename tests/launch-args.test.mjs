import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BOARD_TOOL_NAMES,
  buildBoardMcpConfig,
  buildCodebuddyTurnArgs,
  findCodebuddyInPath,
  resolveCodebuddyLaunchSpec,
} from "../src/codebuddy-launch.mjs";

const baseJob = {
  jobId: "cb_testjob",
  cbSessionId: "11111111-2222-3333-4444-555555555555",
  sessionId: "antigravity-conv-1",
  permissionMode: "auto",
  model: "",
  reasoningEffort: "",
  agentName: "backend",
};

const baseOpts = {
  boardScriptPath: path.resolve("scripts/board-mcp.mjs"),
  nodePath: process.execPath,
};

function valueAfter(args, flag) {
  const i = args.indexOf(flag);
  assert.ok(i >= 0, `missing flag ${flag}`);
  return args[i + 1];
}

function allowedTokens(args) {
  const i = args.indexOf("--allowedTools");
  assert.ok(i >= 0, "missing --allowedTools");
  const end = args.indexOf("--append-system-prompt");
  assert.ok(end > i, "--append-system-prompt must follow --allowedTools");
  return args.slice(i + 1, end);
}

test("read-only maps to dontAsk + strict-mcp-config with board-aware --tools and standalone --allowedTools tokens", () => {
  const noBoard = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: false, permissionMode: "read-only", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(noBoard, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(noBoard, "--tools"), "Read,Grep,Glob");
  assert.ok(noBoard.includes("--strict-mcp-config"));
  assert.equal(noBoard.includes("--allowedTools"), false);
  for (const bad of ["bypassPermissions", "-y", "--dangerously-skip-permissions"]) {
    assert.equal(noBoard.includes(bad), false, `forbidden flag ${bad}`);
  }

  const withBoard = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: true, permissionMode: "read-only", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(withBoard, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(withBoard, "--tools"), "Read,Grep,Glob,ToolSearch,DeferExecuteTool");
  assert.ok(withBoard.includes("--strict-mcp-config"));
  assert.deepEqual(allowedTokens(withBoard), [
    "Read", "Grep", "Glob", "ToolSearch", "DeferExecuteTool", ...BOARD_TOOL_NAMES,
  ]);
  assert.ok(valueAfter(withBoard, "--append-system-prompt").includes("ToolSearch"));
});

test("acceptEdits, auto and bypassPermissions pass through without --tools or --strict-mcp-config", () => {
  for (const mode of ["acceptEdits", "auto", "bypassPermissions"]) {
    const args = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: true, permissionMode: mode, dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
    assert.equal(valueAfter(args, "--permission-mode"), mode);
    assert.equal(args.includes("--tools"), false);
    assert.equal(args.includes("--strict-mcp-config"), false);
    assert.deepEqual(allowedTokens(args), ["ToolSearch", "DeferExecuteTool", ...BOARD_TOOL_NAMES]);
  }
});

test("first turn uses --session-id, whip uses --resume on same cbSessionId", () => {
  const first = buildCodebuddyTurnArgs(baseJob, { isWhip: false, permissionMode: "auto", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(first, "--session-id"), baseJob.cbSessionId);
  assert.equal(first.includes("--resume"), false);
  assert.equal(first.slice(0, 5).join(" "), "-p --output-format stream-json --input-format stream-json");

  const whip = buildCodebuddyTurnArgs(baseJob, { isWhip: true, permissionMode: "auto", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(whip, "--resume"), baseJob.cbSessionId);
  assert.equal(whip.includes("--session-id"), false);
});

test("model, effort, maxTurns and autocompact are omitted when empty/invalid and forwarded when set", () => {
  const empty = buildCodebuddyTurnArgs(baseJob, { isWhip: false, permissionMode: "auto", maxTurns: 0, autocompact: "auto", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(empty.includes("--model"), false);
  assert.equal(empty.includes("--effort"), false);
  assert.equal(empty.includes("--max-turns"), false);
  assert.equal(empty.includes("--autocompact"), false);

  const withJobDefault = buildCodebuddyTurnArgs({ ...baseJob, model: "glm-5.3", reasoningEffort: "medium" }, { isWhip: false, dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(withJobDefault, "--model"), "glm-5.3");
  assert.equal(valueAfter(withJobDefault, "--effort"), "medium");

  const withOverride = buildCodebuddyTurnArgs(
    { ...baseJob, model: "glm-5.3", reasoningEffort: "medium" },
    { isWhip: false, model: "deepseek-v4.1-flash", reasoningEffort: "high", maxTurns: 12, autocompact: "50000", dataDir: "/tmp/d", boardSessionId: "s1" },
    baseOpts,
  );
  assert.equal(valueAfter(withOverride, "--model"), "deepseek-v4.1-flash");
  assert.equal(valueAfter(withOverride, "--effort"), "high");
  assert.equal(valueAfter(withOverride, "--max-turns"), "12");
  assert.equal(valueAfter(withOverride, "--autocompact"), "50000");
});

test("board MCP config is inline JSON and append-system-prompt terminates variadic --allowedTools", () => {
  const cfg = JSON.parse(buildBoardMcpConfig({
    dataDir: "/tmp/data dir",
    sessionId: "antigravity-conv-1",
    agentName: "backend",
    jobId: baseJob.jobId,
    nodePath: process.execPath,
    boardScriptPath: baseOpts.boardScriptPath,
  }));
  const srv = cfg.mcpServers.codebuddy_board;
  assert.equal(srv.command, process.execPath);
  assert.equal(srv.args[0], baseOpts.boardScriptPath);
  assert.equal(srv.args.length, 9);
  assert.deepEqual(srv.args.slice(1), [
    "--data-dir", "/tmp/data dir",
    "--session-id", "antigravity-conv-1",
    "--agent-name", "backend",
    "--job-id", baseJob.jobId,
  ]);

  const args = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: true, dataDir: "/tmp/d", boardSessionId: "antigravity-conv-1" }, baseOpts);
  for (const t of BOARD_TOOL_NAMES) assert.ok(allowedTokens(args).includes(t), `missing ${t}`);
  assert.equal(args.indexOf(BOARD_TOOL_NAMES[BOARD_TOOL_NAMES.length - 1]) + 1, args.indexOf("--append-system-prompt"));
  const sysPrompt = valueAfter(args, "--append-system-prompt");
  assert.ok(sysPrompt.includes('"backend"'));
  assert.ok(sysPrompt.toLowerCase().includes("never enter plan mode"));
  assert.ok(sysPrompt.includes("If board tools are deferred, call ToolSearch first to load them and invoke them via DeferExecuteTool."));

  const noBoard = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: false, dataDir: "/tmp/d" }, baseOpts);
  assert.equal(noBoard.includes("--mcp-config"), false);
  assert.equal(noBoard.includes("--allowedTools"), false);
  assert.ok(valueAfter(noBoard, "--append-system-prompt").toLowerCase().includes("never enter plan mode"));
});

test("resolveCodebuddyLaunchSpec handles CODEBUDDY_BINARY_PATH and Windows npm default path", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-launch-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const jsFile = path.join(tmp, "fake-codebuddy.mjs");
  fs.writeFileSync(jsFile, "// fake\n");
  const fromOverride = resolveCodebuddyLaunchSpec({ env: { CODEBUDDY_BINARY_PATH: jsFile }, platform: "win32" });
  assert.equal(fromOverride.command, process.execPath);
  assert.deepEqual(fromOverride.prefixArgs, [jsFile]);

  const exeFile = path.join(tmp, "cb.exe");
  fs.writeFileSync(exeFile, "");
  const exeSpec = resolveCodebuddyLaunchSpec({ env: { CODEBUDDY_BINARY_PATH: exeFile }, platform: "win32" });
  assert.equal(exeSpec.command, exeFile);
  assert.deepEqual(exeSpec.prefixArgs, []);

  assert.throws(() => resolveCodebuddyLaunchSpec({ env: { CODEBUDDY_BINARY_PATH: path.join(tmp, "missing.js") }, platform: "win32" }), /不存在/);

  const fakeAppData = path.join(tmp, "Roaming");
  const npmJs = path.join(fakeAppData, "npm", "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
  fs.mkdirSync(path.dirname(npmJs), { recursive: true });
  fs.writeFileSync(npmJs, "// default\n");
  const defSpec = resolveCodebuddyLaunchSpec({ env: { APPDATA: fakeAppData }, platform: "win32" });
  assert.equal(defSpec.command, process.execPath);
  assert.deepEqual(defSpec.prefixArgs, [npmJs]);

  const posixSpec = resolveCodebuddyLaunchSpec({ env: {}, platform: "linux" });
  assert.equal(posixSpec.command, "codebuddy");
});

test("resolveCodebuddyLaunchSpec Windows PATH fallback resolves .cmd sibling js, cmd.exe shim, and .exe", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-launch-path-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appData = path.join(tmp, "empty-roaming");
  const dir1 = path.join(tmp, "dir1");
  const dir2 = path.join(tmp, "dir2");
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });

  // Empty PATH and no APPDATA default -> throws.
  assert.throws(() => resolveCodebuddyLaunchSpec({
    env: { APPDATA: appData, PATH: dir1 },
    platform: "win32",
  }), /未找到 CodeBuddy Code CLI/);
  assert.equal(findCodebuddyInPath({ env: { PATH: dir1 }, platform: "win32" }), null);

  // 1) .exe fallback when no .cmd present.
  const exePath = path.join(dir2, "codebuddy.exe");
  fs.writeFileSync(exePath, "", "utf8");
  assert.equal(findCodebuddyInPath({ env: { PATH: `${dir1}${path.delimiter}${dir2}` }, platform: "win32" }), exePath);
  const exeSpec = resolveCodebuddyLaunchSpec({
    env: { APPDATA: appData, PATH: `${dir1}${path.delimiter}${dir2}` },
    platform: "win32",
  });
  assert.equal(exeSpec.command, exePath);
  assert.deepEqual(exeSpec.prefixArgs, []);

  // 2) codebuddy.cmd takes precedence over codebuddy.exe, without sibling js -> cmd.exe shim.
  const cmdPath = path.join(dir1, "codebuddy.cmd");
  fs.writeFileSync(cmdPath, "@echo off\r\n", "utf8");
  const cmdSpec = resolveCodebuddyLaunchSpec({
    env: { APPDATA: appData, PATH: `${dir1}${path.delimiter}${dir2}` },
    platform: "win32",
  });
  assert.equal(cmdSpec.command, "cmd.exe");
  assert.deepEqual(cmdSpec.prefixArgs, ["/d", "/s", "/c", cmdPath]);
  assert.equal(cmdSpec.label, cmdPath);

  // 3) With sibling node_modules/@tencent-ai/codebuddy-code/dist/codebuddy.js -> run directly with node (bypasses ExecutionPolicy).
  const siblingJs = path.join(dir1, "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
  fs.mkdirSync(path.dirname(siblingJs), { recursive: true });
  fs.writeFileSync(siblingJs, "// sibling cli\n", "utf8");
  const wrapSpec = resolveCodebuddyLaunchSpec({
    env: { APPDATA: appData, PATH: `${dir1}${path.delimiter}${dir2}` },
    platform: "win32",
  });
  assert.equal(wrapSpec.command, process.execPath);
  assert.deepEqual(wrapSpec.prefixArgs, [siblingJs]);

  // 4) cbc.cmd / cbc.exe fallback when codebuddy.* absent.
  const cbcDir = path.join(tmp, "cbc-only");
  fs.mkdirSync(cbcDir, { recursive: true });
  const cbcExe = path.join(cbcDir, "cbc.exe");
  fs.writeFileSync(cbcExe, "", "utf8");
  assert.equal(findCodebuddyInPath({ env: { PATH: cbcDir }, platform: "win32" }), cbcExe);
  const cbcCmd = path.join(cbcDir, "cbc.cmd");
  fs.writeFileSync(cbcCmd, "@echo off\r\n", "utf8");
  assert.equal(findCodebuddyInPath({ env: { PATH: cbcDir }, platform: "win32" }), cbcCmd);

  // 5) Priority preserved: APPDATA default npm js beats PATH, override beats both.
  const npmJs = path.join(appData, "npm", "node_modules", "@tencent-ai", "codebuddy-code", "dist", "codebuddy.js");
  fs.mkdirSync(path.dirname(npmJs), { recursive: true });
  fs.writeFileSync(npmJs, "// default\n", "utf8");
  const defSpec = resolveCodebuddyLaunchSpec({ env: { APPDATA: appData, PATH: dir1 }, platform: "win32" });
  assert.deepEqual(defSpec.prefixArgs, [npmJs]);

  const overrideSpec = resolveCodebuddyLaunchSpec({
    env: { APPDATA: appData, PATH: dir1, CODEBUDDY_BINARY_PATH: exePath },
    platform: "win32",
  });
  assert.equal(overrideSpec.command, exePath);

  // 6) Non-Windows findCodebuddyInPath finds codebuddy / cbc on PATH.
  const posixBin = path.join(tmp, "posix-bin");
  fs.mkdirSync(posixBin, { recursive: true });
  assert.equal(findCodebuddyInPath({ env: { PATH: posixBin }, platform: "linux" }), null);
  const cbcBin = path.join(posixBin, "cbc");
  fs.writeFileSync(cbcBin, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(findCodebuddyInPath({ env: { PATH: posixBin }, platform: "linux" }), cbcBin);
});

test("contextWindow forwards --context-window and omits empty/auto/default/invalid values", () => {
  const turn = { isWhip: false, permissionMode: "auto", dataDir: "/tmp/d", boardSessionId: "s1" };

  for (const value of [undefined, "", "   ", "auto", "AUTO", "default", "Default", "0", "-5", "bad value", 0]) {
    const args = buildCodebuddyTurnArgs({ ...baseJob, contextWindow: value }, turn, baseOpts);
    assert.equal(args.includes("--context-window"), false, `must omit for ${JSON.stringify(value)}`);
  }
  // Explicit turn-level auto/default overrides a non-empty job default and omits the flag.
  for (const override of ["auto", "default", ""]) {
    const args = buildCodebuddyTurnArgs({ ...baseJob, contextWindow: "600k" }, { ...turn, contextWindow: override }, baseOpts);
    assert.equal(args.includes("--context-window"), false, `turn override ${override} must omit --context-window`);
  }

  for (const [input, expected] of [
    ["300k", "300k"], ["300K", "300k"], ["1m", "1m"], ["1M", "1m"], ["960000", "960000"], ["max", "max"], ["MAX", "max"],
  ]) {
    const fromJob = buildCodebuddyTurnArgs({ ...baseJob, contextWindow: input }, turn, baseOpts);
    assert.equal(valueAfter(fromJob, "--context-window"), expected);
    // Explicit turn value takes precedence over job contextWindow.
    const fromTurn = buildCodebuddyTurnArgs({ ...baseJob, contextWindow: "200k" }, { ...turn, contextWindow: input }, baseOpts);
    assert.equal(valueAfter(fromTurn, "--context-window"), expected);
  }

  // Nullish turn value falls back to job.contextWindow.
  const fallbackJob = buildCodebuddyTurnArgs({ ...baseJob, contextWindow: "400k" }, { ...turn, contextWindow: null }, baseOpts);
  assert.equal(valueAfter(fallbackJob, "--context-window"), "400k");
});

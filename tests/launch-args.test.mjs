import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BOARD_TOOL_NAMES,
  buildBoardMcpConfig,
  buildCodebuddyTurnArgs,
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

test("read-only maps to dontAsk + Read,Grep,Glob and never uses bypass flags", () => {
  const args = buildCodebuddyTurnArgs(baseJob, { isWhip: false, permissionMode: "read-only", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(args, "--permission-mode"), "dontAsk");
  assert.equal(valueAfter(args, "--tools"), "Read,Grep,Glob");
  for (const bad of ["bypassPermissions", "-y", "--dangerously-skip-permissions", "--strict-mcp-config"]) {
    assert.equal(args.includes(bad), false, `forbidden flag ${bad}`);
  }
});

test("auto and acceptEdits permission modes pass through directly", () => {
  for (const mode of ["auto", "acceptEdits"]) {
    const args = buildCodebuddyTurnArgs(baseJob, { isWhip: false, permissionMode: mode, dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
    assert.equal(valueAfter(args, "--permission-mode"), mode);
    assert.equal(args.includes("--tools"), false);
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

test("model and effort are omitted when empty and forwarded when set (per-turn beats job default)", () => {
  const empty = buildCodebuddyTurnArgs(baseJob, { isWhip: false, permissionMode: "auto", dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(empty.includes("--model"), false);
  assert.equal(empty.includes("--effort"), false);

  const withJobDefault = buildCodebuddyTurnArgs({ ...baseJob, model: "glm-5.3", reasoningEffort: "medium" }, { isWhip: false, dataDir: "/tmp/d", boardSessionId: "s1" }, baseOpts);
  assert.equal(valueAfter(withJobDefault, "--model"), "glm-5.3");
  assert.equal(valueAfter(withJobDefault, "--effort"), "medium");

  const withOverride = buildCodebuddyTurnArgs(
    { ...baseJob, model: "glm-5.3", reasoningEffort: "medium" },
    { isWhip: false, model: "deepseek-v4.1-flash", reasoningEffort: "high", dataDir: "/tmp/d", boardSessionId: "s1" },
    baseOpts,
  );
  assert.equal(valueAfter(withOverride, "--model"), "deepseek-v4.1-flash");
  assert.equal(valueAfter(withOverride, "--effort"), "high");
});

test("board MCP config is inline JSON with paired flags and allowedTools string followed by append-system-prompt", () => {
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
  assert.equal(srv.args.length % 2, 1); // script + 3 pairs + --job-id pair = 9
  assert.equal(srv.args.length, 9);
  assert.deepEqual(srv.args.slice(1), [
    "--data-dir", "/tmp/data dir",
    "--session-id", "antigravity-conv-1",
    "--agent-name", "backend",
    "--job-id", baseJob.jobId,
  ]);

  const args = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: true, dataDir: "/tmp/d", boardSessionId: "antigravity-conv-1" }, baseOpts);
  const allowedStr = valueAfter(args, "--allowedTools");
  for (const t of BOARD_TOOL_NAMES) assert.ok(allowedStr.includes(t), `missing ${t}`);
  assert.equal(args[args.indexOf("--allowedTools") + 2], "--append-system-prompt");
  const sysPrompt = valueAfter(args, "--append-system-prompt");
  assert.ok(sysPrompt.includes('"backend"'));
  assert.ok(sysPrompt.toLowerCase().includes("never enter plan mode"));

  const noBoard = buildCodebuddyTurnArgs(baseJob, { isWhip: false, enableBoard: false, dataDir: "/tmp/d" }, baseOpts);
  assert.equal(noBoard.includes("--mcp-config"), false);
  assert.equal(noBoard.includes("--allowedTools"), false);
  // even without board, append-system-prompt tells worker to reply directly and never enter plan mode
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

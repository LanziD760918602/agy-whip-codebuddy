import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLI = path.join(ROOT, "tests", "fixtures", "fake-codebuddy.mjs");

function textOf(res) {
  return (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

async function pollStatus(client, jobId, sessionId, expected, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  while (Date.now() < deadline) {
    const res = await client.callTool({
      name: "codebuddy_status",
      arguments: { job_id: jobId, session_id: sessionId },
    });
    lastText = textOf(res);
    if (lastText.includes(`status: ${expected}`)) return lastText;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Job ${jobId} did not reach ${expected}: ${lastText}`);
}

function jobIdFrom(text) {
  const m = text.match(/job_id:\s*(\S+)/);
  assert.ok(m, `No job_id in: ${text}`);
  return m[1];
}

test("MCP stdio server exposes pruned tools and runs dispatch/whip/conflict/abort/board flows", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcp-data-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcp-work-"));
  const cbConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcp-cfg-"));
  const ledgerFile = path.join(cbConfigDir, "projects", "demo", "sess-ledger.jsonl");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const nowIso = new Date().toISOString();
  const twoDaysAgoIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
  fs.writeFileSync(
    ledgerFile,
    [
      JSON.stringify({ type: "credit-usage", timestamp: nowIso, providerData: { requestId: "r-today", stageId: "1", credit: 2.5 } }),
      JSON.stringify({ type: "credit-usage", timestamp: twoDaysAgoIso, providerData: { requestId: "r-week", stageId: "1", credit: 4 } }),
    ].join("\n") + "\n",
    "utf8",
  );
  let client;
  t.after(async () => {
    try { await client?.close(); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(cbConfigDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "src", "server.mjs"), "--data-dir", dataDir],
    env: {
      ...process.env,
      CODEBUDDY_BINARY_PATH: FAKE_CLI,
      CODEBUDDY_CONFIG_DIR: cbConfigDir,
      CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK: "1",
    },
    stderr: "pipe",
  });
  client = new Client({ name: "codebuddy-overseer-test", version: "1.0.0" });
  await client.connect(transport);

  // 1. Tool list & metadata checks
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  for (const expected of [
    "open_codebuddy_monitor", "codebuddy_dispatch", "codebuddy_whip", "codebuddy_status",
    "codebuddy_trace", "codebuddy_abort", "codebuddy_worktree_cleanup",
    "board_read", "board_post", "board_pin", "board_clear",
    "app_get_snapshot", "app_update_settings", "app_refresh_models", "app_refresh_credits", "app_dismiss_update", "app_abort_job", "app_delete_job", "app_clear_history",
    "app_recheck_cli",
  ]) {
    assert.ok(names.has(expected), `missing tool ${expected}`);
  }
  for (const banned of [
    "app_refresh_quota", "app_ack_dragon_context", "app_control_engine",
    "codex_dispatch", "codex_whip", "open_codex_monitor",
  ]) {
    assert.equal(names.has(banned), false, `unexpected tool ${banned}`);
  }
  const openTool = tools.find((tool) => tool.name === "open_codebuddy_monitor");
  assert.equal(openTool._meta?.ui?.resourceUri, "ui://codebuddy-overseer/monitor.html");
  const dispatchTool = tools.find((tool) => tool.name === "codebuddy_dispatch");
  assert.notDeepEqual(dispatchTool._meta?.ui?.visibility, ["app"]);
  const snapTool = tools.find((tool) => tool.name === "app_get_snapshot");
  assert.deepEqual(snapTool._meta?.ui?.visibility, ["app"]);
  const refreshModelsTool = tools.find((tool) => tool.name === "app_refresh_models");
  assert.deepEqual(refreshModelsTool._meta?.ui?.visibility, ["app"]);
  const refreshCreditsTool = tools.find((tool) => tool.name === "app_refresh_credits");
  assert.deepEqual(refreshCreditsTool._meta?.ui?.visibility, ["app"]);
  const dismissUpdateTool = tools.find((tool) => tool.name === "app_dismiss_update");
  assert.deepEqual(dismissUpdateTool._meta?.ui?.visibility, ["app"]);
  const recheckCliTool = tools.find((tool) => tool.name === "app_recheck_cli");
  assert.deepEqual(recheckCliTool._meta?.ui?.visibility, ["app"]);
  assert.ok(dispatchTool.inputSchema.properties.max_turns && dispatchTool.inputSchema.properties.autocompact);
  const permEnum = dispatchTool.inputSchema.properties.permission_mode.enum || dispatchTool.inputSchema.properties.permission_mode.anyOf;
  assert.ok(JSON.stringify(permEnum).includes("bypassPermissions"));

  const resource = await client.readResource({ uri: "ui://codebuddy-overseer/monitor.html" });
  assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app");

  const sid = "sess-mcp-test-1";
  const mon = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.equal(mon.isError, undefined);
  assert.match(textOf(mon), /CodeBuddy 监工面板已刷新/);

  // 2. Dispatch + synchronous completion + whip
  const d1 = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "hello mcp world", session_id: sid, cwd: workDir, permission_mode: "auto", wait_seconds: 20 },
  });
  assert.equal(d1.isError, undefined, textOf(d1));
  assert.match(textOf(d1), /status: completed/);
  assert.match(textOf(d1), /=== CodeBuddy 回复 ===/);
  assert.match(textOf(d1), /fake reply for: hello mcp world/);
  const jobId = jobIdFrom(textOf(d1));

  const w1 = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: jobId, session_id: sid, prompt: "please improve", wait_seconds: 20 },
  });
  assert.equal(w1.isError, undefined, textOf(w1));
  assert.match(textOf(w1), /status: completed/);
  assert.match(textOf(w1), /whip_count: 1/);
  assert.match(textOf(w1), /whip reply for: please improve/);

  // P2-1: whip with wrong session_id or omitted session_id on board-enabled job gives explicit mismatch error.
  const wrongSid = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: jobId, session_id: "another-session", prompt: "should fail", wait_seconds: 0 },
  });
  assert.equal(wrongSid.isError, true);
  assert.ok(textOf(wrongSid).includes(`任务 ${jobId} 属于其他会话，请传入正确的 session_id`), textOf(wrongSid));

  const missingSid = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: jobId, prompt: "should also fail without session_id", wait_seconds: 0 },
  });
  assert.equal(missingSid.isError, true);
  assert.ok(textOf(missingSid).includes("属于其他会话"), textOf(missingSid));

  const missingJob = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: "cb_nonexistent_0000", session_id: sid, prompt: "x", wait_seconds: 0 },
  });
  assert.equal(missingJob.isError, true);
  assert.match(textOf(missingJob), /未找到任务/);

  // Model catalog: initial snapshot exposes modelCatalog, app_refresh_models forces reload from fake CLI --help.
  const modelsRef = await client.callTool({ name: "app_refresh_models", arguments: { session_id: sid } });
  assert.equal(modelsRef.isError, undefined, textOf(modelsRef));
  const catalog = modelsRef.structuredContent?.modelCatalog;
  assert.equal(catalog?.source, "codebuddy --help", JSON.stringify(catalog));
  assert.deepEqual(catalog.models.map((m) => m.id), ["fake-official", "custom-local:fake-local"]);

  const trace = await client.callTool({
    name: "codebuddy_trace",
    arguments: { job_id: jobId, session_id: sid, types: ["cmd"], limit: 10 },
  });
  assert.match(textOf(trace), /\[cmd\] \$ echo hi/);

  // 3. Write conflict on same cwd
  const hangA = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "HANG_UNTIL_ABORT", session_id: sid, cwd: workDir, permission_mode: "auto", wait_seconds: 0 },
  });
  assert.equal(hangA.isError, undefined);
  const hangJobId = jobIdFrom(textOf(hangA));

  const conflictRes = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "another writer", session_id: sid, cwd: workDir, permission_mode: "auto", wait_seconds: 5 },
  });
  assert.equal(conflictRes.isError, true, textOf(conflictRes));
  assert.match(textOf(conflictRes), /同一工作目录已有施工任务正在运行/);

  const readOnlyOk = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "read only check", session_id: sid, cwd: workDir, permission_mode: "read-only", wait_seconds: 20 },
  });
  assert.equal(readOnlyOk.isError, undefined, textOf(readOnlyOk));
  assert.match(textOf(readOnlyOk), /permissionMode: read-only/);
  assert.match(textOf(readOnlyOk), /status: completed/);

  // 4. Abort running task via MCP
  const abortRes = await client.callTool({
    name: "codebuddy_abort",
    arguments: { job_id: hangJobId, session_id: sid, reason: "测试中止" },
  });
  assert.equal(abortRes.isError, undefined, textOf(abortRes));
  const abortedStatus = await pollStatus(client, hangJobId, sid, "aborted");
  assert.match(abortedStatus, /status: aborted/);

  // 5. Settings ceiling + snapshot + app_update_settings
  const setRes = await client.callTool({
    name: "app_update_settings",
    arguments: {
      session_id: sid, permission_ceiling: "read-only", model: "my-default-model", reasoning_effort: "high",
    },
  });
  assert.equal(setRes.isError, undefined, textOf(setRes));
  assert.equal(setRes.structuredContent.settings.permissionCeiling, "read-only");
  assert.equal(setRes.structuredContent.settings.model, "my-default-model");

  const capped = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "ceiling test", session_id: sid, cwd: workDir, permission_mode: "auto", wait_seconds: 20 },
  });
  assert.match(textOf(capped), /permissionMode: read-only/);
  assert.match(textOf(capped), /已强制降级为 read-only/);

  await client.callTool({
    name: "app_update_settings",
    arguments: { session_id: sid, permission_ceiling: "auto" },
  });

  const snap = await client.callTool({
    name: "app_get_snapshot",
    arguments: { session_id: sid, scope: "session", include_responses: true },
  });
  assert.equal(snap.structuredContent.scope, "session");
  assert.ok(snap.structuredContent.jobs.length >= 4);
  assert.equal("quota" in snap.structuredContent, false);
  assert.equal(snap.structuredContent.update?.status, "disabled");
  assert.equal(snap.structuredContent.update?.availableUpdate, null);
  assert.equal("models" in snap.structuredContent, false);
  assert.ok(snap.structuredContent.modelCatalog && Array.isArray(snap.structuredContent.modelCatalog.models));
  assert.ok(snap.structuredContent.credits && typeof snap.structuredContent.credits.autoRefreshMs === "number");

  // CLI health & app_recheck_cli contract checks.
  const healthStatuses = ["checking", "ready", "not_installed", "not_logged_in", "error"];
  assert.ok(snap.structuredContent.cliHealth && healthStatuses.includes(snap.structuredContent.cliHealth.status));
  assert.equal(snap.structuredContent.engine.cliStatus, snap.structuredContent.cliHealth.status);

  const recheck = await client.callTool({ name: "app_recheck_cli", arguments: { session_id: sid, scope: "session" } });
  assert.equal(recheck.isError, undefined, textOf(recheck));
  const rs = recheck.structuredContent;
  assert.equal(rs.cliHealth?.status, "ready");
  assert.equal(rs.cliHealth?.installed, true);
  assert.equal(rs.cliHealth?.loggedIn, true);
  assert.equal(rs.cliHealth?.installCommand, "npm install -g @tencent-ai/codebuddy-code");
  assert.equal(rs.cliHealth?.installFallbackCommand, "npm.cmd install -g @tencent-ai/codebuddy-code");
  assert.equal(rs.cliHealth?.loginCommand, "codebuddy");
  assert.ok(rs.cliHealth.binaryHint && !/[\\/]/.test(rs.cliHealth.binaryHint));
  assert.ok(!JSON.stringify(rs.cliHealth).includes(cbConfigDir));
  assert.equal(rs.engine.cliStatus, "ready");
  assert.equal(rs.engine.state, "idle");

  // Second read hits in-memory monitor HTML cache and stays valid.
  const resource2 = await client.readResource({ uri: "ui://codebuddy-overseer/monitor.html" });
  assert.equal(resource2.contents[0].text, resource.contents[0].text);

  // Credits refresh: append a new local credit entry and invoke app_refresh_credits
  fs.appendFileSync(
    ledgerFile,
    JSON.stringify({ type: "credit-usage", timestamp: new Date().toISOString(), providerData: { requestId: "r-extra", stageId: "1", credit: 1.5 } }) + "\n",
    "utf8",
  );
  const creditsRef = await client.callTool({ name: "app_refresh_credits", arguments: { session_id: sid } });
  assert.equal(creditsRef.isError, undefined, textOf(creditsRef));
  assert.equal(creditsRef.structuredContent.credits?.status, "available");
  assert.equal(creditsRef.structuredContent.credits?.todayCredits, 4);
  assert.equal(creditsRef.structuredContent.credits?.weekCredits, 8);

  // changed_files surfaced for model even without git diffStat (e.g. untracked-only files).
  const fsStore = (await import("../src/job-store.mjs")).createJobStore({ dataDir, instanceId: `inst_test_${process.pid}` });
  fsStore.updateJobs((jobs) => {
    const target = jobs.find((j) => j.jobId === jobId);
    target.changedFiles = [
      { status: "??", path: "src/brand-new.ts", fileUri: "file:///tmp/brand-new.ts" },
      { status: "M", path: "src/old.ts", fileUri: "file:///tmp/old.ts" },
    ];
    target.diffStat = "";
    target.diffText = "";
    return [];
  });
  const statusWithFiles = await client.callTool({
    name: "codebuddy_status",
    arguments: { job_id: jobId, session_id: sid },
  });
  assert.match(textOf(statusWithFiles), /changed_files \(2\):/);
  assert.match(textOf(statusWithFiles), /\?\? 新建未跟踪\] src\/brand-new\.ts/);
  assert.ok(!textOf(statusWithFiles).includes("npm install -g @tencent-ai/codebuddy-code"));

  // Failed jobs with CLI-missing or auth errors append terminal hints only in those error cases.
  fsStore.updateJobs((jobs) => {
    const base = jobs.find((j) => j.jobId === jobId);
    jobs.unshift(
      { ...base, jobId: "cb_fail_auth_0001", status: "failed", error: "Authentication required: Please login", lastResponse: "", changedFiles: [], diffStat: "" },
      { ...base, jobId: "cb_fail_enoent_0001", status: "failed", error: "spawn codebuddy ENOENT", lastResponse: "", changedFiles: [], diffStat: "" },
      { ...base, jobId: "cb_fail_other_001", status: "failed", error: "普通业务报错", lastResponse: "", changedFiles: [], diffStat: "" },
    );
    return [];
  });
  const authStatus = textOf(await client.callTool({ name: "codebuddy_status", arguments: { job_id: "cb_fail_auth_0001", session_id: sid } }));
  assert.match(authStatus, /终端运行 `codebuddy` 完成登录/);
  assert.ok(!authStatus.includes("npm install -g"));
  const enoentStatus = textOf(await client.callTool({ name: "codebuddy_status", arguments: { job_id: "cb_fail_enoent_0001", session_id: sid } }));
  assert.ok(enoentStatus.includes("npm install -g @tencent-ai/codebuddy-code"));
  const otherFailStatus = textOf(await client.callTool({ name: "codebuddy_status", arguments: { job_id: "cb_fail_other_001", session_id: sid } }));
  assert.ok(!otherFailStatus.includes("npm install -g"));
  assert.ok(!otherFailStatus.includes("完成登录"));

  // 6. Board roundtrip
  await client.callTool({
    name: "board_pin",
    arguments: { session_id: sid, key: "api-contract", title: "API", content: "Use GET /v1/items" },
  });
  const p1 = await client.callTool({
    name: "board_post",
    arguments: { session_id: sid, body: "first note", type: "note", to: "overseer" },
  });
  const p2 = await client.callTool({
    name: "board_post",
    arguments: { session_id: sid, body: "second note", type: "handoff" },
  });
  const seq1 = JSON.parse(textOf(p1)).seq;
  const seq2 = JSON.parse(textOf(p2)).seq;
  assert.ok(seq2 > seq1);
  const bRead = JSON.parse(textOf(await client.callTool({
    name: "board_read", arguments: { session_id: sid },
  })));
  assert.equal(bRead.pins.some((p) => p.key === "api-contract"), true);
  assert.ok(bRead.messages.some((m) => m.body === "second note"));

  // 7. Required absolute cwd guard: missing or relative cwd must be rejected without falling back to process.cwd().
  assert.ok(Array.isArray(dispatchTool.inputSchema?.required) && dispatchTool.inputSchema.required.includes("cwd"));
  let missingCwdRejected = false;
  try {
    const res = await client.callTool({
      name: "codebuddy_dispatch",
      arguments: { prompt: "missing cwd test", session_id: sid, wait_seconds: 0 },
    });
    missingCwdRejected = Boolean(res.isError);
  } catch {
    missingCwdRejected = true;
  }
  assert.equal(missingCwdRejected, true, "dispatch without cwd must be rejected");

  let relativeCwdRejected = false;
  try {
    const res = await client.callTool({
      name: "codebuddy_dispatch",
      arguments: { prompt: "relative cwd test", session_id: sid, cwd: "./relative-subdir", wait_seconds: 0 },
    });
    relativeCwdRejected = Boolean(res.isError) && /absolute/i.test(textOf(res));
  } catch (err) {
    relativeCwdRejected = /absolute/i.test(String(err?.message || err));
  }
  assert.equal(relativeCwdRejected, true, "dispatch with relative cwd must be rejected");
});

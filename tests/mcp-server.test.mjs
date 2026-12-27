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

test("model routing: include_models opt-in, alias normalization, and dispatch/whip guard", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mr-data-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mr-work-"));
  const cbConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mr-cfg-"));

  const storageDir = path.join(cbConfigDir, "local_storage");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "entry_abcdef12.info"), JSON.stringify([{
    schemaVersion: 1,
    data: {
      models: [{
        id: "fake-official",
        name: "Fake Official",
        vendor: "fake",
        credits: "x1.00 credits",
        descriptionZh: "Fake official model used by MCP integration tests",
      }],
    },
  }]), "utf8");
  fs.writeFileSync(path.join(cbConfigDir, "models.json"), JSON.stringify([
    { id: "fake-local", name: "Fake Local Model", maxInputTokens: 65536, reasoning: { defaultEffort: "low" }, apiKey: "never-leak" },
  ]), "utf8");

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
  client = new Client({ name: "model-routing-test", version: "1.0.0" });
  await client.connect(transport);

  const sid = "sess-model-routing";
  const monDefault = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.equal(monDefault.isError, undefined);
  const ms = monDefault.structuredContent.settings;
  const expectedSummary = `CodeBuddy 监工面板已刷新 | 默认配置: ${ms.model || "跟随 CodeBuddy 默认模型"} (effort=${ms.reasoningEffort || "默认"}, 权限=${ms.permissionMode}, 上限=${ms.permissionCeiling}) | 本会话任务: ${monDefault.structuredContent.counts.session} / 全部: ${monDefault.structuredContent.counts.all} (施工中: ${monDefault.structuredContent.engine.runningJobs})`;
  assert.equal(textOf(monDefault), expectedSummary);
  assert.equal("models" in monDefault.structuredContent, false);

  const monFalse = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid, include_models: false } });
  assert.equal(textOf(monFalse), expectedSummary);
  assert.equal("models" in monFalse.structuredContent, false);

  const monModels = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid, include_models: true } });
  assert.equal(monModels.isError, undefined);
  assert.ok(textOf(monModels).startsWith(expectedSummary));
  assert.match(textOf(monModels), /模型目录共 2 个/);
  assert.match(textOf(monModels), /- fake-official \| Fake Official \| x1\.00 \|/);
  assert.match(textOf(monModels), /- custom-local:fake-local \| Fake Local Model \[本地自定义\] \| ctx=65536, effort=low/);
  assert.equal(monModels.structuredContent.models.length, 2);
  assert.deepEqual(monModels.structuredContent.models.map((m) => m.id), ["fake-official", "custom-local:fake-local"]);
  assert.ok(!textOf(monModels).includes("never-leak"));

  // Invalid model rejected before creating any job or sidecar.
  const beforeJobs = monDefault.structuredContent.counts.all;
  const badDispatch = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "must not run", session_id: sid, cwd: workDir, model: "totally-unknown-model-xyz-999", wait_seconds: 0 },
  });
  assert.equal(badDispatch.isError, true);
  assert.match(textOf(badDispatch), /未找到模型 "totally-unknown-model-xyz-999"/);
  assert.match(textOf(badDispatch), /open_codebuddy_monitor\(include_models=true\)/);
  assert.ok(!textOf(badDispatch).includes("job_id:"));
  const turnsDir = path.join(dataDir, "turns");
  assert.ok(!fs.existsSync(turnsDir) || fs.readdirSync(turnsDir).length === 0);

  // Alias normalization + permission downgrade note merged together.
  await client.callTool({ name: "app_update_settings", arguments: { session_id: sid, permission_ceiling: "auto" } });
  const aliasDispatch = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "alias dispatch", session_id: sid, cwd: workDir,
      model: "fake official", permission_mode: "bypassPermissions", wait_seconds: 20,
    },
  });
  assert.equal(aliasDispatch.isError, undefined, textOf(aliasDispatch));
  assert.match(textOf(aliasDispatch), /status: completed/);
  assert.match(textOf(aliasDispatch), /model: fake-official /);
  assert.match(textOf(aliasDispatch), /已强制降级为 auto/);
  assert.match(textOf(aliasDispatch), /已将模型 "fake official" 解析为 "fake-official"/);
  const jobId = jobIdFrom(textOf(aliasDispatch));

  const afterDispatch = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.equal(afterDispatch.structuredContent.counts.all, beforeJobs + 1);

  // Whip with alias resolves custom-local model id.
  const aliasWhip = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: jobId, session_id: sid, prompt: "switch model", model: "Fake Local Model", wait_seconds: 20 },
  });
  assert.equal(aliasWhip.isError, undefined, textOf(aliasWhip));
  assert.match(textOf(aliasWhip), /status: completed/);
  assert.match(textOf(aliasWhip), /whip_count: 1/);
  assert.match(textOf(aliasWhip), /model: custom-local:fake-local /);
  assert.match(textOf(aliasWhip), /已将模型 "Fake Local Model" 解析为 "custom-local:fake-local"/);

  // Whip with unknown model is blocked before mutating job state.
  const badWhip = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: jobId, session_id: sid, prompt: "must be blocked", model: "no-such-model-12345", wait_seconds: 0 },
  });
  assert.equal(badWhip.isError, true);
  assert.match(textOf(badWhip), /未找到模型 "no-such-model-12345"/);

  const statusAfterBadWhip = await client.callTool({
    name: "codebuddy_status",
    arguments: { job_id: jobId, session_id: sid },
  });
  assert.match(textOf(statusAfterBadWhip), /status: completed/);
  assert.match(textOf(statusAfterBadWhip), /whip_count: 1/);
  assert.match(textOf(statusAfterBadWhip), /model: custom-local:fake-local /);
});

test("effort & context adaptation: settings, monitor summary, dispatch/whip fallback and merged notes", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-ec-data-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-ec-work-"));
  const cbConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-ec-cfg-"));

  const storageDir = path.join(cbConfigDir, "local_storage");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "entry_abcdef99.info"), JSON.stringify([{
    schemaVersion: 1,
    data: {
      models: [{
        id: "fake-official",
        name: "Fake Official",
        vendor: "fake",
        credits: "x1.00 credits",
        maxInputTokens: 960000,
        descriptionZh: "Official model with effort and context tiers",
        apiKey: "official-secret-never-leak",
        reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high", token: "nested-secret" },
        contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000, 960000] },
      }],
    },
  }]), "utf8");
  fs.writeFileSync(path.join(cbConfigDir, "models.json"), JSON.stringify([
    {
      id: "fake-local", name: "Fake Local Model", maxInputTokens: 131072,
      reasoning: { supportedEfforts: ["low", "max"], defaultEffort: "low" },
      apiKey: "custom-secret-never-leak",
    },
  ]), "utf8");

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
  client = new Client({ name: "effort-context-test", version: "1.0.0" });
  await client.connect(transport);

  const sid = "sess-effort-context";
  const { tools } = await client.listTools();
  for (const name of ["codebuddy_dispatch", "codebuddy_whip", "app_update_settings"]) {
    const tool = tools.find((x) => x.name === name);
    assert.ok(tool.inputSchema.properties.context_window, `${name} missing context_window param`);
  }

  // Default empty contextWindow leaves open_codebuddy_monitor summary byte-identical (no ctx=).
  const monDefault = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.ok(!textOf(monDefault).includes("ctx="), textOf(monDefault));

  // Refresh catalog to warm cache and verify whitelist extraction surfaced.
  const modelsRef = await client.callTool({ name: "app_refresh_models", arguments: { session_id: sid } });
  const officialMeta = modelsRef.structuredContent.modelCatalog.models.find((m) => m.id === "fake-official");
  assert.deepEqual(officialMeta.supportedEfforts, ["low", "high"]);
  assert.equal(officialMeta.defaultEffort, "high");
  assert.equal(officialMeta.defaultContextLength, 300000);
  assert.deepEqual(officialMeta.supportedContextLengths, [300000, 600000, 960000]);
  assert.ok(!JSON.stringify(modelsRef.structuredContent.modelCatalog).includes("never-leak"));
  assert.ok(!JSON.stringify(modelsRef.structuredContent.modelCatalog).includes("nested-secret"));

  // app_update_settings normalizes context_window and monitor reflects non-empty ctx in parens.
  const setCtx = await client.callTool({
    name: "app_update_settings", arguments: { session_id: sid, context_window: "600K" },
  });
  assert.equal(setCtx.isError, undefined, textOf(setCtx));
  assert.equal(setCtx.structuredContent.settings.contextWindow, "600k");
  const monWithCtx = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.match(textOf(monWithCtx), /\(effort=默认, ctx=600k, 权限=/);

  await client.callTool({ name: "app_update_settings", arguments: { session_id: sid, context_window: "auto" } });
  const monAuto = await client.callTool({ name: "open_codebuddy_monitor", arguments: { session_id: sid } });
  assert.ok(!textOf(monAuto).includes("ctx="), textOf(monAuto));

  // Combined model alias + permission downgrade + effort fallback + context fallback all preserved in note.
  const combo = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "combo fallback test", session_id: sid, cwd: workDir,
      model: "fake official", permission_mode: "bypassPermissions",
      reasoning_effort: "xhigh", context_window: "500k", wait_seconds: 20,
    },
  });
  assert.equal(combo.isError, undefined, textOf(combo));
  assert.match(textOf(combo), /status: completed/);
  assert.match(textOf(combo), /model: fake-official \(reasoning_effort=\(默认\)\)/);
  assert.ok(!textOf(combo).includes("context_window:"), textOf(combo));
  assert.match(textOf(combo), /已强制降级为 auto/);
  assert.match(textOf(combo), /已将模型 "fake official" 解析为 "fake-official"/);
  assert.match(textOf(combo), /不支持思考强度 xhigh/);
  assert.match(textOf(combo), /不支持上下文长度 500k/);
  assert.match(textOf(combo), /300k\/600k\/960k/);
  const comboJobId = jobIdFrom(textOf(combo));

  const fsStore = (await import("../src/job-store.mjs")).createJobStore({ dataDir, instanceId: `inst_ec_${process.pid}` });
  const comboJob = fsStore.loadJobsStrict().find((j) => j.jobId === comboJobId);
  assert.equal(comboJob.model, "fake-official");
  assert.equal(comboJob.reasoningEffort, "");
  assert.equal(comboJob.contextWindow, "");

  // Supported effort & context pass through to job, snapshot summary, dispatch event and reply text.
  const okRes = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "supported effort ctx", session_id: sid, cwd: workDir,
      model: "fake-official", reasoning_effort: "high", context_window: "600k", wait_seconds: 20,
    },
  });
  assert.equal(okRes.isError, undefined, textOf(okRes));
  assert.match(textOf(okRes), /model: fake-official \(reasoning_effort=high\)/);
  assert.match(textOf(okRes), /context_window: 600k/);
  assert.ok(!textOf(okRes).includes("不支持思考强度"));
  const okJobId = jobIdFrom(textOf(okRes));

  const snapOk = await client.callTool({
    name: "app_get_snapshot", arguments: { session_id: sid, scope: "session" },
  });
  const summaryItem = snapOk.structuredContent.jobs.find((j) => j.jobId === okJobId);
  assert.equal(summaryItem.contextWindow, "600k");
  assert.equal(summaryItem.reasoningEffort, "high");

  const jobsNow = fsStore.loadJobsStrict();
  const okJob = jobsNow.find((j) => j.jobId === okJobId);
  assert.equal(okJob.contextWindow, "600k");
  assert.ok(okJob.events.some((e) => e.type === "dispatch" && e.text.includes("ctx=600k")));
  const okSummary = fsStore.summarizeJob(comboJob);
  assert.equal("contextWindow" in okSummary, false);

  // Saved default contextWindow/reasoningEffort apply when omitted from dispatch args.
  await client.callTool({
    name: "app_update_settings",
    arguments: { session_id: sid, model: "fake-official", reasoning_effort: "low", context_window: "300k" },
  });
  const savedDefaultRes = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: { prompt: "use saved defaults", session_id: sid, cwd: workDir, wait_seconds: 20 },
  });
  assert.equal(savedDefaultRes.isError, undefined, textOf(savedDefaultRes));
  assert.match(textOf(savedDefaultRes), /model: fake-official \(reasoning_effort=low\)/);
  assert.match(textOf(savedDefaultRes), /context_window: 300k/);
  const savedJobId = jobIdFrom(textOf(savedDefaultRes));
  assert.equal(fsStore.loadJobsStrict().find((j) => j.jobId === savedJobId).contextWindow, "300k");

  // Whip with model alias: model note merges with context fallback note (exceeding local maxInputTokens 131072),
  // while supported xhigh->max effort on fake-local is preserved and turn input gets contextWindow.
  const whipFallback = await client.callTool({
    name: "codebuddy_whip",
    arguments: {
      job_id: savedJobId, session_id: sid, prompt: "switch to local and oversize ctx",
      model: "Fake Local Model", reasoning_effort: "max", context_window: "300k", wait_seconds: 20,
    },
  });
  assert.equal(whipFallback.isError, undefined, textOf(whipFallback));
  assert.match(textOf(whipFallback), /status: completed/);
  assert.match(textOf(whipFallback), /model: custom-local:fake-local \(reasoning_effort=max\)/);
  assert.ok(!textOf(whipFallback).includes("context_window:"), textOf(whipFallback));
  assert.match(textOf(whipFallback), /已将模型 "Fake Local Model" 解析为 "custom-local:fake-local"/);
  assert.match(textOf(whipFallback), /超出上限/);
  assert.equal(fsStore.loadJobsStrict().find((j) => j.jobId === savedJobId).contextWindow, "");

  // Whip with "max" context budget passes through --context-window max.
  const whipMax = await client.callTool({
    name: "codebuddy_whip",
    arguments: { job_id: savedJobId, session_id: sid, prompt: "max context", context_window: "MAX", wait_seconds: 20 },
  });
  assert.equal(whipMax.isError, undefined, textOf(whipMax));
  assert.match(textOf(whipMax), /context_window: max/);
  assert.equal(fsStore.loadJobsStrict().find((j) => j.jobId === savedJobId).contextWindow, "max");

  // Invalid context_window rejected by schema before touching settings/jobs.
  let invalidRejected = false;
  try {
    const badSet = await client.callTool({ name: "app_update_settings", arguments: { session_id: sid, context_window: "bogus-unit" } });
    invalidRejected = Boolean(badSet.isError);
  } catch {
    invalidRejected = true;
  }
  assert.equal(invalidRejected, true);
});

test("session auto-bind: unique running, recent activity, ambiguity fallback and safe workspaceLabel", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-autobind-"));
  const dataDir = path.join(tmp, "data");
  const workDirA = path.join(tmp, "proj-alpha");
  const workDirB = path.join(tmp, "proj-beta");
  fs.mkdirSync(workDirA, { recursive: true });
  fs.mkdirSync(workDirB, { recursive: true });
  let client;
  let transport;
  t.after(async () => {
    try { await client?.close(); } catch {}
    try { await transport?.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "src", "server.mjs"), "--data-dir", dataDir],
    env: {
      ...process.env,
      CODEBUDDY_BINARY_PATH: FAKE_CLI,
      CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK: "1",
    },
    stderr: "pipe",
  });
  client = new Client({ name: "autobind-test", version: "1.0.0" });
  await client.connect(transport);

  // 1. Fresh server with no activity => no suggestedSession.
  const snapEmpty = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session" } });
  assert.equal(snapEmpty.structuredContent.activeSessionId, undefined);
  assert.equal(snapEmpty.structuredContent.suggestedSession, null);

  // 2. Single recent activity via board_pin => suggestedSession reason="recent_activity".
  const sidA = "sess-alpha";
  const sidB = "sess-beta";
  await client.callTool({
    name: "board_pin",
    arguments: { session_id: sidA, key: "plan", title: "Alpha Plan", content: "step 1" },
  });
  const snapRecentOne = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session" } });
  assert.equal(snapRecentOne.structuredContent.activeSessionId, undefined);
  assert.deepEqual(snapRecentOne.structuredContent.suggestedSession, {
    sessionId: sidA,
    reason: "recent_activity",
  });

  // 3. Explicit session_id passed => activeSessionId set and suggestedSession null.
  const snapBound = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session", session_id: sidA } });
  assert.equal(snapBound.structuredContent.activeSessionId, sidA);
  assert.equal(snapBound.structuredContent.suggestedSession, null);

  // 4. Second session also has recent activity => ambiguous, suggestedSession falls back to null.
  await client.callTool({
    name: "board_pin",
    arguments: { session_id: sidB, key: "plan", title: "Beta Plan", content: "step 1" },
  });
  const snapRecentTwo = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session" } });
  assert.equal(snapRecentTwo.structuredContent.suggestedSession, null);

  // 5. Unique running job overrides multi-recent ambiguity => reason="unique_running" + safe workspaceLabel.
  const runA = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "HANG_UNTIL_ABORT alpha", session_id: sidA, cwd: workDirA,
      title: "Alpha Running", permission_mode: "read-only", wait_seconds: 0,
    },
  });
  const jobIdA = jobIdFrom(textOf(runA));
  const snapUniqueRun = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session" } });
  assert.equal(snapUniqueRun.structuredContent.suggestedSession?.sessionId, sidA);
  assert.equal(snapUniqueRun.structuredContent.suggestedSession?.reason, "unique_running");
  assert.equal(snapUniqueRun.structuredContent.suggestedSession?.jobId, jobIdA);
  const sessAEntry = snapUniqueRun.structuredContent.sessions.find((s) => s.sessionId === sidA);
  assert.equal(sessAEntry?.workspaceLabel, "proj-alpha");
  assert.ok(!sessAEntry.workspaceLabel.includes(tmp), "workspaceLabel must never expose absolute path");

  // 6. Two different sessions running simultaneously => ambiguous, suggestedSession falls back to null.
  const runB = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "HANG_UNTIL_ABORT beta", session_id: sidB, cwd: workDirB,
      title: "Beta Running", permission_mode: "read-only", wait_seconds: 0,
    },
  });
  const jobIdB = jobIdFrom(textOf(runB));
  const snapDualRun = await client.callTool({ name: "app_get_snapshot", arguments: { scope: "session" } });
  assert.equal(snapDualRun.structuredContent.suggestedSession, null);

  // Cleanup running test jobs.
  await client.callTool({ name: "codebuddy_abort", arguments: { job_id: jobIdA, session_id: sidA } });
  await client.callTool({ name: "codebuddy_abort", arguments: { job_id: jobIdB, session_id: sidB } });
});

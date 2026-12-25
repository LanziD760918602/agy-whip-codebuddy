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
  let client;
  t.after(async () => {
    try { await client?.close(); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "src", "server.mjs"), "--data-dir", dataDir],
    env: { ...process.env, CODEBUDDY_BINARY_PATH: FAKE_CLI },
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
    "app_get_snapshot", "app_update_settings", "app_abort_job", "app_delete_job", "app_clear_history",
  ]) {
    assert.ok(names.has(expected), `missing tool ${expected}`);
  }
  for (const banned of [
    "app_refresh_quota", "app_dismiss_update", "app_ack_dragon_context", "app_control_engine",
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
  assert.equal("update" in snap.structuredContent, false);
  assert.equal("models" in snap.structuredContent, false);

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
});

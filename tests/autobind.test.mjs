import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.OVERSEER_TEST_PACKAGE || SOURCE;

const FAKE_CLI = path.join(SOURCE, "tests", "fixtures", "fake-codebuddy.mjs");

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
      CODEBUDDY_CONFIG_DIR: tmp,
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

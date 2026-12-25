import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJobStore } from "../src/job-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join(ROOT, "scripts", "job-runner.mjs");
const WAITER = path.join(ROOT, "scripts", "wait-job.mjs");
const FAKE_CLI = path.join(ROOT, "tests", "fixtures", "fake-codebuddy.mjs");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNode(args, env, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Process timed out: ${args.join(" ")}\n${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function launchRunnerDetached(env, dataDir, jobId, whipCount, nonce) {
  return runNode([RUNNER, "--data-dir", dataDir, "--job", jobId, "--whip", String(whipCount), "--nonce", nonce, "--detach-launch"], env);
}

function seedRunningJob(store, { jobId, whipCount = 0, prompt, cwd, permissionMode = "auto" }) {
  const nonce = `nonce_${crypto.randomBytes(4).toString("hex")}`;
  const now = new Date().toISOString();
  const cbSessionId = "cb_" + crypto.randomUUID();
  store.updateJobs((jobs) => {
    jobs.push({
      jobId,
      sessionId: "sess_" + jobId,
      agentName: "worker-" + jobId.slice(-2),
      enableBoard: false,
      title: "test " + jobId,
      cwd,
      status: "running",
      whipCount,
      model: "",
      reasoningEffort: "",
      permissionMode,
      cbSessionId,
      worktreeRequested: false,
      launchNonce: nonce,
      launchDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
      startedAt: now,
      updatedAt: now,
      heartbeatAt: now,
      events: [],
      prompts: [{ whipCount, text: prompt, ts: now }],
      responses: [],
      lastResponse: "",
    });
    return [];
  });
  store.writeTurnInput(jobId, whipCount, nonce, {
    version: 1, jobId, whipCount, launchNonce: nonce, prompt, worktree: false, isWhip: whipCount > 0,
  });
  return { nonce, cbSessionId };
}

async function waitUntil(fn, timeoutMs = 15_000, interval = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error("waitUntil timed out");
}

function testEnv() {
  return { ...process.env, CODEBUDDY_BINARY_PATH: FAKE_CLI };
}

test("runner completes turn, wakes wait-job, and runs --resume whip round", async (t) => {
  const dataDir = makeTempDir("cb-data-");
  const cwd = makeTempDir("cb-cwd-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const store = createJobStore({ dataDir, instanceId: `inst_test_${process.pid}` });
  const jobId = "job_complete_1";
  const env = testEnv();
  const { nonce, cbSessionId } = seedRunningJob(store, { jobId, prompt: "hello codebuddy", cwd });

  // Pre-start waiter proves completion signal wakes a watcher already blocked on fs.watch.
  const waiterPromise = runNode([WAITER, "--data-dir", dataDir, "--job", jobId, "--whip", "0", "--timeout", "25"], env);
  await new Promise((r) => setTimeout(r, 300));
  const launch = await launchRunnerDetached(env, dataDir, jobId, 0, nonce);
  assert.equal(launch.code, 0, launch.stderr);

  const waited = await waiterPromise;
  assert.equal(waited.code, 0, waited.stderr);
  const signal = JSON.parse(waited.stdout.trim());
  assert.equal(signal.jobId, jobId);
  assert.equal(signal.status, "completed");

  const job = store.loadJobs().find((j) => j.jobId === jobId);
  assert.equal(job.status, "completed");
  assert.match(job.lastResponse, /fake reply for: hello codebuddy/);
  assert.equal(job.responses.length, 1);
  assert.equal(job.responses[0].whipCount, 0);
  assert.equal(job.modelUsed, "fake-model");
  assert.equal(job.durationMs, 123);
  assert.equal(job.tokenUsage.output_tokens, 5);
  assert.ok(job.events.some((e) => e.type === "cmd" && e.text.includes("echo hi")));

  // Whip round (--resume with the same cbSessionId).
  const wNonce = `nonce_${crypto.randomBytes(4).toString("hex")}`;
  store.updateJobs((jobs) => {
    const target = jobs.find((j) => j.jobId === jobId);
    Object.assign(target, {
      status: "running", whipCount: 1, launchNonce: wNonce,
      launchDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
      finishedAt: undefined, error: undefined, heartbeatAt: new Date().toISOString(),
    });
    return [];
  });
  store.writeTurnInput(jobId, 1, wNonce, {
    version: 1, jobId, whipCount: 1, launchNonce: wNonce, prompt: "rework please", worktree: false, isWhip: true,
  });
  await launchRunnerDetached(env, dataDir, jobId, 1, wNonce);
  await runNode([WAITER, "--data-dir", dataDir, "--job", jobId, "--whip", "1", "--timeout", "25"], env);

  const afterWhip = store.loadJobs().find((j) => j.jobId === jobId);
  assert.equal(afterWhip.status, "completed");
  assert.equal(afterWhip.cbSessionId, cbSessionId);
  assert.match(afterWhip.lastResponse, /whip reply for: rework please/);
  assert.equal(afterWhip.responses.length, 2);
  assert.equal(afterWhip.events.at(-1).text, "第 1 鞭返工完成，等待复查");
});

test("runner classifies result.is_error=true as failed even when process exit code is 0", async (t) => {
  const dataDir = makeTempDir("cb-fail-data-");
  const cwd = makeTempDir("cb-fail-cwd-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const store = createJobStore({ dataDir, instanceId: `inst_test_${process.pid}` });
  const jobId = "job_fail_1";
  const { nonce } = seedRunningJob(store, { jobId, prompt: "MOCK_FAIL please", cwd });

  const res = await runNode([RUNNER, "--data-dir", dataDir, "--job", jobId, "--whip", "0", "--nonce", nonce], testEnv());
  assert.equal(res.code, 0, res.stderr);
  const job = store.loadJobs().find((j) => j.jobId === jobId);
  assert.equal(job.status, "failed");
  assert.ok(job.error && job.error.includes("mock error happened"), job.error);
  assert.equal(store.readCompletionSignal(jobId, 0)?.status, "failed");
});

test("runner aborts a hanging turn on abort signal and kills child tree", async (t) => {
  const dataDir = makeTempDir("cb-abort-data-");
  const cwd = makeTempDir("cb-abort-cwd-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const store = createJobStore({ dataDir, instanceId: `inst_test_${process.pid}` });
  const jobId = "job_abort_1";
  const { nonce } = seedRunningJob(store, { jobId, prompt: "HANG_UNTIL_ABORT", cwd });

  const runnerProc = spawn(process.execPath, [RUNNER, "--data-dir", dataDir, "--job", jobId, "--whip", "0", "--nonce", nonce], {
    env: testEnv(), windowsHide: true,
  });
  const runnerExit = new Promise((resolve) => runnerProc.once("close", resolve));
  t.after(() => { try { runnerProc.kill(); } catch {} });

  await waitUntil(() => store.loadJobs().find((j) => j.jobId === jobId && j.runnerPid && j.lastResponse.includes("tick")));
  const running = store.loadJobs().find((j) => j.jobId === jobId);
  store.writeAbortSignal(jobId, 0, {
    ownerInstanceId: running.ownerInstanceId,
    sessionId: running.sessionId,
    reason: "测试中止",
    requestedAt: new Date().toISOString(),
  });

  let timeoutId;
  const exitCode = await Promise.race([
    runnerExit,
    new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("runner did not exit within 20s after abort")), 20_000);
    }),
  ]).finally(() => clearTimeout(timeoutId));
  assert.equal(exitCode, 0);
  const job = store.loadJobs().find((j) => j.jobId === jobId);
  assert.equal(job.status, "aborted");
  assert.equal(job.error, "任务已被中止");
});

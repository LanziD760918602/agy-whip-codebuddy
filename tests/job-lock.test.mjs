import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTEXT_WINDOW_SCHEMA,
  DEFAULT_SETTINGS,
  PERMISSION_MODE_ENUM,
  PERMISSION_MODE_RANK,
  createJobStore,
  findDirectWriteConflict,
  normalizeContextWindowSetting,
  sanitizeJob,
  sanitizeSettings,
  summarizeJob,
} from "../src/job-store.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-overseer-js-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup on Windows transient locks
    }
  });
  return dir;
}

test("DEFAULT_SETTINGS only has CodeBuddy permission/model fields and safe auto defaults", () => {
  assert.equal(DEFAULT_SETTINGS.model, "");
  assert.equal(DEFAULT_SETTINGS.reasoningEffort, "");
  assert.equal(DEFAULT_SETTINGS.permissionMode, "auto");
  assert.equal(DEFAULT_SETTINGS.permissionCeiling, "auto");
  assert.equal(DEFAULT_SETTINGS.renderMarkdown, true);
  assert.equal(DEFAULT_SETTINGS.dismissedUpdateVersion, "");
  for (const bad of ["serviceTier", "dragonSpeakLevel", "sandbox", "cacheKeepAlive"]) {
    assert.equal(bad in DEFAULT_SETTINGS, false, `${bad} must be removed`);
  }
});

test("4-level permission ladder ranks, enum and ceiling upgrades/downgrades work", (t) => {
  assert.deepEqual(PERMISSION_MODE_RANK, { "read-only": 0, acceptEdits: 1, auto: 2, bypassPermissions: 3 });
  for (const mode of ["read-only", "acceptEdits", "auto", "bypassPermissions"]) {
    assert.equal(PERMISSION_MODE_ENUM.safeParse(mode).success, true);
  }
  for (const bad of ["danger-full-access", "workspace-write", "plan", "bypass", ""]) {
    assert.equal(PERMISSION_MODE_ENUM.safeParse(bad).success, false, `must reject ${bad}`);
  }

  const dir = makeTempDir(t);
  const store = createJobStore({ dataDir: dir, instanceId: "inst_test" });
  for (const mode of ["read-only", "acceptEdits", "auto"]) {
    assert.deepEqual(store.enforcePermissionCeiling(mode), { permissionMode: mode, downgraded: false });
  }
  // Default ceiling is auto: bypassPermissions must be downgraded.
  assert.deepEqual(store.enforcePermissionCeiling("bypassPermissions"), { permissionMode: "auto", downgraded: true });

  store.updateSettingsLocked((s) => {
    s.permissionCeiling = "bypassPermissions";
    s.model = "  deepseek-v4.1-flash  ";
  });
  for (const mode of ["read-only", "acceptEdits", "auto", "bypassPermissions"]) {
    assert.deepEqual(store.enforcePermissionCeiling(mode), { permissionMode: mode, downgraded: false });
  }

  store.updateSettingsLocked((s) => {
    s.permissionCeiling = "acceptEdits";
    s.permissionMode = "bypassPermissions";
  });
  assert.equal(store.loadSettingsStrict().permissionMode, "bypassPermissions");
  assert.deepEqual(store.enforcePermissionCeiling("bypassPermissions"), { permissionMode: "acceptEdits", downgraded: true });
  assert.deepEqual(store.enforcePermissionCeiling("auto"), { permissionMode: "acceptEdits", downgraded: true });
  assert.deepEqual(store.enforcePermissionCeiling("acceptEdits"), { permissionMode: "acceptEdits", downgraded: false });
  assert.deepEqual(store.enforcePermissionCeiling("read-only"), { permissionMode: "read-only", downgraded: false });

  // illegal values must be sanitized back to safe defaults
  store.updateSettingsLocked((s) => {
    s.permissionCeiling = "danger-full-access";
    s.permissionMode = "workspace-write";
    s.reasoningEffort = "bogus-effort";
  });
  const s = store.loadSettingsStrict();
  assert.equal(s.permissionCeiling, "auto");
  assert.equal(s.permissionMode, "auto");
  assert.equal(s.reasoningEffort, "");
  assert.equal(s.model, "deepseek-v4.1-flash");

  const cleaned = sanitizeJob({ jobId: "cb_clean", permissionMode: "bypassPermissions", developerInstructions: "old", tokenUsage: { input_tokens: 1, cache_creation_input_tokens: 7 } });
  assert.equal(cleaned.permissionMode, "bypassPermissions");
  assert.equal(cleaned.developerInstructions, undefined);
  assert.equal(cleaned.tokenUsage.cache_creation_input_tokens, 7);
});

test("findDirectWriteConflict blocks same-cwd non-worktree writes only", () => {
  const cwd = path.join(os.tmpdir(), "proj-x");
  const runningWrite = {
    jobId: "cb_a",
    cwd,
    status: "running",
    permissionMode: "auto",
    worktreeRequested: false,
  };
  const jobs = [runningWrite];

  assert.equal(findDirectWriteConflict(jobs, { cwd, permissionMode: "auto", worktree: false })?.jobId, "cb_a");
  assert.equal(findDirectWriteConflict(jobs, { cwd: cwd + path.sep, permissionMode: "acceptEdits", worktree: false })?.jobId, "cb_a");
  assert.equal(findDirectWriteConflict(jobs, { cwd, permissionMode: "bypassPermissions", worktree: false })?.jobId, "cb_a");
  assert.equal(findDirectWriteConflict(jobs, { cwd, permissionMode: "read-only", worktree: false }), null);
  assert.equal(findDirectWriteConflict(jobs, { cwd, permissionMode: "auto", worktree: true }), null);
  assert.equal(findDirectWriteConflict(jobs, { cwd: cwd + "-other", permissionMode: "auto", worktree: false }), null);
  assert.equal(
    findDirectWriteConflict(jobs, { cwd, permissionMode: "auto", worktree: false, excludeJobId: "cb_a" }),
    null,
  );

  // running worktree write on different cwd does not conflict with direct cwd write
  const wtJob = { jobId: "cb_wt", cwd: cwd + "-wt", status: "running", permissionMode: "auto", worktreeRequested: true, worktreePath: cwd + "-wt" };
  assert.equal(findDirectWriteConflict([wtJob], { cwd, permissionMode: "auto", worktree: false }), null);

  for (const status of ["completed", "failed", "aborted"]) {
    assert.equal(findDirectWriteConflict([{ ...runningWrite, status }], { cwd, permissionMode: "auto", worktree: false }), null);
  }
});

test("job store keeps cbSessionId/worktreeRequested/permissionMode across reload and sidecar IO works", (t) => {
  const dir = makeTempDir(t);
  const store = createJobStore({ dataDir: dir, instanceId: "inst_io" });
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });

  store.updateJobs((jobs) => {
    jobs.push({
      jobId: "cb_persist",
      sessionId: "antigravity-sess-1",
      cbSessionId: "12345678-1234-1234-1234-123456789012",
      worktreeRequested: false,
      agentName: "worker1",
      enableBoard: true,
      title: "持久化测试",
      cwd,
      status: "running",
      whipCount: 0,
      permissionMode: "bypassPermissions",
      model: "",
      reasoningEffort: "",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
      prompts: [],
      responses: [],
      lastResponse: "",
      diffStat: "",
      diffText: "",
      changedFiles: [],
    });
    return [];
  });

  const reloaded = store.loadJobsStrict();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].cbSessionId, "12345678-1234-1234-1234-123456789012");
  assert.equal(reloaded[0].permissionMode, "bypassPermissions");
  assert.equal(reloaded[0].worktreeRequested, false);

  store.writeTurnInput("cb_persist", 0, "nonce123", { version: 1, jobId: "cb_persist", whipCount: 0, launchNonce: "nonce123", prompt: "hi" });
  assert.equal(store.readTurnInput("cb_persist", 0, "nonce123").prompt, "hi");
  store.removeTurnInput("cb_persist", 0, "nonce123");
  assert.equal(store.readTurnInput("cb_persist", 0, "nonce123"), undefined);

  store.writeAbortSignal("cb_persist", 0, { ownerInstanceId: "inst_io", reason: "stop", requestedAt: new Date().toISOString() });
  assert.equal(store.readAbortSignal("cb_persist", 0).reason, "stop");

  const summary = store.summarizeJob ? store.summarizeJob(reloaded[0]) : reloaded[0];
  assert.equal(summary.permissionMode, "bypassPermissions");
});

test("contextWindow schema, normalization, settings persistence and job summary projection", (t) => {
  assert.equal(DEFAULT_SETTINGS.contextWindow, "");

  for (const ok of ["", "auto", "default", "max", "AUTO", "Max", "300k", "300K", "1m", "960000", "1.5m", "600k"]) {
    assert.equal(CONTEXT_WINDOW_SCHEMA.safeParse(ok).success, true, `should accept ${ok}`);
  }
  for (const bad of ["0", "-1", "0k", "abc", "300kb", "1.5", "20k extra", "1".repeat(25), null, undefined, 300]) {
    assert.equal(CONTEXT_WINDOW_SCHEMA.safeParse(bad).success, false, `should reject ${JSON.stringify(bad)}`);
  }

  assert.equal(normalizeContextWindowSetting("auto"), "");
  assert.equal(normalizeContextWindowSetting(" DEFAULT "), "");
  assert.equal(normalizeContextWindowSetting("Max"), "max");
  assert.equal(normalizeContextWindowSetting("600K"), "600k");
  assert.equal(normalizeContextWindowSetting(123), "");

  assert.equal(sanitizeSettings({ contextWindow: "auto" }).contextWindow, "");
  assert.equal(sanitizeSettings({ contextWindow: "default" }).contextWindow, "");
  assert.equal(sanitizeSettings({ contextWindow: "MAX" }).contextWindow, "max");
  assert.equal(sanitizeSettings({ contextWindow: "600K" }).contextWindow, "600k");
  assert.equal(sanitizeSettings({ contextWindow: "bogus" }).contextWindow, "");
  assert.equal(sanitizeSettings({}).contextWindow, "");

  assert.equal(sanitizeJob({ jobId: "cb_ctx1", contextWindow: "Auto" }).contextWindow, "");
  assert.equal(sanitizeJob({ jobId: "cb_ctx2", contextWindow: "1M" }).contextWindow, "1m");
  assert.equal(sanitizeJob({ jobId: "cb_ctx3", contextWindow: "not-a-size" }).contextWindow, "");
  assert.equal("contextWindow" in summarizeJob(sanitizeJob({ jobId: "cb_ctx4" })), false);
  assert.equal(summarizeJob(sanitizeJob({ jobId: "cb_ctx5", contextWindow: "300k" })).contextWindow, "300k");

  const dir = makeTempDir(t);
  const store = createJobStore({ dataDir: dir, instanceId: "inst_ctx_persist" });
  store.updateSettingsLocked((s) => { s.contextWindow = "600k"; });
  assert.equal(store.loadSettingsStrict().contextWindow, "600k");
  const reopened = createJobStore({ dataDir: dir, instanceId: "inst_ctx_persist2" });
  assert.equal(reopened.loadSettingsStrict().contextWindow, "600k");

  store.updateSettingsLocked((s) => { s.contextWindow = "auto"; });
  assert.equal(reopened.loadSettingsStrict().contextWindow, "");
  store.updateSettingsLocked((s) => { s.contextWindow = "totally-invalid!!"; });
  assert.equal(reopened.loadSettingsStrict().contextWindow, "");
});

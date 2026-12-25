import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SETTINGS,
  createJobStore,
  findDirectWriteConflict,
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

test("DEFAULT_SETTINGS only has CodeBuddy permission/model fields", () => {
  assert.equal(DEFAULT_SETTINGS.model, "");
  assert.equal(DEFAULT_SETTINGS.reasoningEffort, "");
  assert.equal(DEFAULT_SETTINGS.permissionMode, "auto");
  assert.equal(DEFAULT_SETTINGS.permissionCeiling, "auto");
  assert.equal(DEFAULT_SETTINGS.renderMarkdown, true);
  for (const bad of ["serviceTier", "dragonSpeakLevel", "sandbox", "cacheKeepAlive", "dismissedUpdateVersion"]) {
    assert.equal(bad in DEFAULT_SETTINGS, false, `${bad} must be removed`);
  }
});

test("permission ceiling downgrades exceeding modes and persists sanitized settings", (t) => {
  const dir = makeTempDir(t);
  const store = createJobStore({ dataDir: dir, instanceId: "inst_test" });
  assert.deepEqual(store.enforcePermissionCeiling("read-only"), { permissionMode: "read-only", downgraded: false });
  assert.deepEqual(store.enforcePermissionCeiling("acceptEdits"), { permissionMode: "acceptEdits", downgraded: false });
  assert.deepEqual(store.enforcePermissionCeiling("auto"), { permissionMode: "auto", downgraded: false });

  store.updateSettingsLocked((s) => {
    s.permissionCeiling = "acceptEdits";
    s.model = "  deepseek-v4.1-flash  ";
  });
  assert.deepEqual(store.enforcePermissionCeiling("auto"), { permissionMode: "acceptEdits", downgraded: true });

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
      permissionMode: "auto",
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
  assert.equal(reloaded[0].permissionMode, "auto");
  assert.equal(reloaded[0].worktreeRequested, false);

  store.writeTurnInput("cb_persist", 0, "nonce123", { version: 1, jobId: "cb_persist", whipCount: 0, launchNonce: "nonce123", prompt: "hi" });
  assert.equal(store.readTurnInput("cb_persist", 0, "nonce123").prompt, "hi");
  store.removeTurnInput("cb_persist", 0, "nonce123");
  assert.equal(store.readTurnInput("cb_persist", 0, "nonce123"), undefined);

  store.writeAbortSignal("cb_persist", 0, { ownerInstanceId: "inst_io", reason: "stop", requestedAt: new Date().toISOString() });
  assert.equal(store.readAbortSignal("cb_persist", 0).reason, "stop");

  const summary = store.summarizeJob ? store.summarizeJob(reloaded[0]) : reloaded[0];
  assert.equal(summary.permissionMode, "auto");
});

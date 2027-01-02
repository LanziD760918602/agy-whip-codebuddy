import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runCodebuddyTurn } from "../src/codebuddy-runtime.mjs";
import { prepareWorktree, killProcessTree, killProcessTreeSync } from "../src/git-workspace.mjs";
import { addJobEvent, createJobStore, findDirectWriteConflict, finishJobRecord, loadJson, withFileLock } from "../src/job-store.mjs";

const RUNNER_INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROGRESS_FIELDS = [
  "events", "lastResponse", "diffStat", "diffText", "changedFiles", "threadId", "cwd",
  "worktreePath", "worktreeBase", "worktreePreparing", "originRepoRoot",
  "permissionMode", "cbSessionId", "modelUsed", "durationMs", "creditsUsed", "deniedToolCount", "tokenUsage",
];
const TRANSIENT_SIGNAL_ERRORS = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES", "EINTR", "EAGAIN"]);
const DEFAULT_ABORT_REASON = "任务已被中止";
const INLINE_HEARTBEAT_INTERVAL_MS = 30_000;
const LOST_OWNERSHIP_REASON = "任务记录已被回收，后台 Runner 已停止执行";

function readOptions() {
  const { values, tokens } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      job: { type: "string" },
      whip: { type: "string" },
      nonce: { type: "string" },
      "detach-launch": { type: "boolean", default: false },
    },
    tokens: true,
  });
  const { "data-dir": dataDir, job: jobId, whip, nonce: launchNonce, "detach-launch": detachLaunch } = values;
  const whipCount = Number(whip);
  const expectedTokens = detachLaunch ? 5 : 4;
  if (tokens.length !== expectedTokens || !dataDir?.trim() || dataDir.includes("\0") ||
      !/^[a-zA-Z0-9_-]+$/.test(jobId ?? "") || !/^\d+$/.test(whip ?? "") ||
      !Number.isSafeInteger(whipCount) || !/^[a-zA-Z0-9_-]{1,64}$/.test(launchNonce ?? "")) {
    throw new Error("Expected --data-dir <dir> --job <jobId> --whip <count> --nonce <nonce> [--detach-launch].");
  }
  return { dataDir, jobId, whipCount, launchNonce, detachLaunch };
}

function copyProgress(target, source) {
  for (const field of PROGRESS_FIELDS) {
    if (source[field] === undefined) delete target[field];
    else target[field] = source[field];
  }
}

function warn(operation, error) {
  process.emitWarning(`Job runner ${operation} failed (${error.code || error.name}).`);
}

async function ensureCompletionSignal(store, job) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (store.readCompletionSignal(job.jobId, job.whipCount)) return;
      withFileLock(store.JOBS_LOCK, RUNNER_INSTANCE_ID, () => {
        const current = store.loadJobsStrict().find((record) =>
          record.jobId === job.jobId && record.whipCount === job.whipCount && record.status === job.status);
        if (current) store.writeCompletionSignal(current, 50);
      });
      return;
    } catch (error) {
      const code = error.code ?? error.errors?.[0]?.code;
      if (attempt === 2 || !TRANSIENT_SIGNAL_ERRORS.has(code)) {
        warn("completion signal publication", error);
        return;
      }
      await delay(50 * (attempt + 1));
    }
  }
}

async function run({ dataDir, jobId, whipCount, launchNonce }) {
  const store = createJobStore({ dataDir, instanceId: RUNNER_INSTANCE_ID });
  const isRunningTurn = (job) => job.jobId === jobId && job.status === "running" && job.whipCount === whipCount;
  const ownsTurn = (job) => isRunningTurn(job) && job.ownerInstanceId === RUNNER_INSTANCE_ID;
  const monitor = store.createJobsMonitor(store.loadJobsStrict);
  let liveJob;
  for (let attempt = 0; ; attempt++) {
    try {
      let claimed;
      store.updateJobs((jobs) => {
        const target = jobs.find((job) => isRunningTurn(job) && job.launchNonce === launchNonce);
        if (!target) return;
        const now = new Date().toISOString();
        Object.assign(target, {
          ownerInstanceId: RUNNER_INSTANCE_ID,
          runnerPid: process.pid,
          heartbeatAt: now,
          updatedAt: now,
        });
        delete target.launchNonce;
        delete target.launchDeadlineAt;
        claimed = target;
        return [];
      }, { beforeRelease: monitor.markWritten });
      if (!claimed) return;
      liveJob = claimed;
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      await delay(100 * 2 ** attempt);
    }
  }

  let currentChild = null;
  let abortHandle = null;
  let lastInlineHeartbeatAt = Date.parse(liveJob.heartbeatAt);
  let dirty = false;
  let finalized = false;
  let progressInterval;
  let abortInterval;
  let escalationTimer;
  let shutdown;
  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });

  function onEvent() {
    dirty = true;
  }

  function onProgress(_job, { immediate } = {}) {
    dirty = true;
    if (immediate) saveProgress();
  }

  async function finalize(job, status, error, eventType, eventText) {
    if (finalized) return;
    finalized = true;
    if (job.status === "running") finishJobRecord(job, status, error, eventType, eventText);

    let committed;
    let takenOver;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        committed = undefined;
        store.updateJobs((jobs) => {
          const target = jobs.find(ownsTurn);
          if (!target) {
            takenOver = jobs.some(isRunningTurn);
            return;
          }
          copyProgress(target, job);
          Object.assign(target, {
            status: job.status,
            error: job.error,
            finishedAt: job.finishedAt,
            updatedAt: job.finishedAt,
            heartbeatAt: job.finishedAt,
            responses: job.responses,
          });
          committed = target;
          return [target];
        });
        break;
      } catch (commitError) {
        if (attempt === 2) throw commitError;
        await delay(100 * (attempt + 1));
      }
    }
    if (takenOver) return;
    try {
      if (committed) await ensureCompletionSignal(store, committed);
    } finally {
      for (const remove of [store.removeHeartbeat, store.removeLaunchError, store.removeAbortSignal]) {
        try {
          remove(jobId, whipCount);
        } catch (error) {
          warn("turn signal cleanup", error);
        }
      }
    }
  }

  function killCurrentSync() {
    if (currentChild) killProcessTreeSync(currentChild, { detachedGroup: true });
  }

  function killCurrentAsync() {
    return new Promise((resolve) => {
      if (!currentChild) return resolve();
      killProcessTree(currentChild, resolve, { detachedGroup: true });
    });
  }

  function stopAborted(reason, synchronous) {
    if (shutdown) return;
    if (finalized) {
      if (synchronous) killCurrentSync();
      return;
    }
    liveJob.cancelRequested = true;
    liveJob.cancelReason = reason;
    const abortedJob = { ...liveJob, events: [...liveJob.events], responses: [...liveJob.responses] };
    abortHandle?.abort(reason);
    shutdown = (async () => {
      if (synchronous) {
        try {
          await finalize(abortedJob, "aborted", reason, "abort", reason);
        } finally {
          killCurrentSync();
        }
      } else {
        try {
          await killCurrentAsync();
        } finally {
          await finalize(abortedJob, "aborted", reason, "abort", reason);
        }
      }
    })().catch((error) => warn("shutdown", error)).finally(resolveStopped);
  }

  function readAbortSignal() {
    const signal = store.readAbortSignal(jobId, whipCount);
    if (signal) return signal;
    const ownerless = loadJson(store.abortSignalPath(jobId, whipCount));
    if (ownerless && typeof ownerless === "object" && !Array.isArray(ownerless) &&
        (ownerless.ownerInstanceId == null || ownerless.ownerInstanceId === "") &&
        (ownerless.jobId === undefined || ownerless.jobId === jobId) &&
        (ownerless.whipCount === undefined || ownerless.whipCount === whipCount) &&
        (ownerless.reason === undefined || typeof ownerless.reason === "string")) return ownerless;
  }

  function saveProgress() {
    if (finalized || shutdown) return;
    const heartbeatAt = new Date().toISOString();
    let refreshHeartbeat = false;
    try {
      store.writeHeartbeat(jobId, whipCount, RUNNER_INSTANCE_ID, heartbeatAt);
    } catch (error) {
      warn("heartbeat persistence", error);
      refreshHeartbeat = Date.now() - lastInlineHeartbeatAt >= INLINE_HEARTBEAT_INTERVAL_MS;
    }
    try {
      flushProgress(heartbeatAt, refreshHeartbeat);
    } catch (error) {
      warn("progress persistence", error);
    }
  }

  function flushProgress(heartbeatAt, refreshHeartbeat = false) {
    let owned;
    if (dirty || refreshHeartbeat) {
      store.updateJobs((jobs) => {
        const target = jobs.find(ownsTurn);
        if (!target) return;
        owned = true;
        if (dirty) {
          copyProgress(target, liveJob);
          target.updatedAt = heartbeatAt;
        }
        target.heartbeatAt = heartbeatAt;
        return [];
      }, { beforeRelease: monitor.markWritten });
      if (owned) lastInlineHeartbeatAt = Date.parse(heartbeatAt);
      dirty = false;
    } else {
      const jobs = monitor.readIfChanged();
      if (!jobs) return;
      owned = jobs.some(ownsTurn);
    }
    if (!owned && !finalized && !shutdown) stopAborted(LOST_OWNERSHIP_REASON, false);
  }

  function pollAbort() {
    if (finalized || shutdown || liveJob.cancelRequested) return;
    let signal;
    try {
      signal = liveJob.batchId && Date.now() >= liveJob.batchDeadline ? {reason:"批次预算到期"} : readAbortSignal();
    } catch (error) {
      warn("abort signal read", error);
      return;
    }
    if (!signal || (signal.ownerInstanceId && signal.ownerInstanceId !== RUNNER_INSTANCE_ID) ||
        (signal.sessionId != null && signal.sessionId !== liveJob.sessionId)) return;

    const reason = signal.reason || DEFAULT_ABORT_REASON;
    liveJob.cancelRequested = true;
    liveJob.cancelReason = reason;
    addJobEvent(liveJob, "abort", reason);
    dirty = true;
    escalationTimer = setTimeout(() => {
      if (!finalized && (!currentChild || (currentChild.exitCode == null && currentChild.signalCode == null))) {
        stopAborted(reason, false);
      }
    }, 12_000);
    saveProgress();
    abortHandle?.abort(reason);
  }

  const handleInterrupt = () => stopAborted(liveJob.cancelReason || DEFAULT_ABORT_REASON, true);
  process.on("SIGINT", handleInterrupt);
  process.on("SIGTERM", handleInterrupt);

  async function execute() {
    let input;
    try {
      try {
        input = store.readTurnInput(jobId, whipCount, launchNonce);
      } finally {
        store.removeTurnInput(jobId, whipCount, launchNonce);
      }
    } catch {
      throw new Error("无法读取或删除后台任务输入");
    }
    if (input?.jobId !== jobId || input.whipCount !== whipCount || input.launchNonce !== launchNonce ||
        typeof input.prompt !== "string" || input.prompt.length === 0) {
      throw new Error("后台任务输入无效");
    }

    progressInterval = setInterval(saveProgress, 2_000);
    abortInterval = setInterval(pollAbort, 1_000);
    pollAbort();

    const { permissionMode, downgraded } = store.enforcePermissionCeiling(liveJob.permissionMode);
    if (downgraded || permissionMode !== liveJob.permissionMode) {
      liveJob.permissionMode = permissionMode;
      addJobEvent(liveJob, "tool", "侧边栏权限上限已降级为 " + permissionMode);
      onProgress(liveJob, { immediate: true });
    }

    if (input.worktree && !input.isWhip && !liveJob.cancelRequested) {
      await prepareWorktree(liveJob, {
        worktreesDir: store.WORKTREES_DIR,
        onEvent,
        onPersist() {
          dirty = true;
          flushProgress(new Date().toISOString());
        },
        isCancelled: () => liveJob.cancelRequested || Boolean(shutdown),
      });
    }

    if (shutdown) return;
    if (liveJob.cancelRequested) {
      const reason = liveJob.cancelReason;
      await finalize(liveJob, "aborted", reason, "abort", reason);
      return;
    }

    if (!liveJob.worktreePath && liveJob.permissionMode !== "read-only" && !liveJob.cancelRequested && !shutdown) {
      let conflict;
      store.updateJobs((jobs) => {
        conflict = findDirectWriteConflict(jobs, {
          cwd: liveJob.cwd, permissionMode: liveJob.permissionMode, worktree: false, excludeJobId: liveJob.jobId,
        });
        return;
      });
      if (conflict) {
        const msg = `Worktree 已跳过且同一工作目录已有施工任务正在运行: ${conflict.jobId}，已中止本次写入以防并发覆盖`;
        await finalize(liveJob, "failed", msg, "error", msg);
        return;
      }
    }

    await runCodebuddyTurn(liveJob, input, {
      dataDir: store.DATA_DIR,
      pluginRoot: PLUGIN_ROOT,
      onEvent(job, type, text) {
        addJobEvent(job, type, text);
        dirty = true;
      },
      onProgress,
      isCancelled: () => Boolean(liveJob.cancelRequested || shutdown),
      registerChild(child) {
        currentChild = child;
      },
      registerAbortHandle(handle) {
        abortHandle = handle;
      },
      onFinalize(job, status, error, eventType, eventText) {
        if (!shutdown) return finalize(job, status, error, eventType, eventText);
      },
    });
  }

  try {
    await Promise.race([execute(), stopped]);
  } catch (error) {
    if (finalized || shutdown) {
      warn("turn finalization", error);
    } else {
      const aborted = liveJob.cancelRequested;
      const reason = aborted ? liveJob.cancelReason : error.message;
      try {
        await finalize(liveJob, aborted ? "aborted" : "failed", reason, aborted ? "abort" : "error", reason);
      } catch (failure) {
        warn("turn finalization", failure);
      }
    }
  } finally {
    clearInterval(progressInterval);
    clearInterval(abortInterval);
    clearTimeout(escalationTimer);
    killCurrentSync();
    try {
      await shutdown;
    } catch (error) {
      warn("engine disposal", error);
    }
    process.exit(0);
  }
}

let options;
try {
  options = readOptions();
  if (options.detachLaunch) {
    // Double-fork detaches PPID so host process-tree kills on MCP reload cannot reach the runner.
    const child = spawn(process.execPath, [
      fileURLToPath(import.meta.url),
      "--data-dir", options.dataDir,
      "--job", options.jobId,
      "--whip", String(options.whipCount),
      "--nonce", options.launchNonce,
    ], { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.unref();
  } else {
    await run(options);
  }
} catch (error) {
  if (options && !options.detachLaunch) {
    try {
      const store = createJobStore({ dataDir: options.dataDir, instanceId: RUNNER_INSTANCE_ID });
      store.writeLaunchError(options.jobId, options.whipCount, error.message);
    } catch (writeError) {
      warn("launch error persistence", writeError);
    }
  }
  console.error(error.message);
  process.exitCode = 1;
}

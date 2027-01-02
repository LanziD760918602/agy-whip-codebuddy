import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const MAX_HISTORY_JOBS = 50;
const MAX_EVENTS_PER_JOB = 200;
const MAX_PROMPTS_PER_JOB = 20;
const MAX_STORED_PROMPT_CHARS = 32_000;
const MAX_RESPONSES_PER_JOB = 20;
const MAX_STORED_TURN_RESPONSE_CHARS = 32_000;
const MAX_LATEST_RESPONSE_CHARS = 60_000;
const MAX_SNAPSHOT_RESPONSES_BYTES = 240_000;
const MAX_STORED_RESPONSE_CHARS = 120_000;
const MAX_MODEL_RESPONSE_CHARS = 16_000;
const MAX_DIFF_CHARS = 40_000;
const DIFF_TRUNCATION_MARKER = "\n\n... [diff 已截断，超过 40000 字符]";
const HISTORY_RESPONSE_TRUNCATION = "\n\n…（该轮历史回复已截断）";
const LATEST_RESPONSE_TRUNCATION = "\n\n…（该轮回复已截断）";
const SNAPSHOT_RESPONSE_TRUNCATION = "\n\n…（超出侧边栏快照体积上限，已截断）";
const DEFAULT_SETTINGS = {
  model: "",
  reasoningEffort: "",
  contextWindow: "",
  permissionMode: "auto",
  permissionCeiling: "auto",
  maxWaitSeconds: 25,
  renderMarkdown: true,
  dismissedUpdateVersion: "",
  revision: 0,
};

const EFFORT_SCHEMA = z
  .string()
  .trim()
  .refine((value) => value === "" || /^(minimal|low|medium|high|xhigh|max)$/.test(value), "Invalid reasoning_effort");
const CONTEXT_WINDOW_SCHEMA = z
  .string()
  .trim()
  .max(24)
  .refine((value) => {
    const s = value.toLowerCase();
    if (s === "" || s === "auto" || s === "default" || s === "max") return true;
    if (!/^\d+(?:\.\d+)?[km]?$/.test(s)) return false;
    const n = Number(s.replace(/[km]$/, ""));
    return n > 0 && (s.endsWith("k") || s.endsWith("m") || Number.isInteger(n));
  }, "Invalid context_window");

function normalizeContextWindowSetting(value) {
  if (typeof value !== "string") return "";
  const s = value.trim().toLowerCase();
  if (s === "" || s === "auto" || s === "default") return "";
  return s;
}

function sanitizeContextWindowValue(value) {
  const res = CONTEXT_WINDOW_SCHEMA.safeParse(value);
  return res.success ? normalizeContextWindowSetting(res.data) : "";
}
const REQUIRED_SESSION_ID = z.string().refine((value) => Boolean(value.trim()), "session_id is required");
const SESSION_ID_SCHEMA = REQUIRED_SESSION_ID.optional();
const AGENT_NAME = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/);
const PERMISSION_MODE_ENUM = z.enum(["read-only", "acceptEdits", "auto", "bypassPermissions"]);
const VALID_STATUSES = new Set(["running", "completed", "failed", "aborted"]);
const PERMISSION_MODE_LABELS = {
  "read-only": "只读",
  acceptEdits: "常规编辑 acceptEdits",
  auto: "自动审批 auto",
  bypassPermissions: "完全权限 bypassPermissions",
};
const PERMISSION_MODE_RANK = {
  "read-only": 0,
  acceptEdits: 1,
  auto: 2,
  bypassPermissions: 3,
};
const LAUNCH_CLAIM_DEADLINE_MS = 30_000;
const RUNNER_HEARTBEAT_STALE_MS = 120_000;
const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const NONCE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const TURN_INPUT_PATTERN = /^[a-zA-Z0-9_-]+\.w\d+\.[a-zA-Z0-9_-]{1,64}\.json(?:\.[a-zA-Z0-9_-]+\.[a-f0-9]+\.tmp)?$/;
const TRANSIENT_FILE_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);
const TRANSIENT_SIGNAL_ERRORS = new Set(["ENOENT", ...TRANSIENT_FILE_ERRORS]);
const SIGNAL_WRITE_RETRY_ERRORS = new Set([...TRANSIENT_FILE_ERRORS, "EINTR", "EAGAIN", "EMFILE", "ENFILE"]);
const FILE_WAIT = new Int32Array(new SharedArrayBuffer(4));
const activeLocks = new Set();

function retryFileOperation(operation, budgetMs = 1500) {
  const deadline = performance.now() + budgetMs;
  let delay = 15;
  while (true) {
    try {
      return operation();
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!TRANSIENT_FILE_ERRORS.has(error.code) || remaining <= 0) throw error;
      Atomics.wait(FILE_WAIT, 0, 0, Math.min(remaining, delay + Math.random() * 10));
      delay = Math.min(250, delay * 2);
    }
  }
}

function removeFileWithRetry(filePath, budgetMs = 300) {
  retryFileOperation(() => fs.rmSync(filePath, { force: true }), budgetMs);
}

function loadJson(filePath, fallback) {
  try {
    return loadJsonStrict(filePath, fallback);
  } catch {
    return fallback;
  }
}

function loadJsonStrict(filePath, fallbackOnEnoent) {
  try {
    return JSON.parse(retryFileOperation(() => fs.readFileSync(filePath, "utf8"), 300));
  } catch (error) {
    if (error.code === "ENOENT" && arguments.length > 1) return fallbackOnEnoent;
    throw error;
  }
}

function saveJson(filePath, value, instanceId, { mode, compact = false, renameBudgetMs } = {}) {
  const text = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  saveText(filePath, text, instanceId, { mode, renameBudgetMs });
}

function saveText(filePath, text, instanceId, { mode, renameBudgetMs } = {}) {
  const owner = JOB_ID_PATTERN.test(instanceId ?? "") ? instanceId : "tmp";
  const tmp = `${filePath}.${owner}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const cleanupDeadline = renameBudgetMs === undefined ? Infinity : performance.now() + renameBudgetMs;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode, flag: "wx" });
    retryFileOperation(() => fs.renameSync(tmp, filePath), renameBudgetMs ?? 1000);
  } catch (error) {
    if (error.code !== "EEXIST" || error.syscall !== "open") {
      try {
        // An explicit retry budget also caps cleanup of a failed write.
        removeFileWithRetry(tmp, Math.min(300, Math.max(0, cleanupDeadline - performance.now())));
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Could not write ${path.basename(filePath)} or remove its temporary file`);
      }
    }
    throw error;
  }
}

function sanitizeSettings(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const model = typeof obj.model === "string" ? obj.model.trim().slice(0, 120) : DEFAULT_SETTINGS.model;
  const effortRes = EFFORT_SCHEMA.safeParse(obj.reasoningEffort);
  const permRes = PERMISSION_MODE_ENUM.safeParse(obj.permissionMode);
  const ceilingRes = PERMISSION_MODE_ENUM.safeParse(obj.permissionCeiling);
  const maxWait =
    typeof obj.maxWaitSeconds === "number" && obj.maxWaitSeconds >= 5 && obj.maxWaitSeconds <= 50
      ? obj.maxWaitSeconds
      : DEFAULT_SETTINGS.maxWaitSeconds;
  const dismissedUpdateVersion = typeof obj.dismissedUpdateVersion === "string"
    ? obj.dismissedUpdateVersion.trim().slice(0, 64)
    : DEFAULT_SETTINGS.dismissedUpdateVersion;
  return {
    model,
    reasoningEffort: effortRes.success ? effortRes.data : DEFAULT_SETTINGS.reasoningEffort,
    contextWindow: sanitizeContextWindowValue(obj.contextWindow),
    permissionMode: permRes.success ? permRes.data : DEFAULT_SETTINGS.permissionMode,
    permissionCeiling: ceilingRes.success ? ceilingRes.data : DEFAULT_SETTINGS.permissionCeiling,
    maxWaitSeconds: maxWait,
    renderMarkdown: typeof obj.renderMarkdown === "boolean" ? obj.renderMarkdown : DEFAULT_SETTINGS.renderMarkdown,
    dismissedUpdateVersion,
    revision: Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 0,
  };
}

function sliceResponseText(text, end) {
  // Keep a UTF-16 surrogate pair together when cutting text.
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1;
  return text.slice(0, end);
}

function sliceTailSurrogateSafe(text, maxChars) {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const previous = text.charCodeAt(start - 1);
  const first = text.charCodeAt(start);
  if (previous >= 0xD800 && previous <= 0xDBFF && first >= 0xDC00 && first <= 0xDFFF) start += 1;
  return text.slice(start);
}

function truncateDiffText(raw) {
  const text = raw.trim();
  return text.length > MAX_DIFF_CHARS ? sliceResponseText(text, MAX_DIFF_CHARS) + DIFF_TRUNCATION_MARKER : text;
}

function truncateResponseText(text, limit, marker) {
  return text.length > limit ? sliceResponseText(text, limit - marker.length) + marker : text;
}

function archiveResponseText(text) {
  return truncateResponseText(text, MAX_STORED_TURN_RESPONSE_CHARS, HISTORY_RESPONSE_TRUNCATION);
}

function validTimestamp(value) {
  if (typeof value !== "string" || value.length > 32 || !Number.isFinite(Date.parse(value))) return false;
  const match = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);
  return calendarDate.getUTCDate() === day;
}

function defaultAgentName(jobId) {
  return `cb-${jobId.slice(-4)}`;
}

function sanitizeJob(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.jobId !== "string") return null;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "failed";
  const events = Array.isArray(raw.events)
    ? raw.events
        .filter((e) => e && typeof e === "object")
        .slice(-MAX_EVENTS_PER_JOB)
        .map((e) => ({
          ts: typeof e.ts === "string" ? e.ts : new Date().toISOString(),
          type: typeof e.type === "string" ? e.type : "log",
          text: typeof e.text === "string" ? e.text.slice(0, 1200) : "",
        }))
    : [];
  const prompts = Array.isArray(raw.prompts)
    ? raw.prompts
        .filter((prompt) => prompt && Number.isSafeInteger(prompt.whipCount) && prompt.whipCount >= 0 &&
          typeof prompt.text === "string" && typeof prompt.ts === "string" && prompt.ts.length <= 32 &&
          Number.isFinite(Date.parse(prompt.ts)))
        .slice(-MAX_PROMPTS_PER_JOB)
        .map(({ whipCount, text, ts }) => ({ whipCount, text: text.slice(0, MAX_STORED_PROMPT_CHARS), ts }))
    : [];
  const responses = new Map();
  if (Array.isArray(raw.responses)) {
    for (const response of raw.responses) {
      if (!response || !Number.isSafeInteger(response.whipCount) || response.whipCount < 0 ||
          typeof response.text !== "string" || typeof response.ts !== "string" ||
          response.ts.length > 32 || !Number.isFinite(Date.parse(response.ts))) continue;
      const { whipCount, text, ts, status, error } = response;
      responses.delete(whipCount);
      responses.set(whipCount, {
        whipCount,
        text: archiveResponseText(text),
        ts,
        ...(VALID_STATUSES.has(status) && status !== "running" ? { status } : {}),
        ...(typeof error === "string" && error ? { error: error.slice(0, 1200) } : {}),
      });
      if (responses.size > MAX_RESPONSES_PER_JOB) responses.delete(responses.keys().next().value);
    }
  }
  return {
    jobId: raw.jobId,
    batchDeadline: Number.isSafeInteger(raw.batchDeadline) ? raw.batchDeadline : undefined,
    batchId: typeof raw.batchId === "string" ? raw.batchId : undefined,
    pinnedBase: /^[a-f0-9]{40,64}$/.test(raw.pinnedBase) ? raw.pinnedBase : undefined,
    sessionId: typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId : undefined,
    agentName: AGENT_NAME.safeParse(raw.agentName).data ?? defaultAgentName(raw.jobId),
    enableBoard: raw.enableBoard === true && typeof raw.sessionId === "string" && Boolean(raw.sessionId.trim()),
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    originRepoRoot: typeof raw.originRepoRoot === "string" ? raw.originRepoRoot : undefined,
    worktreeBase: typeof raw.worktreeBase === "string" ? raw.worktreeBase : undefined,
    worktreePreparing: raw.worktreePreparing === true,
    worktreeCleanupOwner: typeof raw.worktreeCleanupOwner === "string" ? raw.worktreeCleanupOwner : undefined,
    ownerInstanceId: typeof raw.ownerInstanceId === "string" ? raw.ownerInstanceId : undefined,
    threadId: typeof raw.threadId === "string" ? raw.threadId : undefined,
    activeTurnId: undefined,
    ...(typeof raw.launchNonce === "string" && NONCE_PATTERN.test(raw.launchNonce) ? { launchNonce: raw.launchNonce } : {}),
    ...(validTimestamp(raw.launchDeadlineAt) ? { launchDeadlineAt: raw.launchDeadlineAt } : {}),
    ...(Number.isSafeInteger(raw.runnerPid) && raw.runnerPid > 0 ? { runnerPid: raw.runnerPid } : {}),
    ...(validTimestamp(raw.heartbeatAt) ? { heartbeatAt: raw.heartbeatAt } : {}),
    ...(validTimestamp(raw.abortRequestedAt) ? { abortRequestedAt: raw.abortRequestedAt } : {}),
    title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "CodeBuddy 任务",
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
    status,
    whipCount: typeof raw.whipCount === "number" && raw.whipCount >= 0 ? raw.whipCount : 0,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_SETTINGS.model,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort,
    contextWindow: sanitizeContextWindowValue(raw.contextWindow),
    cbSessionId: typeof raw.cbSessionId === "string" ? raw.cbSessionId : undefined,
    worktreeRequested: raw.worktreeRequested === true,
    permissionMode: Object.hasOwn(PERMISSION_MODE_RANK, raw.permissionMode) ? raw.permissionMode : DEFAULT_SETTINGS.permissionMode,
    modelUsed: typeof raw.modelUsed === "string" ? raw.modelUsed : undefined,
    durationMs: typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
    creditsUsed: typeof raw.creditsUsed === "number" && Number.isFinite(raw.creditsUsed) && raw.creditsUsed >= 0 ? Math.round(raw.creditsUsed * 100) / 100 : undefined,
    deniedToolCount: Number.isSafeInteger(raw.deniedToolCount) && raw.deniedToolCount >= 0 ? raw.deniedToolCount : undefined,
    tokenUsage: raw.tokenUsage && typeof raw.tokenUsage === "object" && !Array.isArray(raw.tokenUsage)
      ? {
          input_tokens: Number(raw.tokenUsage.input_tokens) || 0,
          output_tokens: Number(raw.tokenUsage.output_tokens) || 0,
          cache_read_input_tokens: Number(raw.tokenUsage.cache_read_input_tokens) || 0,
          cache_creation_input_tokens: Number(raw.tokenUsage.cache_creation_input_tokens) || 0,
        }
      : undefined,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    events,
    prompts,
    responses: [...responses.values()],
    lastResponse: typeof raw.lastResponse === "string" ? raw.lastResponse.slice(0, MAX_STORED_RESPONSE_CHARS) : "",
    error: typeof raw.error === "string" ? raw.error : undefined,
    diffStat: typeof raw.diffStat === "string" ? raw.diffStat : "",
    diffText: typeof raw.diffText === "string" ? raw.diffText : "",
    changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles.slice(0, 80) : [],
  };
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function ownerPid(instanceId) {
  return typeof instanceId === "string" ? Number(instanceId.match(/^inst_(\d+)_/)?.[1]) || 0 : 0;
}

function releaseLockFile(filePath) {
  try {
    removeFileWithRetry(filePath);
  } catch (error) {
    // A cleanup error must not turn a committed update into a failed transaction.
    process.emitWarning(`Could not release ${path.basename(filePath)} (${error.code || error.name}).`);
  }
}

function withFileLock(lockPath, instanceId, update, waitMs = 5000) {
  const resolvedLockPath = path.resolve(lockPath);
  // Publish the owner and acquire the lock in one filesystem operation.
  const candidate = `${lockPath}.${instanceId}`;
  fs.writeFileSync(candidate, instanceId);
  const deadline = Date.now() + waitMs;
  try {
    while (true) {
      try {
        fs.linkSync(candidate, lockPath);
        break;
      } catch (err) {
        // A delete-pending NTFS link can still block publication of the next owner.
        if (err.code !== "EEXIST" && !TRANSIENT_FILE_ERRORS.has(err.code)) throw err;
        const owner = loadLockOwner(lockPath);
        if (owner && (!isPidAlive(ownerPid(owner)) || (owner === instanceId && !activeLocks.has(resolvedLockPath)))) {
          reclaimLock(lockPath, candidate, owner, `${lockPath}.${owner}.reclaim`, instanceId);
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw new Error(`Timed out acquiring ${path.basename(lockPath)}`);
        Atomics.wait(FILE_WAIT, 0, 0, Math.min(15 + Math.random() * 10, remainingMs));
      }
    }
    activeLocks.add(resolvedLockPath);
    try {
      return update();
    } finally {
      activeLocks.delete(resolvedLockPath);
      releaseLockFile(lockPath);
    }
  } finally {
    releaseLockFile(candidate);
  }
}

function loadLockOwner(lockPath, retryMs = 0) {
  try {
    const owner = retryFileOperation(() => fs.readFileSync(lockPath, "utf8"), retryMs);
    return /^inst_\d+_[a-f0-9]+$/.test(owner) ? owner : undefined;
  } catch (err) {
    if (!TRANSIENT_SIGNAL_ERRORS.has(err.code)) throw err;
    return undefined;
  }
}

function loadStaleReclaimOwner(reclaimPath, instanceId) {
  let owner;
  try {
    owner = loadLockOwner(reclaimPath);
  } catch {
    // Use the age threshold for unreadable claims as well as legacy empty claims.
  }
  if (owner) {
    if (!isPidAlive(ownerPid(owner)) || (owner === instanceId && !activeLocks.has(path.resolve(reclaimPath)))) return owner;
    return;
  }
  let stat;
  try {
    stat = fs.statSync(reclaimPath, { throwIfNoEntry: false });
  } catch (error) {
    if (!TRANSIENT_SIGNAL_ERRORS.has(error.code)) throw error;
    return;
  }
  if (stat && Date.now() - stat.mtimeMs >= 2000) {
    return `unreadable:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`;
  }
}

function reclaimLock(lockPath, candidate, owner, reclaimPath, instanceId, readOwner = loadLockOwner) {
  try {
    fs.linkSync(candidate, reclaimPath);
  } catch (error) {
    if (TRANSIENT_FILE_ERRORS.has(error.code)) return;
    if (error.code !== "EEXIST") throw error;
    const staleOwner = loadStaleReclaimOwner(reclaimPath, instanceId);
    if (staleOwner) {
      // Serialize removal of an abandoned claim too, so a contender cannot remove its replacement.
      const key = crypto.createHash("sha256")
        .update(path.basename(reclaimPath)).update("\0").update(staleOwner).digest("hex");
      const recoveryPath = path.join(path.dirname(reclaimPath), `${key}.reclaim`);
      reclaimLock(reclaimPath, candidate, staleOwner, recoveryPath, instanceId, (file) => loadStaleReclaimOwner(file, instanceId));
    }
    return;
  }
  const resolvedReclaimPath = path.resolve(reclaimPath);
  activeLocks.add(resolvedReclaimPath);
  try {
    if (readOwner(lockPath) === owner) releaseLockFile(lockPath);
  } finally {
    activeLocks.delete(resolvedReclaimPath);
    // Unlike contention checks, the release check has no outer retry loop.
    try {
      if (loadLockOwner(reclaimPath, 300) === instanceId) releaseLockFile(reclaimPath);
    } catch (error) {
      process.emitWarning(`Could not release ${path.basename(reclaimPath)} (${error.code || error.name}).`);
    }
  }
}

function addJobEvent(job, type, text) {
  if (!job) return;
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return;
  const now = new Date().toISOString();
  job.events ??= [];
  const prev = job.events[job.events.length - 1];
  if (prev && prev.type === type && (type === "delta" || type === "think") && prev.text.length < 500) {
    prev.text = (prev.text + (type === "delta" ? String(text) : cleaned)).slice(0, 1200);
    prev.ts = now;
  } else {
    job.events.push({ ts: now, type, text: cleaned.slice(0, 1200) });
    if (job.events.length > MAX_EVENTS_PER_JOB) {
      job.events = job.events.slice(-MAX_EVENTS_PER_JOB);
    }
  }
  job.updatedAt = now;
}

function buildTurnResponse(job, text) {
  return {
    whipCount: job.whipCount,
    text,
    ts: job.status === "running" ? job.updatedAt : job.finishedAt || job.updatedAt,
    status: job.status,
    ...(job.status !== "running" && job.error ? { error: String(job.error).slice(0, 1200) } : {}),
  };
}

function finishJobRecord(job, status, error, eventType, eventText) {
  job.status = status;
  job.error = error;
  job.finishedAt = new Date().toISOString();
  const response = buildTurnResponse(job, archiveResponseText(job.lastResponse || ""));
  job.responses ??= [];
  const index = job.responses.findIndex(({ whipCount }) => whipCount === job.whipCount);
  if (index >= 0) job.responses[index] = response;
  else job.responses.push(response);
  job.responses = job.responses.slice(-MAX_RESPONSES_PER_JOB);
  job.activeTurnId = undefined;
  job.cancelRequested = false;
  addJobEvent(job, eventType, eventText);
  return job;
}

function summarizeJob(j, includeProgress = true) {
  const lastEv = j.events[j.events.length - 1];
  return {
    jobId: j.jobId,
    batchId: j.batchId,
    sessionId: j.sessionId,
    agentName: j.agentName,
    worktreePath: j.worktreePath,
    originRepoRoot: j.originRepoRoot,
    threadId: j.threadId,
    title: j.title,
    worktreeRequested: j.worktreeRequested === true,
    cwd: j.cwd,
    status: j.status,
    whipCount: j.whipCount,
    model: j.model,
    reasoningEffort: j.reasoningEffort,
    ...(j.contextWindow ? { contextWindow: j.contextWindow } : {}),
    permissionMode: j.permissionMode,
    modelUsed: j.modelUsed,
    creditsUsed: j.creditsUsed,
    startedAt: j.startedAt,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt,
    error: j.error,
    eventCount: j.events.length,
    lastEventText: includeProgress && lastEv ? `[${lastEv.type}] ${lastEv.text.slice(0, 140)}` : undefined,
  };
}

function fitLatestSnapshotResponse(response, remainingBytes) {
  const marker = SNAPSHOT_RESPONSE_TRUNCATION;
  const entry = { ...response, text: marker };
  if (Buffer.byteLength(JSON.stringify(entry)) > remainingBytes) return;

  let low = 0;
  let high = Math.min(response.text.length, MAX_LATEST_RESPONSE_CHARS - marker.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    entry.text = sliceResponseText(response.text, mid) + marker;
    if (Buffer.byteLength(JSON.stringify(entry)) <= remainingBytes) low = mid;
    else high = mid - 1;
  }
  entry.text = sliceResponseText(response.text, low) + marker;
  return entry;
}

function snapshotResponses(job) {
  const responses = [...(job.responses || [])];
  const lastResponse = job.lastResponse || "";
  const currentIndex = responses.findIndex(({ whipCount }) => whipCount === job.whipCount);
  let current = currentIndex >= 0 ? responses.splice(currentIndex, 1)[0] : undefined;
  if (job.status === "running" || (!current && responses.length === 0 && (lastResponse || job.error))) {
    current = buildTurnResponse(job, lastResponse);
  } else if (current && lastResponse.length > current.text.length) {
    current = { ...current, text: lastResponse };
  }

  responses.sort((a, b) => b.whipCount - a.whipCount);
  if (current) responses.unshift(current);
  const snapshot = [];
  // Charge the serialized UTF-8 size, including JSON escapes, array brackets and commas.
  let remainingBytes = MAX_SNAPSHOT_RESPONSES_BYTES - 2;
  for (const response of responses) {
    const latest = response === current;
    const entry = latest
      ? { ...response, text: truncateResponseText(response.text, MAX_LATEST_RESPONSE_CHARS, LATEST_RESPONSE_TRUNCATION) }
      : response;
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (snapshot.length ? 1 : 0);
    if (bytes > remainingBytes) {
      if (latest) {
        const trimmed = fitLatestSnapshotResponse(response, remainingBytes);
        if (trimmed) snapshot.push(trimmed);
      }
      break;
    }
    snapshot.push(entry);
    remainingBytes -= bytes;
  }
  return snapshot.sort((a, b) => a.whipCount - b.whipCount);
}


function signalName(jobId, whipCount) {
  return typeof jobId === "string" && JOB_ID_PATTERN.test(jobId) &&
    Number.isSafeInteger(whipCount) && whipCount >= 0
    ? jobId + ".w" + whipCount + ".json"
    : null;
}

function turnSignalStem(jobId, whipCount) {
  const name = signalName(jobId, whipCount);
  if (!name) throw new Error("Invalid job ID or whip count.");
  return name.slice(0, -5);
}

function isTerminalStatus(status) {
  return status !== "running" && VALID_STATUSES.has(status);
}

function completionSignal(job) {
  return {
    jobId: job.jobId,
    whipCount: job.whipCount,
    status: job.status,
    threadId: job.threadId ?? null,
    finishedAt: job.finishedAt,
    error: job.error?.slice(0, 1200) ?? null,
    diffStat: (job.diffStat ?? "").slice(0, 4000),
    eventCount: job.events?.length ?? 0,
  };
}

function readSignal(filePath) {
  try {
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return loadJsonStrict(filePath);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !TRANSIENT_SIGNAL_ERRORS.has(error.code)) throw error;
  }
}

function sanitizeAbortSignal(raw) {
  if (!raw || typeof raw.ownerInstanceId !== "string" || !raw.ownerInstanceId.trim() ||
      (raw.sessionId != null && !REQUIRED_SESSION_ID.safeParse(raw.sessionId).success) ||
      typeof raw.reason !== "string" || !validTimestamp(raw.requestedAt)) return;
  const { ownerInstanceId, sessionId, reason, requestedAt } = raw;
  return { ownerInstanceId, ...(sessionId !== undefined ? { sessionId } : {}), reason, requestedAt };
}


function createJobStore({ dataDir, instanceId }) {
  const DATA_DIR = path.resolve(dataDir);
  const SIGNALS_DIR = path.join(DATA_DIR, "signals");
  const TURNS_DIR = path.join(DATA_DIR, "turns");
  const WORKTREES_DIR = path.join(DATA_DIR, "worktrees");
  const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
  const SETTINGS_LOCK = path.join(DATA_DIR, "settings.lock");
  const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
  const JOBS_LOCK = path.join(DATA_DIR, "jobs.lock");
  fs.mkdirSync(SIGNALS_DIR, { recursive: true });

  let settings = sanitizeSettings(loadJson(SETTINGS_FILE, {}));

  function refreshSettings() {
    const next = sanitizeSettings(loadJson(SETTINGS_FILE, settings));
    settings = { ...next, revision: Math.max(next.revision, settings.revision) };
    return { ...settings };
  }

  function loadSettingsStrict() {
    return sanitizeSettings(loadJsonStrict(SETTINGS_FILE, {}));
  }

  function updateSettingsLocked(mutator) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      const current = loadSettingsStrict();
      const revision = Math.max(current.revision, settings.revision);
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached");
      const next = { ...current };
      mutator(next);
      const persisted = sanitizeSettings({ ...next, revision: revision + 1 });
      saveJson(SETTINGS_FILE, persisted, instanceId);
      settings = persisted;
      return { ...settings };
    });
  }

  function enforcePermissionCeiling(requested) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      const current = loadSettingsStrict();
      settings = { ...current, revision: Math.max(current.revision, settings.revision) };
      const maxAllowed = current.permissionCeiling;
      const req = current.permissionMode;
      const target = requested !== undefined && requested !== null ? requested : req;
      if (!Object.hasOwn(PERMISSION_MODE_RANK, target)) {
        return { permissionMode: maxAllowed, downgraded: Boolean(target) };
      }
      if (PERMISSION_MODE_RANK[target] > PERMISSION_MODE_RANK[maxAllowed]) {
        return { permissionMode: maxAllowed, downgraded: true };
      }
      return { permissionMode: target, downgraded: false };
    });
  }

  function loadJobsStrict({ allowMissing = true } = {}) {
    const records = allowMissing ? loadJsonStrict(JOBS_FILE, []) : loadJsonStrict(JOBS_FILE);
    if (!Array.isArray(records)) throw new Error("jobs.json must contain an array of job records.");
    return records.map(sanitizeJob).filter(Boolean);
  }

  function loadJobs() {
    const records = loadJson(JOBS_FILE, []);
    return Array.isArray(records) ? records.map(sanitizeJob).filter(Boolean) : [];
  }

  function jobsFileStamp() {
    try {
      const stat = fs.statSync(JOBS_FILE, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.size}` : "missing";
    } catch {
      return undefined;
    }
  }

  function createJobsMonitor(read = loadJobs) {
    let stamp;
    let lastReadAt = -Infinity;

    // Capture our own writes before releasing the lock so a subsequent edit cannot be missed.
    function markWritten() {
      stamp = jobsFileStamp();
      lastReadAt = Date.now();
    }

    function readIfChanged(force = false) {
      if (!force && Date.now() - lastReadAt < 4000) return;
      const next = jobsFileStamp();
      if (!force && (next === undefined || next === stamp)) return;
      const jobs = read({ allowMissing: next === "missing" });
      lastReadAt = Date.now();
      if (next !== undefined) stamp = next;
      return jobs;
    }

    return { markWritten, readIfChanged };
  }

  function isJobOwnerAlive(job, now = Date.now()) {
    if (job.ownerInstanceId === instanceId) return true;
    if (!isPidAlive(ownerPid(job.ownerInstanceId))) return false;
    return !isRunnerHeartbeatStale(job, now);
  }

  function heartbeatPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".hb.json");
  }

  function writeHeartbeat(jobId, whipCount, ownerInstanceId, heartbeatAt) {
    const beat = { ownerInstanceId, pid: process.pid, heartbeatAt };
    saveJson(heartbeatPath(jobId, whipCount), beat, instanceId, { compact: true });
  }

  function readHeartbeat(jobId, whipCount) {
    if (!signalName(jobId, whipCount)) return;
    try {
      return loadJsonStrict(heartbeatPath(jobId, whipCount), undefined);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  function removeHeartbeat(jobId, whipCount) {
    removeFileWithRetry(heartbeatPath(jobId, whipCount));
  }

  function launchErrorPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".launch-err.txt");
  }

  function writeLaunchError(jobId, whipCount, message) {
    saveText(launchErrorPath(jobId, whipCount), sliceResponseText(String(message).trim(), 500), instanceId, { mode: 0o600 });
  }

  function readLaunchError(jobId, whipCount) {
    if (!signalName(jobId, whipCount)) return;
    try {
      const file = launchErrorPath(jobId, whipCount);
      return retryFileOperation(() => fs.readFileSync(file, "utf8"), 300).trim().slice(0, 500);
    } catch {
      // Launch diagnostics are optional.
    }
  }

  function removeLaunchError(jobId, whipCount) {
    removeFileWithRetry(launchErrorPath(jobId, whipCount));
  }

  // Windows reuses PIDs aggressively. Older runners only refresh the inline timestamp.
  function isRunnerHeartbeatStale(job, now = Date.now()) {
    if (job.status !== "running" || job.launchNonce) return false;
    const beat = latestHeartbeatMs(job);
    return Number.isFinite(beat) && now - beat > RUNNER_HEARTBEAT_STALE_MS;
  }

  function latestHeartbeatMs(job) {
    let beat = Date.parse(job.heartbeatAt);
    let hb;
    try {
      hb = readHeartbeat(job.jobId, job.whipCount);
    } catch (error) {
      // A temporarily unreadable heartbeat is not evidence of a dead runner.
      if (TRANSIENT_FILE_ERRORS.has(error.code)) return NaN;
      throw error;
    }
    if (job.ownerInstanceId && hb?.ownerInstanceId === job.ownerInstanceId && validTimestamp(hb.heartbeatAt)) {
      beat = Math.max(Number.isFinite(beat) ? beat : -Infinity, Date.parse(hb.heartbeatAt));
    }
    return beat;
  }

  function isLiveForeignJob(job) {
    return job.ownerInstanceId !== instanceId && isJobOwnerAlive(job);
  }

  function writeCompletionSignal(job, renameBudgetMs = 200) {
    const name = signalName(job.jobId, job.whipCount);
    if (!name || !isTerminalStatus(job.status)) return;
    const signal = completionSignal(job);
    saveJson(path.join(SIGNALS_DIR, name), signal, instanceId, { compact: true, renameBudgetMs });
    return signal;
  }

  function writeCompletionSignalWithRetry(job, deadline) {
    for (let attempt = 1; ; attempt++) {
      try {
        return writeCompletionSignal(job, Math.max(0, deadline - performance.now()));
      } catch (error) {
        const code = error.code ?? error.errors?.[0]?.code;
        if (attempt >= 3 || !SIGNAL_WRITE_RETRY_ERRORS.has(code) || performance.now() + 20 * attempt >= deadline) throw error;
        Atomics.wait(FILE_WAIT, 0, 0, 20 * attempt);
      }
    }
  }

  function readCompletionSignal(jobId, whipCount) {
    const name = signalName(jobId, whipCount);
    if (!name) return;
    const signal = readSignal(path.join(SIGNALS_DIR, name));
    if (signal?.jobId === jobId && signal.whipCount === whipCount && isTerminalStatus(signal.status)) {
      return signal;
    }
  }

  async function waitForTurnCompletion(jobId, whipCount, waitSeconds) {
    const name = signalName(jobId, whipCount);
    if (!name) throw new Error("Invalid job ID or whip count.");
    const timeoutMs = Math.max(0, Math.min(50, Number(waitSeconds) || 0)) * 1000;
    const monitor = createJobsMonitor(loadJobsStrict);
    const readResult = (force = false) => {
      const signal = readCompletionSignal(jobId, whipCount);
      if (signal) return signal;
      let jobs;
      try {
        jobs = monitor.readIfChanged(force);
      } catch {
        return undefined;
      }
      const job = jobs?.find((record) =>
        record.jobId === jobId && record.whipCount === whipCount && isTerminalStatus(record.status));
      if (job) return completionSignal(job);
    };
    const existing = readResult(true);
    if (existing || !timeoutMs) return existing;

    let watcher;
    let fallback;
    let timeout;
    try {
      return await new Promise((resolve, reject) => {
        function check(deadline = false) {
          try {
            const result = readResult(deadline);
            if (result || deadline) resolve(result);
          } catch (error) {
            reject(error);
          }
        }

        try {
          watcher = fs.watch(SIGNALS_DIR, (_event, filename) => {
            if (!filename || filename === name) check();
          });
          watcher.on("error", () => watcher.close());
        } catch {
          // Periodic reads also cover unavailable filesystem notifications.
        }
        fallback = setInterval(check, 500);
        timeout = setTimeout(() => check(true), timeoutMs);
        check();
      });
    } finally {
      watcher?.close();
      clearInterval(fallback);
      clearTimeout(timeout);
    }
  }

  function turnInputPath(jobId, whipCount, nonce) {
    if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("Invalid launch nonce.");
    return path.join(TURNS_DIR, turnSignalStem(jobId, whipCount) + "." + nonce + ".json");
  }

  function writeTurnInput(jobId, whipCount, nonce, payload) {
    const filename = turnInputPath(jobId, whipCount, nonce);
    fs.mkdirSync(TURNS_DIR, { recursive: true, mode: 0o700 });
    saveJson(filename, payload, instanceId, { mode: 0o600 });
  }

  function readTurnInput(jobId, whipCount, nonce) {
    return loadJsonStrict(turnInputPath(jobId, whipCount, nonce), undefined);
  }

  function removeTurnInput(jobId, whipCount, nonce) {
    removeFileWithRetry(turnInputPath(jobId, whipCount, nonce));
  }

  function sweepExpiredTurnInputs(maxAgeMs = 3_600_000) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error("Invalid maximum turn input age.");
    const cutoff = Date.now() - maxAgeMs;
    let entries;
    try {
      entries = fs.readdirSync(TURNS_DIR, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !TURN_INPUT_PATTERN.test(entry.name)) continue;
      const file = path.join(TURNS_DIR, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.mtimeMs <= cutoff) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function abortSignalPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".abort.json");
  }

  function writeAbortSignal(jobId, whipCount, payload) {
    const signal = sanitizeAbortSignal(payload);
    if (!signal) throw new Error("Invalid abort signal.");
    saveJson(abortSignalPath(jobId, whipCount), signal, instanceId, { compact: true });
    return signal;
  }

  function readAbortSignal(jobId, whipCount) {
    return sanitizeAbortSignal(readSignal(abortSignalPath(jobId, whipCount)));
  }

  function removeAbortSignal(jobId, whipCount) {
    removeFileWithRetry(abortSignalPath(jobId, whipCount));
  }

  function afterJobsCommit(action, operation) {
    try {
      action();
    } catch (error) {
      // The disk record is authoritative even if a sidecar cannot be published or removed.
      process.emitWarning("jobs.json committed; " + operation + " failed (" + (error.code || error.name) + ").");
    }
  }

  function updateJobsLocked(change, { beforeRelease } = {}) {
    const evictedIds = withFileLock(JOBS_LOCK, instanceId, () => {
      const jobs = loadJobsStrict();
      const previousIds = new Set(jobs.map((job) => job.jobId));
      const signals = change(jobs);
      if (signals === undefined) return;
      if (!Array.isArray(signals)) throw new TypeError("A jobs update must return an array of completion records.");
      const finishing = new Map(signals.map((job) => [job.jobId, job.whipCount]));
      let terminalCount = 0;
      const retained = jobs.filter((job) => job.status === "running" || job.batchId || job.worktreePath || isLiveForeignJob(job) ||
        terminalCount++ < MAX_HISTORY_JOBS || finishing.get(job.jobId) === job.whipCount);
      saveJson(JOBS_FILE, retained, instanceId, { compact: true });
      beforeRelease?.();
      // Serialize publication with deletion, sharing one retry budget across the batch.
      const deadline = performance.now() + 150;
      for (const job of signals) {
        const now = performance.now();
        if (now >= deadline) break;
        afterJobsCommit(() => writeCompletionSignalWithRetry(job, Math.min(deadline, now + 50)), "completion signal write");
      }
      for (const job of retained) previousIds.delete(job.jobId);
      return previousIds;
    });
    if (evictedIds?.size > 0) {
      afterJobsCommit(() => {
        for (const file of fs.readdirSync(SIGNALS_DIR)) {
          const match = /^([\w-]+)\.w\d+\.(?:(?:abort\.|hb\.)?json|launch-err\.txt)$/.exec(file);
          if (match && evictedIds.has(match[1])) {
            afterJobsCommit(() => removeFileWithRetry(path.join(SIGNALS_DIR, file)), "evicted signal cleanup");
          }
        }
      }, "signal directory read");
    }
  }

  function reconcileStaleJobs({ now = Date.now(), relaunchUnclaimed } = {}) {
    const unclaimed = [];
    const recovered = [];
    const sidecars = [];
    updateJobsLocked((jobs) => {
      for (const job of jobs) {
        if (job.status !== "running") continue;
        let error;
        if (job.launchNonce) {
          if (Date.parse(job.launchDeadlineAt) > now) {
            if (relaunchUnclaimed) unclaimed.push(job);
            continue;
          }
          // Another detached runner may still claim this nonce until its deadline.
          const detail = readLaunchError(job.jobId, job.whipCount);
          error = detail ? "后台 CodeBuddy Runner 启动失败: " + detail : "后台 CodeBuddy Runner 未能在期限内启动";
        } else if (!isJobOwnerAlive(job, now)) {
          error = isRunnerHeartbeatStale(job, now)
            ? "后台 CodeBuddy Runner 心跳超时，运行中的任务已标记为中断"
            : "后台 CodeBuddy Runner 进程已退出，运行中的任务已标记为中断";
        } else {
          continue;
        }
        sidecars.push({ jobId: job.jobId, whipCount: job.whipCount, nonce: job.launchNonce });
        delete job.launchNonce;
        delete job.launchDeadlineAt;
        recovered.push(finishJobRecord(job, "aborted", error, "abort", error));
      }
      return recovered.length ? recovered : undefined;
    });
    for (const { jobId, whipCount, nonce } of sidecars) {
      if (!signalName(jobId, whipCount)) continue;
      if (nonce) afterJobsCommit(() => removeTurnInput(jobId, whipCount, nonce), "abandoned turn input cleanup");
      afterJobsCommit(() => removeAbortSignal(jobId, whipCount), "stale abort signal cleanup");
      afterJobsCommit(() => removeHeartbeat(jobId, whipCount), "stale heartbeat cleanup");
      afterJobsCommit(() => removeLaunchError(jobId, whipCount), "launch error cleanup");
    }
    return { recoveredCount: recovered.length, unclaimed };
  }

  return {
    DATA_DIR, SIGNALS_DIR, TURNS_DIR, WORKTREES_DIR, SETTINGS_FILE, SETTINGS_LOCK, JOBS_FILE, JOBS_LOCK,
    refreshSettings, loadSettingsStrict, updateSettingsLocked, enforcePermissionCeiling,
    loadJobsStrict, loadJobs, summarizeJob, createJobsMonitor, isLiveForeignJob, isJobOwnerAlive, updateJobs: updateJobsLocked, reconcileStaleJobs,
    signalName, writeCompletionSignal, readCompletionSignal, waitForTurnCompletion,
    turnInputPath, writeTurnInput, readTurnInput, removeTurnInput, sweepExpiredTurnInputs,
    abortSignalPath, writeAbortSignal, readAbortSignal, removeAbortSignal,
    heartbeatPath, writeHeartbeat, readHeartbeat, removeHeartbeat, latestHeartbeatMs, isRunnerHeartbeatStale,
    launchErrorPath, writeLaunchError, readLaunchError, removeLaunchError,
  };
}

function normalizeCwdKey(cwd) {
  let resolved = path.resolve(String(cwd || ""));
  try { resolved = fs.realpathSync.native(resolved); } catch { /* missing paths keep the lexical key */ }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function directoriesOverlap(a,b) {
  const inside = (parent,child) => {
    const rel = path.relative(parent,child);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  };
  return inside(a,b) || inside(b,a);
}

function findDirectWriteConflict(jobs, { cwd, permissionMode, worktree, excludeJobId }) {
  if (worktree || permissionMode === "read-only" || !cwd) return null;
  const key = normalizeCwdKey(cwd);
  return (Array.isArray(jobs) ? jobs : []).find((j) =>
    j &&
    j.jobId !== excludeJobId &&
    j.status === "running" &&
    j.permissionMode !== "read-only" &&
    directoriesOverlap(normalizeCwdKey(j.cwd), key)
  ) || null;
}

export {
  MAX_HISTORY_JOBS, MAX_EVENTS_PER_JOB, MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, MAX_RESPONSES_PER_JOB,
  MAX_STORED_TURN_RESPONSE_CHARS, MAX_LATEST_RESPONSE_CHARS, MAX_SNAPSHOT_RESPONSES_BYTES, MAX_STORED_RESPONSE_CHARS,
  MAX_MODEL_RESPONSE_CHARS, MAX_DIFF_CHARS, DIFF_TRUNCATION_MARKER, HISTORY_RESPONSE_TRUNCATION,
  LATEST_RESPONSE_TRUNCATION, SNAPSHOT_RESPONSE_TRUNCATION, DEFAULT_SETTINGS,
  EFFORT_SCHEMA, CONTEXT_WINDOW_SCHEMA, normalizeContextWindowSetting, REQUIRED_SESSION_ID, SESSION_ID_SCHEMA, AGENT_NAME,
  PERMISSION_MODE_ENUM, PERMISSION_MODE_LABELS, PERMISSION_MODE_RANK, VALID_STATUSES,
  LAUNCH_CLAIM_DEADLINE_MS, RUNNER_HEARTBEAT_STALE_MS,
  defaultAgentName, sliceResponseText, sliceTailSurrogateSafe, truncateDiffText, truncateResponseText, archiveResponseText,
  sanitizeSettings, sanitizeJob, isPidAlive, ownerPid, saveJson, loadJson, loadJsonStrict, withFileLock, addJobEvent,
  buildTurnResponse, finishJobRecord, snapshotResponses, summarizeJob, signalName, createJobStore,
  normalizeCwdKey, findDirectWriteConflict,
};

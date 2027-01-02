import { createBatches } from "./batches.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import * as host from "./host.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  boardClearFields, boardPinFields, boardPostFields, boardReadFields, clearBoard, listBoardSummaries,
  postBoardMessage, readBoard, removeBoardPin, upsertBoardPin,
} from "./board-store.mjs";
import {
  AGENT_NAME, CONTEXT_WINDOW_SCHEMA, EFFORT_SCHEMA, LAUNCH_CLAIM_DEADLINE_MS, MAX_MODEL_RESPONSE_CHARS,
  MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, PERMISSION_MODE_ENUM, PERMISSION_MODE_RANK, REQUIRED_SESSION_ID, RUNNER_HEARTBEAT_STALE_MS, SESSION_ID_SCHEMA,
  addJobEvent, archiveResponseText, buildTurnResponse, createJobStore, defaultAgentName, findDirectWriteConflict,
  finishJobRecord, isPidAlive, normalizeContextWindowSetting, ownerPid, sliceResponseText, snapshotResponses, summarizeJob,
} from "./job-store.mjs";
import { collectGitInfo, worktreeGit } from "./git-workspace.mjs";
import {
  formatModelCatalogForModel, loadCodebuddyModelCatalog, getCachedModelCatalog, resolveEffectiveContextWindow,
  resolveEffectiveEffort, resolveRequestedModel,
} from "./codebuddy-models.mjs";
import { getCachedCodebuddyHealth, loadCodebuddyHealth } from "./codebuddy-health.mjs";
import { getCachedCredits, isCreditsStale, loadCodebuddyCredits } from "./codebuddy-credits.mjs";

import { formatJobWorkspace } from "./workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

const INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(8).toString("hex")}`;
const store = createJobStore({
  dataDir: parseArg("--data-dir") || host.dataDir,
  instanceId: INSTANCE_ID,
});
const { DATA_DIR, WORKTREES_DIR } = store;
const APP_URI = "ui://codebuddy-overseer/monitor.html";
const PKG_MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
const VERSION = PKG_MANIFEST.version;
const updateChecker = host.updates({dataDir:DATA_DIR, instanceId:INSTANCE_ID, currentVersion:VERSION}, PKG_MANIFEST);
const RECONCILE_INTERVAL_MS = 4_000;
let nextReconcileAt = 0;

function reconcileIfNeeded(jobs = store.loadJobs()) {
  if (Date.now() < nextReconcileAt) return jobs;
  nextReconcileAt = Date.now() + RECONCILE_INTERVAL_MS;
  if (!jobs.some((job) => job.status === "running")) return jobs;
  try {
    const { recoveredCount } = store.reconcileStaleJobs();
    return recoveredCount ? store.loadJobs() : jobs;
  } catch (error) {
    process.emitWarning(`Could not reconcile CodeBuddy jobs (${error.code || error.name}).`);
    return jobs;
  }
}

function findScopedJob(jobs, jobId, sessionId) {
  return jobs.find((job) => job.jobId === jobId && (!sessionId || job.sessionId === sessionId));
}

function findJob(jobId, sessionId) {
  return findScopedJob(store.loadJobs(), jobId, sessionId);
}

function jobNotFound(jobId) {
  return textResult(`未找到任务 job_id=${jobId}`, true);
}

function cleanupJobSidecar(cleanup) {
  try {
    cleanup();
  } catch (error) {
    process.emitWarning(`Job sidecar cleanup failed (${error.code || error.name}).`);
  }
}

function failRunnerLaunch(jobId, whipCount, launchNonce, error) {
  const message = `启动后台 CodeBuddy Runner 失败: ${error.message}`;
  let failed = false;
  store.updateJobs((jobs) => {
    const job = jobs.find((target) => target.jobId === jobId);
    if (job?.status !== "running" || job.whipCount !== whipCount || job.launchNonce !== launchNonce) return;
    delete job.launchNonce;
    delete job.launchDeadlineAt;
    failed = true;
    return [finishJobRecord(job, "failed", message, "error", message)];
  });
  if (failed) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
  return failed;
}

function spawnDetachedRunner(jobId, whipCount, launchNonce) {
  const child = spawn(process.execPath, [
    path.join(PLUGIN_ROOT, "scripts", "job-runner.mjs"),
    "--detach-launch", "--data-dir", DATA_DIR, "--job", jobId, "--whip", String(whipCount), "--nonce", launchNonce,
  ], { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", (error) => {
    try {
      failRunnerLaunch(jobId, whipCount, launchNonce, error);
    } catch (failure) {
      process.emitWarning(`Could not record failed runner launch (${failure.code || failure.name}).`);
    }
  });
  child.unref();
}

function launchRunner(job) {
  const { jobId, whipCount, launchNonce } = job;
  try {
    spawnDetachedRunner(jobId, whipCount, launchNonce);
    return false;
  } catch (error) {
    return failRunnerLaunch(jobId, whipCount, launchNonce, error);
  }
}

function abortJob(jobId, sessionId, reason, expectedWhipCount) {
  let result;
  let cleanup;
  store.updateJobs((jobs) => {
    const job = findScopedJob(jobs, jobId, sessionId);
    if (!job) return;
    if (job.status !== "running") {
      result = { ok: true, message: `任务 ${jobId} 当前未在运行` };
      return;
    }
    const { whipCount, launchNonce } = job;
    if (expectedWhipCount !== undefined && whipCount !== expectedWhipCount) {
      result = { ok: false, message: `任务 ${jobId} 已进入第 ${whipCount} 鞭，请刷新后再操作` };
      return;
    }
    if (launchNonce) {
      delete job.launchNonce;
      delete job.launchDeadlineAt;
      cleanup = { whipCount, launchNonce };
      result = { ok: true, message: `已中止尚未启动的任务 (${jobId})` };
      return [finishJobRecord(job, "aborted", reason, "abort", reason)];
    }
    if (!store.isJobOwnerAlive(job)) {
      const message = `后台 Runner 已退出，已将任务 (${jobId}) 标记为中止`;
      cleanup = { whipCount };
      result = { ok: true, message };
      return [finishJobRecord(job, "aborted", message, "abort", message)];
    }

    const now = new Date().toISOString();
    store.writeAbortSignal(jobId, whipCount, {
      ownerInstanceId: job.ownerInstanceId, sessionId: job.sessionId, reason, requestedAt: now,
    });
    job.abortRequestedAt = now;
    addJobEvent(job, "abort", `已提交急停请求：${reason}`);
    result = { ok: true, message: `已提交急停请求 (${jobId})，等待后台 Runner 响应` };
    return [];
  });
  if (cleanup) {
    const { whipCount, launchNonce } = cleanup;
    if (launchNonce) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
    cleanupJobSidecar(() => store.removeAbortSignal(jobId, whipCount));
    cleanupJobSidecar(() => store.removeHeartbeat(jobId, whipCount));
    cleanupJobSidecar(() => store.removeLaunchError(jobId, whipCount));
  }
  return result;
}

function engineSnapshot(jobs, cliHealth = currentCliHealth()) {
  const cliStatus = cliHealth?.status || "checking";
  const state =
    cliStatus === "ready" ? "idle" :
      cliStatus === "checking" ? "starting" : "error";
  return {
    state,
    cliStatus,
    runningJobs: jobs.filter((job) => job.status === "running").length,
    lastError: undefined,
  };
}

// Transport session IDs identify connections, not host threads.
function hostThread(extra) {
  const meta = extra?._meta;
  const ids = host.threadIds(meta).filter((id) => id != null);
  if (ids.some((id) => typeof id !== "string" || !id.trim() || id !== ids[0])) {
    throw new Error("Conflicting or invalid host thread metadata");
  }
  return ids[0];
}

function assertConversationScope(sessionId, extra) {
  const host = hostThread(extra);
  if (host && sessionId !== host) throw new Error("session_id does not match the current conversation");
}

function extractSessionId(explicit, extra, optional = false) {
  const id = explicit ?? hostThread(extra) ?? host.fallbackSession(extra);
  if (!optional && !id) throw new Error("缺少 session_id，无法确定任务属于哪个会话");
  assertConversationScope(id, extra);
  return id;
}

function appSessionId(args, extra) {
  return extractSessionId(args.session_id, extra, true);
}

function buildCompactSnapshot(selectedJobId, sessionId, locked) {
  const jobs = reconcileIfNeeded().filter((job) => !locked || job.sessionId === sessionId);
  const sessionJobs = sessionId ? jobs.filter((job) => job.sessionId === sessionId) : [];
  const target = sessionJobs.find((job) => job.jobId === selectedJobId) ?? sessionJobs[0];
  const board = sessionId ? readBoard(DATA_DIR, sessionId) : null;
  const health = currentCliHealth();
  return {
    engine: engineSnapshot(jobs, health),
    cliHealth: health,
    activeSessionId: sessionId,
    scope: "session",
    counts: {
      session: sessionJobs.length,
      all: jobs.length,
    },
    settings: store.refreshSettings(),
    jobs: sessionJobs.sort(runningFirst).slice(0, 20).map((job) => summarizeJob(job, false)),
    selectedJob: target ? { ...summarizeJob(target, false), events: [] } : null,
    board: board ? { seq: board.seq, pinCount: board.pins.length, messageCount: board.messages.length } : null,
  };
}

function runningFirst(a,b) { return Number(b.status === "running") - Number(a.status === "running"); }

function compareActivity(a, b) {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

function buildSessionDirectory(allJobs) {
  const sessions = new Map();
  for (const { sessionId, firstPinTitle, pinCount, messageCount, updatedAt } of
    listBoardSummaries(DATA_DIR, { includePinTitle: true })) {
    sessions.set(sessionId, {
      sessionId, label: firstPinTitle, workspaceLabel: "", jobCount: 0, runningCount: 0, pinCount, messageCount, updatedAt,
    });
  }

  for (const job of [...allJobs].sort(compareActivity)) {
    const { sessionId } = job;
    if (!sessionId) continue;
    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId, label: "", workspaceLabel: "", jobCount: 0, runningCount: 0, pinCount: 0, messageCount: 0, updatedAt: job.updatedAt,
      };
      sessions.set(sessionId, session);
    }
    if (!session.jobCount && job.title.trim()) session.label = job.title;
    if (!session.workspaceLabel) {
      const wsLabel = formatJobWorkspace(job, { includePaths: true })?.label;
      if (wsLabel) session.workspaceLabel = wsLabel;
    }
    session.jobCount += 1;
    if (job.status === "running") session.runningCount += 1;
    if (compareActivity(session, job) > 0) session.updatedAt = job.updatedAt;
  }

  return [...sessions.values()].sort(compareActivity).slice(0, 30).map((session) => ({
    ...session,
    label: session.label || session.sessionId.slice(0, 12),
    ...(session.workspaceLabel ? { workspaceLabel: session.workspaceLabel } : {}),
  }));
}

async function buildAppSnapshot(extra, selectedJobId, refreshGit, scope, sessionId,
  { includePrompts = false, includeResponses = false, allJobs = reconcileIfNeeded(), cliHealth } = {}) {
  const locked = Boolean(hostThread(extra));
  if (locked) allJobs = allJobs.filter((job) => job.sessionId === sessionId);
  const sessionJobs = sessionId ? allJobs.filter((job) => job.sessionId === sessionId) : [];
  const effectiveScope = scope === "session" ? "session" : "all";
  const scopedJobs = [...(effectiveScope === "session" ? sessionJobs : allJobs)].sort(runningFirst);
  const target =
    (selectedJobId ? scopedJobs.find((j) => j.jobId === selectedJobId && (!j.sessionId || j.sessionId === sessionId)) : null) ||
    sessionJobs[0] ||
    null;
  let selectedJob = null;

  if (target) {
    const targetWorkspace = formatJobWorkspace(target, { includePaths: true });
    let liveWorktreeDiff = null;
    if (refreshGit && !(target.batchId && target.permissionMode==="read-only") && (targetWorkspace.kind === "direct" || targetWorkspace.kind === "worktree")) {
      liveWorktreeDiff = await collectGitInfo(targetWorkspace.copyPath, target.worktreeBase);
    }
    selectedJob = {
      ...summarizeJob(target),
      workspace: targetWorkspace,
      events: target.events.slice(-150),
      promptCount: target.prompts.length,
      durationMs: target.durationMs,
      creditsUsed: target.creditsUsed,
      deniedToolCount: target.deniedToolCount,
      tokenUsage: target.tokenUsage,
      ...(includePrompts ? { prompts: target.prompts } : {}),
      ...(includeResponses ? { responses: snapshotResponses(target) } : {}),
      diffStat: liveWorktreeDiff ? liveWorktreeDiff.diffStat : target.diffStat,
      diffText: liveWorktreeDiff ? liveWorktreeDiff.diffText : target.diffText,
      changedFiles: liveWorktreeDiff ? liveWorktreeDiff.changedFiles : target.changedFiles || [],
      isLiveWorktreeDiff: Boolean(liveWorktreeDiff),
    };
  }

  const settings = store.refreshSettings();
  const health = cliHealth || currentCliHealth();
  const sessions = buildSessionDirectory(allJobs).filter((s) => !locked || s.sessionId === sessionId);
  return {
    version: VERSION,
    engine: engineSnapshot(allJobs, health),
    cliHealth: health,
    activeSessionId: sessionId,
    scope: effectiveScope,
    counts: {
      session: sessionJobs.length,
      all: allJobs.length,
    },
    sessions,
    threadLocked: locked,
    batch: sessionId ? batches.panel(sessionId,sessionJobs) : null,
    suggestedSession: sessionId ? null : host.computeSuggestedSession(sessions,allJobs),
    settings,
    jobs: scopedJobs.slice(0, 40).map((job) => {
      const isCurrentSession = Boolean(sessionId && job.sessionId === sessionId);
      const includePaths = isCurrentSession || !job.sessionId;
      const workspace = formatJobWorkspace(job, { includePaths });
      const summary = summarizeJob(job, isCurrentSession);
      if (!isCurrentSession) delete summary.error;
      if (!includePaths) {
        delete summary.cwd;
        delete summary.worktreePath;
        delete summary.originRepoRoot;
      }
      const canDelete = isCurrentSession && !job.batchId && job.status !== "running" && !job.worktreePath;
      return { ...summary, workspace, canDelete };
    }),
    selectedJob,
    board: sessionId ? readBoard(DATA_DIR, sessionId) : null,
    boardAgentNames: [...new Set(sessionJobs.map((j) => j.agentName))],
    modelCatalog: currentModelCatalog(),
    credits: currentCredits(),
    update: updateChecker.getUpdateView({ dismissedVersion: settings.dismissedUpdateVersion }),
  };
}

function currentModelCatalog() {
  const catalog = getCachedModelCatalog();
  if (catalog.source === "loading" && getCachedCodebuddyHealth().installed) {
    void loadCodebuddyModelCatalog().catch(() => {});
  }
  return catalog;
}

function currentCliHealth() {
  const health = getCachedCodebuddyHealth();
  if (health.status === "checking") void loadCodebuddyHealth().catch(() => {});
  return health;
}

function currentCredits() {
  const credits = getCachedCredits();
  if (credits.status === "loading" || isCreditsStale()) {
    void loadCodebuddyCredits({ dataDir: DATA_DIR }).catch(() => {});
  }
  return credits;
}

let monitorHtmlCache = null;
function readMonitorHtml() {
  const custom = process.env.CODEBUDDY_OVERSEER_UI_HTML;
  const htmlPath = custom || path.join(PLUGIN_ROOT, "dist", "monitor.html");
  try {
    const st = fs.statSync(htmlPath, { throwIfNoEntry: false });
    if (!st?.isFile()) throw new Error("monitor html missing");
    const key = `${htmlPath}:${st.mtimeMs}:${st.size}`;
    if (monitorHtmlCache?.key === key) return monitorHtmlCache.html;
    const html = fs.readFileSync(htmlPath, "utf8");
    monitorHtmlCache = { key, html };
    return html;
  } catch {
    return "<!doctype html><html><body><h3>Monitor UI not built yet. Run npm run build:ui</h3></body></html>";
  }
}

function quoteWaitArg(value) {
  return process.platform === "win32"
    ? `'${String(value).replaceAll("'", "''")}'`
    : `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatJobReplyForModel(job, extraNote = "") {
  const lines = [
    `job_id: ${job.jobId}`,
    `agent_name: ${job.agentName}`,
    `status: ${job.status}`,
    `model: ${job.model || "(CLI 默认模型)"} (reasoning_effort=${job.reasoningEffort || "(默认)"})`,
    ...(job.contextWindow ? [`context_window: ${job.contextWindow}`] : []),
    `permissionMode: ${job.permissionMode}`,
    `whip_count: ${job.whipCount}`,
  ];
  if (job.threadId) lines.push(`thread_id: ${job.threadId}`);
  if (job.cwd) lines.push(`cwd: ${job.cwd}`);
  if (job.worktreePath) lines.push(`worktree: ${job.worktreePath}`);
  if (extraNote) lines.push(`note: ${extraNote}`);
  const response = (job.lastResponse || "").length > MAX_MODEL_RESPONSE_CHARS
    ? `${sliceResponseText(job.lastResponse, MAX_MODEL_RESPONSE_CHARS)}\n（回复已截断，可在侧边栏查看更多）`
    : (job.lastResponse || "");

  if (job.status === "running") {
    const pid = ownerPid(job.ownerInstanceId);
    const runner = job.launchNonce ? "等待接管" : !pid ? "未知" : isPidAlive(pid) ? "存活" : "已退出";
    const beat = store.latestHeartbeatMs(job);
    const age = Date.now() - beat;
    const heartbeat = Number.isFinite(beat)
      ? `${new Date(beat).toISOString()}（${Math.max(0, Math.floor(age / 1000))} 秒前）${age > RUNNER_HEARTBEAT_STALE_MS ? "，已停滞" : ""}`
      : "暂无记录";
    lines.push(`Runner: ${runner} | 最近心跳: ${heartbeat}`);
    const script = path.join(PLUGIN_ROOT, "scripts", "wait-job.mjs");
    const startedMs = Date.parse(job.startedAt);
    const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.round((Date.now() - startedMs) / 1000)) : 0;
    const lastEv = Array.isArray(job.events) && job.events.length ? job.events[job.events.length - 1] : null;
    const lastText = lastEv ? `，最新事件 [${lastEv.type}] ${String(lastEv.text || "").slice(0, 120)}` : "";
    lines.push(
      `\n任务记录为 running（已运行 ${elapsedSec}s${lastText}）。 ${host.waitHint}`,
      `node ${quoteWaitArg(script)} --data-dir ${quoteWaitArg(DATA_DIR)} --job ${quoteWaitArg(job.jobId)} --whip ${job.whipCount}`
    );
  } else if (job.status === "completed") {
    if (job.diffStat) lines.push(`\ngit diff --stat:\n${job.diffStat.slice(0, 4000)}`);
    lines.push(`\n=== CodeBuddy 回复 ===\n${response || "(无文本输出)"}`);
  } else {
    const errorText = job.error || "";
    lines.push(`\nerror: ${errorText.slice(0, 1200) || "任务未完成"}`);
    if (job.status === "failed" && /未找到 CodeBuddy Code CLI|ENOENT/i.test(errorText)) {
      lines.push("提示：未检测到 CodeBuddy CLI，请在终端执行 `npm install -g @tencent-ai/codebuddy-code` 完成安装。");
    } else if (job.status === "failed" && /Authentication required|Please login|UNAUTHENTICATED|未登录/i.test(errorText)) {
      lines.push("提示：CodeBuddy CLI 未登录，请在终端运行 `codebuddy` 完成登录。");
    }
    if (response) lines.push(`\n部分输出:\n${response}`);
  }
  if (job.status !== "running" && job.changedFiles?.length > 0) {
    const entries = job.changedFiles.slice(0, 30).map((f) => {
      const status = String(f.status || "").trim() || "M";
      return `- [${status}${status === "??" ? " 新建未跟踪" : ""}] ${f.path}`;
    });
    const more = job.changedFiles.length > 30 ? `\n… 其余 ${job.changedFiles.length - 30} 个文件略` : "";
    lines.push(`\nchanged_files (${job.changedFiles.length}):\n${entries.join("\n")}${more}`);
  }
  return lines.join("\n");
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

const PERMISSION_DOWNGRADE_NOTE = (mode) => `注意：请求的权限档位超出侧边栏权限上限，已强制降级为 ${mode}`;
const mergeNotes = (...notes) => notes.filter(Boolean).join("；");

async function modelCatalog() {
  let catalog = getCachedModelCatalog();
  if (catalog.source === "loading") {
    catalog = await loadCodebuddyModelCatalog().catch(() => getCachedModelCatalog());
  }
  return catalog;
}

async function resolveModelArg(modelArg) {
  return resolveRequestedModel(modelArg, await modelCatalog());
}

async function resolveEffortAndContext(rawEffort, rawContextWindow, effectiveModel) {
  const fallbackNotes = [];
  let effectiveEffort = typeof rawEffort === "string" ? rawEffort : "";
  let effectiveContextWindow = normalizeContextWindowSetting(rawContextWindow);
  if (effectiveModel && (effectiveEffort.trim() || String(rawContextWindow || "").trim())) {
    const catalog = await modelCatalog();
    const effortRes = resolveEffectiveEffort(effectiveEffort, effectiveModel, catalog);
    const ctxRes = resolveEffectiveContextWindow(rawContextWindow, effectiveModel, catalog);
    effectiveEffort = effortRes.effort;
    effectiveContextWindow = ctxRes.contextWindow;
    if (effortRes.note) fallbackNotes.push(effortRes.note);
    if (ctxRes.note) fallbackNotes.push(ctxRes.note);
  }
  return { effectiveEffort, effectiveContextWindow, fallbackNotes };
}
const REQUIRED_ABSOLUTE_CWD = z
  .string()
  .trim()
  .min(1, "cwd is required")
  .refine((value) => path.isAbsolute(value), "cwd must be an absolute path");

const server = new McpServer({
  name: "codebuddy-overseer",
  version: VERSION,
});

server.registerResource(
  "codebuddy-monitor-ui",
  APP_URI,
  {
    title: "CodeBuddy 监工控制台",
    description: "Sidebar monitor and settings panel for headless CodeBuddy Code CLI jobs",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readMonitorHtml(),
      },
    ],
  })
);

server.registerTool(
  "open_codebuddy_monitor",
  {
    title: "CodeBuddy 监工",
    description:
      "Use ONLY when the user explicitly asks to open or use CodeBuddy / WorkBuddy Code CLI. Open or refresh the CodeBuddy Overseer monitor panel in the host side pane or sidebar, scoped to the current host conversation when session_id is provided.",
    inputSchema: {
      session_id: SESSION_ID_SCHEMA
        .describe("Current host Conversation ID so the side pane displays only this session's jobs by default."),
      job_id: z.string().optional().describe("Optional job_id to focus in the monitor UI"),
      include_models: z.boolean().optional().describe("Set true ONLY when selecting or comparing specific CodeBuddy models (e.g. multi-model task routing); omit or false by default to avoid extra context."),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      ...host.entry,
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra, true);
    if (sid) host.recordSessionActivity(sid,"monitor",args.job_id);
    const snap = buildCompactSnapshot(args.job_id, sid, Boolean(hostThread(extra)));
    const s = snap.settings;
    const summary = `CodeBuddy 监工面板已刷新 | 默认配置: ${s.model || "跟随 CodeBuddy 默认模型"} (effort=${s.reasoningEffort || "默认"}${s.contextWindow ? `, ctx=${s.contextWindow}` : ""}, 权限=${s.permissionMode}, 上限=${s.permissionCeiling}) | 本会话任务: ${snap.counts.session} / 全部: ${snap.counts.all} (施工中: ${snap.engine.runningJobs})`;
    const panelText = sid ? summary + "\nsession_id: " + sid : summary;
    if (args.include_models === true) {
      const catalog = await modelCatalog();
      return {
        content: [{ type: "text", text: `${panelText}\n${formatModelCatalogForModel(catalog)}` }],
        structuredContent: { ...snap, models: catalog.models },
      };
    }
    return {
      content: [{ type: "text", text: panelText }],
      structuredContent: snap,
    };
  }
);

function startJob(args, sid, effectivePermissionMode, effectiveModel, effectiveEffort = "", effectiveContextWindow = "", downgraded = false) {
    const resolvedCwd = path.resolve(args.cwd);
    const worktree = Boolean(args.worktree);

    const jobId = args.reservedId ?? `cb_${crypto.randomBytes(8).toString("hex")}`;
    const launchNonce = crypto.randomBytes(12).toString("hex");
    const now = new Date().toISOString();
    const job = {
      jobId,
      batchId: args.batchId, batchDeadline: args.batchDeadline, pinnedBase: args.pinnedBase,
      sessionId: sid,
      agentName: args.agent_name ?? defaultAgentName(jobId),
      enableBoard: args.enable_board !== false && Boolean(sid),
      ownerInstanceId: INSTANCE_ID,
      launchNonce,
      title: (args.title || args.prompt.split(/\r?\n/)[0] || "CodeBuddy 任务").slice(0, 60),
      cwd: resolvedCwd,
      status: "running",
      whipCount: 0,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      contextWindow: effectiveContextWindow,
      permissionMode: effectivePermissionMode,
      cbSessionId: crypto.randomUUID(),
      worktreeRequested: worktree,
      startedAt: now,
      updatedAt: now,
      events: [],
      prompts: [{ whipCount: 0, text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS), ts: now }],
      responses: [],
      lastResponse: "",
      diffStat: "",
      diffText: "",
      changedFiles: [],
    };
    addJobEvent(
      job,
      "dispatch",
      `agent=${job.agentName} · model=${effectiveModel || "default"} · effort=${effectiveEffort || "default"}${
        effectiveContextWindow ? ` · ctx=${effectiveContextWindow}` : ""
      } · permission=${effectivePermissionMode}${
        downgraded ? " (已按权限上限降级)" : ""
      }${worktree ? " · worktree" : ""}`
    );

    let conflict;
    try {
      store.writeTurnInput(jobId, 0, launchNonce, {
        version: 1, jobId, whipCount: 0, launchNonce, prompt: args.prompt,
        worktree, isWhip: false, contextWindow: effectiveContextWindow,
        ...(args.max_turns !== undefined ? { maxTurns: args.max_turns } : {}),
        ...(args.autocompact !== undefined ? { autocompact: args.autocompact } : {}),
      });
      store.updateJobs((jobs) => {
        if (jobs.some(j => j.jobId === jobId)) throw Error("Duplicate job");
        conflict = findDirectWriteConflict(jobs, {
          cwd: resolvedCwd, permissionMode: effectivePermissionMode, worktree,
        });
        if (conflict) {
          throw new Error(
            `同一工作目录已有施工任务正在运行: ${conflict.jobId}（先等待其完成，或改用 permission_mode="read-only" / worktree=true）`
          );
        }
        job.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        jobs.unshift(job);
        return [];
      });
    } catch (error) {
      cleanupJobSidecar(() => store.removeTurnInput(jobId, 0, launchNonce));
      throw error;
    }

    host.recordSessionActivity(sid,"task",job.jobId);
    const launchFailed = launchRunner(job);
    return { job, launchFailed };
}

server.registerTool(
  "codebuddy_dispatch",
  {
    title: "派活给 CodeBuddy",
    description:
      "Use ONLY when the user explicitly asks to send a task to or collaborate with CodeBuddy / WorkBuddy Code CLI (`codebuddy` / `cbc`). Dispatch a new task to headless CodeBuddy Code CLI (`codebuddy -p`). Pass session_id (the current host Conversation ID) so the task stays scoped to this session in the sidebar monitor and blackboard.",
    inputSchema: {
      prompt: z.string().min(1).describe("Detailed, structured task specification for CodeBuddy."),
      session_id: SESSION_ID_SCHEMA
        .describe("Provide the current host thread ID unless supplied by the host."),
      title: z.string().optional().describe("Short human-readable title shown in the sidebar monitor."),
      agent_name: AGENT_NAME.optional().describe("Role name for this worker in the monitor and blackboard."),
      enable_board: z.boolean().optional().describe("Enable the conversation blackboard for this worker. Defaults to true."),
      worktree: z.boolean().optional().describe("Run writable jobs in a detached Git worktree created from HEAD."),
      cwd: REQUIRED_ABSOLUTE_CWD.describe(
        "Required absolute working directory path for CodeBuddy. Default to the current workspace; under restricted modes (non-bypassPermissions), set an explicit target directory or split multi-directory tasks into separate jobs; under bypassPermissions, keep the current workspace."
      ),
      permission_mode: PERMISSION_MODE_ENUM.optional().describe(
        "read-only (read/search + isolated blackboard MCP only, parallel-safe), acceptEdits (file edits auto-approved), auto (default, AI auto-approves regular prompts), bypassPermissions (skip regular approvals, CLI HIGH/CRITICAL guard retained; needs ceiling allowance). Capped by sidebar permission ceiling."
      ),
      model: z.string().optional().describe("Optional one-off model override (exact ID or official name; call codebuddy_status(include_context=true, include_models=true) for full list); omit to use saved/CLI default."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe(
        "Optional one-off reasoning effort override (minimal|low|medium|high|xhigh|max or empty); omit to follow saved default."
      ),
      context_window: CONTEXT_WINDOW_SCHEMA.optional().describe(
        "Optional one-off context window budget (--context-window, e.g. 300k, 600k, 1m, max); omit to use saved/CLI default."
      ),
      max_turns: z.number().int().min(1).max(200).optional().describe("Optional max agent turns per CLI run (--max-turns, 1-200)."),
      autocompact: z.string().trim().max(32).optional().describe("Optional autocompact threshold (--autocompact); omitted or 'auto' uses CLI default."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("Max seconds to wait synchronously before returning an async running handle (default from settings, usually 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    const resolvedCwd = path.resolve(args.cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      return textResult(`工作目录不存在或不是目录: ${resolvedCwd}`, true);
    }
    let modelNote = "";
    let resolvedModelId;
    if (args.model !== undefined && args.model.trim()) {
      const resolved = await resolveModelArg(args.model.trim());
      if (!resolved.ok) return textResult(resolved.error, true);
      resolvedModelId = resolved.modelId;
      modelNote = resolved.note || "";
    }

    const settings = store.refreshSettings();
    const { permissionMode: effectivePermissionMode, downgraded } = store.enforcePermissionCeiling(
      args.permission_mode ?? settings.permissionMode
    );

    const effectiveModel = resolvedModelId !== undefined ? resolvedModelId : (args.model !== undefined ? args.model : settings.model || "").trim();
    const rawEffort = args.reasoning_effort !== undefined ? args.reasoning_effort : (settings.reasoningEffort || "");
    const rawContextWindow = args.context_window !== undefined ? args.context_window : (settings.contextWindow || "");
    const { effectiveEffort, effectiveContextWindow, fallbackNotes } = await resolveEffortAndContext(rawEffort, rawContextWindow, effectiveModel);
    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;
    let launched;
    try { launched = startJob(args,sid,effectivePermissionMode,effectiveModel,effectiveEffort,effectiveContextWindow,downgraded); }
    catch (error) {return textResult(error.message,true);}
    const {job,launchFailed} = launched;
    const {jobId} = job;
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(jobId, 0, waitSec);

    const extraNote = mergeNotes(downgraded ? PERMISSION_DOWNGRADE_NOTE(effectivePermissionMode) : "", modelNote, ...fallbackNotes);
    const latest = findJob(jobId, sid);
    return textResult(formatJobReplyForModel(latest || job, extraNote), launchFailed);
  }
);

function startWhip(args,sid,effectiveEffort,effectiveContextWindow,resolvedModelId) {
    const launchNonce = crypto.randomBytes(12).toString("hex");
    let job;
    let nextWhip;
    let rejection = jobNotFound(args.job_id);
    let downgraded = false;
    let conflict;
    try {
      store.updateJobs((jobs) => {
        const target = jobs.find((j) => j.jobId === args.job_id);
        if (!target) return;
        if ((sid !== undefined && target.sessionId !== sid) || (target.enableBoard && target.sessionId !== sid)) {
          rejection = textResult(`任务 ${args.job_id} 属于其他会话，请传入正确的 session_id`, true);
          return;
        }
        if (target.batchId !== args.batchId) throw Error("请从所属批次返工");
        let message;
        if (!target.cbSessionId) {
          message = `任务 ${args.job_id} 尚无 CodeBuddy 会话 ID，无法续接返工。`;
        } else if (target.status === "running") {
          message = `任务 ${args.job_id} 仍在运行中，请先等待完成或中止后再返工。`;
        } else if (target.originRepoRoot && (!target.worktreePath || target.worktreeCleanupOwner ||
            target.cwd !== target.worktreePath || !fs.existsSync(target.worktreePath))) {
          message = `任务 ${args.job_id} 的独立 worktree 不可用，无法续接返工。`;
        }
        if (message) {
          rejection = textResult(message, true);
          return;
        }

        const policy = store.enforcePermissionCeiling(args.permission_mode ?? target.permissionMode);
        const effectiveMode = policy.permissionMode;
        downgraded = policy.downgraded;
        const effectiveWorktree = Boolean(target.worktreePath && target.cwd === target.worktreePath);
        conflict = findDirectWriteConflict(jobs, {
          cwd: target.cwd, permissionMode: effectiveMode, worktree: effectiveWorktree, excludeJobId: target.jobId,
        });
        if (conflict) {
          rejection = textResult(
            `同一工作目录已有其他施工任务正在运行: ${conflict.jobId}（先等待其完成，或改用 permission_mode="read-only"）`,
            true
          );
          return;
        }

        target.permissionMode = effectiveMode;
        if (resolvedModelId !== undefined) target.model = resolvedModelId;
        else if (args.model !== undefined) target.model = args.model.trim();
        target.reasoningEffort = effectiveEffort;
        target.contextWindow = effectiveContextWindow;
        const previous = target.responses.find(({ whipCount }) => whipCount === target.whipCount);
        if (previous && target.lastResponse.length > previous.text.length) {
          previous.text = archiveResponseText(target.lastResponse);
        } else if (target.responses.length === 0 && (target.lastResponse || target.error)) {
          target.responses.push(buildTurnResponse(target, archiveResponseText(target.lastResponse)));
        }

        const { jobId } = target;
        nextWhip = target.whipCount + 1;
        store.writeTurnInput(jobId, nextWhip, launchNonce, {
          version: 1, jobId, whipCount: nextWhip, launchNonce, prompt: args.prompt,
          worktree: false, isWhip: true, contextWindow: effectiveContextWindow,
          ...(args.max_turns !== undefined ? { maxTurns: args.max_turns } : {}),
          ...(args.autocompact !== undefined ? { autocompact: args.autocompact } : {}),
        });
        target.whipCount = nextWhip;
        target.status = "running";
        target.ownerInstanceId = INSTANCE_ID;
        target.launchNonce = launchNonce;
        target.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        delete target.runnerPid;
        delete target.heartbeatAt;
        delete target.abortRequestedAt;
        delete target.error;
        delete target.finishedAt;
        target.lastResponse = "";
        target.diffStat = "";
        target.diffText = "";
        target.changedFiles = [];
        addJobEvent(target, "whip", `第 ${nextWhip} 鞭返工（${effectiveMode}）：${args.prompt.slice(0, 220)}`);
        target.prompts = [...target.prompts, {
          whipCount: nextWhip,
          text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS),
          ts: new Date().toISOString(),
        }].slice(-MAX_PROMPTS_PER_JOB);
        job = target;
        return [];
      });
    } catch (error) {
      if (nextWhip !== undefined) cleanupJobSidecar(() => store.removeTurnInput(args.job_id, nextWhip, launchNonce));
      return textResult(error.message, true);
    }
    if (!job) return rejection;


    host.recordSessionActivity(sid,"task",job.jobId);
    const launchFailed = launchRunner(job);
    return {job,nextWhip,launchFailed,downgraded};
}

server.registerTool(
  "codebuddy_whip",
  {
    title: "抽鞭子返工",
    description:
      "Send follow-up review feedback or rework instructions on an existing CodeBuddy session via `codebuddy --resume`. Reapplies the permission ceiling, increments whip_count, and supports async anti-timeout waiting.",
    inputSchema: {
      job_id: z.string().describe("The job_id previously returned by codebuddy_dispatch."),
      session_id: SESSION_ID_SCHEMA.describe("Current host thread ID (omit only when host supplies it) to scope the job lookup."),
      prompt: z.string().min(1).describe("Specific bugs, failing tests, diff issues, and required fixes."),
      permission_mode: PERMISSION_MODE_ENUM.optional().describe("Optional permission mode for this rework turn (capped by ceiling)."),
      model: z.string().optional().describe("Optional model override for this rework turn."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe("Optional effort override for this rework turn."),
      context_window: CONTEXT_WINDOW_SCHEMA.optional().describe(
        "Optional one-off context window budget (--context-window, e.g. 300k, 600k, 1m, max); omit to use saved/CLI default."
      ),
      max_turns: z.number().int().min(1).max(200).optional().describe("Optional max agent turns (--max-turns, 1-200)."),
      autocompact: z.string().trim().max(32).optional().describe("Optional autocompact threshold (--autocompact); omitted or 'auto' uses CLI default."),
      wait_seconds: z.number().min(0).max(50).optional().describe("Max seconds to wait synchronously (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    let modelNote = "";
    let resolvedModelId;
    if (args.model !== undefined && args.model.trim()) {
      const resolved = await resolveModelArg(args.model.trim());
      if (!resolved.ok) return textResult(resolved.error, true);
      resolvedModelId = resolved.modelId;
      modelNote = resolved.note || "";
    }

    const preTarget = store.loadJobs().find((j) => j.jobId === args.job_id);
    if (preTarget?.batchId) return textResult("批次任务请用 codebuddy_batch 的 rework 操作，避免跳过验收。",true);
    const preModel = resolvedModelId !== undefined ? resolvedModelId : (args.model !== undefined ? args.model.trim() : (preTarget?.model || ""));
    const rawEffort = args.reasoning_effort !== undefined ? args.reasoning_effort : (preTarget?.reasoningEffort || "");
    const rawContextWindow = args.context_window !== undefined ? args.context_window : (preTarget?.contextWindow || "");
    const { effectiveEffort, effectiveContextWindow, fallbackNotes } = await resolveEffortAndContext(rawEffort, rawContextWindow, preModel);

    const settings = store.refreshSettings();

    const turn = startWhip(args,sid,effectiveEffort,effectiveContextWindow,resolvedModelId);
    if (turn.isError) return turn;
    const {job,nextWhip,launchFailed,downgraded} = turn;
    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(job.jobId, nextWhip, waitSec);

    const extraNote = mergeNotes(downgraded ? PERMISSION_DOWNGRADE_NOTE(job.permissionMode) : "", modelNote, ...fallbackNotes);
    const latest = findJob(job.jobId, sid);
    return textResult(formatJobReplyForModel(latest || job, extraNote), launchFailed);
  }
);

async function statusContext(sid, jobs, includeModels, jobText) {
  const { model, reasoningEffort, contextWindow, permissionMode, permissionCeiling, revision } = store.loadSettingsStrict();
  const settings = { model, reasoningEffort, contextWindow, permissionMode, permissionCeiling, revision };
  const { status, installed, loggedIn } = currentCliHealth();
  const cli = { status, installed, loggedIn };
  const engine = engineSnapshot(jobs, cli);
  const counts = { session: jobs.filter(job => job.sessionId === sid).length, all: jobs.length };
  const structuredContent = { activeSessionId: sid, settings, counts, engine, cli };
  const lines = [
    `session_id: ${sid} | 默认模型: ${model || "跟随 CLI"} (effort=${reasoningEffort || "默认"}, ctx=${contextWindow || "默认"})`,
    `权限: ${permissionMode} | 上限: ${permissionCeiling} | revision: ${revision}`,
    `CLI: ${status} (installed=${installed}, loggedIn=${loggedIn}) | 本会话任务: ${counts.session} / 全部: ${counts.all} (施工中: ${engine.runningJobs})`,
  ];
  if (includeModels) {
    const catalog = await modelCatalog();
    lines.push(formatModelCatalogForModel(catalog));
    structuredContent.models = catalog.models;
  }
  if (jobText) lines.push(jobText);
  return { ...textResult(lines.join("\n")), structuredContent };
}

server.registerTool(
  "codebuddy_status",
  {
    title: "查询 CodeBuddy 任务状态",
    description:
      "Check job status and read the final CodeBuddy response and git diff summary. Omit job_id to list recent jobs. Use codebuddy_trace to inspect execution events.",
    inputSchema: {
      include_context: z.boolean().optional().describe("Verify current session, defaults, permissions, CLI and counts without UI. Replaces the list or accompanies a specific job."),
      include_models: z.boolean().optional().describe("Include context and the compact model catalog without UI only when selecting models."),
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs."),
      session_id: SESSION_ID_SCHEMA.describe("Current host thread ID (omit only when host supplies it) to scope the lookup or list."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("If the job is still running, wait up to this many seconds before returning."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    const verify = args.include_context === true || args.include_models === true;
    const locked = verify && Boolean(hostThread(extra));
    const readJobs = () => {
      const jobs = store.loadJobsStrict();
      return locked ? jobs.filter(job => job.sessionId === sid) : jobs;
    };
    let jobs = verify ? readJobs() : reconcileIfNeeded();
    if (!args.job_id) {
      if (verify) return statusContext(sid, jobs, args.include_models);
      const list = jobs.filter((job) => job.sessionId === sid).sort(runningFirst);
      const listText =
        list.length === 0
          ? sid
            ? "当前会话没有 CodeBuddy 任务记录。"
            : "当前没有 CodeBuddy 任务记录。"
          : list
              .slice(0, 15)
              .map(
                (j) =>
                  `- ${j.jobId} [${j.status}] ${j.agentName} · ${j.title} (${j.model || "default"}/${j.reasoningEffort || "default"}, ${j.permissionMode}, whip=${j.whipCount})`
              )
              .join("\n");
      return textResult(listText);
    }

    const job = findScopedJob(jobs, args.job_id, sid);
    if (!job) return jobNotFound(args.job_id);

    let latest = job;
    if (job.status === "running" && (args.wait_seconds ?? 0) > 0) {
      await store.waitForTurnCompletion(job.jobId, job.whipCount, args.wait_seconds);
      jobs = verify ? readJobs() : store.loadJobs();
      latest = findScopedJob(jobs, job.jobId, sid) || job;
    }
    const reply = formatJobReplyForModel(latest);
    return verify ? statusContext(sid, jobs, args.include_models, reply) : textResult(reply);
  }
);

server.registerTool(
  "codebuddy_trace",
  {
    title: "查看 CodeBuddy 执行轨迹",
    description: "Read retained execution events for a job in chronological order. Filter by event types and paginate with next_offset.",
    inputSchema: {
      job_id: z.string().trim().min(1).describe("The job_id to inspect."),
      session_id: SESSION_ID_SCHEMA.describe("Current host thread ID (omit only when host supplies it) to scope the lookup."),
      types: z.array(z.string().trim().min(1)).optional()
        .describe("Include only these types, e.g. cmd, patch, tool, search, error, done, abort, whip, worktree, dispatch."),
      offset: z.number().int().min(0).optional().describe("Number of matching events to skip (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum events to return (default 30)."),
    },
  },
  async (args, extra) => {
    const { job_id, types, offset = 0, limit = 30 } = args;
    const sid = extractSessionId(args.session_id, extra);
    const job = findJob(job_id, sid);
    if (!job) return jobNotFound(job_id);
    const typeFilter = types ? new Set(types) : null;
    const matches = typeFilter ? job.events.filter((event) => typeFilter.has(event.type)) : job.events;
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const lines = [
      `job_id: ${job_id} | total_matching: ${matches.length} | offset: ${offset} | returned: ${page.length}`,
      ...page.map((event) => `${event.ts} [${event.type}] ${event.text}`),
      nextOffset < matches.length ? `next_offset: ${nextOffset}` : "next_offset: none",
    ];
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

server.registerTool(
  "codebuddy_abort",
  {
    title: "中止 CodeBuddy 任务",
    description: "Request a running CodeBuddy task to stop via its detached runner (kills the CLI process tree).",
    inputSchema: {
      job_id: z.string().describe("Running job_id to abort."),
      session_id: SESSION_ID_SCHEMA.describe("Current host thread ID (omit only when host supplies it) to scope the lookup."),
      reason: z.string().optional().describe("Reason for aborting."),
      whip_count: z.number().int().min(0).optional(),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    const result = abortJob(args.job_id, sid, args.reason || "Cancelled by overseer", args.whip_count);
    return result ? textResult(result.message, !result.ok) : jobNotFound(args.job_id);
  }
);

server.registerTool("codebuddy_worktree_cleanup", {
  title: "清理 CodeBuddy 任务 Worktree",
  description: "Remove a terminal job's detached Git worktree after integrating its changes.",
  inputSchema: {
    job_id: z.string().min(1),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional().describe("Allow Git to discard uncommitted worktree changes."),
  },
}, async ({ job_id, session_id, force }, extra) => {
  const sid = extractSessionId(session_id, extra);
  let job;
  let rejection = jobNotFound(job_id);
  store.updateJobs((jobs) => {
    const target = findScopedJob(jobs, job_id, sid);
    if (!target) return;
    if (target.batchId) {rejection = textResult("批次结束前禁止清理",true); return;}
    if (target.status === "running" ||
        (target.worktreePreparing && store.isJobOwnerAlive(target)) ||
        isPidAlive(ownerPid(target.worktreeCleanupOwner))) {
      rejection = textResult("The job or its worktree is busy.", true);
      return;
    }
    if (!target.worktreePath) {
      rejection = textResult("No job worktree to remove.");
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(job_id) ||
        target.worktreePath !== path.join(WORKTREES_DIR, job_id) || !target.originRepoRoot) {
      rejection = textResult("Invalid job worktree location.", true);
      return;
    }
    job = target;
    job.worktreeCleanupOwner = INSTANCE_ID;
    return [];
  });
  if (!job) return rejection;

  let removed = false;
  try {
    try {
      await worktreeGit(job.originRepoRoot, ["worktree", "remove", ...(force ? ["--force"] : []), job.worktreePath]);
    } catch (error) {
      if (fs.existsSync(job.worktreePath)) throw error;
      const registered = await worktreeGit(job.originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
      if (registered.split("\0").some((field) =>
        field.startsWith("worktree ") && path.normalize(field.slice(9)) === path.normalize(job.worktreePath))) {
        throw error;
      }
    }
    removed = true;
    return textResult("Job worktree removed.");
  } catch (error) {
    return textResult((error.stderr?.trim() || error.message).slice(0, 1200), true);
  } finally {
    store.updateJobs((jobs) => {
      const target = findScopedJob(jobs, job_id, sid);
      if (target?.worktreeCleanupOwner !== INSTANCE_ID) return;
      delete target.worktreeCleanupOwner;
      if (removed) {
        delete target.worktreePath;
        addJobEvent(target, "worktree", "已清理独立 worktree");
      }
      return [];
    });
  }
});

server.registerTool("board_read", {
  description: "Read the explicit conversation's pinned contracts and messages. For incremental reads, advance since_seq using the last returned message.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardReadFields },
}, ({ session_id, since_seq, limit = 30 }, extra) => {
  assertConversationScope(session_id, extra);
  return textResult(JSON.stringify(readBoard(DATA_DIR, session_id, { sinceSeq: since_seq, limit })));
});

server.registerTool("board_post", {
  description: "Post a message to the explicit conversation's blackboard.",
  inputSchema: {
    session_id: REQUIRED_SESSION_ID,
    ...boardPostFields,
    from: z.string().trim().min(1).max(80).optional(),
  },
}, ({ session_id, from = "overseer", ...message }, extra) => {
  assertConversationScope(session_id, extra);
  const { seq } = postBoardMessage(DATA_DIR, session_id, { ...message, from });
  host.recordSessionActivity(session_id,"board");
  return textResult(JSON.stringify({ seq }));
});

server.registerTool("board_pin", {
  description: "Pin or update a contract or decision for the explicit conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  const { key } = upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "overseer" });
  host.recordSessionActivity(session_id,"board");
  return textResult(JSON.stringify({ key }));
});

server.registerTool("board_clear", {
  description:
    "Clear or selectively prune pins and messages for the explicit conversation. Omit optional filters to clear everything, pass target ('pins' | 'messages' | 'all') to clear one section, or pass pin_keys / message_seqs / before_seq to remove specific entries.",
  inputSchema: z.object({ session_id: REQUIRED_SESSION_ID, ...boardClearFields }).strict(),
}, ({ session_id, ...options }, extra) => {
  assertConversationScope(session_id, extra);
  try {
    const summary = clearBoard(DATA_DIR, session_id, options);
    return textResult(JSON.stringify(summary));
  } catch (error) {
    return textResult(`清理黑板失败: ${error?.message || String(error)}`, true);
  }
});

// ================= App-only hidden tools =================
const APP_ONLY_META = { ui: { visibility: ["app"] } };
const SCOPE_ENUM = z.enum(["session", "all"]);
const APP_SNAPSHOT_SELECTION = {
  selected_job_id: z.string().optional(),
  scope: SCOPE_ENUM.optional(),
  session_id: SESSION_ID_SCHEMA,
};

server.registerTool("app_board_post", {
  description: "Post a user message to the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPostFields },
  _meta: APP_ONLY_META,
}, ({ session_id, ...message }, extra) => {
  assertConversationScope(session_id, extra);
  postBoardMessage(DATA_DIR, session_id, { ...message, from: "user" });
  return textResult("Posted.");
});

server.registerTool("app_board_pin", {
  description: "Pin a user decision to the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
  _meta: APP_ONLY_META,
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "user" });
  return textResult("Pinned.");
});

server.registerTool("app_board_unpin", {
  description: "Unpin a card from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, key: boardPinFields.key },
  _meta: APP_ONLY_META,
}, ({ session_id, key }, extra) => {
  assertConversationScope(session_id, extra);
  removeBoardPin(DATA_DIR, session_id, key);
  return textResult("Unpinned.");
});

server.registerTool("app_board_clear", {
  description: "Clear pins and messages from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID },
  _meta: APP_ONLY_META,
}, ({ session_id }, extra) => {
  assertConversationScope(session_id, extra);
  clearBoard(DATA_DIR, session_id);
  return textResult("Board cleared.");
});

server.registerTool(
  "app_get_snapshot",
  {
    title: "App Snapshot",
    description: "Internal UI polling endpoint.",
    inputSchema: {
      job_id: z.string().optional(),
      refresh_git: z.boolean().optional(),
      include_prompts: z.boolean().optional(),
      include_responses: z.boolean().optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const allJobs = reconcileIfNeeded();
    const snap = await buildAppSnapshot(extra,
      args?.job_id,
      Boolean(args?.refresh_git),
      args.scope ?? "session",
      sid,
      { allJobs, includePrompts: args.include_prompts, includeResponses: args.include_responses }
    );
    updateChecker.maybeScheduleCheck();
    return { content: [{ type: "text", text: "ok" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_refresh_models",
  {
    title: "App Refresh Models",
    description: "Force refresh CodeBuddy model catalog for the sidebar dropdown.",
    inputSchema: { ...APP_SNAPSHOT_SELECTION },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    await loadCodebuddyModelCatalog({ force: true });
    const snap = await buildAppSnapshot(extra, args.selected_job_id, false, args.scope ?? "session", sid);
    return { content: [{ type: "text", text: "models refreshed" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_recheck_cli",
  {
    title: "App Recheck CLI",
    description: "Force recheck CodeBuddy CLI install and login health for the sidebar.",
    inputSchema: { ...APP_SNAPSHOT_SELECTION },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const health = await loadCodebuddyHealth({ force: true });
    if (health.installed) await loadCodebuddyModelCatalog({ force: true }).catch(() => {});
    const snap = await buildAppSnapshot(extra,
      args.selected_job_id,
      false,
      args.scope ?? "session",
      sid,
      { cliHealth: health },
    );
    return { ...textResult("ok"), structuredContent: snap };
  }
);

server.registerTool(
  "app_refresh_credits",
  {
    title: "App Refresh Credits",
    description: "Force incremental refresh of CodeBuddy local credit consumption ledger.",
    inputSchema: { ...APP_SNAPSHOT_SELECTION },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    await loadCodebuddyCredits({ dataDir: DATA_DIR, force: true });
    const snap = await buildAppSnapshot(extra, args.selected_job_id, false, args.scope ?? "session", sid);
    return { content: [{ type: "text", text: "credits refreshed" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_dismiss_update",
  {
    title: "App Dismiss Update",
    description: "Dismiss the indicated release if it is still available.",
    inputSchema: { version: z.string().min(1), ...APP_SNAPSHOT_SELECTION },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const matchesAvailableUpdate = ({ dismissedUpdateVersion }) =>
      updateChecker.getUpdateView({ dismissedVersion: dismissedUpdateVersion }).availableUpdate?.version === args.version;
    if (matchesAvailableUpdate(store.refreshSettings())) {
      try {
        store.updateSettingsLocked((next) => {
          if (matchesAvailableUpdate(next)) next.dismissedUpdateVersion = args.version;
        });
      } catch (error) {
        return textResult(`保存更新设置失败: ${error.message}`, true);
      }
    }
    const snap = await buildAppSnapshot(extra, args.selected_job_id, false, args.scope ?? "session", sid);
    return { ...textResult("ok"), structuredContent: snap };
  }
);

server.registerTool(
  "app_update_settings",
  {
    title: "App Update Settings",
    description: "Persist CodeBuddy default model, effort, permission mode/ceiling, max wait and Markdown preferences.",
    inputSchema: {
      model: z.string().max(120).optional(),
      reasoning_effort: EFFORT_SCHEMA.optional(),
      context_window: CONTEXT_WINDOW_SCHEMA.optional(),
      permission_mode: PERMISSION_MODE_ENUM.optional(),
      permission_ceiling: PERMISSION_MODE_ENUM.optional(),
      expected_revision: z.number().int().nonnegative().optional(),
      render_markdown: z.boolean().optional(),
      max_wait_seconds: z.number().min(5).max(50).optional(),
      ...APP_SNAPSHOT_SELECTION,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    try {
      store.updateSettingsLocked((next) => {
        if (args.model !== undefined) next.model = args.model.trim();
        if (args.reasoning_effort !== undefined) next.reasoningEffort = args.reasoning_effort;
        if (args.context_window !== undefined) next.contextWindow = normalizeContextWindowSetting(args.context_window);
        if (args.permission_mode !== undefined) next.permissionMode = args.permission_mode;
        if (args.permission_ceiling !== undefined) {
          if (PERMISSION_MODE_RANK[args.permission_ceiling] > PERMISSION_MODE_RANK[next.permissionCeiling] &&
              args.expected_revision !== next.revision) {
            throw new Error("请刷新面板并重新选择权限上限，避免覆盖其他会话的设置");
          }
          next.permissionCeiling = args.permission_ceiling;
        }
        if (args.render_markdown !== undefined) next.renderMarkdown = args.render_markdown;
        if (args.max_wait_seconds !== undefined) next.maxWaitSeconds = args.max_wait_seconds;
      });
    } catch (error) {
      return textResult(`保存设置失败: ${error.message}`, true);
    }
    const snap = await buildAppSnapshot(extra, args.selected_job_id, false, args.scope ?? "session", sid);
    return { content: [{ type: "text", text: "saved" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_abort_job",
  {
    title: "App Abort Job",
    description: "Abort a running job from the sidebar UI.",
    inputSchema: {
      job_id: z.string(),
      whip_count: z.number().int().min(0).optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope ?? "session";
    if (!sid) return jobNotFound(args.job_id);
    const result = abortJob(args.job_id, sid, "用户在侧边栏一键急停", args.whip_count);
    if (!result) return jobNotFound(args.job_id);
    const snap = await buildAppSnapshot(extra, args.job_id, false, scope, sid);
    return { ...textResult(result.message, !result.ok), structuredContent: snap };
  }
);

server.registerTool(
  "app_delete_job",
  {
    title: "App Delete Job",
    description: "Delete a terminal job record from history.",
    inputSchema: {
      job_id: z.string(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope ?? "session";
    let job;
    store.updateJobs((jobs) => {
      if (!sid) return;
      job = findScopedJob(jobs, args.job_id, sid);
      if (!job || job.batchId || job.status === "running" || job.worktreePath) { job = undefined; return; }
      jobs.splice(jobs.indexOf(job), 1);
      return [];
    });
    if (!job) return jobNotFound(args.job_id);
    const snap = await buildAppSnapshot(extra, undefined, false, scope, sid);
    return { content: [{ type: "text", text: "deleted" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_clear_history",
  {
    title: "App Clear History",
    description: "Clear terminal history only for the bound session.",
    inputSchema: {
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope ?? "session";
    if (!sid) return textResult("请先选择会话", true);
    store.updateJobs((jobs) => {
      const retained = jobs.filter((job) =>
        job.batchId || job.status === "running" || job.worktreePath || job.sessionId !== sid);
      if (retained.length === jobs.length) return;
      jobs.splice(0, jobs.length, ...retained);
      return [];
    });
    const snap = await buildAppSnapshot(extra, undefined, false, scope, sid);
    return { content: [{ type: "text", text: "cleared" }], structuredContent: snap };
  }
);

const batches = createBatches({store, instance:INSTANCE_ID, startJob, startWhip, abortJob, resolveModelArg,
  session: (args, extra) => extractSessionId(args.session_id,extra), reconcileIfNeeded});
batches.register(server);
const shutdown = () => {
  process.exit(0);
};
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
process.stdin.on("end", () => shutdown());
process.stdin.on("close", () => shutdown());

const transport = new StdioServerTransport();
await server.connect(transport);

setImmediate(() => {
  void (async () => {
    try {
      const { unclaimed } = store.reconcileStaleJobs({ relaunchUnclaimed: true });
      const now = Date.now();
      for (const job of unclaimed) {
        if (now - Date.parse(job.updatedAt || job.startedAt) > 3000) launchRunner(job);
      }
    } catch (error) {
      process.emitWarning(`Startup job recovery failed (${error.code || error.name}): ${error.message}`);
    }
    try {
      store.sweepExpiredTurnInputs();
    } catch (error) {
      process.emitWarning(`Startup turn input sweep failed (${error.code || error.name}).`);
    }
  })();
});

setInterval(() => {
  if (Date.now() < nextReconcileAt) return;
  reconcileIfNeeded();
}, 1_000).unref();

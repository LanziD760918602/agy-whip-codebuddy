import path from "node:path";
import os from "node:os";
import { createUpdateChecker, parseGithubRepoSlug } from "./update-check.mjs";
export const dataDir = process.env.PLUGIN_DATA || path.join(os.homedir(), ".gemini","antigravity","plugin_data","agy-whip-codebuddy");
export const entry = {"com.google.antigravity/ui":{entrypoints:[{type:"aux_pane",title:"CodeBuddy 监工"},{type:"global",title:"CodeBuddy 监工"}]}};
export const waitHint = "用 run_command 异步运行下面的等待脚本，完成后用 codebuddy_status 读取结果。";
export function updates(options, pkg) { return createUpdateChecker({...options,repoSlug:parseGithubRepoSlug(pkg.repository)}); }
export function threadIds(meta) { return [meta?.["com.google.antigravity/conversationId"],meta?.conversationId]; }
export function fallbackSession(extra) {return extra?._meta?.["com.google.antigravity/sessionId"] || extra?._meta?.sessionId || extra?.sessionId;}
function compareActivity(a,b){return Date.parse(b.updatedAt)-Date.parse(a.updatedAt);}
const RECENT_SESSION_ACTIVITY_TTL_MS = 60_000;
const recentSessionActivities = new Map();

function pruneSessionActivities(nowMs = Date.now()) {
  for (const [sid, entry] of recentSessionActivities.entries()) {
    if (nowMs - entry.atMs > RECENT_SESSION_ACTIVITY_TTL_MS) {
      recentSessionActivities.delete(sid);
    }
  }
}

function recordSessionActivity(sessionId, action, jobId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return;
  const nowMs = Date.now();
  pruneSessionActivities(nowMs);
  recentSessionActivities.set(sessionId, {
    sessionId,
    action,
    atMs: nowMs,
    ...(jobId ? { jobId } : {}),
  });
}

function computeSuggestedSession(sessions, allJobs, nowMs = Date.now()) {
  const runningSessions = sessions.filter((s) => s.runningCount > 0);
  if (runningSessions.length === 1) {
    const targetSid = runningSessions[0].sessionId;
    const runningJob = [...allJobs]
      .filter((job) => job.sessionId === targetSid && job.status === "running")
      .sort(compareActivity)[0];
    return {
      sessionId: targetSid,
      reason: "unique_running",
      ...(runningJob?.jobId ? { jobId: runningJob.jobId } : {}),
    };
  }
  if (runningSessions.length > 1) return null;

  pruneSessionActivities(nowMs);
  if (recentSessionActivities.size === 1) {
    const [entry] = recentSessionActivities.values();
    return {
      sessionId: entry.sessionId,
      reason: "recent_activity",
      ...(entry.jobId ? { jobId: entry.jobId } : {}),
    };
  }
  return null;
}

export {recordSessionActivity,computeSuggestedSession};

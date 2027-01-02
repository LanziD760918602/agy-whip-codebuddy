// Pure git/worktree/diff and process-tree helpers extracted from
// kingrichsound/agy-whip-codex src/codex-runtime.mjs (MIT, Copyright (c) 2026 kingrichsound).
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { addJobEvent, truncateDiffText } from "./job-store.mjs";

const execFileAsync = promisify(execFile);
function gitEnvironment() {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return env;
}

function runGit(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", ...args],
      {
        cwd,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
      },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout ?? ""));
      }
    );
  });
}


async function worktreeGit(repoRoot, args) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], {
    env: gitEnvironment(),
    timeout: 60_000,
    windowsHide: true,
  });
  return stdout;
}

async function prepareWorktree(job, { worktreesDir, onEvent, onPersist, isCancelled = () => job.cancelRequested }) {
  const cancelled = () => job.status !== "running" || isCancelled();
  const report = async (text) => {
    addJobEvent(job, "worktree", text);
    await onEvent?.(job, "worktree", text);
  };
  const skip = async (reason) => {
    await report(reason);
    await onPersist?.(job);
  };

  if (cancelled()) return;
  if (job.permissionMode === "read-only" && !job.pinnedBase) return skip("已跳过独立 worktree（只读权限）");
  const top = await runGit(job.cwd, ["rev-parse", "--show-toplevel"]);
  if (cancelled()) return;
  if (!top && job.pinnedBase) throw Error("批次仓库不可用，禁止回退到直接写入");
  if (!top) return skip("已跳过独立 worktree（当前目录不是 Git 工作区）");
  if (typeof job.jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(job.jobId)) throw new Error("Invalid job ID.");

  fs.mkdirSync(worktreesDir, { recursive: true });
  const previous = { originRepoRoot: job.originRepoRoot, worktreePath: job.worktreePath };
  job.originRepoRoot = path.resolve(top.trim());
  job.worktreePath = path.join(worktreesDir, job.jobId);
  job.worktreePreparing = true;
  // Record the path before Git runs so a partial checkout can be cleaned up.
  try {
    await onPersist?.(job);
  } catch (error) {
    Object.assign(job, previous, { worktreePreparing: false });
    throw error;
  }
  try {
    if (cancelled()) {
      Object.assign(job, previous);
      return;
    }
    await worktreeGit(job.originRepoRoot, ["worktree", "add", "--detach", job.worktreePath, job.pinnedBase || "HEAD"]);
    job.cwd = job.worktreePath;
    if (!cancelled()) job.worktreeBase = (await runGit(job.cwd, ["rev-parse", "HEAD"]))?.trim();
    await report("已创建独立 worktree · " + job.worktreePath);
  } finally {
    // Retain a checkout created during cancellation so the normal cleanup path can remove it.
    job.worktreePreparing = false;
    await onPersist?.(job);
  }
}

function parsePorcelainZ(raw, repoRoot) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2).trim() || "M";
    const relPath = entry.slice(3);
    // In porcelain=v1 -z, renames/copies include a second NUL-terminated original path token
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
    const absPath = path.resolve(repoRoot, relPath);
    files.push({
      status,
      path: relPath,
      fileUri: pathToFileURL(absPath).href,
    });
  }
  return files.slice(0, 80);
}

async function collectGitInfo(cwd, base) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const repoRoot = top.trim();

  // Check whether HEAD exists so diff includes both staged & unstaged changes cleanly
  const hasHead = Boolean(await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]));
  const diffBase = hasHead ? [base || "HEAD"] : [];

  const [statusOut, statOut, diffOut] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain=v1", "-z"]),
    runGit(repoRoot, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", ...diffBase]),
    runGit(repoRoot, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...diffBase]),
  ]);

  if (statusOut === null && statOut === null && diffOut === null) return null;

  const changedFiles = parsePorcelainZ(statusOut || "", repoRoot);
  return {
    diffStat: (statOut || "").trim(),
    diffText: truncateDiffText(diffOut || ""),
    changedFiles,
  };
}

const KILL_GRACE_MS = 250;
const TASKKILL_TIMEOUT_MS = 5000;

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // The whole group has already exited.
    return error.code === "ESRCH" ? false : undefined;
  }
}

function signalChild(child, signal) {
  try {
    child.kill(signal);
  } catch {
    // The child may already have exited.
  }
}

function killProcessTree(child, onDone = () => {}, { detachedGroup = false } = {}) {
  if (!child?.pid) {
    onDone();
    return;
  }
  if (process.platform === "win32") {
    try {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS,
      }, (error) => {
        if (error) signalChild(child);
        onDone();
      });
    } catch {
      signalChild(child);
      onDone();
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    onDone();
    return;
  }

  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) {
    onDone();
    return;
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  const timer = setInterval(() => {
    if (signalProcessGroup(pid, 0) === false && (child.exitCode != null || child.signalCode != null)) {
      finish();
    } else if (Date.now() >= deadline) {
      if (!signalProcessGroup(pid, "SIGKILL") && child.exitCode == null && child.signalCode == null) {
        signalChild(child, "SIGKILL");
      }
      finish();
    }
  }, 25);
  function finish() {
    clearInterval(timer);
    onDone();
  }
  return finish;
}

function killProcessTreeSync(child, { detachedGroup = false } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, stdio: "ignore",
      });
    } catch {
      signalChild(child);
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    return;
  }
  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) return;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    if (signalProcessGroup(pid, 0) === false && sent === true) return;
    Atomics.wait(wait, 0, 0, 25);
  }
  if (!signalProcessGroup(pid, "SIGKILL")) signalChild(child, "SIGKILL");
}

function waitForChildExit(child) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return;
  return new Promise((resolve) => {
    const timer = setTimeout(finish, 1000);
    function finish() {
      clearTimeout(timer);
      child.off("exit", finish);
      resolve();
    }
    child.once("exit", finish);
  });
}

export {
  gitEnvironment, runGit, worktreeGit, prepareWorktree, parsePorcelainZ, collectGitInfo,
  killProcessTree, killProcessTreeSync, waitForChildExit,
};

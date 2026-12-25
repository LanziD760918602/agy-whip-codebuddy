import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { collectGitInfo, prepareWorktree, worktreeGit } from "../src/git-workspace.mjs";
import { createJobStore } from "../src/job-store.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLI = path.join(ROOT, "tests", "fixtures", "fake-codebuddy.mjs");

function gitSync(args, cwd) {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });
  return dir;
}

function initRepo(t, prefix) {
  const repoDir = makeTempDir(t, prefix);
  gitSync(["init", "-b", "main"], repoDir);
  gitSync(["config", "user.email", "test@example.com"], repoDir);
  gitSync(["config", "user.name", "Test User"], repoDir);
  gitSync(["config", "core.autocrlf", "false"], repoDir);
  fs.writeFileSync(path.join(repoDir, "tracked.txt"), "base line\n", "utf8");
  gitSync(["add", "tracked.txt"], repoDir);
  gitSync(["commit", "-m", "initial"], repoDir);
  return repoDir;
}

function textOf(res) {
  return (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

async function withMcpClient(t, dataDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "src", "server.mjs"), "--data-dir", dataDir],
    env: { ...process.env, CODEBUDDY_BINARY_PATH: FAKE_CLI },
    stderr: "pipe",
  });
  const client = new Client({ name: "worktree-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    try { await client.close(); } catch {}
    await new Promise((r) => setTimeout(r, 300));
  });
  return client;
}

test("prepareWorktree switches cwd, collectGitInfo separates tracked diff vs untracked file, dirty remove needs force", async (t) => {
  const repoDir = initRepo(t, "cb-git-repo-");
  const worktreesDir = path.join(makeTempDir(t, "cb-wt-root-"), "worktrees");
  const job = { jobId: "cb_wt_direct", cwd: repoDir, permissionMode: "auto", status: "running", events: [] };
  const events = [];

  await prepareWorktree(job, {
    worktreesDir,
    onEvent: (_j, _type, text) => { events.push(text); },
    onPersist: async () => {},
  });

  assert.ok(job.worktreePath && fs.existsSync(job.worktreePath));
  assert.equal(job.cwd, job.worktreePath);
  assert.ok(job.worktreeBase, "worktreeBase HEAD sha must be recorded");
  assert.equal(fs.realpathSync(job.originRepoRoot), fs.realpathSync(repoDir));
  assert.ok(events.some((text) => text.includes("已创建独立 worktree")));

  fs.writeFileSync(path.join(job.worktreePath, "tracked.txt"), "base line\nchanged line\n", "utf8");
  fs.writeFileSync(path.join(job.worktreePath, "brand-new.txt"), "untracked brand new body\n", "utf8");

  const info = await collectGitInfo(job.cwd, job.worktreeBase);
  assert.ok(info, "collectGitInfo must return git snapshot in worktree");
  assert.ok(info.diffStat.includes("tracked.txt"), info.diffStat);
  assert.ok(info.diffText.includes("changed line"), info.diffText);
  assert.equal(info.diffText.includes("untracked brand new body"), false, "untracked content must not appear in git diff text");
  assert.ok(info.changedFiles.some((f) => f.path === "brand-new.txt" && f.status === "??"));

  // Dirty worktree cannot be removed without --force; force succeeds.
  await assert.rejects(worktreeGit(repoDir, ["worktree", "remove", job.worktreePath]));
  assert.ok(fs.existsSync(job.worktreePath));
  await worktreeGit(repoDir, ["worktree", "remove", "--force", job.worktreePath]);
  assert.equal(fs.existsSync(job.worktreePath), false);

  // Also check raw execFileAsync not needed warning-free (git version sanity).
  const { stdout } = await execFileAsync("git", ["--version"], { windowsHide: true });
  assert.match(stdout, /git version/);
});

test("MCP worktree dispatch exposes untracked files in changed_files and enforces dirty cleanup guard", async (t) => {
  const repoDir = initRepo(t, "cb-git-mcp-");
  const dataDir = makeTempDir(t, "cb-wt-data-");
  const client = await withMcpClient(t, dataDir);
  const sid = "sess-wt-mcp";

  const res = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "WRITE_UNTRACKED please",
      session_id: sid,
      cwd: repoDir,
      permission_mode: "auto",
      worktree: true,
      wait_seconds: 25,
    },
  });
  const text = textOf(res);
  assert.equal(res.isError, undefined, text);
  assert.match(text, /status: completed/);
  assert.match(text, /worktree: .+/);
  assert.match(text, /changed_files \(\d+\):/);
  assert.match(text, /\?\? 新建未跟踪\] brand-new-file\.txt/);
  assert.match(text, /git diff --stat:[\s\S]*tracked\.txt/);

  const wtLine = text.split("\n").find((l) => l.startsWith("worktree: "));
  const wtPath = wtLine.slice("worktree: ".length).trim();
  const jobId = text.split("\n").find((l) => l.startsWith("job_id: ")).slice("job_id: ".length).trim();

  const noForce = await client.callTool({
    name: "codebuddy_worktree_cleanup",
    arguments: { job_id: jobId, session_id: sid, force: false },
  });
  assert.equal(noForce.isError, true, textOf(noForce));
  assert.ok(fs.existsSync(wtPath), "dirty worktree must not be deleted without force");

  const withForce = await client.callTool({
    name: "codebuddy_worktree_cleanup",
    arguments: { job_id: jobId, session_id: sid, force: true },
  });
  assert.equal(withForce.isError, undefined, textOf(withForce));
  assert.equal(fs.existsSync(wtPath), false, "force cleanup must remove worktree");
});

test("non-Git worktree:true fallback write is blocked by runner when another writer is active in cwd", async (t) => {
  const dataDir = makeTempDir(t, "cb-nongit-data-");
  const plainDir = makeTempDir(t, "cb-plain-cwd-");
  assert.equal(fs.existsSync(path.join(plainDir, ".git")), false);

  const store = createJobStore({ dataDir, instanceId: `inst_${process.pid}_seed` });
  const now = new Date().toISOString();
  const busyJobId = "cb_seed_writer_a";
  store.updateJobs((jobs) => {
    jobs.push({
      jobId: busyJobId,
      sessionId: "sess-other",
      agentName: "writer-a",
      enableBoard: false,
      title: "existing direct writer",
      cwd: plainDir,
      status: "running",
      whipCount: 0,
      model: "",
      reasoningEffort: "",
      permissionMode: "auto",
      cbSessionId: cryptoRandom(),
      worktreeRequested: false,
      ownerInstanceId: `inst_${process.pid}_seed`,
      runnerPid: process.pid,
      heartbeatAt: now,
      startedAt: now,
      updatedAt: now,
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

  const client = await withMcpClient(t, dataDir);
  const res = await client.callTool({
    name: "codebuddy_dispatch",
    arguments: {
      prompt: "write without worktree fallback",
      session_id: "sess-non-git-b",
      cwd: plainDir,
      permission_mode: "auto",
      worktree: true,
      enable_board: false,
      wait_seconds: 20,
    },
  });
  const text = textOf(res);
  assert.match(text, /status: failed/, text);
  assert.ok(text.includes("Worktree 已跳过且同一工作目录已有施工任务正在运行"), text);
  assert.ok(text.includes(busyJobId), text);
  assert.match(text, /error: Worktree 已跳过/);

  // Concurrent direct writer still running and untouched.
  assert.equal(store.loadJobs().find((j) => j.jobId === busyJobId)?.status, "running");
});

function cryptoRandom() {
  return "00000000-0000-4000-8000-" + String(Date.now()).slice(-12).padStart(12, "0");
}

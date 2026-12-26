import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findCodebuddyInPath, resolveCodebuddyLaunchSpec } from "./codebuddy-launch.mjs";
import { readCustomModelsMeta, readOfficialCatalogMeta } from "./codebuddy-models.mjs";

const READY_TTL_MS = 60 * 1000;
const NON_READY_TTL_MS = 10 * 1000;

export const DEFAULT_CLI_COMMANDS = Object.freeze({
  installCommand: "npm install -g @tencent-ai/codebuddy-code",
  installFallbackCommand: "npm.cmd install -g @tencent-ai/codebuddy-code",
  loginCommand: "codebuddy",
});

let cachedHealth = null;
let cachedAt = 0;
let inflight = null;

function buildHealth(fields) {
  return { ...DEFAULT_CLI_COMMANDS, ...fields };
}

function safeBinaryHint(spec) {
  const raw = spec?.label ? String(spec.label) : "codebuddy";
  return raw.split(/[\\/]/).pop() || "codebuddy";
}

function hasAuthInfoCredential(authDirs) {
  for (const dir of authDirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    for (const name of files) {
      if (!name.endsWith(".info")) continue;
      try {
        const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
        if (!st?.isFile() || st.size <= 0) continue;
      } catch {
        continue;
      }
      const stem = name.slice(0, -".info".length);
      const loggedOut =
        files.has(`${name}.logout`) || files.has(`${name}.logged-out`) ||
        files.has(`${stem}.logout`) || files.has(`${stem}.logged-out`);
      if (!loggedOut) return true;
    }
  }
  return false;
}

function hasProjectSessionJsonl(configDir) {
  const projectsDir = path.join(configDir, "projects");
  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) return true;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let subs;
    try {
      subs = fs.readdirSync(path.join(projectsDir, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    if (subs.some((s) => s.isFile() && s.name.endsWith(".jsonl"))) return true;
  }
  return false;
}

function computeHealth({ env, platform, configDir, nowMs }) {
  const checkedAt = new Date(nowMs).toISOString();
  const hasOverride = Boolean(typeof env.CODEBUDDY_BINARY_PATH === "string" && env.CODEBUDDY_BINARY_PATH.trim());

  let spec = null;
  try {
    spec = resolveCodebuddyLaunchSpec({ env, platform });
  } catch {
    spec = null;
  }
  let installed = Boolean(spec);
  if (installed && platform !== "win32" && !hasOverride) {
    installed = Boolean(findCodebuddyInPath({ env, platform }));
  }

  if (!installed) {
    return buildHealth({
      status: "not_installed",
      installed: false,
      loggedIn: false,
      checkedAt,
      binaryHint: "codebuddy",
      reason: "未找到 CodeBuddy Code CLI，请先安装后再使用",
    });
  }

  const binaryHint = safeBinaryHint(spec);
  const authDirs = [path.join(configDir, "auth")];
  if (platform === "win32") {
    if (env.LOCALAPPDATA) {
      authDirs.push(path.join(env.LOCALAPPDATA, "codebuddy", "auth"));
      authDirs.push(path.join(env.LOCALAPPDATA, "CodeBuddyExtension", "Data", "Public", "auth"));
    }
    if (env.APPDATA) authDirs.push(path.join(env.APPDATA, "codebuddy", "auth"));
  }

  // Only check presence / whitelisted metadata — never read or expose token/apiKey values.
  const loggedIn =
    Boolean(env.CODEBUDDY_AUTH_TOKEN?.trim() || env.CODEBUDDY_API_KEY?.trim()) ||
    readCustomModelsMeta(configDir).length > 0 ||
    readOfficialCatalogMeta(configDir).length > 0 ||
    hasAuthInfoCredential(authDirs) ||
    hasProjectSessionJsonl(configDir);

  if (loggedIn) {
    return buildHealth({
      status: "ready",
      installed: true,
      loggedIn: true,
      checkedAt,
      binaryHint,
    });
  }

  return buildHealth({
    status: "not_logged_in",
    installed: true,
    loggedIn: false,
    checkedAt,
    binaryHint,
    reason: "已安装 CodeBuddy CLI，但未检测到登录凭证，请在终端运行 codebuddy 完成登录",
  });
}

export async function loadCodebuddyHealth({
  force = false,
  env = process.env,
  platform = process.platform,
  configDir = env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".codebuddy"),
  now = Date.now(),
} = {}) {
  const nowMs = typeof now === "function" ? now() : now;
  if (!force && cachedHealth) {
    const ttl = cachedHealth.status === "ready" ? READY_TTL_MS : NON_READY_TTL_MS;
    if (nowMs - cachedAt < ttl) return cachedHealth;
  }
  if (inflight) return inflight;

  inflight = Promise.resolve()
    .then(() => {
      let result;
      try {
        result = computeHealth({ env, platform, configDir, nowMs });
      } catch {
        result = buildHealth({
          status: "error",
          installed: cachedHealth?.installed || false,
          loggedIn: false,
          checkedAt: new Date(nowMs).toISOString(),
          binaryHint: "codebuddy",
          reason: "CLI 环境检测失败，请稍后重试",
        });
      }
      cachedHealth = result;
      cachedAt = nowMs;
      return result;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function getCachedCodebuddyHealth() {
  return cachedHealth || buildHealth({
    status: "checking",
    installed: false,
    loggedIn: false,
    binaryHint: "codebuddy",
    reason: "正在检测 CodeBuddy CLI 状态",
  });
}

export function resetCodebuddyHealthForTest() {
  cachedHealth = null;
  cachedAt = 0;
  inflight = null;
}

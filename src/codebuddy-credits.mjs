import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export const AUTO_REFRESH_MS = 10 * 60 * 1000;
const ERROR_RETRY_MS = 30 * 1000;
const CACHE_VERSION = 1;
const WINDOW_DAYS = 7;

let cachedSummary = null;
let cachedAt = 0;
let inflight = null;

export function roundCredit(value) {
  return Math.round(100 * value) / 100;
}

export function localDateKey(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function recentDateKeys(days = WINDOW_DAYS, nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setHours(12, 0, 0, 0);
  const keys = [];
  for (let i = 0; i < days; i++) {
    const cur = new Date(d.getTime() - i * 86_400_000);
    keys.push(localDateKey(cur.getTime()));
  }
  return keys;
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function defaultConfigDir() {
  return process.env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".codebuddy");
}

// Mirrors CodeBuddy CLI official collectRequestCreditsFromHistory deduplication.
export function extractCreditEntry(record, lineIndex, fallbackMs) {
  if (!record || typeof record !== "object") return null;
  const pd = record.providerData;
  if (!pd || typeof pd !== "object") return null;
  const isCreditUsage = record.type === "credit-usage";
  const credit = isCreditUsage ? pd.credit : pd.rawUsage?.credit;
  if (typeof credit !== "number" || !Number.isFinite(credit) || credit <= 0) return null;
  const reqId = (typeof pd.conversationRequestId === "string" && pd.conversationRequestId)
    || (typeof pd.requestId === "string" && pd.requestId);
  if (!reqId) return null;
  const subKey = isCreditUsage
    ? `stage:${typeof pd.stageId === "string" && pd.stageId ? pd.stageId : `#${lineIndex}`}`
    : `message:${typeof pd.messageId === "string" && pd.messageId ? pd.messageId : `#${lineIndex}`}`;
  const tsMs = parseTimestampMs(record.timestamp ?? pd.timestamp, fallbackMs);
  return { key: `${reqId}::${subKey}`, credit, tsMs };
}

export async function parseJsonlCredits(filePath, fallbackMs = Date.now()) {
  const entries = new Map();
  let lineIndex = 0;
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const idx = lineIndex++;
      if (!line.includes('"credit"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = extractCreditEntry(obj, idx, fallbackMs);
      if (entry) entries.set(entry.key, entry);
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  let total = 0;
  const byDay = Object.create(null);
  for (const { credit, tsMs } of entries.values()) {
    total += credit;
    const day = localDateKey(tsMs);
    if (day) byDay[day] = roundCredit((byDay[day] || 0) + credit);
  }
  return { total: roundCredit(total), byDay };
}

async function statRecentJsonl(filePath, cutoffMs) {
  try {
    const st = await fs.promises.stat(filePath);
    if (st.mtimeMs >= cutoffMs) return { filePath, mtimeMs: st.mtimeMs, size: st.size };
  } catch {}
  return null;
}

async function listRecentProjectJsonls(projectsDir, cutoffMs) {
  let dirs;
  try {
    dirs = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const batches = await Promise.all(dirs.map(async (entry) => {
    const full = path.join(projectsDir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const item = await statRecentJsonl(full, cutoffMs);
      return item ? [item] : [];
    }
    if (!entry.isDirectory()) return [];
    let subEntries;
    try {
      subEntries = await fs.promises.readdir(full, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = await Promise.all(subEntries.map((sub) => (
      sub.isFile() && sub.name.endsWith(".jsonl") ? statRecentJsonl(path.join(full, sub.name), cutoffMs) : null
    )));
    return items.filter(Boolean);
  }));
  return batches.flat();
}

function readDiskCache(cacheFile) {
  if (!cacheFile) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (parsed?.version === CACHE_VERSION && parsed.files && typeof parsed.files === "object") {
      return parsed.files;
    }
  } catch {}
  return {};
}

function writeDiskCache(cacheFile, filesMap) {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, files: filesMap }), "utf8");
    fs.renameSync(tmp, cacheFile);
  } catch {
    // Non-fatal cache write error.
  }
}

export async function readSessionCredits(cbSessionId, { configDir = defaultConfigDir() } = {}) {
  if (typeof cbSessionId !== "string" || !/^[a-zA-Z0-9_:-]+$/.test(cbSessionId.trim())) return undefined;
  const projectsDir = path.join(configDir, "projects");
  const targetName = `${cbSessionId.trim()}.jsonl`;
  let dirs;
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsDir, entry.name, targetName);
    let st;
    try {
      st = fs.statSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (st?.isFile()) {
      try {
        const { total } = await parseJsonlCredits(candidate, st.mtimeMs);
        return total;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

async function computeCreditsSummary({ dataDir, configDir = defaultConfigDir(), nowMs = Date.now() }) {
  const updatedAt = new Date(nowMs).toISOString();
  const projectsDir = path.join(configDir, "projects");
  try {
    await fs.promises.access(projectsDir);
  } catch {
    return {
      status: "unavailable",
      source: "local-ledger",
      todayCredits: 0,
      weekCredits: 0,
      todayDate: localDateKey(nowMs),
      scannedFiles: 0,
      parsedFiles: 0,
      updatedAt,
      autoRefreshMs: AUTO_REFRESH_MS,
      error: "未找到本机 CodeBuddy 会话账本目录",
    };
  }

  const cacheFile = dataDir ? path.join(dataDir, "credits-cache.json") : null;
  const diskFiles = readDiskCache(cacheFile);
  const cutoffMs = nowMs - (WINDOW_DAYS + 1) * 86_400_000;
  const recentFiles = await listRecentProjectJsonls(projectsDir, cutoffMs);

  const nextCache = Object.create(null);
  let parsedFiles = 0;

  for (const { filePath, mtimeMs, size } of recentFiles) {
    const hit = diskFiles[filePath];
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.byDay && typeof hit.byDay === "object") {
      nextCache[filePath] = hit;
      continue;
    }
    try {
      const { byDay } = await parseJsonlCredits(filePath, mtimeMs);
      nextCache[filePath] = { mtimeMs, size, byDay };
      parsedFiles += 1;
    } catch {
      if (hit) nextCache[filePath] = hit;
    }
  }

  if (parsedFiles > 0 || Object.keys(diskFiles).length !== Object.keys(nextCache).length) {
    writeDiskCache(cacheFile, nextCache);
  }

  const keys = recentDateKeys(WINDOW_DAYS, nowMs);
  const todayDate = keys[0];
  const weekSet = new Set(keys);
  let todaySum = 0;
  let weekSum = 0;
  for (const entry of Object.values(nextCache)) {
    const byDay = entry?.byDay;
    if (!byDay) continue;
    for (const [day, val] of Object.entries(byDay)) {
      if (typeof val !== "number" || !Number.isFinite(val)) continue;
      if (day === todayDate) todaySum += val;
      if (weekSet.has(day)) weekSum += val;
    }
  }

  return {
    status: "available",
    source: "local-ledger",
    todayCredits: roundCredit(todaySum),
    weekCredits: roundCredit(weekSum),
    todayDate,
    scannedFiles: recentFiles.length,
    parsedFiles,
    updatedAt,
    autoRefreshMs: AUTO_REFRESH_MS,
  };
}

export async function loadCodebuddyCredits({ dataDir, force = false, configDir, nowMs = Date.now() } = {}) {
  if (!force && cachedSummary) {
    const ttl = cachedSummary.status === "unavailable" ? ERROR_RETRY_MS : AUTO_REFRESH_MS;
    if (nowMs - cachedAt < ttl) return cachedSummary;
  }
  if (inflight) return inflight;
  inflight = computeCreditsSummary({ dataDir, configDir, nowMs })
    .then((summary) => {
      cachedSummary = summary;
      cachedAt = nowMs;
      return summary;
    })
    .catch((error) => {
      const fallback = {
        status: "unavailable",
        source: "local-ledger",
        todayCredits: cachedSummary?.todayCredits ?? 0,
        weekCredits: cachedSummary?.weekCredits ?? 0,
        todayDate: localDateKey(nowMs),
        scannedFiles: 0,
        parsedFiles: 0,
        updatedAt: new Date(nowMs).toISOString(),
        autoRefreshMs: AUTO_REFRESH_MS,
        error: String(error?.message || error).slice(0, 240),
      };
      cachedSummary = fallback;
      cachedAt = nowMs;
      return fallback;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function getCachedCredits({ nowMs = Date.now() } = {}) {
  if (!cachedSummary) {
    return {
      status: "loading",
      source: "local-ledger",
      todayCredits: 0,
      weekCredits: 0,
      todayDate: localDateKey(nowMs),
      autoRefreshMs: AUTO_REFRESH_MS,
    };
  }
  return cachedSummary;
}

export function isCreditsStale(nowMs = Date.now()) {
  if (!cachedSummary) return true;
  const ttl = cachedSummary.status === "unavailable" ? ERROR_RETRY_MS : AUTO_REFRESH_MS;
  return nowMs - cachedAt >= ttl;
}

export function resetCreditsCacheForTest() {
  cachedSummary = null;
  cachedAt = 0;
  inflight = null;
}

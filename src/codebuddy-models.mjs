import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCodebuddyLaunchSpec } from "./codebuddy-launch.mjs";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 5 * 60 * 1000;
const ERROR_CACHE_TTL_MS = 15 * 1000;

let cachedCatalog = null;
let cachedAt = 0;
let inflight = null;

export function parseHelpModels(output) {
  const match = String(output || "").match(/Currently supported:\s*\(([\s\S]*?)\)/);
  if (!match) return [];
  return [...new Set(match[1].split(",").map((s) => s.trim()).filter(Boolean))];
}

// Whitelist-only extraction: never copy apiKey / token / baseUrl or other fields from models.json.
export function readCustomModelsMeta(configDir = process.env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".codebuddy")) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(configDir, "models.json"), "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    const out = [];
    for (const model of list) {
      if (!model || typeof model.id !== "string" || !model.id.trim()) continue;
      const id = model.id;
      const name = typeof model.name === "string" && model.name.trim() ? model.name : id;
      const ctx = Number(model.maxInputTokens);
      const contextWindow = Number.isFinite(ctx) && ctx > 0 ? Math.floor(ctx) : undefined;
      const effort = model.reasoning?.defaultEffort;
      const defaultEffort = typeof effort === "string" && effort.trim() ? effort : undefined;
      out.push({
        id,
        name,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

const MAX_LOCAL_STORAGE_BYTES = 512 * 1024;

export function formatCreditRate(raw) {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/\s*credits?\s*$/i, "").trim();
  if (!cleaned) return undefined;
  if (/^x?0+(?:\.0+)?$/i.test(cleaned)) return "免费";
  return cleaned.slice(0, 24);
}

// Whitelist-only extraction from ~/.codebuddy/local_storage/entry_*.info official catalog cache.
export function readOfficialCatalogMeta(configDir = process.env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), ".codebuddy")) {
  const storageDir = path.join(configDir, "local_storage");
  let entries;
  try {
    entries = fs.readdirSync(storageDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^entry_[a-f0-9]+\.info$/i.test(entry.name)) continue;
    const full = path.join(storageDir, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.size > 0 && st.size <= MAX_LOCAL_STORAGE_BYTES) {
        candidates.push({ filePath: full, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const { filePath } of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    const list = Array.isArray(root?.data?.models)
      ? root.data.models
      : Array.isArray(root?.data)
        ? root.data
        : Array.isArray(root?.models)
          ? root.models
          : null;
    if (!list || list.length === 0) continue;
    const looksLikeCatalog = list.some(
      (item) => item && typeof item.id === "string" && typeof item.name === "string"
        && (typeof item.credits === "string" || typeof item.maxInputTokens === "number" || typeof item.vendor === "string"),
    );
    if (!looksLikeCatalog) continue;

    const out = [];
    for (const model of list) {
      if (!model || typeof model.id !== "string" || !model.id.trim()) continue;
      const id = model.id.trim();
      const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : id;
      const credits = formatCreditRate(model.credits);
      const ctx = Number(model.maxInputTokens);
      const contextWindow = Number.isFinite(ctx) && ctx > 0 ? Math.floor(ctx) : undefined;
      const effort = model.reasoning?.defaultEffort;
      const defaultEffort = typeof effort === "string" && effort.trim() ? effort.trim() : undefined;
      const desc = typeof model.descriptionZh === "string" && model.descriptionZh.trim()
        ? model.descriptionZh.trim().slice(0, 160)
        : undefined;
      out.push({
        id,
        name,
        ...(credits !== undefined ? { credits } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
        ...(desc !== undefined ? { descriptionZh: desc } : {}),
      });
    }
    if (out.length > 0) return out;
  }
  return [];
}

async function fetchCatalog() {
  const fetchedAt = new Date().toISOString();
  try {
    const spec = resolveCodebuddyLaunchSpec();
    const { stdout, stderr } = await execFileAsync(spec.command, [...spec.prefixArgs, "--help"], {
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    const ids = parseHelpModels(`${stdout || ""}\n${stderr || ""}`);
    if (!ids.length) {
      return { source: "unavailable", fetchedAt, models: [], error: "Could not parse model list from codebuddy --help" };
    }
    const customMetaById = new Map(readCustomModelsMeta().map((m) => [m.id, m]));
    const officialMetaById = new Map(readOfficialCatalogMeta().map((m) => [m.id, m]));
    const models = ids.map((id) => {
      const custom = id.startsWith("custom-local:");
      const rawId = custom ? id.slice("custom-local:".length) : id;
      const meta = custom
        ? (customMetaById.get(id) || customMetaById.get(rawId))
        : (officialMetaById.get(id) || customMetaById.get(id));
      return {
        id,
        name: meta?.name || (custom ? rawId : id),
        custom,
        ...(meta?.credits !== undefined ? { credits: meta.credits } : {}),
        ...(meta?.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
        ...(meta?.defaultEffort !== undefined ? { defaultEffort: meta.defaultEffort } : {}),
        ...(meta?.descriptionZh !== undefined ? { descriptionZh: meta.descriptionZh } : {}),
      };
    });
    return { source: "codebuddy --help", fetchedAt, models };
  } catch (error) {
    return { source: "unavailable", fetchedAt, models: [], error: String(error?.message || error).slice(0, 300) };
  }
}

export async function loadCodebuddyModelCatalog({ force = false, now = Date.now() } = {}) {
  if (!force && cachedCatalog) {
    const ttl = cachedCatalog.source === "unavailable" ? ERROR_CACHE_TTL_MS : CACHE_TTL_MS;
    if (now - cachedAt < ttl) return cachedCatalog;
  }
  if (inflight) return inflight;
  inflight = fetchCatalog()
    .then((result) => {
      cachedCatalog = result;
      cachedAt = Date.now();
      return result;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function getCachedModelCatalog() {
  return cachedCatalog || { source: "loading", models: [] };
}

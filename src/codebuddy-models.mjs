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
    const metaById = new Map(readCustomModelsMeta().map((m) => [m.id, m]));
    const models = ids.map((id) => {
      const custom = id.startsWith("custom-local:");
      const rawId = custom ? id.slice("custom-local:".length) : id;
      const meta = metaById.get(id) || metaById.get(rawId);
      return {
        id,
        name: meta?.name || (custom ? rawId : id),
        custom,
        ...(meta?.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
        ...(meta?.defaultEffort !== undefined ? { defaultEffort: meta.defaultEffort } : {}),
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

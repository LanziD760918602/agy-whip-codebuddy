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

const VALID_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const positiveInt = (v) => {
  if (typeof v !== "number" && !(typeof v === "string" && v.trim())) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

function extractEffortContextMeta(model) {
  const supportedEfforts = Array.isArray(model.reasoning?.supportedEfforts)
    ? [...new Set(model.reasoning.supportedEfforts.map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => VALID_EFFORTS.includes(s)))]
    : [];
  const rawEffort = model.reasoning?.defaultEffort || model.reasoning?.effort;
  const defaultEffort = typeof rawEffort === "string" && VALID_EFFORTS.includes(rawEffort.trim())
    ? rawEffort.trim()
    : undefined;
  const defaultContextLength = positiveInt(model.contextWindow?.defaultLength);
  const supportedContextLengths = Array.isArray(model.contextWindow?.supportedLengths)
    ? [...new Set(model.contextWindow.supportedLengths.map(positiveInt).filter((n) => n !== undefined))].sort((a, b) => a - b)
    : [];
  return {
    ...(supportedEfforts.length ? { supportedEfforts } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(defaultContextLength !== undefined ? { defaultContextLength } : {}),
    ...(supportedContextLengths.length ? { supportedContextLengths } : {}),
  };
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
      out.push({
        id,
        name,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...extractEffortContextMeta(model),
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
      const desc = typeof model.descriptionZh === "string" && model.descriptionZh.trim()
        ? model.descriptionZh.trim().slice(0, 160)
        : undefined;
      out.push({
        id,
        name,
        ...(credits !== undefined ? { credits } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...extractEffortContextMeta(model),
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
        ...(meta?.supportedEfforts !== undefined ? { supportedEfforts: meta.supportedEfforts } : {}),
        ...(meta?.defaultContextLength !== undefined ? { defaultContextLength: meta.defaultContextLength } : {}),
        ...(meta?.supportedContextLengths !== undefined ? { supportedContextLengths: meta.supportedContextLengths } : {}),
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

const stripCustomPrefix = (id) => (id.startsWith("custom-local:") ? id.slice("custom-local:".length) : id);
const isCustomModel = (m) => Boolean(m.custom) || m.id.startsWith("custom-local:");
const normDash = (s) => String(s || "").trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
const normCompact = (s) => String(s || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim();

export function resolveRequestedModel(requested, catalog) {
  const trimmed = typeof requested === "string" ? requested.trim() : "";
  if (!trimmed) return { ok: true, modelId: "", note: "" };
  if (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0) {
    return { ok: true, modelId: trimmed, note: "" };
  }
  const models = catalog.models.filter((m) => m && typeof m.id === "string");

  // 1. Exact case-sensitive id
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return { ok: true, modelId: exact.id, matchedModel: exact, note: "" };

  // 2. Case-insensitive exact id (unique)
  const lower = trimmed.toLowerCase();
  const ciMatches = models.filter((m) => m.id.toLowerCase() === lower);
  if (ciMatches.length === 1) {
    const m = ciMatches[0];
    return { ok: true, modelId: m.id, matchedModel: m, note: `已将模型 "${trimmed}" 解析为 "${m.id}"` };
  }

  // 3. Normalized match against id, custom-stripped id, and display name
  const inputDash = normDash(trimmed);
  const inputCompact = normCompact(trimmed);
  const matches = models.filter((m) => {
    const candidates = [m.id, stripCustomPrefix(m.id), m.name];
    return candidates.some((c) => c && (normDash(c) === inputDash || (inputCompact && normCompact(c) === inputCompact)));
  });
  if (matches.length === 1) {
    const m = matches[0];
    const note = m.id !== trimmed ? `已将模型 "${trimmed}" 解析为 "${m.id}"` : "";
    return { ok: true, modelId: m.id, matchedModel: m, note };
  }
  if (matches.length > 1) {
    const explicitCustom = lower.startsWith("custom-local:");
    const officials = matches.filter((m) => !isCustomModel(m));
    if (!explicitCustom && officials.length === 1) {
      const official = officials[0];
      const customs = matches.filter((m) => isCustomModel(m));
      const customHint = customs.length
        ? `（另有本地自定义模型 "${customs.map((c) => c.id).join("、")}"，如需本地版请传完整 ID）`
        : "";
      return {
        ok: true,
        modelId: official.id,
        matchedModel: official,
        note: `已将模型 "${trimmed}" 解析为官方模型 "${official.id}"${customHint}`,
      };
    }
    const suggestions = matches.slice(0, 5);
    return {
      ok: false,
      error: `模型 "${trimmed}" 匹配到多个模型，存在歧义，请传精确 ID。候选：${suggestions.map((m) => m.id).join(", ")}\n提示：可调用 codebuddy_status(include_context=true, include_models=true) 查看完整模型目录。`,
      suggestions,
    };
  }

  // 4. Not found: substring + token overlap suggestions
  const tokens = lower.split(/[\s_\-:./]+/).filter((t) => t.length >= 2);
  const scored = [];
  models.forEach((m, index) => {
    const fields = [m.id, stripCustomPrefix(m.id), m.name].filter(Boolean).map((s) => String(s).toLowerCase());
    let score = 0;
    for (const f of fields) {
      if (f.includes(lower) || (lower.length >= 2 && inputCompact && normCompact(f).includes(inputCompact))) score += 10;
      for (const t of tokens) {
        if (f.includes(t)) score += 2;
      }
    }
    if (score > 0) scored.push({ m, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const suggestions = scored.slice(0, 5).map((x) => x.m);
  const candidateText = suggestions.map((m) => m.id).join(", ") || "无";
  return {
    ok: false,
    error: `未找到模型 "${trimmed}"。相近候选：${candidateText}\n提示：可调用 codebuddy_status(include_context=true, include_models=true) 查看完整模型目录。`,
    suggestions,
  };
}

export function formatModelCatalogForModel(catalog) {
  if (!catalog || !Array.isArray(catalog.models) || catalog.models.length === 0) {
    return "模型目录暂不可用（未获取到模型列表）。可稍后重试 codebuddy_status(include_context=true, include_models=true)，或不传 model 沿用默认模型。";
  }
  const models = [...catalog.models].sort((a, b) => Number(isCustomModel(a)) - Number(isCustomModel(b)));
  const customCount = models.filter(isCustomModel).length;
  const lines = [
    `模型目录共 ${models.length} 个（官方 ${models.length - customCount}，本地自定义 ${customCount}）：传给 codebuddy_dispatch / codebuddy_whip 的 model 请用第一列精确 ID。`,
  ];
  for (const m of models) {
    const name = oneLine(m.name || m.id);
    if (isCustomModel(m)) {
      const extra = [
        m.contextWindow ? `ctx=${m.contextWindow}` : "",
        m.defaultEffort ? `effort=${m.defaultEffort}` : "",
      ].filter(Boolean).join(", ");
      lines.push(`- ${m.id} | ${name} [本地自定义]${extra ? ` | ${extra}` : ""}`);
    } else {
      const parts = [m.id];
      if (name && name !== m.id) parts.push(name);
      parts.push(m.credits || "-");
      if (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length) {
        parts.push(`effort:${m.supportedEfforts.join("/")}`);
      }
      if (Array.isArray(m.supportedContextLengths) && m.supportedContextLengths.length) {
        parts.push(`ctx:${m.supportedContextLengths.map(formatContextLengthLabel).join("/")}`);
      } else if (m.contextWindow) {
        parts.push(`ctx<=${formatContextLengthLabel(m.contextWindow)}`);
      }
      const desc = oneLine(m.descriptionZh).slice(0, 42);
      if (desc) parts.push(desc);
      lines.push(`- ${parts.join(" | ")}`);
    }
  }
  return lines.join("\n");
}

export function normalizeContextWindowValue(raw) {
  if (typeof raw === "number") return Number.isInteger(raw) && raw > 0 ? String(raw) : null;
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "" || lower === "auto" || lower === "default") return "";
  if (lower === "max") return "max";
  if (!/^\d+(?:\.\d+)?[km]?$/.test(lower)) return null;
  const num = Number(lower.replace(/[km]$/, ""));
  if (!(num > 0)) return null;
  if (!lower.endsWith("k") && !lower.endsWith("m") && !Number.isInteger(num)) return null;
  return lower;
}

export function parseContextWindowTokens(value) {
  const normalized = normalizeContextWindowValue(value);
  if (!normalized || normalized === "max") return null;
  const m = normalized.match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!m) return null;
  const tokens = Math.round(Number(m[1]) * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1));
  return Number.isFinite(tokens) && tokens > 0 ? tokens : null;
}

export function formatContextLengthLabel(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}

export function resolveEffectiveEffort(requestedEffort, modelId, catalog) {
  const req = typeof requestedEffort === "string" ? requestedEffort.trim() : "";
  if (!req) return { effort: "", fallback: false, note: "" };
  const model = Array.isArray(catalog?.models) ? catalog.models.find((m) => m?.id === modelId) : undefined;
  const supported = Array.isArray(model?.supportedEfforts) ? model.supportedEfforts : [];
  if (!model || supported.length === 0 || supported.includes(req)) {
    return { effort: requestedEffort, fallback: false, note: "" };
  }
  return {
    effort: "",
    fallback: true,
    note: `模型 ${modelId} 不支持思考强度 ${req}（支持: ${supported.join("/")}），已自动回退为 CLI 默认`,
  };
}

export function resolveEffectiveContextWindow(requestedContextWindow, modelId, catalog) {
  const normalized = normalizeContextWindowValue(requestedContextWindow);
  if (normalized === "" || normalized === "max") return { contextWindow: normalized, fallback: false, note: "" };
  if (normalized === null) return { contextWindow: "", fallback: false, note: "" };
  const model = Array.isArray(catalog?.models) ? catalog.models.find((m) => m?.id === modelId) : undefined;
  if (!model) return { contextWindow: normalized, fallback: false, note: "" };
  const tokens = parseContextWindowTokens(normalized);
  const lengths = Array.isArray(model.supportedContextLengths) ? model.supportedContextLengths : [];
  if (lengths.length > 0 && !lengths.includes(tokens)) {
    return {
      contextWindow: "",
      fallback: true,
      note: `模型 ${modelId} 不支持上下文长度 ${normalized}（支持档位: ${lengths.map(formatContextLengthLabel).join("/")}），已自动回退为 CLI 默认`,
    };
  }
  if (model.contextWindow && tokens > model.contextWindow) {
    return {
      contextWindow: "",
      fallback: true,
      note: `模型 ${modelId} 上下文长度 ${normalized} 超出上限 ${formatContextLengthLabel(model.contextWindow)}，已自动回退为 CLI 默认`,
    };
  }
  return { contextWindow: normalized, fallback: false, note: "" };
}

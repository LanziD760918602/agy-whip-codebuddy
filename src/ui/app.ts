import * as panel from "./host.ts";
import { App, applyDocumentTheme, applyHostStyleVariables } from "./mcp-app-client.ts";
import { DIFF_TRUNCATION_PREFIX, fileStatusClass, LIVE_DIFF_HEADER, renderDiff } from "./diff.ts";
import { escapeHtml } from "./html.ts";
import { setRichText } from "./markdown.ts";
import { showToast } from "./toast.ts";

declare const __APP_VERSION__: string;

type PermissionMode = "read-only" | "acceptEdits" | "auto" | "bypassPermissions";

interface Settings {
  model: string;
  reasoningEffort: string;
  contextWindow?: string;
  permissionMode: PermissionMode;
  permissionCeiling: PermissionMode;
  maxWaitSeconds: number;
  renderMarkdown: boolean;
  revision?: number;
}

const PERMISSION_MODES: PermissionMode[] = ["read-only", "acceptEdits", "auto", "bypassPermissions"];
const PERMISSION_RANK: Record<PermissionMode, number> = { "read-only": 0, acceptEdits: 1, auto: 2, bypassPermissions: 3 };
const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  "read-only": "只读",
  acceptEdits: "常规编辑",
  auto: "自动审批",
  bypassPermissions: "完全权限",
};
const PERMISSION_MODE_TIPS: Record<PermissionMode, string> = {
  "read-only": "只读审查/讨论（read-only：dontAsk + 隔离黑板）",
  acceptEdits: "常规文件编辑自动放行（acceptEdits）",
  auto: "默认档位，AI 自动审批常规操作（auto）",
  bypassPermissions: "跳过常规权限弹窗，保留 CLI HIGH/CRITICAL 防护（bypassPermissions）",
};
const RECENT_MODELS_KEY = "cb-overseer:recent-models";
const MAX_RECENT_MODELS = 4;
function safePermissionMode(value: unknown): PermissionMode {
  return PERMISSION_MODES.includes(value as PermissionMode) ? (value as PermissionMode) : "auto";
}
function permissionModeLabel(value: unknown): string {
  return PERMISSION_MODE_LABELS[safePermissionMode(value)];
}

interface JobEvent {
  ts: string;
  type: string;
  text: string;
}

interface JobPrompt {
  whipCount: number;
  text: string;
  ts: string;
}

interface ChangedFile {
  status: string;
  path: string;
  fileUri?: string;
}

type JobStatus = "running" | "completed" | "failed" | "aborted";

interface JobResponse extends JobPrompt {
  status?: JobStatus;
  error?: string;
}

interface RenderedTurns {
  turns: JobResponse[];
  markdown: boolean;
}

interface JobWorkspace {
  kind: "direct" | "preparing" | "worktree" | "cleaned" | "unavailable";
  label?: string;
  shortPath?: string;
  copyPath?: string;
}

interface JobSummary {
  jobId: string;
  batchId?:string;
  sessionId?: string;
  agentName: string;
  worktreePath?: string;
  workspace?: JobWorkspace;
  canDelete?: boolean;
  threadId?: string;
  title: string;
  cwd?: string;
  status: JobStatus;
  whipCount: number;
  model: string;
  reasoningEffort: string;
  contextWindow?: string;
  permissionMode: string;
  modelUsed?: string;
  creditsUsed?: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  eventCount: number;
  lastEventText?: string;
}

interface JobDetail extends JobSummary {
  events: JobEvent[];
  prompts?: JobPrompt[];
  responses?: JobResponse[];
  diffStat?: string;
  diffText?: string;
  changedFiles?: ChangedFile[];
  isLiveWorktreeDiff?: boolean;
  durationMs?: number;
  deniedToolCount?: number;
  tokenUsage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

interface CreditsSummary {
  status: "available" | "loading" | "unavailable";
  source: string;
  todayCredits: number;
  weekCredits: number;
  todayDate?: string;
  scannedFiles?: number;
  parsedFiles?: number;
  updatedAt?: string;
  autoRefreshMs?: number;
  error?: string;
}

interface ModelCatalogItem {
  id: string;
  name: string;
  custom: boolean;
  credits?: string;
  contextWindow?: number;
  defaultContextLength?: number;
  supportedContextLengths?: number[];
  defaultEffort?: string;
  supportedEfforts?: string[];
  descriptionZh?: string;
}

interface ModelCatalog {
  source: string;
  fetchedAt?: string;
  models: ModelCatalogItem[];
  error?: string;
}

type BoardMessageType = "note" | "contract" | "question" | "blocker" | "handoff" | "review";

interface BoardData {
  sessionId: string;
  seq: number;
  pins: Array<{ key: string; title: string; content: string; updatedBy: string }>;
  messages: Array<{ id: string; from: string; to: string; type: BoardMessageType; body: string; ts: string }>;
}

interface SessionSummary {
  sessionId: string;
  label: string;
  workspaceLabel?: string;
  jobCount: number;
  runningCount?: number;
  pinCount: number;
  messageCount: number;
  updatedAt?: string;
}

interface UpdateView {
  currentVersion: string;
  latestVersion: string | null;
  status: "unknown" | "up_to_date" | "ahead" | "update_available" | "disabled";
  checkedAtMs: number | null;
  availableUpdate: { version: string; releaseUrl: string } | null;
}

interface CliHealth {
  status: "checking" | "ready" | "not_installed" | "not_logged_in" | "error";
  installed: boolean;
  loggedIn: boolean;
  checkedAt?: string;
  binaryHint?: string;
  installCommand: string;
  installFallbackCommand: string;
  loginCommand: string;
  reason?: string;
}

interface Snapshot {
  batch?: {batch_id:string;phase:string;tasks:Array<{role:string;state:string;job?:string;waiting:string[];reason?:string}>};
  version?: string;
  engine: { state: string; cliStatus?: CliHealth["status"]; runningJobs: number; lastError?: string };
  cliHealth?: CliHealth;
  activeSessionId?: string;
  threadLocked?: boolean;
  suggestedSession?: {sessionId:string;jobId?:string} | null;
  scope?: "session" | "all";
  counts?: { session: number; all: number };
  settings: Settings;
  jobs: JobSummary[];
  sessions: SessionSummary[];
  selectedJob?: JobDetail | null;
  board: BoardData | null;
  boardAgentNames: string[];
  modelCatalog?: ModelCatalog;
  credits?: CreditsSummary;
  update?: UpdateView;
}

const ALLOWED_STATUS_CLASS = new Set<JobStatus>(["running", "completed", "failed", "aborted"]);
const BOARD_TYPES = new Set<BoardMessageType>(["note", "contract", "question", "blocker", "handoff", "review"]);
const UNBOUND_JOBS_NOTICE = "当前面板尚未绑定到具体会话。请在上方选择会话，或从当前对话打开监工。";
const UNBOUND_BOARD_NOTICE = "可在上方下拉框选择会话，查看或留言到该会话的独立黑板。也可在对话中让代理派发任务或刷新监工来绑定。";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
const app = new App({ name: "codebuddy-overseer-monitor", version: APP_VERSION }, {});

let currentHostTheme: "light" | "dark" | null = null;
const appliedHostStyleKeys = new Set<string>();

function clearHostStyleVariables() {
  for (const key of appliedHostStyleKeys) {
    document.documentElement.style.removeProperty(key);
  }
  appliedHostStyleKeys.clear();
}

function applyHostTheme(ctx?: {
  theme?: "light" | "dark";
  styles?: { variables?: Record<string, string | undefined> };
} | null) {
  const nextTheme = ctx?.theme === "light" || ctx?.theme === "dark" ? ctx.theme : null;
  if (nextTheme) {
    if (nextTheme !== currentHostTheme) {
      clearHostStyleVariables();
    }
    currentHostTheme = nextTheme;
    applyDocumentTheme(nextTheme);
  }
  const vars = ctx?.styles?.variables;
  if (vars && typeof vars === "object") {
    applyHostStyleVariables(vars);
    for (const [key, value] of Object.entries(vars)) {
      if (value !== undefined) appliedHostStyleKeys.add(key);
    }
  }
}

let currentSnapshot: Snapshot | null = null;
let boundSessionId: string | null = null;
let requestedSessionId: string | null = null;
let sessionDirectory: SessionSummary[] = [];
let renderedSessionOptions = "";
let viewScope: "session" | "all" = "session";
let selectedJobId: string | null = null;
let renderedJobId: string | null = null;
let renderedJobWhipCount: number | null = null;
let renderedWorkspace: JobWorkspace | undefined;
type DetailTab = "events" | "response" | "diff" | "prompts";
let activeTab: DetailTab = "events";
let renderedPrompts: RenderedTurns | null = null;
let renderedResponses: RenderedTurns | null = null;
let renderedDiff: { prefix: string; text?: string; stat?: string; hasFiles: boolean } | null = null;
let renderedBoardSignature: string | null = null;
let promptScrollTop = 0;
let responseScrollTop = 0;
let diffScrollTop = 0;
let diffScrollLeft = 0;
let settingsCollapsed = false;
let settingsRevision = 0;
let savedRevision = 0;
let confirmedMarkdownRevision = -1;
let confirmedMarkdown = true;
let markdownMutationInFlight: boolean | null = null;
let viewSeq = 0;
let fetchingSeq = 0;
let scopePending = true;
let pendingMutations = 0;
let pendingDetailRefresh = false;
let clearingHistory = false;
let pollTimer: number | null = null;
let canSendMessage = false;
let initialized = false;
let activeView: "jobs" | "board" = "jobs";
let boardMutation: symbol | null = null;
const whipDraftByJob = new Map<string, string>();
const buttonMarkup = new WeakMap<HTMLElement, string>();

const el = {
  engineDot: document.getElementById("engine-dot")!,
  engineText: document.getElementById("engine-text")!,
  engineError: document.getElementById("engine-error")!,
  btnRefresh: document.getElementById("btn-refresh") as HTMLButtonElement,
  creditsStrip: document.getElementById("credits-strip") as HTMLButtonElement,
  creditsMain: document.getElementById("credits-main")!,
  creditsToday: document.getElementById("credits-today")!,
  creditsWeek: document.getElementById("credits-week")!,
  creditsMessage: document.getElementById("credits-message")!,
  cliOnboardingCard: document.getElementById("cli-onboarding-card")!,
  cliOnbInstall: document.getElementById("cli-onb-install")!,
  cliOnbLogin: document.getElementById("cli-onb-login")!,
  cliOnbError: document.getElementById("cli-onb-error")!,
  cliOnbReason: document.getElementById("cli-onb-reason")!,
  cliOnbToast: document.getElementById("cli-onb-toast")!,
  versionText: document.getElementById("version-text")!,
  btnUpdateOpen: document.getElementById("btn-update-open") as HTMLButtonElement,
  btnUpdateDismiss: document.getElementById("btn-update-dismiss") as HTMLButtonElement,
  updateLink: document.getElementById("update-link") as HTMLInputElement,
  viewJobs: document.getElementById("view-jobs") as HTMLButtonElement,
  viewBoard: document.getElementById("view-board") as HTMLButtonElement,
  sessionSelect: document.getElementById("session-select") as HTMLSelectElement,
  jobsView: document.getElementById("jobs-view")!,
  boardView: document.getElementById("board-view")!,
  boardUnbound: document.getElementById("board-unbound")!,
  boardBound: document.getElementById("board-bound")!,
  boardPins: document.getElementById("board-pins")!,
  boardPinsHeading: document.getElementById("board-pins-heading")!,
  boardMessages: document.getElementById("board-messages")!,
  boardComposer: document.getElementById("board-composer") as HTMLFormElement,
  boardBody: document.getElementById("board-body") as HTMLTextAreaElement,
  boardTarget: document.getElementById("board-target") as HTMLSelectElement,
  boardType: document.getElementById("board-type") as HTMLSelectElement,
  boardClear: document.getElementById("btn-board-clear") as HTMLButtonElement,
  boardConfirmRow: document.getElementById("board-confirm")!,
  boardCancel: document.getElementById("btn-board-cancel") as HTMLButtonElement,
  boardConfirm: document.getElementById("btn-board-confirm") as HTMLButtonElement,
  boardToast: document.getElementById("board-toast")!,
  markdownStatus: document.getElementById("markdown-status")!,
  settingsToggle: document.getElementById("settings-toggle") as HTMLButtonElement,
  settingsSummary: document.getElementById("settings-summary")!,
  settingsBody: document.getElementById("settings-body")!,
  inputModel: document.getElementById("input-model") as HTMLInputElement,
  modelPicker: document.getElementById("model-picker")!,
  btnRefreshModels: document.getElementById("btn-refresh-models") as HTMLButtonElement,
  modelTrigger: document.getElementById("model-trigger") as HTMLButtonElement,
  modelTriggerText: document.getElementById("model-trigger-text")!,
  modelDropdown: document.getElementById("model-dropdown")!,
  modelSearch: document.getElementById("model-search") as HTMLInputElement,
  modelList: document.getElementById("model-list")!,
  modelRecentPane: document.getElementById("model-recent-pane")!,
  modelRecentList: document.getElementById("model-recent-list")!,
  effortSeg: document.getElementById("effort-seg")!,
  contextWindowSeg: document.getElementById("context-window-seg")!,
  permissionModeSeg: document.getElementById("permission-mode-seg")!,
  permissionCeilingSeg: document.getElementById("permission-ceiling-seg")!,
  saveToast: document.getElementById("save-toast")!,
  scopePills: document.getElementById("scope-pills")!,
  btnClearHistory: document.getElementById("btn-clear-history") as HTMLButtonElement,
  jobsList: document.getElementById("jobs-list")!,
  detailCard: document.getElementById("detail-card")!,
  detailTitle: document.getElementById("detail-title")!,
  detailStatusBadge: document.getElementById("detail-status-badge")!,
  detailPermBadge: document.getElementById("detail-perm-badge")!,
  detailDeniedBadge: document.getElementById("detail-denied-badge")!,
  detailMeta: document.getElementById("detail-meta")!,
  detailUsage: document.getElementById("detail-usage")!,
  detailWorkspace: document.getElementById("detail-workspace") as HTMLButtonElement,
  workspaceMode: document.getElementById("workspace-mode")!,
  workspacePath: document.getElementById("workspace-path")!,
  detailThread: document.getElementById("detail-thread")!,
  btnRefreshDiff: document.getElementById("btn-refresh-diff") as HTMLButtonElement,
  detailMarkdown: document.getElementById("detail-markdown")!,
  tabEvents: document.getElementById("tab-events")!,
  tabResponse: document.getElementById("tab-response")!,
  tabPrompts: document.getElementById("tab-prompts")!,
  tabDiff: document.getElementById("tab-diff")!,
  diffFiles: document.getElementById("diff-files")!,
  diffNotice: document.getElementById("diff-notice")!,
  diffContent: document.getElementById("diff-content")!,
  btnAbortJob: document.getElementById("btn-abort-job") as HTMLButtonElement,
  btnDeleteJob: document.getElementById("btn-delete-job") as HTMLButtonElement,
  detailWtHint: document.getElementById("detail-wt-hint")!,
  whipBox: document.getElementById("whip-box")!,
  whipNote: document.getElementById("whip-note") as HTMLTextAreaElement,
  whipToast: document.getElementById("whip-toast")!,
  btnSendWhip: document.getElementById("btn-send-whip") as HTMLButtonElement,
};

let draftSettings: Settings = {
  model: "",
  reasoningEffort: "",
  contextWindow: "",
  permissionMode: "auto",
  permissionCeiling: "auto",
  maxWaitSeconds: 25,
  renderMarkdown: true,
};
const markdownButtons = document.querySelectorAll<HTMLButtonElement>("button[data-markdown]");

function isSettingsDirty(): boolean {
  return settingsRevision !== savedRevision;
}

function fmtDuration(startIso: string, endIso?: string): string {
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "";
  const sec = Math.max(0, Math.round((e - s) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
}

const CREDITS_NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
function fmtCredits(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return CREDITS_NUMBER_FORMAT.format(value);
}

function fmtTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(value));
}

function formatDetailUsage(detail: JobDetail): string {
  const parts: string[] = [];
  if (typeof detail.creditsUsed === "number" && Number.isFinite(detail.creditsUsed) && detail.creditsUsed > 0) {
    parts.push(`${fmtCredits(detail.creditsUsed)} 积分`);
  }
  const u = detail.tokenUsage;
  if (u) {
    const inp = Number(u.input_tokens) || 0;
    const out = Number(u.output_tokens) || 0;
    const cacheRead = Number(u.cache_read_input_tokens) || 0;
    if (inp > 0 || out > 0) {
      const denom = inp + cacheRead;
      const hitPct = cacheRead > 0 && denom > 0 ? Math.round((cacheRead / denom) * 100) : 0;
      parts.push(`${fmtTokens(inp)} in / ${fmtTokens(out)} out${hitPct > 0 ? ` · 缓存 ${hitPct}%` : ""}`);
    }
  }
  return parts.join(" · ");
}

function readRecentModels(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_MODELS_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).slice(0, MAX_RECENT_MODELS);
  } catch {
    return [];
  }
}

function recordRecentModel(modelId: string) {
  const clean = modelId.trim();
  if (!clean) return;
  try {
    const next = [clean, ...readRecentModels().filter((id) => id !== clean)].slice(0, MAX_RECENT_MODELS);
    window.localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage environments.
  }
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
}

function safeStatus(status: string): JobStatus {
  return ALLOWED_STATUS_CLASS.has(status as JobStatus) ? (status as JobStatus) : "failed";
}

function statusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "施工中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "aborted":
      return "已中止";
  }
}

function setButtonList(node: HTMLElement, html: string, key: string): boolean {
  if (buttonMarkup.get(node) === html) return false;
  const focused = document.activeElement;
  const focusKey = focused && node.contains(focused) ? focused.getAttribute(key) : null;
  node.innerHTML = html;
  buttonMarkup.set(node, html);
  if (focusKey !== null) {
    Array.from(node.querySelectorAll<HTMLButtonElement>(`button[${key}]`))
      .find((button) => button.getAttribute(key) === focusKey)?.focus({ preventScroll: true });
  }
  return true;
}

function shortModelName(id: string): string {
  return id.replace(/^custom-local:/, "");
}

function catalogModelById(id: string): ModelCatalogItem | undefined {
  if (!id) return undefined;
  return currentSnapshot?.modelCatalog?.models?.find((m) => m.id === id);
}

function displayModelName(id: string): string {
  if (!id) return "";
  const found = catalogModelById(id);
  return found?.name || shortModelName(id);
}

function modelOptionTitle(m: ModelCatalogItem): string {
  const head = [
    m.id,
    m.credits,
    m.contextWindow && m.contextWindow > 0 ? `${Math.round(m.contextWindow / 1000)}k` : "",
  ].filter(Boolean).join(" · ");
  return m.descriptionZh ? `${head}\n${m.descriptionZh}` : head;
}

const GENERIC_CONTEXT_PRESETS: Array<{ label: string; value: string; tokens: number | null }> = [
  { label: "200k", value: "200k", tokens: 200_000 },
  { label: "400k", value: "400k", tokens: 400_000 },
  { label: "600k", value: "600k", tokens: 600_000 },
  { label: "1M", value: "1m", tokens: 1_000_000 },
  { label: "最大", value: "max", tokens: null },
];

function parseContextTokens(value: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([km])?$/i.exec(value.trim());
  if (!m) return null;
  const unit = m[2]?.toLowerCase();
  const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
  const tokens = Math.round(Number(m[1]) * mult);
  return tokens > 0 ? tokens : null;
}

function contextLengthValue(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
}

function contextLengthLabel(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return contextLengthValue(tokens);
}

function officialContextLengths(model?: ModelCatalogItem): number[] {
  if (!Array.isArray(model?.supportedContextLengths)) return [];
  return model.supportedContextLengths.filter((n) => Number.isFinite(n) && n > 0);
}

function isContextWindowSupported(model: ModelCatalogItem | undefined, value: string): boolean {
  const v = (value || "").trim();
  if (!v || !model) return true;
  const official = officialContextLengths(model);
  if (official.length >= 2) {
    const tokens = parseContextTokens(v);
    return tokens !== null && official.includes(tokens);
  }
  if (v.toLowerCase() === "max") return true;
  const tokens = parseContextTokens(v);
  return !(tokens !== null && typeof model.contextWindow === "number" && model.contextWindow > 0 && tokens > model.contextWindow);
}

function contextWindowDisplay(value: string): string {
  const v = value.trim();
  return v.toLowerCase() === "max" ? "最大上下文" : v;
}

function renderContextWindowSeg(model?: ModelCatalogItem) {
  const current = (draftSettings.contextWindow || "").trim();
  const currentLower = current.toLowerCase();
  const maxTokens = typeof model?.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 0;
  const defaultTitle = `跟随 CodeBuddy CLI 默认上下文长度${model?.defaultContextLength ? `（当前模型默认：${contextLengthLabel(model.defaultContextLength)}）` : ""}`;
  type Item = { label: string; value: string; disabled: boolean; title: string };
  const items: Item[] = [{ label: "默认", value: "", disabled: false, title: defaultTitle }];

  const official = officialContextLengths(model);
  if (official.length >= 2) {
    for (const n of official) {
      const label = contextLengthLabel(n);
      items.push({ label, value: contextLengthValue(n), disabled: false, title: `上下文长度：${label}` });
    }
  } else {
    for (const preset of GENERIC_CONTEXT_PRESETS) {
      const overLimit = preset.tokens !== null && maxTokens > 0 && preset.tokens > maxTokens;
      items.push({
        label: preset.label,
        value: preset.value,
        disabled: overLimit,
        title: overLimit ? `超出当前模型上下文上限（${contextLengthLabel(maxTokens)}）` : `${preset.label} 上下文长度`,
      });
    }
  }

  if (current && !items.some((item) => item.value.toLowerCase() === currentLower)) {
    items.push({ label: contextWindowDisplay(current), value: current, disabled: false, title: `自定义上下文长度：${current}` });
  }

  const html = items.map((item) => {
    const active = item.value.toLowerCase() === currentLower;
    return `<button type="button" data-context-window="${escapeHtml(item.value)}" class="${active ? "active" : ""}" aria-pressed="${active}"${item.disabled ? " disabled" : ""} title="${escapeHtml(item.title)}">${escapeHtml(item.label)}</button>`;
  }).join("");
  setButtonList(el.contextWindowSeg, html, "data-context-window");
}

function syncSettingsUi() {
  el.inputModel.value = draftSettings.model;
  const activeCatalogModel = catalogModelById(draftSettings.model);
  const triggerText = draftSettings.model ? displayModelName(draftSettings.model) : "跟随 CLI 默认";
  el.modelTriggerText.textContent = triggerText;
  el.modelTrigger.title = activeCatalogModel
    ? modelOptionTitle(activeCatalogModel)
    : (draftSettings.model || "跟随 CodeBuddy CLI 默认模型");

  const supportedEfforts = activeCatalogModel?.supportedEfforts;
  const hasSupportedEfforts = Array.isArray(supportedEfforts) && supportedEfforts.length > 0;
  const effortsTitle = supportedEfforts?.join("/") || "";
  const defaultEffortTitle = `跟随 CodeBuddy CLI 默认思考强度${hasSupportedEfforts && activeCatalogModel?.defaultEffort ? "（当前模型默认：" + activeCatalogModel.defaultEffort + "）" : ""}`;
  el.effortSeg.querySelectorAll<HTMLButtonElement>("button[data-effort]").forEach((btn) => {
    const effort = btn.dataset.effort ?? "";
    const active = effort === draftSettings.reasoningEffort;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    if (!hasSupportedEfforts) {
      btn.disabled = false;
      btn.title = effort ? `使用 ${effort} 思考强度（--effort ${effort}）` : "跟随 CodeBuddy CLI 默认思考强度";
    } else if (!effort) {
      btn.disabled = false;
      btn.title = defaultEffortTitle;
    } else if (supportedEfforts!.includes(effort)) {
      btn.disabled = false;
      btn.title = `使用 ${effort} 思考强度（当前模型支持：${effortsTitle}）`;
    } else {
      btn.disabled = true;
      btn.title = `当前模型不支持 ${effort}（支持：${effortsTitle}），选「默认」将走 CLI 默认配置`;
    }
  });
  renderContextWindowSeg(activeCatalogModel);

  const ceilingRank = PERMISSION_RANK[draftSettings.permissionCeiling];
  el.permissionModeSeg.querySelectorAll<HTMLButtonElement>("button[data-permission-mode]").forEach((btn) => {
    const mode = safePermissionMode(btn.dataset.permissionMode);
    const active = mode === draftSettings.permissionMode;
    const locked = PERMISSION_RANK[mode] > ceilingRank;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    btn.disabled = locked;
    btn.title = locked
      ? `超出当前最高权限上限（${permissionModeLabel(draftSettings.permissionCeiling)}），请先调高上限`
      : PERMISSION_MODE_TIPS[mode];
  });

  el.permissionCeilingSeg.querySelectorAll<HTMLButtonElement>("button[data-permission-ceiling]").forEach((btn) => {
    const mode = safePermissionMode(btn.dataset.permissionCeiling);
    const active = mode === draftSettings.permissionCeiling;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  const contextWindow = (draftSettings.contextWindow || "").trim();
  const summaryText = [
    draftSettings.model ? displayModelName(draftSettings.model) : "默认模型",
    draftSettings.reasoningEffort || "默认强度",
    ...(contextWindow ? [contextWindowDisplay(contextWindow)] : []),
    permissionModeLabel(draftSettings.permissionMode),
  ].join(" · ");
  el.settingsSummary.textContent = summaryText;
  el.settingsSummary.title = summaryText;
  renderModelList();
}

function modelMetaHtml(model: ModelCatalogItem): string {
  const parts: string[] = [];
  if (model.credits) {
    parts.push(model.credits);
  } else {
    if (model.contextWindow && model.contextWindow > 0) parts.push(`${Math.round(model.contextWindow / 1000)}k`);
    if (model.defaultEffort) parts.push(model.defaultEffort);
  }
  return parts.map((part) => `<span>${escapeHtml(part)}</span>`).join("");
}

function renderModelList() {
  if (el.modelDropdown.hidden) return;
  const catalog = currentSnapshot?.modelCatalog;
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const selected = draftSettings.model;
  const query = el.modelSearch.value;
  const needle = query.trim().toLowerCase();

  const matches = (m: ModelCatalogItem) =>
    !needle || m.id.toLowerCase().includes(needle) || shortModelName(m.id).toLowerCase().includes(needle) || String(m.name || "").toLowerCase().includes(needle);

  const byId = new Map(models.map((m) => [m.id, m]));
  const recentIds = !needle ? readRecentModels() : [];
  const recentItems = recentIds
    .map((id) => {
      const found = byId.get(id);
      if (found) return { ...found, label: found.name || shortModelName(found.id) };
      return { id, name: shortModelName(id), custom: id.startsWith("custom-local:"), label: shortModelName(id) };
    });

  // Keep official and local lists complete and immutable in order (allow overlap with recent pane).
  const official = models.filter((m) => !m.custom && matches(m)).map((m) => ({ ...m, label: m.name || m.id }));
  const local = models.filter((m) => m.custom && matches(m)).map((m) => ({ ...m, label: m.name || shortModelName(m.id) }));
  if (selected && !models.some((m) => m.id === selected)) {
    const savedItem: ModelCatalogItem & { label: string } = {
      id: selected, name: `${shortModelName(selected)}（不在列表）`, custom: selected.startsWith("custom-local:"), label: `${shortModelName(selected)}（不在列表）`,
    };
    if (matches(savedItem)) (savedItem.custom ? local : official).unshift(savedItem);
  }

  const q = query.trim();
  const lowerQ = q.toLowerCase();
  const exact = Boolean(q) && models.some((m) =>
    m.id.toLowerCase() === lowerQ || shortModelName(m.id).toLowerCase() === lowerQ || String(m.name || "").toLowerCase() === lowerQ);

  const renderGroup = (title: string, items: Array<ModelCatalogItem & { label: string }>) => {
    if (!items.length) return "";
    const rows = items.map((m) => `
      <button type="button" class="model-option" role="option" data-model-id="${escapeHtml(m.id)}" data-selected="${m.id === selected}" aria-selected="${m.id === selected}" title="${escapeHtml(modelOptionTitle(m))}">
        <span class="model-option-name">${escapeHtml(m.label)}</span>
        <span class="model-meta">${modelMetaHtml(m)}</span>
      </button>`).join("");
    return `<div class="model-group-label">${escapeHtml(title)}</div>${rows}`;
  };

  const defaultRow = !needle
    ? `<button type="button" class="model-option" role="option" data-model-id="" data-selected="${selected === ""}" aria-selected="${selected === ""}">
        <span class="model-option-name">跟随 CLI 默认</span>
      </button>`
    : "";
  const customRow = q && !exact
    ? `<button type="button" class="model-option model-custom-pick" data-custom-model="${escapeHtml(q)}">使用自定义模型：<code>${escapeHtml(q)}</code></button>`
    : "";
  const body = defaultRow + renderGroup("官方模型", official) + renderGroup("本地自定义模型", local) + customRow;
  const html = body || `<div class="diff-empty">${catalog?.source === "unavailable" ? "模型列表读取失败，可点击「刷新模型」重试或直接输入自定义模型 ID。" : "模型列表尚未就绪，可点击「刷新模型」或输入自定义模型 ID。"}</div>`;
  setButtonList(el.modelList, html, "data-model-id");

  const showRecent = !needle && recentItems.length > 0;
  el.modelRecentPane.hidden = !showRecent;
  if (showRecent) {
    const recentHtml = recentItems.map((m) => `
      <button type="button" class="model-option" data-model-id="${escapeHtml(m.id)}" data-selected="${m.id === selected}" aria-pressed="${m.id === selected}" title="${escapeHtml(modelOptionTitle(m))}">
        <span class="model-option-name">${escapeHtml(m.label)}</span>
      </button>`).join("");
    setButtonList(el.modelRecentList, recentHtml, "data-model-id");
  }
}

function closeModelDropdown(restoreFocus = false) {
  if (el.modelDropdown.hidden) return;
  el.modelDropdown.hidden = true;
  el.modelTrigger.setAttribute("aria-expanded", "false");
  el.modelSearch.value = "";
  el.modelList.scrollTop = 0;
  el.modelRecentPane.scrollTop = 0;
  if (restoreFocus) el.modelTrigger.focus({ preventScroll: true });
}

async function saveDraftSettings(successMsg = "已保存，下一单生效", changeCeiling = false) {
  const savingRevision = ++settingsRevision;
  const payload = {
    ...scopeArgs(),
    model: draftSettings.model.trim(),
    reasoning_effort: draftSettings.reasoningEffort,
    context_window: (draftSettings.contextWindow || "").trim(),
    permission_mode: draftSettings.permissionMode,
    ...(changeCeiling ? { permission_ceiling: draftSettings.permissionCeiling, expected_revision: currentSnapshot?.settings.revision } : {}),
    ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
  };
  syncSettingsUi();
  showToast(el.saveToast, "保存中…", false, 0);
  try {
    const res = await mutateSnapshot("app_update_settings", payload, (result) => {
      if (!result.isError && settingsRevision === savingRevision) savedRevision = savingRevision;
    });
    if (!res || settingsRevision !== savingRevision) {
      if (!res && settingsRevision === savingRevision) {
        if (currentSnapshot?.settings) draftSettings = { ...currentSnapshot.settings };
        savedRevision = savingRevision;
        syncSettingsUi();
        showToast(el.saveToast, "");
      }
      return;
    }
    if (res.isError) {
      if (currentSnapshot?.settings) draftSettings = { ...currentSnapshot.settings };
      savedRevision = settingsRevision;
      syncSettingsUi();
      showToast(el.saveToast, res.content?.[0]?.text || "保存失败", true);
      return;
    }
    showToast(el.saveToast, successMsg);
  } catch (e) {
    if (settingsRevision !== savingRevision) return;
    if (currentSnapshot?.settings) draftSettings = { ...currentSnapshot.settings };
    savedRevision = settingsRevision;
    syncSettingsUi();
    showToast(el.saveToast, `保存失败: ${String(e)}`, true);
  }
}

function pickModel(value: string) {
  const next = value.trim().slice(0, 120);
  closeModelDropdown(false);
  el.modelTrigger.focus({ preventScroll: true });
  if (next === draftSettings.model) return;
  draftSettings.model = next;
  const nextModel = catalogModelById(next);
  const supportedEfforts = nextModel?.supportedEfforts;
  const fallbackFields: string[] = [];
  if (supportedEfforts?.length && draftSettings.reasoningEffort && !supportedEfforts.includes(draftSettings.reasoningEffort)) {
    draftSettings.reasoningEffort = "";
    fallbackFields.push("思考强度");
  }
  if (!isContextWindowSupported(nextModel, draftSettings.contextWindow || "")) {
    draftSettings.contextWindow = "";
    fallbackFields.push("上下文长度");
  }
  if (next) recordRecentModel(next);
  void saveDraftSettings(fallbackFields.length ? `已保存（该模型不支持原${fallbackFields.join("/")}，已切回默认）` : "已保存，下一单生效");
}

function markdownEnabled(): boolean {
  return markdownMutationInFlight ?? confirmedMarkdown;
}

function applyMarkdownSettings(settings: Settings) {
  const revision = settings.revision ?? 0;
  if (revision >= confirmedMarkdownRevision) {
    confirmedMarkdownRevision = revision;
    confirmedMarkdown = settings.renderMarkdown !== false;
  }
}

function syncMarkdownUi() {
  const markdown = markdownEnabled();
  for (const button of markdownButtons) {
    const active = (button.dataset.markdown === "true") === markdown;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.setAttribute("aria-disabled", String(markdownMutationInFlight !== null));
  }
}

function refreshMarkdownDisplay() {
  syncMarkdownUi();
  renderBoard(currentSnapshot);
  if (renderedPrompts) renderTurnList("prompts", renderedPrompts.turns);
  if (renderedResponses) renderTurnList("response", renderedResponses.turns);
}

function updateScopeUi(counts?: { session: number; all: number }) {
  el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
    const sc = btn.dataset.scope as "session" | "all";
    const active = sc === viewScope;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    if (sc === "session") {
      btn.textContent = !boundSessionId ? "当前会话 (未绑定)" : counts ? `当前会话 (${counts.session})` : "当前会话";
    } else {
      btn.textContent = counts ? `全部历史 (${counts.all})` : "全部历史";
    }
  });
}

function fmtRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86_400)} 天前`;
}

function extractHostContextSessionId(ctx?: Record<string, unknown> | null): string | null {
  if (!ctx || typeof ctx !== "object") return null;
  const candidate = panel.session(ctx);
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function renderUnboundMarkup(notice: string): string {
  if (!sessionDirectory.length) {
    return `<div class="empty">${escapeHtml(notice)}</div>`;
  }
  const cards = sessionDirectory.slice(0, 6).map((s) => {
    const running = (s.runningCount ?? 0) > 0;
    const rightMeta = running
      ? `<span class="badge running">施工中 · ${s.runningCount}</span>`
      : `<span class="quick-session-time">${escapeHtml(fmtRelativeTime(s.updatedAt))}</span>`;
    const wsBadge = s.workspaceLabel ? `<span class="badge meta">${escapeHtml(s.workspaceLabel)}</span>` : "";
    return `
      <button type="button" class="quick-session-item" data-pick-session="${escapeHtml(s.sessionId)}">
        <div class="quick-session-top">
          <span class="quick-session-label">${escapeHtml(s.label)}</span>
          ${rightMeta}
        </div>
        <div class="quick-session-meta">
          ${wsBadge}
          <span>${s.jobCount} 任务 · ${s.pinCount + s.messageCount} 黑板</span>
        </div>
      </button>`;
  }).join("");
  return `
    <div class="unbound-panel">
      <div class="unbound-notice">${escapeHtml(notice)}</div>
      <div class="quick-sessions">
        <div class="quick-sessions-title">最近会话（点击一键绑定）</div>
        ${cards}
      </div>
    </div>`;
}

function renderSessionPicker() {
  const options = sessionDirectory.map(({ sessionId, label, workspaceLabel, jobCount, runningCount, pinCount, messageCount }) => ({
    id: sessionId,
    text: `${runningCount ? "[施工中] " : ""}${label}${workspaceLabel ? ` · ${workspaceLabel}` : ""} · ${jobCount}任务 / ${pinCount + messageCount}黑板`,
  }));
  if (!boundSessionId) {
    options.unshift({ id: "", text: "选择会话（未绑定）..." });
  } else if (!options.some(({ id }) => id === boundSessionId)) {
    options.unshift({ id: boundSessionId, text: boundSessionId.slice(0, 12) });
  }
  const signature = JSON.stringify(options);
  if (renderedSessionOptions !== signature) {
    el.sessionSelect.replaceChildren(...options.map(({ id, text }) => {
      const option = new Option(text, id);
      option.disabled = id === "";
      return option;
    }));
    renderedSessionOptions = signature;
  }
  el.sessionSelect.value = boundSessionId ?? "";
}

function scopeArgs(): Record<string, string> {
  return {
    scope: viewScope,
    ...(boundSessionId ? { session_id: boundSessionId } : {}),
  };
}

function jobActionArgs(jobId: string): Record<string, string> {
  const unscopedHistoryJob = viewScope === "all" && !currentSnapshot?.selectedJob?.sessionId;
  return unscopedHistoryJob ? { scope: "all", job_id: jobId } : { ...scopeArgs(), job_id: jobId };
}

function updateClearHistoryButton() {
  el.btnClearHistory.title = "仅清除当前会话已结束且无工作树的任务";
  el.btnClearHistory.disabled = !boundSessionId || clearingHistory || scopePending ||
    !currentSnapshot?.jobs.some((j) =>
      j.canDelete ?? (j.status !== "running" && !j.worktreePath && j.workspace?.kind !== "worktree")
    );
}

function switchView(view: "jobs" | "board") {
  const switchedView = view !== activeView;
  if (switchedView && activeView === "jobs" && renderedJobId) {
    if (activeTab === "response") responseScrollTop = el.tabResponse.scrollTop;
    if (activeTab === "prompts") promptScrollTop = el.tabPrompts.scrollTop;
    if (activeTab === "diff") {
      diffScrollTop = el.diffContent.scrollTop;
      diffScrollLeft = el.diffContent.scrollLeft;
    }
  }
  activeView = view;
  el.jobsView.hidden = view !== "jobs";
  el.boardView.hidden = view !== "board";
  if (switchedView && view === "jobs") {
    if (activeTab === "response") el.tabResponse.scrollTop = responseScrollTop;
    if (activeTab === "prompts") el.tabPrompts.scrollTop = promptScrollTop;
    if (activeTab === "diff") el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
  }
  for (const [button, active] of [[el.viewJobs, view === "jobs"], [el.viewBoard, view === "board"]] as const) {
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  const needsSnapshot = view === "board"
    ? Boolean(boundSessionId)
    : switchedView && (activeTab === "prompts" || activeTab === "response");
  if (needsSnapshot && initialized) {
    if (!pendingMutations) {
      void fetchSnapshot(false);
    } else if (view === "jobs") {
      pendingDetailRefresh = true;
    }
  }
}

function renderBoard(snap: Snapshot | null) {
  const board = boundSessionId && snap?.board?.sessionId === boundSessionId ? snap.board : null;
  el.viewBoard.textContent = board ? `协作黑板 (${board.messages.length})` : "协作黑板";
  el.boardUnbound.hidden = Boolean(board);
  el.boardBound.hidden = !board;
  if (!board) {
    if (boundSessionId) {
      el.boardUnbound.classList.add("empty");
      el.boardUnbound.textContent = "正在加载当前会话的黑板…";
      buttonMarkup.delete(el.boardUnbound);
    } else {
      el.boardUnbound.classList.remove("empty");
      setButtonList(el.boardUnbound, renderUnboundMarkup(UNBOUND_BOARD_NOTICE), "data-pick-session");
    }
    return;
  }

  const targets = [...new Set(["all", "overseer", ...(snap?.boardAgentNames ?? [])])];
  const selectedTarget = el.boardTarget.value;
  if (selectedTarget && !targets.includes(selectedTarget) && document.activeElement === el.boardTarget) {
    targets.push(selectedTarget);
  }
  const options = targets.map((target) => `<option value="${escapeHtml(target)}">@${escapeHtml(target)}</option>`).join("");
  if (buttonMarkup.get(el.boardTarget) !== options) {
    el.boardTarget.innerHTML = options;
    el.boardTarget.value = targets.includes(selectedTarget) ? selectedTarget : "all";
    buttonMarkup.set(el.boardTarget, options);
  }

  const markdown = markdownEnabled();
  const signature = JSON.stringify([board.sessionId, markdown, board.pins, board.messages]);
  if (signature === renderedBoardSignature) return;
  renderedBoardSignature = signature;

  const focusedUnpin = el.boardPins.contains(document.activeElement);
  setButtonList(el.boardPins, board.pins.map((pin) => `
    <article class="board-entry">
      <div class="board-entry-head">
        <strong>${escapeHtml(pin.title)}</strong>
        <code class="board-meta">${escapeHtml(pin.key)}</code>
        <span class="board-meta">· ${escapeHtml(pin.updatedBy)}</span>
        <button type="button" class="soft" data-pin-key="${escapeHtml(pin.key)}" aria-label="取消置顶 ${escapeHtml(pin.title)}">取消置顶</button>
      </div>
      <div class="board-text"></div>
    </article>`).join("") || '<p class="empty">暂无置顶契约</p>', "data-pin-key");
  if (focusedUnpin && !el.boardPins.contains(document.activeElement)) el.boardPinsHeading.focus({ preventScroll: true });
  el.boardPins.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setRichText(node, board.pins[index].content, markdown);
  });

  const messages = board.messages.map((message) => {
    const type = BOARD_TYPES.has(message.type) ? message.type : "note";
    const time = new Date(message.ts);
    return `<article class="board-entry">
      <div class="board-entry-head">
        <span class="badge board-role">${escapeHtml(message.from)}</span>
        <span class="board-meta">→ @${escapeHtml(message.to)}</span>
        <span class="badge board-type ${type}">${type}</span>
        <time class="board-meta" datetime="${escapeHtml(message.ts)}">${escapeHtml(time.toLocaleString())}</time>
      </div>
      <div class="board-text"></div>
    </article>`;
  }).join("") || '<p class="empty">暂无留言</p>';
  if (buttonMarkup.get(el.boardMessages) !== messages) {
    el.boardMessages.innerHTML = messages;
    buttonMarkup.set(el.boardMessages, messages);
  }
  el.boardMessages.querySelectorAll<HTMLElement>(".board-text").forEach((node, index) => {
    setRichText(node, board.messages[index].body, markdown);
  });
}

function versionLabel(version: string) {
  return version.startsWith("v") ? version : `v${version}`;
}

function renderUpdate(snap: Snapshot | null) {
  const current = versionLabel(snap?.version || APP_VERSION);
  const update = snap?.update;
  const available = update?.availableUpdate;
  const latest = update?.latestVersion ? versionLabel(update.latestVersion) : null;
  let title = `当前 ${current}`;
  if (update?.status === "ahead" && latest) title += ` · 领先公开版 ${latest}`;
  if (update?.status === "up_to_date") title += " · 已是最新";
  if (update?.status === "update_available" && !available && latest) title += ` · 已忽略 ${latest}`;
  if (update?.status === "disabled") title += " · 更新检查已关闭";
  if (update?.status === "unknown") title += " · 暂无更新信息";

  el.versionText.textContent = current;
  el.versionText.title = title;
  el.versionText.hidden = Boolean(available);
  el.btnUpdateOpen.hidden = el.btnUpdateDismiss.hidden = !available;
  if (available) {
    el.btnUpdateOpen.textContent = `↑ 新版 ${versionLabel(available.version)} ↗`;
    el.btnUpdateOpen.title = `${title} · 打开发布页面`;
  }
  if (el.updateLink.value !== available?.releaseUrl) {
    el.updateLink.hidden = true;
    el.updateLink.value = "";
  }
}

function renderCredits(snap: Snapshot | null) {
  const showMessage = (text: string, title: string) => {
    el.creditsMain.hidden = true;
    el.creditsMessage.hidden = false;
    el.creditsMessage.textContent = text;
    el.creditsStrip.title = title;
  };
  if (snap && !snap.credits) {
    showMessage(
      "插件后端待重载",
      "后台 MCP 进程仍为旧版本，请在插件管理关闭再开启 CodeBuddy 监工 或重载窗口以启用积分统计",
    );
    return;
  }
  const c = snap?.credits;
  if (!c || c.status === "loading") {
    showMessage("积分统计中…", "正在读取本地 CodeBuddy CLI 积分消耗账本…");
    return;
  }
  const updated = c.updatedAt ? fmtTime(c.updatedAt) : "";
  if (c.status === "unavailable") {
    showMessage("本地积分账本暂不可用", `${c.error || "无法读取本地积分账本"}\n点击重试`);
    return;
  }
  el.creditsMessage.hidden = true;
  el.creditsMain.hidden = false;
  el.creditsToday.textContent = fmtCredits(c.todayCredits);
  el.creditsWeek.textContent = fmtCredits(c.weekCredits);
  const mins = Math.round((c.autoRefreshMs ?? 600_000) / 60_000);
  el.creditsStrip.title = `本地 CodeBuddy CLI 积分消耗账本（含本插件与终端会话，精确去重）\n自动刷新间隔：${mins} 分钟 · 点击立即刷新${updated ? `\n上次刷新：${updated}` : ""}`;
}

function renderEngineStatus(snap: Snapshot) {
  el.engineDot.className = "dot";
  if (snap.engine.runningJobs > 0) {
    el.engineDot.classList.add("busy");
    el.engineText.textContent = `施工中 · ${snap.engine.runningJobs}`;
  } else {
    const cliStatus = snap.cliHealth?.status ?? snap.engine.cliStatus ??
      (snap.engine.state === "starting" ? "checking" : snap.engine.state === "error" ? "error" : "ready");
    switch (cliStatus) {
      case "checking":
        el.engineDot.classList.add("busy");
        el.engineText.textContent = "CLI 检测中";
        break;
      case "not_installed":
        el.engineDot.classList.add("error");
        el.engineText.textContent = "CLI 未安装";
        break;
      case "not_logged_in":
        el.engineDot.classList.add("warn");
        el.engineText.textContent = "CLI 未登录";
        break;
      case "error":
        el.engineDot.classList.add("error");
        el.engineText.textContent = "CLI 异常";
        break;
      default:
        el.engineText.textContent = "待命";
        break;
    }
  }

  const healthStatus = snap.cliHealth?.status ?? snap.engine.cliStatus;
  const showStatus = healthStatus === "not_installed" || healthStatus === "not_logged_in" || healthStatus === "error"
    ? healthStatus
    : null;
  el.cliOnboardingCard.hidden = !showStatus;
  el.cliOnboardingCard.classList.toggle("tone-error", showStatus === "not_installed" || showStatus === "error");
  el.cliOnbInstall.hidden = showStatus !== "not_installed";
  el.cliOnbLogin.hidden = showStatus !== "not_logged_in";
  el.cliOnbError.hidden = showStatus !== "error";
  if (!showStatus) {
    showToast(el.cliOnbToast, "");
    return;
  }

  const commands: Record<string, string> = {
    install: snap.cliHealth?.installCommand || "npm install -g @tencent-ai/codebuddy-code",
    fallback: snap.cliHealth?.installFallbackCommand || "npm.cmd install -g @tencent-ai/codebuddy-code",
    login: snap.cliHealth?.loginCommand || "codebuddy",
  };
  el.cliOnboardingCard.querySelectorAll<HTMLElement>("code[data-cmd]").forEach((node) => {
    node.textContent = commands[node.dataset.cmd ?? ""] || "";
  });
  if (showStatus === "error") {
    el.cliOnbReason.textContent = snap.cliHealth?.reason || snap.engine.lastError || "无法确认 CodeBuddy CLI 的可用状态，请点击重新检测重试。";
  }
}

function workspaceBadge(workspace?: JobWorkspace) {
  if (!workspace?.label) return "";
  const { kind, label, copyPath, shortPath } = workspace;
  if (kind === "unavailable") return "";
  const prefix = {
    direct: "",
    worktree: "wt · ",
    preparing: "wt 准备中 · ",
    cleaned: "wt(已清理) · ",
  }[kind];
  const cssClass = kind === "direct" || kind === "cleaned" ? " badge-ws" : " badge-wt";
  return `<span class="badge meta${cssClass}" title="${escapeHtml(copyPath || shortPath || label)}">${prefix}${escapeHtml(label)}</span>`;
}

function renderDetailWorkspace(workspace?: JobWorkspace, switchedJob = false) {
  if (!switchedJob && renderedWorkspace?.kind === workspace?.kind &&
      renderedWorkspace?.shortPath === workspace?.shortPath && renderedWorkspace?.copyPath === workspace?.copyPath) return;
  renderedWorkspace = workspace;
  el.detailWorkspace.hidden = !workspace;
  if (!workspace) return;

  const mode = {
    direct: "工作区",
    worktree: "Worktree",
    preparing: "Worktree (准备中)",
    cleaned: "Worktree (已清理)",
    unavailable: "工作区不可用",
  }[workspace.kind];
  el.workspaceMode.textContent = workspace.shortPath ? `${mode} · ` : mode;
  el.workspacePath.textContent = workspace.shortPath || "";
  el.detailWorkspace.disabled = !workspace.copyPath;
  el.detailWorkspace.title = workspace.copyPath ? `${workspace.copyPath}\n点击复制路径` : "";
}

const team = document.getElementById("team")!;
const stopTeam = document.getElementById("stop-team") as HTMLButtonElement;
const roleStates:Record<string,string> = {ready:"待派发",running:"执行中",waiting:"等待派发",review:"待验收",accepted:"已验收",uncertain:"需核对",failed:"失败",blocked:"阻塞",aborted:"已中止"};
const teamNote = document.getElementById("team-note")!;
const teamId = document.getElementById("team-id")!;
let stoppingBatch: { sid: string; id: string } | null = null;

function isStopping(batch?: Snapshot["batch"]) {
  return Boolean(batch && boundSessionId && stoppingBatch?.sid === boundSessionId && stoppingBatch.id === batch.batch_id);
}

function sessionBatch(snap: Snapshot | null) {
  if (scopePending || viewScope !== "session" || !boundSessionId || snap?.activeSessionId !== boundSessionId) return;
  return snap.batch;
}

function renderTeam(batch?: Snapshot["batch"]) {
  team.hidden = !batch;
  const busy = isStopping(batch);
  stopTeam.disabled = !batch || busy;
  if (!batch || teamId.textContent !== batch.batch_id) {
    teamNote.textContent = "";
    teamId.textContent = batch?.batch_id ?? "";
  }
  if (!batch) {
    document.getElementById("team-alert")!.textContent = "";
    return;
  }

  const phases: Record<string,string> = {active:"协作中", testing:"待集成测试", stopping:"停止中", "check-integration":"需核对整合状态"};
  const guidance: Record<string,string> = {
    testing:"请运行集成测试并记录结果",
    "check-integration":"请核对整合结果后再继续",
    stopping:"请核对未结束的任务，必要时确认停止",
  };
  const issues: Record<string,string> = {blocked:"请排查阻塞原因", uncertain:"请核对任务记录", failed:"请检查失败日志"};
  const summary = [phases[batch.phase] || batch.phase];
  for (const state of ["accepted","running","waiting","review","ready","aborted"]) {
    const count = batch.tasks.filter(t => t.state === state).length;
    if (count) summary.push(roleStates[state] + " " + count + (state === "accepted" ? "/" + batch.tasks.length : ""));
  }
  document.getElementById("team-name")!.textContent = summary.join(" · ");
  stopTeam.textContent = busy ? "停止中…" : batch.phase === "stopping" ? "确认停止" : "停止批次";
  const alerts = guidance[batch.phase] ? [guidance[batch.phase]] : [];
  for (const t of batch.tasks) {
    if (issues[t.state]) {
      alerts.push(`${t.role} · ${roleStates[t.state] || t.state} · ${t.reason || issues[t.state]}`);
    }
  }
  document.getElementById("team-alert")!.textContent = alerts.join("\n");
}

stopTeam.onclick = async () => {
  const sid = boundSessionId;
  const id = sessionBatch(currentSnapshot)?.batch_id;
  if (!sid || !id || stoppingBatch || stopTeam.disabled) return;
  const sameBatch = () => sid === boundSessionId && sessionBatch(currentSnapshot)?.batch_id === id;
  stoppingBatch = { sid, id };
  teamNote.textContent = "";
  renderTeam(sessionBatch(currentSnapshot));
  try {
    const result = await app.callServerTool({name:"app_stop_batch", arguments:{session_id:sid, batch_id:id}});
    if (result.isError) throw Error("停止请求失败，请刷新核对");
    if (sameBatch()) await fetchSnapshot(false);
  } catch (e) {
    if (sameBatch()) teamNote.textContent = String(e);
  } finally {
    if (stoppingBatch?.sid === sid && stoppingBatch.id === id) stoppingBatch = null;
    renderTeam(sessionBatch(currentSnapshot));
  }
};
function renderSnapshot(snap: Snapshot) {
  const batch = sessionBatch(snap);
  renderTeam(batch);
  if (viewScope === "all" && boundSessionId && !snap.activeSessionId && snap.counts && currentSnapshot?.counts) {
    snap = {
      ...snap,
      counts: { ...snap.counts, session: currentSnapshot.counts.session },
      board: currentSnapshot.board,
      boardAgentNames: currentSnapshot.boardAgentNames,
    };
  }
  currentSnapshot = snap;
  renderUpdate(snap);
  renderCredits(snap);
  applyMarkdownSettings(snap.settings);
  syncMarkdownUi();
  sessionDirectory = snap.sessions;
  el.sessionSelect.disabled = Boolean(snap.threadLocked);
  const allTab = el.scopePills.querySelector<HTMLButtonElement>('[data-scope="all"]');
  if (allTab) allTab.hidden = Boolean(snap.threadLocked);
  renderSessionPicker();
  renderBoard(snap);

  renderEngineStatus(snap);

  if (snap.engine.lastError) {
    el.engineError.style.display = "block";
    el.engineError.textContent = snap.engine.lastError;
  } else {
    el.engineError.style.display = "none";
    el.engineError.textContent = "";
  }

  if (!isSettingsDirty()) {
    draftSettings = { ...snap.settings };
  }
  syncSettingsUi();

  updateScopeUi(snap.counts);
  updateClearHistoryButton();

  if (!selectedJobId || (snap.selectedJob?.jobId !== selectedJobId && !snap.jobs.some((j) => j.jobId === selectedJobId))) {
    selectedJobId = snap.selectedJob?.jobId ?? null;
  }

  const pendingRoles = batch
    ? batch.tasks.filter(t => !t.job || !snap.jobs.some(j => j.jobId === t.job && j.sessionId === boundSessionId))
    : [];

  if (snap.jobs.length === 0 && pendingRoles.length === 0) {
    renderedJobId = null;
    renderedJobWhipCount = null;
    if (viewScope === "session" && !boundSessionId) {
      setButtonList(el.jobsList, renderUnboundMarkup(UNBOUND_JOBS_NOTICE), "data-pick-session");
    } else {
      const emptyMsg =
        viewScope === "session"
          ? "当前会话暂无派活记录。在对话里说「让 CodeBuddy 做 xxx」即可派发。"
          : "暂无派活记录。在对话里说「让 CodeBuddy 做 xxx」即可派发。";
      setButtonList(el.jobsList, `<div class="empty">${emptyMsg}</div>`, "data-job-id");
    }
    el.detailCard.style.display = "none";
    return;
  }

  const jobsHtml = snap.jobs
    .map((j) => {
      const st = safeStatus(j.status);
      const role = j.sessionId === boundSessionId ? batch?.tasks.find(t => t.job === j.jobId) : undefined;
      const roleBadge = role && !["running","failed","aborted"].includes(role.state)
        ? `<span class="badge ${["blocked","uncertain"].includes(role.state) ? "warn" : "board-role"}">${escapeHtml(roleStates[role.state] || role.state)}</span>`
        : "";
      const sel = j.jobId === selectedJobId ? "selected" : "";
      const whipBadge =
        j.whipCount > 0 ? `<span class="badge whip">第 ${j.whipCount} 鞭</span>` : "";
      const creditBadge =
        typeof j.creditsUsed === "number" && j.creditsUsed > 0
          ? `<span class="badge meta">${escapeHtml(fmtCredits(j.creditsUsed))} 积分</span>`
          : "";
      const dur = fmtDuration(j.startedAt, j.finishedAt);
      return `
        <button type="button" class="job-item ${sel}" data-job-id="${escapeHtml(j.jobId)}" aria-current="${j.jobId === selectedJobId ? "true" : "false"}">
          <div class="job-top">
            <span class="job-title">${escapeHtml(j.title)}</span>
            <span class="badge ${st}">${statusLabel(st)}</span>
          </div>
          <div class="badges">
            ${roleBadge}
            <span class="badge board-role">${escapeHtml(j.agentName)}</span>
            <span class="badge meta">${escapeHtml(j.modelUsed || j.model || "默认模型")}${j.reasoningEffort ? " · " + escapeHtml(j.reasoningEffort) : ""}${j.contextWindow ? " · " + escapeHtml(contextWindowDisplay(j.contextWindow)) : ""}</span>
            <span class="badge ${j.permissionMode === "bypassPermissions" ? "warn" : "meta"}">${escapeHtml(permissionModeLabel(j.permissionMode))}</span>
            ${workspaceBadge(j.workspace)}
            ${whipBadge}
            ${creditBadge}
            <span class="badge meta">${escapeHtml(dur)}</span>
          </div>
        </button>`;
    })
    .join("");

  const pendingHtml = batch ? pendingRoles
    .map((t) => {
      const stateText = roleStates[t.state] || t.state;
      const isAlert = ["blocked", "uncertain", "failed"].includes(t.state);
      const waitText = t.waiting.length ? `等待 ${t.waiting.join("、")}` : "";
      return `
        <div class="job-pending" data-pending-role="${escapeHtml(t.role)}">
          <div class="job-top">
            <span class="job-title">${escapeHtml(batch.batch_id)} / ${escapeHtml(t.role)}</span>
            <span class="badge ${isAlert ? "warn" : "meta"}">${escapeHtml(stateText)}</span>
          </div>
          <div class="badges">
            <span class="badge board-role">${escapeHtml(t.role)}</span>
            ${waitText ? `<span class="badge meta" title="${escapeHtml(waitText)}">${escapeHtml(waitText)}</span>` : ""}
            ${t.reason ? `<span class="badge warn" title="${escapeHtml(t.reason)}">${escapeHtml(t.reason)}</span>` : ""}
          </div>
        </div>`;
    })
    .join("") : "";

  if (setButtonList(el.jobsList, jobsHtml + pendingHtml, "data-job-id")) {
    el.jobsList.querySelectorAll<HTMLButtonElement>("button.job-item[data-job-id]").forEach((item) => {
      item.addEventListener("click", () => {
        const id = item.dataset.jobId;
        if (id && id !== selectedJobId) {
          selectJob(id, currentSnapshot?.jobs.find((job) => job.jobId === id)?.sessionId);
        }
      });
    });
  }

  const detail = snap.selectedJob;
  if (!detail) {
    el.detailCard.style.display = "none";
    el.detailCard.style.minHeight = "";
    el.detailCard.removeAttribute("aria-busy");
    if (renderedJobId) resetDetailContent();
    renderedJobId = null;
    renderedJobWhipCount = null;
    return;
  }
  if (selectedJobId && detail.jobId !== selectedJobId) {
    return;
  }

  const switchedJob = renderedJobId !== detail.jobId;
  renderedJobId = detail.jobId;
  renderedJobWhipCount = detail.whipCount ?? null;
  el.detailCard.style.minHeight = "";
  el.detailCard.removeAttribute("aria-busy");
  el.btnAbortJob.disabled = false;
  el.btnDeleteJob.disabled = false;
  el.btnSendWhip.disabled = false;

  const detailStatus = safeStatus(detail.status);
  el.detailCard.style.display = "flex";
  el.detailTitle.textContent = detail.title;
  el.detailTitle.title = detail.title;
  el.detailStatusBadge.className = `badge ${detailStatus}`;
  el.detailStatusBadge.textContent = statusLabel(detailStatus);
  const detailModel = detail.modelUsed || detail.model || "默认模型";
  const durText = typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs)
    ? (detail.durationMs >= 60_000 ? fmtDuration(detail.startedAt, detail.finishedAt) : `${(detail.durationMs / 1000).toFixed(1)}s`)
    : fmtDuration(detail.startedAt, detail.finishedAt);
  const deniedCount = detail.deniedToolCount || 0;
  el.detailPermBadge.hidden = detail.permissionMode !== "bypassPermissions";
  el.detailDeniedBadge.hidden = deniedCount <= 0;
  if (deniedCount > 0) el.detailDeniedBadge.textContent = `被拒 ${deniedCount} 次`;
  el.detailMeta.textContent = `${detail.agentName} · ${permissionModeLabel(detail.permissionMode)} · ${detailModel}${detail.contextWindow ? " · " + contextWindowDisplay(detail.contextWindow) : ""} · 耗时 ${durText}`;
  const usageText = formatDetailUsage(detail);
  el.detailUsage.hidden = !usageText;
  if (usageText) el.detailUsage.textContent = usageText;
  el.detailThread.textContent = detail.threadId ? detail.threadId.slice(0, 14) : detail.jobId;
  renderDetailWorkspace(detail.workspace, switchedJob);

  if (switchedJob) {
    resetDetailContent();
    el.whipNote.value = whipDraftByJob.get(detail.jobId) || "";
    el.btnSendWhip.disabled = false;
  }

  if (detail.events.length === 0) {
    el.tabEvents.innerHTML = '<div style="color:var(--ink-3)">等待实时事件流...</div>';
  } else {
    const nearBottom =
      el.tabEvents.scrollHeight - el.tabEvents.scrollTop - el.tabEvents.clientHeight < 40;
    el.tabEvents.innerHTML = detail.events
      .map(
        (ev) =>
          `<div class="event-line"><span class="event-time">${escapeHtml(fmtTime(ev.ts))}</span><span class="event-type">${escapeHtml(ev.type)}</span><span class="event-msg">${escapeHtml(ev.text)}</span></div>`
      )
      .join("");
    if (nearBottom) {
      el.tabEvents.scrollTop = el.tabEvents.scrollHeight;
    }
  }

  const prompts = detail.prompts ?? renderedPrompts?.turns;
  const responses = detail.responses ?? renderedResponses?.turns;
  if (prompts) renderTurnList("prompts", prompts);
  if (responses) renderTurnList("response", responses);

  const files = detail.changedFiles || [];
  const filesHtml = files.map((f) =>
    `<button type="button" class="file-pill ${fileStatusClass(f.status)}" data-uri="${escapeHtml(f.fileUri || "")}" title="点击打开文件">${escapeHtml(f.status)} ${escapeHtml(f.path)}</button>`
  ).join("");
  if (setButtonList(el.diffFiles, filesHtml, "data-uri")) {
    el.diffFiles.querySelectorAll<HTMLButtonElement>(".file-pill").forEach((pill) => {
      pill.addEventListener("click", async () => {
        const uri = pill.dataset.uri;
        if (!uri) return;
        try {
          const res = await app.request(panel.openFile(uri));
          if (res?.isError) {
            showToast(el.whipToast, "当前视图不支持直接打开文件标签页", true);
          }
        } catch {
          showToast(el.whipToast, "当前视图不支持直接打开文件标签页", true);
        }
      });
    });
  }
  renderJobDiff(detail);

  el.btnAbortJob.style.display = detailStatus === "running" ? "inline-block" : "none";
  el.btnDeleteJob.style.display = detailStatus === "running" || detail.batchId || detail.worktreePath ? "none" : "inline-block";
  el.detailWtHint.hidden = !(detailStatus !== "running" && detail.worktreePath);
  el.whipBox.style.display = canSendMessage && detail.threadId ? "flex" : "none";
}

function resetDetailContent() {
  renderedPrompts = renderedResponses = renderedDiff = null;
  el.diffNotice.hidden = true;
  promptScrollTop = responseScrollTop = diffScrollTop = diffScrollLeft = 0;
  for (const node of [el.tabPrompts, el.tabResponse, el.diffContent]) {
    node.replaceChildren();
    node.scrollTop = 0;
  }
  el.diffContent.scrollLeft = 0;
}

function renderJobDiff(detail: JobDetail) {
  const prefix = detail.isLiveWorktreeDiff ? `${LIVE_DIFF_HEADER}\n` : "";
  const { diffText: text, diffStat: stat } = detail;
  const hasFiles = Boolean(detail.changedFiles?.length);
  if (renderedDiff?.prefix === prefix && renderedDiff.text === text && renderedDiff.stat === stat && renderedDiff.hasFiles === hasFiles) return;
  renderedDiff = { prefix, text, stat, hasFiles };
  const visible = activeView === "jobs" && !el.tabDiff.hidden;
  if (visible) {
    diffScrollTop = el.diffContent.scrollTop;
    diffScrollLeft = el.diffContent.scrollLeft;
  }
  const diff = text || stat;
  el.diffNotice.hidden = !(diff?.startsWith(DIFF_TRUNCATION_PREFIX) || diff?.includes(`\n${DIFF_TRUNCATION_PREFIX}`));
  el.diffContent.innerHTML = diff
    ? `<div class="diff-lines">${renderDiff(prefix + diff)}</div>`
    : hasFiles
      ? '<div class="diff-empty">仅检测到新建未跟踪文件（未纳入 git diff），请点击上方文件胶囊打开查看</div>'
      : '<div class="diff-empty">（当前工作目录暂无 git diff 改动，或非 git 仓库）</div>';
  if (visible) el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
}

function renderTurnList(tab: "prompts" | "response", turns: JobResponse[]) {
  const response = tab === "response";
  const node = response ? el.tabResponse : el.tabPrompts;
  const previous = response ? renderedResponses : renderedPrompts;
  const markdown = markdownEnabled();
  if (previous?.markdown === markdown && previous.turns.length === turns.length && turns.every((turn, index) => {
    const prev = previous.turns[index];
    return turn.whipCount === prev.whipCount && turn.text === prev.text && turn.ts === prev.ts &&
      turn.status === prev.status && turn.error === prev.error;
  })) return;

  const visible = activeView === "jobs" && !node.hidden;
  const scrollTop = visible ? node.scrollTop : response ? responseScrollTop : promptScrollTop;
  const latest = turns.at(-1);
  const previousLatest = previous?.turns.at(-1);
  const followStream = visible && response && previousLatest && latest?.status === "running" &&
    Boolean(latest.text) && (latest.whipCount !== previousLatest.whipCount || latest.text !== previousLatest.text) &&
    node.scrollHeight - scrollTop - node.clientHeight < 40;
  const content = document.createDocumentFragment();
  if (!turns.length) {
    const hint = document.createElement("p");
    hint.className = "empty";
    hint.textContent = response ? "（CodeBuddy 尚未返回回复）" : "（该历史任务早于派活指令记录功能，暂无已保存的派活内容）";
    content.append(hint);
  }
  for (const turn of turns) {
    const entry = document.createElement("article");
    entry.className = "prompt-entry";
    const header = document.createElement("header");
    header.className = "prompt-header";
    const label = document.createElement("strong");
    label.textContent = turn.whipCount === 0
      ? (response ? "初始回复" : "初始派活")
      : `第 ${turn.whipCount} 鞭${response ? "回复" : "返工"}`;
    header.append(label);
    const { status } = turn;
    if (status === "running" || status === "failed" || status === "aborted") {
      const badge = document.createElement("span");
      badge.className = `badge ${status}`;
      badge.textContent = statusLabel(status);
      header.append(badge);
    }
    const time = document.createElement("time");
    time.dateTime = turn.ts;
    time.textContent = new Date(turn.ts).toLocaleString();
    header.append(time);
    entry.append(header);
    if (turn.error) {
      const error = document.createElement("div");
      error.className = "response-error";
      error.textContent = `错误：${turn.error}`;
      entry.append(error);
    }
    const body = document.createElement("div");
    body.className = "prompt-text";
    setRichText(body, turn.text, markdown);
    entry.append(body);
    content.append(entry);
  }
  node.replaceChildren(content);
  if (visible) node.scrollTop = followStream ? node.scrollHeight : scrollTop;
  const state = { turns, markdown };
  if (response) {
    renderedResponses = state;
    responseScrollTop = visible ? node.scrollTop : scrollTop;
  } else {
    renderedPrompts = state;
    promptScrollTop = visible ? node.scrollTop : scrollTop;
  }
}

function updateActiveTab() {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((b) => {
    const active = b.dataset.tab === activeTab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  el.tabEvents.style.display = activeTab === "events" ? "block" : "none";
  const responseHidden = activeTab !== "response";
  if (el.tabResponse.hidden !== responseHidden) {
    if (responseHidden && renderedJobId) responseScrollTop = el.tabResponse.scrollTop;
    el.tabResponse.hidden = responseHidden;
    if (!responseHidden) el.tabResponse.scrollTop = responseScrollTop;
  }
  const promptsHidden = activeTab !== "prompts";
  if (el.tabPrompts.hidden !== promptsHidden) {
    if (promptsHidden && renderedJobId) promptScrollTop = el.tabPrompts.scrollTop;
    el.tabPrompts.hidden = promptsHidden;
    if (!promptsHidden) el.tabPrompts.scrollTop = promptScrollTop;
  }
  const diffHidden = activeTab !== "diff";
  if (el.tabDiff.hidden !== diffHidden) {
    if (diffHidden && renderedJobId) {
      diffScrollTop = el.diffContent.scrollTop;
      diffScrollLeft = el.diffContent.scrollLeft;
    }
    el.tabDiff.hidden = diffHidden;
    if (!diffHidden) el.diffContent.scrollTo(diffScrollLeft, diffScrollTop);
  }
  el.btnRefreshDiff.hidden = diffHidden;
  el.detailMarkdown.hidden = responseHidden && promptsHidden;
}

function scheduleNextPoll(ms: number) {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (!pendingMutations) void fetchSnapshot(false);
  }, ms);
}

function beginViewRequest(): number {
  if (pollTimer !== null) window.clearTimeout(pollTimer);
  pollTimer = null;
  return ++viewSeq;
}

type SnapshotResult = {
  isError?: boolean;
  structuredContent?: Snapshot;
  content?: Array<{ text?: string }>;
};

function applySnapshot(seq: number, snap?: Snapshot) {
  if (seq !== viewSeq || !snap || snap.scope !== viewScope) return;
  if (snap.activeSessionId && snap.activeSessionId !== boundSessionId) return;
  if (viewScope === "session" && (snap.activeSessionId ?? null) !== boundSessionId) return;
  if (snap.board && snap.board.sessionId !== boundSessionId) return;
  scopePending = false;
  renderSnapshot(snap);
}

function holdDetailCardForSwitch(clearContent = false) {
  renderedJobId = null;
  renderedJobWhipCount = null;
  el.btnAbortJob.disabled = true;
  el.btnDeleteJob.disabled = true;
  el.btnSendWhip.disabled = true;
  if (el.detailCard.style.display !== "none") {
    const h = el.detailCard.offsetHeight;
    if (h > 0) el.detailCard.style.minHeight = `${h}px`;
    el.detailCard.setAttribute("aria-busy", "true");
  }
  if (clearContent) {
    resetDetailContent();
    el.detailTitle.textContent = "加载任务详情…";
    el.tabEvents.innerHTML = '<div style="color:var(--ink-3)">正在切换任务详情…</div>';
  }
}

function resetScopeView(preserveLayout = false) {
  scopePending = true;
  renderTeam();
  pendingDetailRefresh = false;
  selectedJobId = null;
  if (preserveLayout) {
    holdDetailCardForSwitch(true);
  } else {
    renderedJobId = null;
    renderedJobWhipCount = null;
    resetDetailContent();
    el.detailCard.style.display = "none";
    el.detailCard.style.minHeight = "";
    el.detailCard.removeAttribute("aria-busy");
    const notice = viewScope === "session" && !boundSessionId ? UNBOUND_JOBS_NOTICE : "";
    setButtonList(el.jobsList, notice ? `<div class="empty">${notice}</div>` : "", "data-job-id");
  }
  updateClearHistoryButton();
  updateScopeUi();
}

function resetSessionBinding(sessionId: string | null, jobId: string | null = null, scope: "session" | "all" = "session", preserveLayout = false) {
  beginViewRequest();
  boundSessionId = sessionId;
  currentSnapshot = null;
  viewScope = scope;
  resetScopeView(preserveLayout);
  selectedJobId = jobId;
  if (preserveLayout && jobId) {
    el.jobsList.querySelectorAll<HTMLButtonElement>("button.job-item[data-job-id]").forEach((btn) => {
      const active = btn.dataset.jobId === jobId;
      btn.classList.toggle("selected", active);
      btn.setAttribute("aria-current", active ? "true" : "false");
    });
  } else {
    activeTab = "events";
    updateActiveTab();
    el.tabEvents.replaceChildren();
    setButtonList(el.diffFiles, "", "data-uri");
    el.btnSendWhip.disabled = false;
  }
  el.whipNote.value = "";
  showToast(el.whipToast, "");
  boardMutation = null;
  el.boardComposer.removeAttribute("aria-busy");
  el.boardBody.value = "";
  el.boardType.value = "note";
  el.boardTarget.value = "all";
  el.boardConfirmRow.hidden = true;
  el.boardClear.setAttribute("aria-expanded", "false");
  showToast(el.boardToast, "");
  setButtonList(el.boardPins, "", "data-pin-key");
  el.boardMessages.replaceChildren();
  renderedBoardSignature = null;
  buttonMarkup.delete(el.boardMessages);
  renderSessionPicker();
  renderBoard(null);
}

function selectJob(jobId: string, jobSessionId?: string) {
  if (viewScope === "all" && jobSessionId && jobSessionId !== boundSessionId) {
    resetSessionBinding(jobSessionId, jobId, "all", true);
  } else if (jobId !== selectedJobId) {
    beginViewRequest();
    selectedJobId = jobId;
    holdDetailCardForSwitch(false);
    el.jobsList.querySelectorAll<HTMLButtonElement>("button.job-item[data-job-id]").forEach((btn) => {
      const active = btn.dataset.jobId === jobId;
      btn.classList.toggle("selected", active);
      btn.setAttribute("aria-current", active ? "true" : "false");
    });
  }
  if (initialized) void fetchSnapshot(false);
}

async function mutateSnapshot(
  name: string,
  args: Record<string, unknown>,
  onResult?: (res: SnapshotResult, current: boolean) => void
) {
  const seq = beginViewRequest();
  pendingMutations += 1;
  try {
    const res = await app.callServerTool({ name, arguments: args }) as SnapshotResult;
    onResult?.(res, seq === viewSeq);
    applySnapshot(seq, res.structuredContent);
    return seq === viewSeq ? res : undefined;
  } catch (error) {
    if (seq === viewSeq) throw error;
  } finally {
    pendingMutations -= 1;
    if (!pendingMutations && fetchingSeq !== viewSeq) {
      const nextMs = pendingDetailRefresh || seq !== viewSeq ? 0 : 1500;
      pendingDetailRefresh = false;
      scheduleNextPoll(nextMs);
    }
  }
}

async function fetchSnapshot(refreshGit = false) {
  const reqSeq = beginViewRequest();
  pendingDetailRefresh = false;
  fetchingSeq = reqSeq;
  const requestedJobId = selectedJobId;
  let nextMs = 4500;
  try {
    const res = (await app.callServerTool({
      name: "app_get_snapshot",
      arguments: {
        ...scopeArgs(),
        ...(requestedJobId ? { job_id: requestedJobId } : {}),
        ...(refreshGit ? { refresh_git: true } : {}),
        ...(activeView === "jobs" && activeTab === "prompts" ? { include_prompts: true } : {}),
        ...(activeView === "jobs" && activeTab === "response" ? { include_responses: true } : {}),
      },
    })) as SnapshotResult;

    // Discard stale responses from earlier polls or old selections
    if (reqSeq !== viewSeq) return;

    if (res?.isError || !res?.structuredContent) {
      if (currentSnapshot) currentSnapshot = { ...currentSnapshot, board: null, boardAgentNames: [] };
      renderBoard(null);
      el.engineDot.className = "dot error";
      el.engineText.textContent = "拉取失败";
      return;
    }

    const snap = res.structuredContent;
    // An unbound request can resolve to a session when the host supplies conversation metadata.
    if (!boundSessionId && snap.activeSessionId &&
        (!requestedSessionId || snap.activeSessionId === requestedSessionId)) {
      resetSessionBinding(snap.activeSessionId);
      void fetchSnapshot(false);
      return;
    }
    if (panel.autoBind && !boundSessionId && !requestedSessionId && snap.suggestedSession?.sessionId) {
      resetSessionBinding(snap.suggestedSession.sessionId, snap.suggestedSession.jobId ?? null);
      void fetchSnapshot(false);
      return;
    }
    applySnapshot(reqSeq, snap);
    nextMs = snap.engine.runningJobs > 0 || (activeView === "board" && boundSessionId) ? 1500 : 4500;
  } catch {
    if (reqSeq !== viewSeq) return;
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接断开";
  } finally {
    if (fetchingSeq === reqSeq) fetchingSeq = 0;
    if (reqSeq === viewSeq) {
      scheduleNextPoll(nextMs);
    }
  }
}

async function changeBoard(name: string, args: Record<string, string>, onSuccess?: () => void) {
  const sessionId = boundSessionId;
  if (!sessionId || boardMutation) return;
  const mutation = Symbol();
  boardMutation = mutation;
  el.boardComposer.setAttribute("aria-busy", "true");
  try {
    await mutateSnapshot(name, { ...args, session_id: sessionId }, (result) => {
      if (boardMutation !== mutation) return;
      if (result.isError) {
        showToast(el.boardToast, result.content?.[0]?.text || "黑板操作失败", true);
      } else {
        onSuccess?.();
        showToast(el.boardToast, "黑板已更新");
      }
    });
  } catch (error) {
    if (boardMutation === mutation) showToast(el.boardToast, String(error), true);
  } finally {
    if (boardMutation === mutation) {
      boardMutation = null;
      el.boardComposer.removeAttribute("aria-busy");
      if (!pendingMutations) void fetchSnapshot(false);
    }
  }
}

function setBoardClearConfirmation(open: boolean) {
  el.boardConfirmRow.hidden = !open;
  el.boardClear.setAttribute("aria-expanded", String(open));
  (open ? el.boardCancel : el.boardClear).focus();
}

el.viewJobs.addEventListener("click", () => switchView("jobs"));
el.viewBoard.addEventListener("click", () => switchView("board"));
el.sessionSelect.addEventListener("change", () => {
  const sessionId = el.sessionSelect.value;
  if (!sessionId || sessionId === boundSessionId) return;
  resetSessionBinding(sessionId);
  void fetchSnapshot(false);
});
for (const container of [el.jobsList, el.boardUnbound]) {
  container.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-pick-session]");
    const sid = button?.dataset.pickSession;
    if (!sid || sid === boundSessionId) return;
    resetSessionBinding(sid);
    void fetchSnapshot(false);
  });
}
el.boardComposer.addEventListener("submit", (event) => {
  event.preventDefault();
  const draft = el.boardBody.value;
  if (!draft.trim()) {
    showToast(el.boardToast, "请输入留言", true);
    el.boardBody.focus();
    return;
  }
  void changeBoard("app_board_post", {
    body: draft,
    to: el.boardTarget.value,
    type: el.boardType.value,
  }, () => {
    if (el.boardBody.value === draft) el.boardBody.value = "";
  });
});
el.boardPins.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-pin-key]");
  if (button?.dataset.pinKey) void changeBoard("app_board_unpin", { key: button.dataset.pinKey });
});
el.boardClear.addEventListener("click", () => setBoardClearConfirmation(el.boardConfirmRow.hidden));
el.boardCancel.addEventListener("click", () => setBoardClearConfirmation(false));
el.boardConfirm.addEventListener("click", () => {
  setBoardClearConfirmation(false);
  void changeBoard("app_board_clear", {});
});

el.settingsToggle.addEventListener("click", () => {
  settingsCollapsed = !settingsCollapsed;
  el.settingsBody.classList.toggle("collapsed", settingsCollapsed);
  el.settingsToggle.setAttribute("aria-expanded", String(!settingsCollapsed));
});

el.modelTrigger.addEventListener("click", () => {
  if (!el.modelDropdown.hidden) {
    closeModelDropdown(false);
    return;
  }
  el.modelDropdown.hidden = false;
  el.modelTrigger.setAttribute("aria-expanded", "true");
  el.modelSearch.value = "";
  renderModelList();
  el.modelList.scrollTop = 0;
  el.modelRecentPane.scrollTop = 0;
  el.modelSearch.focus();
});

el.modelSearch.addEventListener("input", () => {
  renderModelList();
  el.modelList.scrollTop = 0;
});

el.modelDropdown.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeModelDropdown(true);
  } else if (event.key === "Enter" && event.target === el.modelSearch) {
    event.preventDefault();
    const first = el.modelList.querySelector<HTMLButtonElement>("button[data-model-id], button[data-custom-model]");
    first?.click();
  }
});

el.modelList.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!btn || !el.modelList.contains(btn)) return;
  if (btn.dataset.customModel !== undefined) pickModel(btn.dataset.customModel);
  else if (btn.dataset.modelId !== undefined) pickModel(btn.dataset.modelId);
});

el.modelRecentList.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!btn || !el.modelRecentList.contains(btn)) return;
  if (btn.dataset.modelId !== undefined) pickModel(btn.dataset.modelId);
});

document.addEventListener("click", (event) => {
  if (!el.modelDropdown.hidden && event.target instanceof Node && !el.modelPicker.contains(event.target)) {
    closeModelDropdown(false);
  }
});

el.btnRefreshModels.addEventListener("click", async () => {
  el.btnRefreshModels.disabled = true;
  el.btnRefreshModels.classList.add("busy");
  try {
    const res = await mutateSnapshot("app_refresh_models", {
      ...scopeArgs(),
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    });
    if (!res) return;
    if (res.isError) {
      showToast(el.saveToast, res.content?.[0]?.text || "模型刷新失败", true);
    } else {
      const catalog = res.structuredContent?.modelCatalog;
      if (catalog?.source === "unavailable") {
        showToast(el.saveToast, `模型列表读取失败：${catalog.error || "可直接输入自定义模型 ID"}`, true);
      } else {
        showToast(el.saveToast, `已刷新 ${catalog?.models?.length ?? 0} 个模型`);
      }
    }
  } catch (e) {
    showToast(el.saveToast, `模型刷新失败: ${String(e)}`, true);
  } finally {
    el.btnRefreshModels.disabled = false;
    el.btnRefreshModels.classList.remove("busy");
  }
});

el.creditsStrip.addEventListener("click", async () => {
  if (el.creditsStrip.disabled) return;
  el.creditsStrip.disabled = true;
  el.creditsStrip.classList.add("busy");
  try {
    const res = await mutateSnapshot("app_refresh_credits", {
      ...scopeArgs(),
      ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
    });
    if (!res) return;
    if (res.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "刷新积分失败", true);
    } else {
      const c = res.structuredContent?.credits;
      showToast(
        el.markdownStatus,
        c?.status === "available"
          ? `积分已更新：今日 ${fmtCredits(c.todayCredits)} · 7日 ${fmtCredits(c.weekCredits)}`
          : (c?.error || "本地积分账本暂不可用"),
        c?.status !== "available"
      );
    }
  } catch (e) {
    const raw = String(e);
    const staleServer = /app_refresh_credits.*not found|not found.*app_refresh_credits/i.test(raw);
    showToast(
      el.markdownStatus,
      staleServer
        ? "后端 MCP 服务尚未重载，请在插件管理关闭再开启 CodeBuddy 监工 或重载窗口"
        : `刷新积分失败: ${raw}`,
      true,
    );
  } finally {
    el.creditsStrip.disabled = false;
    el.creditsStrip.classList.remove("busy");
  }
});

el.effortSeg.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-effort]");
  if (!btn || btn.disabled) return;
  const next = btn.dataset.effort ?? "";
  if (next === draftSettings.reasoningEffort) return;
  draftSettings.reasoningEffort = next;
  void saveDraftSettings();
});

el.contextWindowSeg.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-context-window]");
  if (!btn || btn.disabled) return;
  const next = btn.dataset.contextWindow ?? "";
  if (next === (draftSettings.contextWindow || "")) return;
  draftSettings.contextWindow = next;
  void saveDraftSettings();
});

el.permissionModeSeg.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-permission-mode]");
  if (!btn || btn.disabled) return;
  const next = safePermissionMode(btn.dataset.permissionMode);
  if (next === draftSettings.permissionMode) return;
  draftSettings.permissionMode = next;
  void saveDraftSettings();
});

el.permissionCeilingSeg.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-permission-ceiling]");
  if (!btn || btn.disabled) return;
  const next = safePermissionMode(btn.dataset.permissionCeiling);
  if (next === draftSettings.permissionCeiling) return;
  draftSettings.permissionCeiling = next;
  const clamped = PERMISSION_RANK[draftSettings.permissionMode] > PERMISSION_RANK[next];
  if (clamped) draftSettings.permissionMode = next;
  void saveDraftSettings(clamped ? "已保存（默认权限已同步钳位到上限）" : "已保存，下一单生效", true);
});

for (const button of markdownButtons) {
  button.addEventListener("click", async () => {
    const markdown = button.dataset.markdown === "true";
    if (markdownMutationInFlight !== null || markdown === confirmedMarkdown) return;

    let error = "";
    try {
      markdownMutationInFlight = markdown;
      showToast(el.markdownStatus, "");
      refreshMarkdownDisplay();
      const result = (await app.callServerTool({
        name: "app_update_settings",
        arguments: { scope: "session", render_markdown: markdown },
      })) as SnapshotResult;
      const settings = result.structuredContent?.settings;
      if (result.isError || typeof settings?.renderMarkdown !== "boolean") {
        error = result.content?.[0]?.text || "保存显示方式失败";
      } else {
        applyMarkdownSettings(settings);
      }
    } catch (reason) {
      error = String(reason);
    } finally {
      markdownMutationInFlight = null;
      try {
        refreshMarkdownDisplay();
      } catch (reason) {
        error ||= String(reason);
      }
      if (error) showToast(el.markdownStatus, error, true);
    }
  });
}

el.btnUpdateOpen.addEventListener("click", async () => {
  const url = currentSnapshot?.update?.availableUpdate?.releaseUrl;
  if (!url) return;
  try {
    if (typeof app.openLink === "function" && app.getHostCapabilities()?.openLinks) {
      const res = await app.openLink({ url });
      if (!res?.isError) {
        el.updateLink.hidden = true;
        return;
      }
    }
  } catch {
    // Hosts may reject external links from the sidebar.
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast(el.markdownStatus, "已复制新版链接");
  } catch {
    if (currentSnapshot?.update?.availableUpdate?.releaseUrl !== url) return;
    el.updateLink.value = url;
    el.updateLink.hidden = false;
    el.updateLink.focus();
    el.updateLink.select();
    showToast(el.markdownStatus, "请按 Ctrl+C 复制新版链接");
  }
});

el.btnUpdateDismiss.addEventListener("click", async () => {
  const version = currentSnapshot?.update?.availableUpdate?.version;
  if (!version) return;
  el.btnUpdateDismiss.disabled = true;
  try {
    const res = await mutateSnapshot("app_dismiss_update", {
      ...scopeArgs(),
      selected_job_id: selectedJobId ?? undefined,
      version,
    });
    if (res?.isError) {
      showToast(el.markdownStatus, res.content?.[0]?.text || "忽略新版失败", true);
    }
  } catch {
    showToast(el.markdownStatus, "忽略新版失败", true);
  } finally {
    el.btnUpdateDismiss.disabled = false;
  }
});

el.btnRefresh.addEventListener("click", () => void fetchSnapshot(false));
el.btnRefreshDiff.addEventListener("click", () => void fetchSnapshot(true));

el.detailWorkspace.addEventListener("click", async () => {
  const copyPath = renderedWorkspace?.copyPath;
  const jobId = renderedJobId;
  if (!copyPath || !jobId) return;
  try {
    await navigator.clipboard.writeText(copyPath);
    showToast(el.markdownStatus, "已复制工作区路径");
  } catch {
    if (renderedJobId !== jobId || renderedWorkspace?.copyPath !== copyPath) return;
    let copied = false;
    const ta = document.createElement("textarea");
    ta.value = copyPath;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      ta.remove();
    }
    if (copied) {
      showToast(el.markdownStatus, "已复制工作区路径");
    } else {
      el.workspacePath.textContent = copyPath;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el.workspacePath);
      selection?.removeAllRanges();
      selection?.addRange(range);
      showToast(el.markdownStatus, "请按 Ctrl+C 复制路径");
    }
  }
});

el.scopePills.querySelectorAll<HTMLButtonElement>(".scope-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const next = (btn.dataset.scope as "session" | "all") || "session";
    if (next !== viewScope) {
      viewScope = next;
      resetScopeView();
      void fetchSnapshot(false);
    }
  });
});

el.btnClearHistory.addEventListener("click", async () => {
  if (scopePending || clearingHistory) return;
  clearingHistory = true;
  updateClearHistoryButton();
  try {
    const res = await mutateSnapshot("app_clear_history", scopeArgs(), (result, current) => {
      if (current && !result.isError) {
        selectedJobId = null;
        renderedJobId = null;
        renderedJobWhipCount = null;
      }
    });
    if (res?.isError) showToast(el.saveToast, res.content?.[0]?.text || "清除历史失败", true);
  } catch (error) {
    showToast(el.saveToast, String(error), true);
  } finally {
    clearingHistory = false;
    updateClearHistoryButton();
  }
});

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    activeTab = (btn.dataset.tab as DetailTab) || "events";
    updateActiveTab();
    if ((activeTab === "prompts" || activeTab === "response") && initialized && !pendingMutations) {
      void fetchSnapshot(false);
    }
  });
});

el.btnAbortJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId) return;
  const showAbortToast = (message: string, isError: boolean) => {
    const whipToastVisible = renderedJobId === targetId && !el.jobsView.hidden &&
      el.detailCard.style.display !== "none" && el.whipBox.style.display !== "none";
    showToast(whipToastVisible ? el.whipToast : el.markdownStatus, message, isError);
  };
  el.btnAbortJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_abort_job", {
      ...jobActionArgs(targetId),
      ...(renderedJobWhipCount !== null ? { whip_count: renderedJobWhipCount } : {}),
    });
    if (!res) return;
    const isError = Boolean(res.isError);
    showAbortToast(res.content?.[0]?.text || (isError ? "急停失败" : "已发送急停请求"), isError);
  } catch (error) {
    showAbortToast(String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnAbortJob.disabled = false;
  }
});

el.btnDeleteJob.addEventListener("click", async () => {
  const targetId = renderedJobId;
  if (!targetId) return;
  el.btnDeleteJob.disabled = true;
  try {
    const res = await mutateSnapshot("app_delete_job", jobActionArgs(targetId), (result, current) => {
      if (result.isError) return;
      whipDraftByJob.delete(targetId);
      if (current && selectedJobId === targetId) selectedJobId = null;
    });
    if (res?.isError) {
      showToast(el.whipToast, res.content?.[0]?.text || "无法删除", true);
      return;
    }
  } catch (error) {
    showToast(el.whipToast, String(error), true);
  } finally {
    if (renderedJobId === targetId) el.btnDeleteJob.disabled = false;
  }
});

el.whipNote.addEventListener("input", () => {
  if (renderedJobId) whipDraftByJob.set(renderedJobId, el.whipNote.value);
});

el.btnSendWhip.addEventListener("click", async () => {
  const note = el.whipNote.value.trim();
  const targetId = renderedJobId;
  if (!note || !targetId) {
    showToast(el.whipToast, "请先输入整改意见", true);
    return;
  }
  el.btnSendWhip.disabled = true;
  try {
    const res = (await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: currentSnapshot?.selectedJob?.batchId ? "请检查当前 CodeBuddy 批次，用 codebuddy_batch 的 rework 对任务 "+targetId+" 返工："+note : `请调用 CodeBuddy 监工的 codebuddy_whip 工具对会话 ${boundSessionId} 的任务 ${targetId} 抽鞭子返工，具体要求：${note}`,
        },
      ],
    })) as { isError?: boolean } | undefined;
    if (renderedJobId !== targetId) return;
    if (res?.isError) {
      showToast(el.whipToast, "发送被宿主拒绝，内容已保留", true);
      return;
    }
    el.whipNote.value = "";
    whipDraftByJob.delete(targetId);
    showToast(el.whipToast, "已发回对话");
  } catch (e) {
    if (renderedJobId === targetId) showToast(el.whipToast, `发送失败: ${String(e)}`, true);
  } finally {
    if (renderedJobId === targetId) el.btnSendWhip.disabled = false;
  }
});

app.ontoolinput = ({ arguments: args }) => {
  const sid = typeof args?.session_id === "string" && args.session_id.trim() ? args.session_id : null;
  requestedSessionId = sid;
  if (sid && sid !== boundSessionId) {
    resetSessionBinding(null);
  }
  if (sid && sid === boundSessionId && typeof args?.job_id === "string") {
    selectJob(args.job_id);
  }
};

app.ontoolresult = (result) => {
  const sc = result.structuredContent as Pick<Snapshot, "engine" | "settings" | "activeSessionId" | "selectedJob"> | undefined;
  if (result.isError || !sc?.engine || !sc.settings) return;

  const sid = sc.activeSessionId;
  const host = extractHostContextSessionId(app.getHostContext());
  if (host && sid !== host) return;
  if (requestedSessionId && sid !== requestedSessionId) return;
  const bindsSession = sid && sid !== boundSessionId;
  if (bindsSession) {
    resetSessionBinding(sid, sc.selectedJob?.jobId);
  }
  applyMarkdownSettings(sc.settings);
  refreshMarkdownDisplay();
  // Fetch job and board details for the current view.
  if (initialized && (!pendingMutations || bindsSession)) void fetchSnapshot(false);
};

app.onhostcontextchanged = (ctx) => {
  applyHostTheme(ctx);
  const hostSid = extractHostContextSessionId(ctx as Record<string, unknown> | null);
  if (hostSid && hostSid !== boundSessionId) {
    resetSessionBinding(hostSid);
    if (initialized) void fetchSnapshot(false);
  }
};

async function copyOnboardingCommand(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    let copied = false;
    try {
      ta.focus();
      ta.select();
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      ta.remove();
    }
    return copied;
  }
}

el.cliOnboardingCard.addEventListener("click", async (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!button || button.disabled) return;

  const copyRole = button.dataset.copy;
  if (copyRole) {
    const code = el.cliOnboardingCard.querySelector<HTMLElement>(`code[data-cmd="${copyRole}"]`);
    const text = code?.textContent?.trim();
    if (!text) return;
    if (await copyOnboardingCommand(text)) {
      showToast(el.cliOnbToast, `已复制：${text}`);
      const original = button.textContent || "复制";
      button.textContent = "已复制";
      window.setTimeout(() => {
        if (button.textContent === "已复制") button.textContent = original;
      }, 1800);
    } else {
      showToast(el.cliOnbToast, "复制失败，请手动选中命令复制", true);
    }
    return;
  }

  if (button.hasAttribute("data-recheck")) {
    const original = button.textContent || "重新检测";
    button.disabled = true;
    button.textContent = "检测中…";
    el.engineDot.className = "dot busy";
    el.engineText.textContent = "CLI 检测中";
    showToast(el.cliOnbToast, "");
    try {
      const res = await mutateSnapshot("app_recheck_cli", {
        ...scopeArgs(),
        ...(selectedJobId ? { selected_job_id: selectedJobId } : {}),
      });
      if (!res) return;
      if (res.isError) {
        showToast(el.cliOnbToast, res.content?.[0]?.text || "重新检测失败，请稍后重试", true);
      } else {
        showToast(el.cliOnbToast, "已完成检测");
      }
      if (currentSnapshot) renderEngineStatus(currentSnapshot);
    } catch (error) {
      const raw = String(error);
      const staleServer = /app_recheck_cli.*not found|not found.*app_recheck_cli|unknown tool/i.test(raw);
      showToast(
        el.cliOnbToast,
        staleServer
          ? "后端 MCP 服务尚未重载，暂不支持重新检测。请在插件管理关闭再开启 CodeBuddy 监工 或重载窗口后再试。"
          : `重新检测失败：${raw}`,
        true,
      );
      if (currentSnapshot) renderEngineStatus(currentSnapshot);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }
});

async function init() {
  renderUpdate(null);
  renderCredits(null);
  updateActiveTab();
  renderSessionPicker();
  updateScopeUi();
  syncSettingsUi();
  syncMarkdownUi();
  updateClearHistoryButton();
  renderBoard(currentSnapshot);
  try {
    await app.connect();
  } catch (error) {
    el.engineDot.className = "dot error";
    el.engineText.textContent = "连接失败";
    el.engineError.style.display = "block";
    el.engineError.textContent = `连接宿主失败：${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  const hostCtx = app.getHostContext();
  applyHostTheme(hostCtx);
  const hostSid = extractHostContextSessionId(hostCtx as Record<string, unknown> | null);
  if (hostSid && !boundSessionId) {
    resetSessionBinding(hostSid);
  }
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  canSendMessage = Boolean(caps && (caps.message || caps.sendMessage));
  initialized = true;
  void fetchSnapshot(false);
}

void init();

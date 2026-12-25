import { StringDecoder } from "node:string_decoder";
import { sliceTailSurrogateSafe } from "./job-store.mjs";

export function shorten(text, max = 280) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

export function createLineSplitter(onLine, { maxBytes = 8 * 1024 * 1024, onOverflow } = {}) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let dropping = false;

  function emitLine(raw) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim()) onLine(line);
  }

  function drain() {
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      emitLine(line);
    }
    if (!dropping && buf.length > maxBytes) {
      dropping = true;
      buf = "";
      onOverflow?.();
    }
  }

  return {
    push(chunk) {
      const s = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (!s) return;
      if (dropping) {
        const nl = s.indexOf("\n");
        if (nl === -1) return;
        dropping = false;
        buf = s.slice(nl + 1);
      } else {
        buf += s;
      }
      drain();
    },
    flush() {
      const rest = buf + decoder.end();
      buf = "";
      if (!dropping && rest.trim()) emitLine(rest);
      dropping = false;
    },
  };
}

export function normalizeToolCall(name, input) {
  if (name === "DeferExecuteTool" && input && typeof input.toolName === "string") {
    const params = input.params && typeof input.params === "object" && !Array.isArray(input.params) ? input.params : {};
    return { realName: input.toolName, params };
  }
  return { realName: String(name || "tool"), params: input && typeof input === "object" ? input : {} };
}

export function describeToolUse(name, input) {
  const { realName, params } = normalizeToolCall(name, input);
  if (realName === "Bash" || realName === "PowerShell") {
    return { type: "cmd", text: `$ ${shorten(params.command || params.description || "", 500)}` };
  }
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(realName)) {
    return { type: "patch", text: `${realName}: ${params.file_path || params.filePath || params.notebook_path || "(未知路径)"}` };
  }
  if (["Read", "Glob", "Grep"].includes(realName)) {
    return { type: "search", text: `${realName}: ${shorten(params.file_path || params.pattern || params.path || "", 220)}` };
  }
  const shortName = realName
    .replace(/^mcp__codebuddy_board__/, "黑板·")
    .replace(/^mcp__/, "");
  return { type: "tool", text: `${shortName} ${shorten(JSON.stringify(params), 220)}`.trim() };
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b && typeof b.text === "string" ? b.text : JSON.stringify(b))).join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

export function extractToolResultInfo(userEvent) {
  const raw = userEvent?.message?.content;
  const list = Array.isArray(raw) ? raw : [{ type: "tool_result", content: raw, is_error: false }];
  const out = [];
  for (const item of list) {
    if (!item || (item.type && item.type !== "tool_result")) continue;
    const isError = Boolean(item.is_error ?? item.isError);
    const text = contentToText(item.content).slice(0, 2000);
    const isPermissionDenial = isError &&
      /permission to use .* has been denied|permission denied|tool execution denied|permission to use .*denied/i.test(text);
    out.push({
      toolUseId: item.tool_use_id || item.toolUseId,
      isError,
      text,
      isPermissionDenial,
    });
  }
  return out;
}

export function resolveTurnOutcome(resultObj, { cancelRequested = false, cancelReason = "", accumulatedText = "", stderrTail = "" } = {}) {
  const cappedAccum = sliceTailSurrogateSafe(accumulatedText, 32000);
  if (cancelRequested) {
    const reason = (typeof cancelReason === "string" && cancelReason.trim()) || "任务已被中止";
    return { status: "aborted", error: reason, response: cappedAccum, eventType: "abort" };
  }
  if (!resultObj) {
    const msg = shorten(stderrTail || "CodeBuddy 子进程未返回 result 事件就退出了", 1200);
    return { status: "failed", error: msg, response: cappedAccum, eventType: "error" };
  }
  const response = (typeof resultObj.result === "string" && resultObj.result.trim())
    ? resultObj.result
    : cappedAccum;
  const failed = resultObj.is_error === true || resultObj.subtype !== "success";
  if (failed) {
    const errs = Array.isArray(resultObj.errors) ? resultObj.errors.filter(Boolean) : [];
    const detail = [...errs, response, stderrTail].filter((s) => typeof s === "string" && s.trim()).join(" · ");
    return {
      status: "failed",
      error: shorten(detail || `CodeBuddy 执行失败 (${resultObj.subtype || "unknown"})`, 1200),
      response,
      eventType: "error",
    };
  }
  return { status: "completed", error: undefined, response, eventType: "done" };
}

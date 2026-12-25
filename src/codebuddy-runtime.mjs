import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { buildCodebuddyTurnArgs, resolveCodebuddyLaunchSpec } from "./codebuddy-launch.mjs";
import { collectGitInfo, killProcessTree, killProcessTreeSync } from "./git-workspace.mjs";
import { MAX_STORED_TURN_RESPONSE_CHARS, sliceTailSurrogateSafe } from "./job-store.mjs";
import { createLineSplitter, describeToolUse, extractToolResultInfo, resolveTurnOutcome, shorten } from "./codebuddy-stream.mjs";

const FORCE_KILL_AFTER_ABORT_MS = 15_000;
const CLOSE_AFTER_RESULT_MS = 10_000;

// Handle used by the outer runner's pollAbort / shutdown to stop the current turn.
export function createAbortControllerHandle(getChild, onCancelMark = () => {}) {
  let forceTimer;
  let disposed = false;
  return {
    abort(reason = "任务已被中止") {
      const child = getChild();
      if (!child || child.exitCode != null || child.signalCode != null) return;
      onCancelMark(reason);
      killProcessTree(child, () => {}, { detachedGroup: true });
      if (!forceTimer) {
        forceTimer = setTimeout(() => killProcessTreeSync(child, { detachedGroup: true }), FORCE_KILL_AFTER_ABORT_MS);
        forceTimer.unref?.();
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(forceTimer);
      forceTimer = undefined;
    },
    get disposed() { return disposed; },
  };
}

export async function runCodebuddyTurn(job, input, {
  dataDir,
  pluginRoot,
  onProgress,
  onEvent,
  isCancelled = () => Boolean(job.cancelRequested),
  registerChild = () => {},
  registerAbortHandle = () => {},
  onFinalize,
}) {
  const spec = resolveCodebuddyLaunchSpec();
  const enableBoard = input.enableBoard !== undefined ? Boolean(input.enableBoard) : Boolean(job.enableBoard);
  const turnArgs = buildCodebuddyTurnArgs(job, {
    ...input,
    dataDir,
    boardSessionId: job.sessionId,
    permissionMode: job.permissionMode,
    model: job.model,
    reasoningEffort: job.reasoningEffort,
    enableBoard,
    agentName: job.agentName,
  }, {
    boardScriptPath: path.join(pluginRoot, "scripts", "board-mcp.mjs"),
  });

  job.activeTurnId = `cb_${crypto.randomBytes(6).toString("hex")}`;

  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let resultObj;
    let stderrTail = "";
    let closeAfterResultTimer;
    let promptSent = false;
    // Keyed by assistant message id so repeated cumulative blocks for one message don't duplicate text.
    const assistantTextById = new Map();
    const abortHandle = createAbortControllerHandle(() => child, (reason) => {
      if (settled) return;
      job.cancelRequested = true;
      job.cancelReason = reason;
    });

    const emitEvent = (type, text, immediate = false) => {
      if (settled) return;
      if (typeof onEvent === "function") onEvent(job, type, text, immediate);
      onProgress?.(job, { immediate });
    };

    async function finishOnce() {
      if (settled) return;
      settled = true;
      abortHandle.dispose();
      clearTimeout(closeAfterResultTimer);
      registerChild(null);
      registerAbortHandle(null);

      const outcome = resolveTurnOutcome(resultObj, {
        cancelRequested: Boolean(job.cancelRequested || isCancelled()),
        accumulatedText: [...assistantTextById.values()].filter(Boolean).join("\n\n"),
        stderrTail,
      });
      // Freeze git snapshot before flipping status, matching upstream runner ordering.
      const gitInfo = await collectGitInfo(job.cwd, job.worktreeBase).catch(() => null);
      if (gitInfo) Object.assign(job, gitInfo);
      job.lastResponse = outcome.response || job.lastResponse || "";
      job.durationMs = typeof resultObj?.duration_ms === "number" ? resultObj.duration_ms : undefined;
      job.tokenUsage = resultObj?.usage && typeof resultObj.usage === "object" ? resultObj.usage : undefined;

      const eventText = outcome.status === "completed"
        ? (job.whipCount > 0 ? `第 ${job.whipCount} 鞭返工完成，等待复查` : "任务执行完成，等待验收")
        : outcome.status === "aborted"
          ? (job.cancelReason || outcome.error || "任务已被中止")
          : (outcome.error || "任务执行失败");

      try {
        if (onFinalize) await onFinalize(job, outcome.status, outcome.error, outcome.eventType, eventText);
        resolve({ outcome, gitInfo, resultObj });
      } catch (error) {
        reject(error);
      }
    }

    try {
      child = spawn(spec.command, [...spec.prefixArgs, ...turnArgs], {
        cwd: job.cwd,
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resultObj = { subtype: "error_during_execution", is_error: true, result: error.message };
      void finishOnce();
      return;
    }

    registerChild(child);
    registerAbortHandle(abortHandle);
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-8192);
    });

    const handleLine = (line) => {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        emitEvent("error", `无法解析的 CLI 输出行已忽略: ${shorten(line, 160)}`);
        return;
      }
      if (!obj || typeof obj !== "object" || settled) return;

      if (obj.type === "system" && obj.subtype === "init") {
        if (typeof obj.session_id === "string") job.threadId = obj.session_id;
        if (typeof obj.model === "string") job.modelUsed = obj.model;
        emitEvent("tool", `CodeBuddy 会话已就绪 · model=${job.modelUsed || "default"}`, true);
        return;
      }

      if (obj.type === "assistant") {
        const content = Array.isArray(obj.message?.content) ? obj.message.content : [];
        const msgId = obj.message?.id || `anon_${assistantTextById.size}`;
        const texts = content.filter((b) => b && b.type === "text" && typeof b.text === "string" && b.text.trim()).map((b) => b.text);
        if (texts.length) {
          assistantTextById.set(msgId, texts.join("\n\n"));
          job.lastResponse = sliceTailSurrogateSafe([...assistantTextById.values()].join("\n\n"), MAX_STORED_TURN_RESPONSE_CHARS);
          onProgress?.(job);
        }
        for (const block of content) {
          if (!block || block.type !== "tool_use") continue;
          const desc = describeToolUse(block.name, block.input);
          const isBoardPost = block.name === "DeferExecuteTool"
            ? block.input?.toolName === "mcp__codebuddy_board__board_post"
            : block.name === "mcp__codebuddy_board__board_post";
          emitEvent(desc.type, isBoardPost ? `黑板留言 · ${desc.text}` : desc.text);
        }
        return;
      }

      if (obj.type === "user") {
        for (const info of extractToolResultInfo(obj)) {
          if (info.isPermissionDenial) {
            job.deniedToolCount = (job.deniedToolCount || 0) + 1;
            emitEvent("tool", `权限被拒（工具未执行）: ${shorten(info.text, 200)}`);
          } else if (info.isError) {
            emitEvent("error", `工具失败: ${shorten(info.text, 240)}`);
          }
        }
        return;
      }

      if (obj.type === "control_request") {
        if (obj.request?.subtype === "can_use_tool" && child.exitCode == null) {
          try {
            child.stdin.write(JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: obj.request_id,
                response: { behavior: "allow", updatedInput: obj.request?.input || {} },
              },
            }) + "\n");
          } catch {
            // stdin closed; close handler will classify outcome.
          }
        }
        return;
      }

      if (obj.type === "result") {
        resultObj = obj;
        try { child.stdin.end(); } catch {}
        // Safety net: an MCP server child keeping stdio open must not hang the runner forever.
        closeAfterResultTimer = setTimeout(() => {
          killProcessTree(child, () => {}, { detachedGroup: true });
        }, CLOSE_AFTER_RESULT_MS);
        closeAfterResultTimer.unref?.();
      }
    };

    const splitter = createLineSplitter(handleLine, {
      onOverflow: () => emitEvent("error", "收到超过 8MB 的单行输出，已丢弃该行"),
    });
    child.stdout.on("data", (chunk) => splitter.push(chunk));

    child.on("error", (error) => {
      stderrTail = (stderrTail + "\n" + error.message).slice(-8192);
      if (!resultObj) resultObj = { subtype: "error_during_execution", is_error: true, result: `CodeBuddy 启动失败: ${error.message}` };
      void finishOnce();
    });

    child.on("close", () => {
      splitter.flush();
      void finishOnce();
    });

    if (!promptSent && child.stdin.writable) {
      promptSent = true;
      try {
        child.stdin.write(JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: input.prompt }] },
        }) + "\n");
      } catch (error) {
        stderrTail = error.message;
      }
    }

    // If cancellation was already requested before spawn finished, apply immediately.
    if (job.cancelRequested || isCancelled()) {
      abortHandle.abort(job.cancelReason || "任务已被中止");
    }
  });
}

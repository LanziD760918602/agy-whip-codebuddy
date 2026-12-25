import test from "node:test";
import assert from "node:assert/strict";
import {
  createLineSplitter,
  normalizeToolCall,
  describeToolUse,
  extractToolResultInfo,
  resolveTurnOutcome,
} from "../src/codebuddy-stream.mjs";

test("line splitter handles split chunks, CRLF, multi-byte utf8 splits and oversized line recovery", () => {
  const lines = [];
  let overflows = 0;
  const s = createLineSplitter((l) => lines.push(l), { maxBytes: 80, onOverflow: () => overflows++ });

  const s1 = JSON.stringify({ type: "system", text: "中文测试" });
  const bytes = Buffer.from(s1 + "\r\n", "utf8");
  // feed byte by byte to split multibyte characters across chunks
  for (const b of bytes) s.push(Buffer.from([b]));
  assert.deepEqual(lines, [s1]);

  // oversized line then recovery on next line in same push
  s.push("x".repeat(120));
  assert.equal(overflows, 1);
  s.push("more overflow chars\n{\"ok\":1}\n{\"ok\":2}\n");
  assert.deepEqual(lines, [s1, '{"ok":1}', '{"ok":2}']);

  s.push('{"partial":');
  s.push("true}\n");
  assert.equal(lines[lines.length - 1], '{"partial":true}');
});

test("normalizeToolCall unwraps DeferExecuteTool MCP calls", () => {
  assert.deepEqual(
    normalizeToolCall("DeferExecuteTool", { toolName: "mcp__codebuddy_board__board_post", params: { body: "hi" } }),
    { realName: "mcp__codebuddy_board__board_post", params: { body: "hi" } },
  );
  assert.deepEqual(normalizeToolCall("Bash", { command: "ls" }), { realName: "Bash", params: { command: "ls" } });
});

test("describeToolUse maps tool calls to codex-compatible UI event types", () => {
  assert.equal(describeToolUse("Bash", { command: "npm test" }).type, "cmd");
  assert.ok(describeToolUse("PowerShell", { command: "dir" }).text.includes("dir"));
  assert.equal(describeToolUse("Write", { file_path: "/a/b.txt", content: "x" }).type, "patch");
  assert.equal(describeToolUse("Edit", { file_path: "/a/b.ts" }).type, "patch");
  assert.equal(describeToolUse("Read", { file_path: "/a/b.ts" }).type, "search");
  assert.equal(describeToolUse("Grep", { pattern: "foo" }).type, "search");

  const board = describeToolUse("DeferExecuteTool", { toolName: "mcp__codebuddy_board__board_post", params: { body: "hi" } });
  assert.equal(board.type, "tool");
  assert.ok(board.text.includes("board_post") && board.text.includes("hi"), board.text);
  assert.ok(!board.text.startsWith("DeferExecuteTool"), "must unwrap DeferExecuteTool display name");
});

test("extractToolResultInfo parses tool_result content and detects permission denials missed by result.permission_denials", () => {
  const ev = {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "Error: Permission to use ExitPlanMode has been denied." }] },
        { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: '{"seq":1}' }] },
        { type: "tool_result", tool_use_id: "t3", is_error: true, content: "boom exit 1" },
      ],
    },
  };
  const out = extractToolResultInfo(ev);
  assert.equal(out.length, 3);
  assert.equal(out[0].isError, true);
  assert.equal(out[0].isPermissionDenial, true);
  assert.ok(out[0].text.includes("ExitPlanMode"));
  assert.equal(out[1].isError, false);
  assert.equal(out[1].isPermissionDenial, false);
  assert.equal(out[1].text, '{"seq":1}');
  assert.equal(out[2].text, "boom exit 1");
});

test("resolveTurnOutcome classifies by result payload and never trusts zero exit code alone", () => {
  const ok = resolveTurnOutcome({ is_error: false, subtype: "success", result: "完成" }, { accumulatedText: "早前回复" });
  assert.deepEqual([ok.status, ok.response], ["completed", "完成"]);

  // Probe 1 regression: is_error true, empty result text, exit code was 0
  const failed = resolveTurnOutcome(
    { is_error: true, subtype: "error_during_execution", errors: ["auth failed"] },
    { accumulatedText: "Authentication required. Please use /login" },
  );
  assert.equal(failed.status, "failed");
  assert.ok(failed.error.includes("Authentication required") || failed.error.includes("auth failed"));

  const noResult = resolveTurnOutcome(null, { accumulatedText: "partial", stderrTail: "crash trace" });
  assert.equal(noResult.status, "failed");
  assert.ok(noResult.error.includes("crash trace"));

  const aborted = resolveTurnOutcome({ is_error: false, subtype: "success", result: "ignored" }, { cancelRequested: true });
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.eventType, "abort");
  assert.equal(aborted.error, "任务已被中止");

  const customAbort = resolveTurnOutcome(null, { cancelRequested: true, cancelReason: "用户要求立即收尾" });
  assert.equal(customAbort.status, "aborted");
  assert.equal(customAbort.error, "用户要求立即收尾");
});

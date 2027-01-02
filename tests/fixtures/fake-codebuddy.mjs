// Test fixture emulating `codebuddy -p --input-format stream-json --output-format stream-json`.
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function argAfter(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

if (args.includes("--help")) {
  console.log("Usage: fake-codebuddy [options]");
  console.log("  --model <model>  Model to use. Currently supported: (fake-official, custom-local:fake-local)");
  process.exit(0);
}

const isResume = args.includes("--resume");
const sid = argAfter("--resume") || argAfter("--session-id") || "fake-session";
const permFlag = argAfter("--permission-mode") || "auto";

let stdinBuf = "";
const lineHandlers = new Set();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let idx;
  while ((idx = stdinBuf.indexOf("\n")) !== -1) {
    const line = stdinBuf.slice(0, idx);
    stdinBuf = stdinBuf.slice(idx + 1);
    for (const h of [...lineHandlers]) h(line);
  }
});
const nextLine = () => new Promise((resolve) => {
  const handler = (line) => {
    lineHandlers.delete(handler);
    resolve(line);
  };
  lineHandlers.add(handler);
});
process.stdin.resume();

let prompt = "";
if (process.env.FAKE_CB_PROMPT_FILE) {
  prompt = fs.readFileSync(process.env.FAKE_CB_PROMPT_FILE, "utf8");
} else {
  const raw = await nextLine();
  try {
    prompt = JSON.parse(raw).message.content[0].text;
  } catch {
    prompt = raw;
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

emit({ type: "system", subtype: "init", session_id: sid, model: "fake-model", cwd: process.cwd() });

if (prompt.includes("HANG_UNTIL_ABORT")) {
  let n = 0;
  setInterval(() => {
    n += 1;
    emit({ type: "assistant", message: { id: "m_" + n, content: [{ type: "text", text: "tick " + n }] } });
  }, 300);
} else if (prompt.includes("MOCK_FAIL")) {
  emit({ type: "assistant", message: { id: "m_err", content: [{ type: "text", text: "mock error happened" }] } });
  emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sid, num_turns: 1 });
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
} else if (prompt.includes("CONTROL_REQUEST_PROBE")) {
  const byId = {};
  lineHandlers.add((line) => {
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj?.type === "control_response" && obj.response?.request_id) {
      byId[obj.response.request_id] = obj.response;
      if (byId.req_can && byId.req_other) {
        const summary = `can=${byId.req_can.response?.behavior || "?"} other=${byId.req_other.subtype || "?"}`;
        emit({ type: "result", subtype: "success", is_error: false, result: summary, session_id: sid, num_turns: 1, duration_ms: 50, usage: { input_tokens: 5, output_tokens: 2 } });
        process.stdin.on("end", () => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref();
      }
    }
  });
  emit({
    type: "control_request",
    request_id: "req_can",
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo probe" } },
  });
  emit({
    type: "control_request",
    request_id: "req_other",
    request: { subtype: "list_unknown_tools_probe" },
  });
  setTimeout(() => process.exit(3), 8000).unref();
} else if (prompt.includes("MULTI_BLOCK_TEXT")) {
  emit({ type: "system", subtype: "usage_update", usage: { input_tokens: 11, output_tokens: 3 } });
  emit({
    type: "assistant",
    message: {
      id: "msg_same",
      content: [
        { type: "thinking", thinking: "先推理一下整体结构，看看有没有边界问题" },
        { type: "text", text: "第一段文本" },
      ],
    },
  });
  emit({ type: "assistant", message: { id: "msg_same", content: [{ type: "text", text: "第二段独立文本" }] } });
  emit({
    type: "assistant",
    message: { id: "msg_same", content: [{ type: "text", text: "第一段文本\n\n第二段独立文本\n\n第三段收尾" }] },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "最终结果：三段齐全",
    session_id: sid,
    num_turns: 1,
    duration_ms: 456,
    usage: { input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 4, cache_creation_input_tokens: 6 },
  });
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
} else {
  const reply = (isResume ? "whip reply for: " : "fake reply for: ") + prompt.slice(0, 20);
  const slot = prompt.match(/WRITE_CASE_(\d+)/);
  if(slot) fs.writeFileSync("task"+slot[1]+".txt","ok\n");
  if(prompt.includes("CHECK_TASK0")&&!fs.existsSync("task0.txt")) process.exit(2);
  if(prompt.includes("CHECK_DELIVERY")&&!fs.existsSync("brand-new-file.txt")) process.exit(2);
  if (prompt.includes("WRITE_UNTRACKED")) {
    fs.writeFileSync(path.join(process.cwd(), "brand-new-file.txt"), "brand new content\n", "utf8");
    const trackedFile = path.join(process.cwd(), "tracked.txt");
    if (fs.existsSync(trackedFile)) fs.appendFileSync(trackedFile, "extra line from fake cli\n", "utf8");
  }
  emit({
    type: "assistant",
    message: {
      id: "m1",
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } },
        { type: "text", text: reply },
      ],
    },
  });
  emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "hi" }] }] } });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: reply,
    session_id: sid,
    num_turns: 1,
    duration_ms: 123,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

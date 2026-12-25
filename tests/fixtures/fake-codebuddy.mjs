// Test fixture emulating `codebuddy -p --input-format stream-json --output-format stream-json`.
import fs from "node:fs";

const args = process.argv.slice(2);
function argAfter(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const isResume = args.includes("--resume");
const sid = argAfter("--resume") || argAfter("--session-id") || "fake-session";

let prompt = "";
if (process.env.FAKE_CB_PROMPT_FILE) {
  prompt = fs.readFileSync(process.env.FAKE_CB_PROMPT_FILE, "utf8");
} else {
  const buf = await new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) {
        process.stdin.pause();
        resolve(data);
      }
    });
    process.stdin.on("end", () => resolve(data));
  });
  try {
    prompt = JSON.parse(buf.split("\n")[0]).message.content[0].text;
  } catch {
    prompt = buf;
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
  // Reproduce real CLI quirk: exit code 0 even on failure, only after stdin ends.
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
} else {
  const reply = (isResume ? "whip reply for: " : "fake reply for: ") + prompt.slice(0, 20);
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
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

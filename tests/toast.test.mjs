import test from "node:test";
import assert from "node:assert/strict";
import { createToastController } from "../src/ui/toast.ts";

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  return {
    scheduler: {
      setTimeout(fn, ms) {
        const id = nextId++;
        tasks.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout(id) {
        tasks.delete(id);
      },
    },
    advance(ms) {
      now += ms;
      while (true) {
        let earliestId = null;
        let earliestTask = null;
        for (const [id, task] of tasks.entries()) {
          if (task.at <= now && (!earliestTask || task.at < earliestTask.at)) {
            earliestId = id;
            earliestTask = task;
          }
        }
        if (!earliestTask) break;
        tasks.delete(earliestId);
        earliestTask.fn();
      }
    },
    pendingCount() {
      return tasks.size;
    },
  };
}

function createFakeNode() {
  const classes = new Set();
  return {
    textContent: "",
    classList: {
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) classes.delete(token);
          else classes.add(token);
        } else if (force) {
          classes.add(token);
        } else {
          classes.delete(token);
        }
      },
      contains(token) {
        return classes.has(token);
      },
    },
  };
}

test("rapid repeated identical toasts reset timer instead of being wiped early by stale timeout", () => {
  const clock = createFakeClock();
  const showToast = createToastController(clock.scheduler, 3500);
  const node = createFakeNode();

  showToast(node, "已保存，下一单生效");
  assert.equal(node.textContent, "已保存，下一单生效");

  // User clicks another option 3.2s later, showing the exact same message.
  clock.advance(3200);
  showToast(node, "已保存，下一单生效");
  assert.equal(clock.pendingCount(), 1);

  // Old timer would have fired at t=3500ms; new toast must stay visible!
  clock.advance(500);
  assert.equal(node.textContent, "已保存，下一单生效");

  // Still visible just before full 3500ms from the second click (t=6699ms).
  clock.advance(2999);
  assert.equal(node.textContent, "已保存，下一单生效");

  // Clears cleanly at exact t=6700ms (3500ms after second toast).
  clock.advance(1);
  assert.equal(node.textContent, "");
  assert.equal(clock.pendingCount(), 0);
});

test("persistent transition toast (durationMs=0) stays until overwritten by result", () => {
  const clock = createFakeClock();
  const showToast = createToastController(clock.scheduler, 3500);
  const node = createFakeNode();

  showToast(node, "保存中…", false, 0);
  assert.equal(clock.pendingCount(), 0);

  clock.advance(10_000);
  assert.equal(node.textContent, "保存中…");

  showToast(node, "保存失败", true);
  assert.equal(node.textContent, "保存失败");
  assert.equal(node.classList.contains("err"), true);

  clock.advance(3499);
  assert.equal(node.textContent, "保存失败");
  clock.advance(1);
  assert.equal(node.textContent, "");
  assert.equal(node.classList.contains("err"), false);
});

test("manual empty clear cancels pending timer and never interferes with subsequent toasts", () => {
  const clock = createFakeClock();
  const showToast = createToastController(clock.scheduler, 3500);
  const node = createFakeNode();

  showToast(node, "已保存，下一单生效");
  clock.advance(2000);
  showToast(node, "");
  assert.equal(node.textContent, "");
  assert.equal(clock.pendingCount(), 0);

  clock.advance(1000);
  showToast(node, "已保存，下一单生效");
  clock.advance(1000);
  assert.equal(node.textContent, "已保存，下一单生效");
});

test("multiple toast nodes keep completely independent timers", () => {
  const clock = createFakeClock();
  const showToast = createToastController(clock.scheduler, 3500);
  const saveNode = createFakeNode();
  const boardNode = createFakeNode();

  showToast(saveNode, "已保存，下一单生效");
  clock.advance(2000);
  showToast(boardNode, "黑板已更新");

  clock.advance(1500);
  assert.equal(saveNode.textContent, "");
  assert.equal(boardNode.textContent, "黑板已更新");

  clock.advance(2000);
  assert.equal(boardNode.textContent, "");
});

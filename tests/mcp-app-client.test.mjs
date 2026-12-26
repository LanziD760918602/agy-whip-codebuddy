import test from "node:test";
import assert from "node:assert/strict";
import { App, applyDocumentTheme, applyHostStyleVariables } from "../src/ui/mcp-app-client.ts";

function setupMockHost(t) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };

  const listeners = new Set();
  const received = [];
  const style = {
    colorScheme: "",
    height: "",
    props: {},
    setProperty(key, value) {
      this.props[key] = String(value);
    },
  };
  const documentElement = {
    attrs: {},
    style,
    setAttribute(key, value) {
      this.attrs[key] = String(value);
    },
    getBoundingClientRect() {
      return { height: 640.2 };
    },
  };

  const observers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(el) {
      this.observed.push(el);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const parent = {
    postMessage(message) {
      received.push(structuredClone(message));
    },
  };

  globalThis.window = {
    parent,
    innerWidth: 420,
    addEventListener(type, fn) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") listeners.delete(fn);
    },
  };
  globalThis.document = { documentElement, body: {} };
  globalThis.ResizeObserver = MockResizeObserver;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

  const apps = [];
  t.after(() => {
    for (const app of apps) app.close();
    for (const key of Object.keys(prev)) {
      if (prev[key] === undefined) delete globalThis[key];
      else globalThis[key] = prev[key];
    }
  });

  return {
    received,
    observers,
    apps,
    style,
    documentElement,
    emit(data, source = parent) {
      for (const fn of [...listeners]) fn({ source, data: structuredClone(data) });
    },
    findRequest(method) {
      return received.find((m) => m.method === method && m.id !== undefined);
    },
  };
}

async function connectApp(t, host, appOptions = { autoResize: false }) {
  const app = new App({ name: "monitor", version: "0.1.0" }, { message: { text: {} } }, appOptions);
  host.apps.push(app);
  const connecting = app.connect();
  const initReq = host.findRequest("ui/initialize");
  assert.ok(initReq, "expected ui/initialize request");
  host.emit({
    jsonrpc: "2.0",
    id: initReq.id,
    result: {
      hostCapabilities: { openLinks: {} },
      hostInfo: { name: "mock-host", version: "1.0.0" },
      hostContext: { theme: "dark", locale: "zh-CN" },
    },
  });
  await connecting;
  return app;
}

test("handshake sends ui/initialize (2026-01-26) and ui/notifications/initialized", async (t) => {
  const host = setupMockHost(t);
  const app = await connectApp(t, host);

  const initReq = host.findRequest("ui/initialize");
  assert.equal(initReq.jsonrpc, "2.0");
  assert.equal(initReq.params.protocolVersion, "2026-01-26");
  assert.deepEqual(initReq.params.appInfo, { name: "monitor", version: "0.1.0" });
  assert.deepEqual(initReq.params.appCapabilities, { message: { text: {} } });

  const initedIdx = host.received.findIndex((m) => m.method === "ui/notifications/initialized");
  assert.ok(initedIdx > host.received.indexOf(initReq));
  assert.equal("id" in host.received[initedIdx], false);

  assert.deepEqual(app.getHostCapabilities(), { openLinks: {} });
  assert.deepEqual(app.getHostContext(), { theme: "dark", locale: "zh-CN" });
});

test("callServerTool / sendMessage / openLink resolve results with incrementing ids", async (t) => {
  const host = setupMockHost(t);
  const app = await connectApp(t, host);
  const initId = host.findRequest("ui/initialize").id;

  const toolPromise = app.callServerTool({ name: "app_get_snapshot", arguments: { scope: "all" } });
  const toolReq = host.findRequest("tools/call");
  assert.ok(toolReq && toolReq.id !== initId);
  assert.deepEqual(toolReq.params, { name: "app_get_snapshot", arguments: { scope: "all" } });
  const toolResult = { content: [{ type: "text", text: "ok" }], structuredContent: { jobs: [] } };
  host.emit({ jsonrpc: "2.0", id: toolReq.id, result: toolResult });
  assert.deepEqual(await toolPromise, toolResult);

  const msgPromise = app.sendMessage({ role: "user", content: [{ type: "text", text: "hi" }] });
  const msgReq = host.received.filter((m) => m.method === "ui/message").at(-1);
  assert.equal(msgReq.params.role, "user");
  host.emit({ jsonrpc: "2.0", id: msgReq.id, result: { isError: false } });
  assert.deepEqual(await msgPromise, { isError: false });

  const linkPromise = app.openLink({ url: "https://example.com/release" });
  const linkReq = host.received.filter((m) => m.method === "ui/open-link").at(-1);
  assert.deepEqual(linkReq.params, { url: "https://example.com/release" });
  host.emit({ jsonrpc: "2.0", id: linkReq.id, result: {} });
  assert.deepEqual(await linkPromise, {});
});

test("JSON-RPC error responses reject with error message and code", async (t) => {
  const host = setupMockHost(t);
  const app = await connectApp(t, host);

  const pending = app.callServerTool({ name: "missing_tool", arguments: {} });
  const assertion = assert.rejects(pending, (err) => {
    assert.match(err.message, /Method not found: missing_tool/);
    assert.equal(err.code, -32602);
    return true;
  });
  const req = host.findRequest("tools/call");
  host.emit({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Method not found: missing_tool" } });
  await assertion;

  // Late duplicate response for an already-settled id is ignored.
  host.emit({ jsonrpc: "2.0", id: req.id, result: { late: true } });
});

test("ping auto-replies and close() stops listening / rejects pending requests", async (t) => {
  const host = setupMockHost(t);
  const app = await connectApp(t, host);

  host.emit({ jsonrpc: "2.0", id: 777, method: "ping" });
  assert.ok(host.received.some((m) => m.id === 777 && m.result && m.method === undefined));

  const inflight = app.callServerTool({ name: "app_get_snapshot" });
  const rejected = assert.rejects(inflight, /App closed/);
  app.close();
  await rejected;

  host.emit({ jsonrpc: "2.0", id: 778, method: "ping" });
  assert.equal(host.received.some((m) => m.id === 778 && m.result), false);
});

test("ontoolinput / ontoolresult / onhostcontextchanged callbacks, context merge and source filtering", async (t) => {
  const host = setupMockHost(t);
  const app = await connectApp(t, host);

  const inputs = [];
  const results = [];
  const contexts = [];
  app.ontoolinput = (params) => inputs.push(params);
  app.ontoolresult = (params) => results.push(params);
  app.onhostcontextchanged = (params) => contexts.push(params);

  host.emit({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { session_id: "s1" } } });
  host.emit({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { isError: false, structuredContent: { ok: 1 } } });
  host.emit({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });

  // Foreign source and non-JSON-RPC 2.0 messages must be ignored.
  host.emit({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { session_id: "evil" } } }, { fake: true });
  host.emit({ jsonrpc: "1.0", method: "ui/notifications/tool-input", params: { arguments: { session_id: "bad" } } });

  assert.deepEqual(inputs, [{ arguments: { session_id: "s1" } }]);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].structuredContent, { ok: 1 });
  assert.deepEqual(contexts, [{ theme: "light" }]);
  assert.deepEqual(app.getHostContext(), { theme: "light", locale: "zh-CN" });
});

test("applyDocumentTheme / applyHostStyleVariables and default autoResize size-changed notifications", async (t) => {
  const host = setupMockHost(t);

  applyDocumentTheme("dark");
  assert.equal(host.documentElement.attrs["data-theme"], "dark");
  assert.equal(host.style.colorScheme, "dark");
  applyDocumentTheme("light");
  assert.equal(host.documentElement.attrs["data-theme"], "light");
  assert.equal(host.style.colorScheme, "light");

  applyHostStyleVariables({ "--color-background-primary": "#191d24", "--skip-me": undefined });
  assert.equal(host.style.props["--color-background-primary"], "#191d24");
  assert.equal("--skip-me" in host.style.props, false);

  const app = new App({ name: "monitor", version: "0.1.0" });
  host.apps.push(app);
  const connecting = app.connect();
  const initReq = host.findRequest("ui/initialize");
  host.emit({ jsonrpc: "2.0", id: initReq.id, result: { hostCapabilities: {}, hostContext: {} } });
  await connecting;

  await new Promise((resolve) => setTimeout(resolve, 30));
  const sizeMsg = host.received.find((m) => m.method === "ui/notifications/size-changed");
  assert.ok(sizeMsg, "expected ui/notifications/size-changed by default");
  assert.deepEqual(sizeMsg.params, { width: 420, height: 641 });
  assert.equal(host.style.height, "");
  assert.equal(host.observers.length, 1);
  assert.equal(host.observers[0].disconnected, false);

  app.close();
  assert.equal(host.observers[0].disconnected, true);
});

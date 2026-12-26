import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDemoSnapshot, DEMO_RECENT_MODELS } from "./demo-data.mjs";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const DIST_HTML = path.join(ROOT, "dist", "monitor.html");
const ASSETS_DIR = path.join(ROOT, "assets");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const SCENES = [
  { name: "models", file: "preview-models.png", theme: "light", width: 520, height: 700 },
  { name: "monitor", file: "preview-monitor.png", theme: "light", width: 520, height: 1300 },
  { name: "board", file: "preview-board.png", theme: "dark", width: 520, height: 1080 },
];

function findBrowserExecutable() {
  const envOverride = process.env.PREVIEW_BROWSER_PATH?.trim();
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "未找到可用的 Edge/Chrome 浏览器。请安装 Edge/Chrome 或通过环境变量 PREVIEW_BROWSER_PATH 指定浏览器可执行文件路径。"
  );
}

function renderHostHarnessHtml(scene, snapshot) {
  const payload = JSON.stringify({
    scene: scene.name,
    theme: scene.theme,
    snapshot,
    recentModels: DEMO_RECENT_MODELS,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${scene.theme === "dark" ? "#0f1116" : "#f7f7f8"}; }
    iframe { display: block; width: 100%; height: 100%; border: 0; }
  </style>
</head>
<body>
  <iframe id="app-frame" src="/monitor.html"></iframe>
  <script>
    const CONFIG = ${payload};
    try {
      window.localStorage.setItem("cb-overseer:recent-models", JSON.stringify(CONFIG.recentModels));
    } catch {}

    const frame = document.getElementById("app-frame");
    let postSceneApplied = false;

    function applySceneActions() {
      if (postSceneApplied) return;
      const doc = frame.contentDocument;
      if (!doc) return;
      if (CONFIG.scene === "models") {
        const trigger = doc.getElementById("model-trigger");
        const dropdown = doc.getElementById("model-dropdown");
        if (trigger && dropdown && dropdown.hidden) {
          trigger.click();
          const search = doc.getElementById("model-search");
          if (search) search.blur();
        }
      } else if (CONFIG.scene === "board") {
        const btn = doc.getElementById("view-board");
        if (btn && btn.getAttribute("aria-pressed") !== "true") {
          btn.click();
        }
      }
      postSceneApplied = true;
    }

    window.addEventListener("message", (event) => {
      if (event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;

      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "preview-harness", version: "1.0.0" },
            hostCapabilities: { message: {}, openLinks: {}, serverTools: {} },
            hostContext: { theme: CONFIG.theme },
          },
        }, "*");
        return;
      }

      if (msg.method === "tools/call") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "ok" }],
            structuredContent: CONFIG.snapshot,
          },
        }, "*");
        setTimeout(applySceneActions, 80);
        return;
      }
    });
  </script>
</body>
</html>`;
}

async function main() {
  if (!fs.existsSync(DIST_HTML)) {
    console.log("dist/monitor.html 不存在，先执行构建...");
    execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-ui.mjs")], { cwd: ROOT, stdio: "inherit" });
  }

  const browser = findBrowserExecutable();
  const monitorHtml = fs.readFileSync(DIST_HTML, "utf8");
  const snapshots = Object.fromEntries(
    SCENES.map((s) => [s.name, createDemoSnapshot({ version: PKG.version, scene: s.name })]),
  );

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/monitor.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(monitorHtml);
      return;
    }
    const sceneName = url.searchParams.get("scene") || "monitor";
    const scene = SCENES.find((s) => s.name === sceneName) || SCENES[1];
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderHostHarnessHtml(scene, snapshots[scene.name]));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  fs.mkdirSync(ASSETS_DIR, { recursive: true });

  try {
    for (const scene of SCENES) {
      const outPath = path.join(ASSETS_DIR, scene.file);
      const targetUrl = `http://127.0.0.1:${port}/?scene=${scene.name}`;
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-preview-browser-"));
      try {
        await execFileAsync(browser, [
          "--headless=new",
          `--user-data-dir=${profileDir}`,
          "--disable-gpu",
          "--disable-extensions",
          "--disable-background-networking",
          "--hide-scrollbars",
          "--no-first-run",
          "--no-default-browser-check",
          "--force-device-scale-factor=2",
          `--window-size=${scene.width},${scene.height}`,
          "--virtual-time-budget=1800",
          `--screenshot=${outPath}`,
          targetUrl,
        ], { timeout: 20_000 });
      } finally {
        fs.rmSync(profileDir, { recursive: true, force: true });
      }

      const buf = fs.readFileSync(outPath);
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      console.log(`Generated assets/${scene.file} (${w}x${h}, ${(buf.length / 1024).toFixed(1)} KB)`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

await main();

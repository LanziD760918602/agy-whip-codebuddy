import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET = process.env.AGY_STAGE_PARENT ? path.resolve(process.env.AGY_STAGE_PARENT,"agy-whip-codebuddy") : path.join(os.homedir(), ".gemini", "config", "plugins", "agy-whip-codebuddy");

if (path.basename(TARGET) !== "agy-whip-codebuddy" || path.resolve(TARGET) === ROOT) {
  throw new Error(`Unsafe deploy target: ${TARGET}`);
}

console.log("1/4 Building sidebar UI...");
execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-ui.mjs")], { cwd: ROOT, stdio: "inherit" });

console.log("2/4 Syncing plugin files to", TARGET);
if(fs.existsSync(TARGET)) throw Error("安装目录已存在。请先停用并备份旧版到其他目录，或指定全新的 AGY_STAGE_PARENT。");
fs.mkdirSync(path.dirname(TARGET),{recursive:true});
fs.mkdirSync(TARGET);
for (const dir of ["src", "scripts", "skills", "dist"]) {
  const sub = path.join(TARGET, dir);
  if (path.dirname(sub) !== TARGET) throw new Error("Unsafe subdirectory");

  fs.cpSync(path.join(ROOT, dir), sub, { recursive: true });
}
fs.mkdirSync(path.join(TARGET, "assets"), { recursive: true });
for (const rel of [
  "assets/logo.svg", "plugin.json", "mcp_config.json", "package.json", "package-lock.json",
  "LICENSE", "THIRD_PARTY_NOTICES.md", "README.md",
]) {
  fs.copyFileSync(path.join(ROOT, rel), path.join(TARGET, rel));
}

console.log("3/4 Installing production dependencies...");
const npmCliCandidates = [
  process.env.npm_execpath && process.env.npm_execpath.endsWith(".js") ? process.env.npm_execpath : "",
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].filter((p) => p && fs.existsSync(p));
if (npmCliCandidates.length > 0) {
  execFileSync(process.execPath, [npmCliCandidates[0], "ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: TARGET,
    stdio: "inherit",
  });
} else {
  execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: TARGET,
    stdio: "inherit",
  });
}

const sdkPkg = path.join(TARGET, "node_modules", "@modelcontextprotocol", "sdk", "package.json");
if (!fs.existsSync(sdkPkg)) {
  throw new Error(`Production dependency missing after install: ${sdkPkg}`);
}
console.log("4/4 Deployed:", TARGET);
console.log("请在 Antigravity 的 Customizations（自定义/插件）中启用 agy-whip-codebuddy，然后点右侧栏 + → CodeBuddy 监工。");

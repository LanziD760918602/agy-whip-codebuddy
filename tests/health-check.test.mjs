import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CLI_COMMANDS,
  getCachedCodebuddyHealth,
  loadCodebuddyHealth,
  resetCodebuddyHealthForTest,
} from "../src/codebuddy-health.mjs";

function createSandbox(t) {
  resetCodebuddyHealthForTest();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-health-test-"));
  const configDir = path.join(root, "cfg");
  const appData = path.join(root, "roaming");
  const localAppData = path.join(root, "local");
  const binDir = path.join(root, "bin");
  for (const dir of [configDir, appData, localAppData, binDir]) fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: binDir,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    CODEBUDDY_CONFIG_DIR: configDir,
  };
  t.after(() => {
    resetCodebuddyHealthForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, configDir, appData, localAppData, binDir, env };
}

function installFakeJs(sandbox, relPath = path.join("Users", "alice-private-xyz", "npm", "codebuddy.js")) {
  const jsFile = path.join(sandbox.root, relPath);
  fs.mkdirSync(path.dirname(jsFile), { recursive: true });
  fs.writeFileSync(jsFile, "// fake cli\n", "utf8");
  return jsFile;
}

function assertCommonContract(h) {
  assert.equal(h.installCommand, "npm install -g @tencent-ai/codebuddy-code");
  assert.equal(h.installFallbackCommand, "npm.cmd install -g @tencent-ai/codebuddy-code");
  assert.equal(h.loginCommand, "codebuddy");
  assert.equal(typeof h.installed, "boolean");
  assert.equal(typeof h.loggedIn, "boolean");
  assert.equal(typeof h.checkedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(h.checkedAt)));
  if (h.binaryHint !== undefined) {
    assert.equal(typeof h.binaryHint, "string");
    assert.equal(/[\\/]/.test(h.binaryHint), false, `binaryHint must be a bare name: ${h.binaryHint}`);
  }
}

function assertNoLeak(h, ...secrets) {
  const raw = JSON.stringify(h);
  assert.ok(!raw.includes(os.homedir()), "must not leak home dir");
  for (const s of secrets) {
    if (s) assert.ok(!raw.includes(s), `must not leak sensitive string: ${s}`);
  }
}

test("health: not_installed when PATH, APPDATA and override are all missing", async (t) => {
  const sb = createSandbox(t);
  assert.equal(getCachedCodebuddyHealth().status, "checking");

  const h = await loadCodebuddyHealth({ env: sb.env, platform: "win32", configDir: sb.configDir, force: true });
  assertCommonContract(h);
  assert.equal(h.status, "not_installed");
  assert.equal(h.installed, false);
  assert.equal(h.loggedIn, false);
  assert.ok(h.reason && typeof h.reason === "string");
  assertNoLeak(h, sb.root, sb.configDir, sb.binDir);

  // Non-Windows also requires PATH binary presence.
  const posix = await loadCodebuddyHealth({ env: { PATH: sb.binDir }, platform: "linux", configDir: sb.configDir, force: true });
  assert.equal(posix.status, "not_installed");

  fs.writeFileSync(path.join(sb.binDir, "codebuddy"), "#!/bin/sh\n", "utf8");
  const posixFound = await loadCodebuddyHealth({ env: { PATH: sb.binDir }, platform: "linux", configDir: sb.configDir, force: true });
  assert.equal(posixFound.installed, true);
});

test("health: installed but not_logged_in, and binaryHint/reason never leak absolute paths", async (t) => {
  const sb = createSandbox(t);
  const jsFile = installFakeJs(sb);
  const env = { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile };
  const h = await loadCodebuddyHealth({ env, platform: "win32", configDir: sb.configDir, force: true });
  assertCommonContract(h);
  assert.equal(h.status, "not_logged_in");
  assert.equal(h.installed, true);
  assert.equal(h.loggedIn, false);
  assert.equal(h.binaryHint, "codebuddy.js");
  assert.ok(h.reason);
  assertNoLeak(h, sb.root, "alice-private-xyz", jsFile);

  // Windows PATH fallback via codebuddy.exe reports bare basename only.
  resetCodebuddyHealthForTest();
  const cmdFile = path.join(sb.binDir, "codebuddy.exe");
  fs.writeFileSync(cmdFile, "@echo off\r\n", "utf8");
  const viaPath = await loadCodebuddyHealth({ env: sb.env, platform: "win32", configDir: sb.configDir, force: true });
  assert.equal(viaPath.installed, true);
  assert.equal(viaPath.binaryHint, "codebuddy.exe");
  assertNoLeak(h, sb.root, sb.binDir);
  assertNoLeak(viaPath, sb.root, sb.binDir);

  // Nonexistent CODEBUDDY_BINARY_PATH must not leak override path in reason either.
  resetCodebuddyHealthForTest();
  const missingPath = path.join(sb.root, "Users", "private-user", "missing-codebuddy.exe");
  const badOverride = await loadCodebuddyHealth({
    env: { ...sb.env, CODEBUDDY_BINARY_PATH: missingPath },
    platform: "win32",
    configDir: sb.configDir,
    force: true,
  });
  assert.equal(badOverride.status, "not_installed");
  assertNoLeak(badOverride, sb.root, "private-user");
});

test("health: env token / API key marks ready without leaking secret values", async (t) => {
  const sb = createSandbox(t);
  const jsFile = installFakeJs(sb);
  for (const key of ["CODEBUDDY_AUTH_TOKEN", "CODEBUDDY_API_KEY"]) {
    resetCodebuddyHealthForTest();
    const secret = `super-secret-${key}-value`;
    const h = await loadCodebuddyHealth({
      env: { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile, [key]: `  ${secret}  ` },
      platform: "win32",
      configDir: sb.configDir,
      force: true,
    });
    assertCommonContract(h);
    assert.equal(h.status, "ready");
    assert.equal(h.installed, true);
    assert.equal(h.loggedIn, true);
    assert.equal(h.reason, undefined);
    assertNoLeak(h, sb.root, secret);
  }
  // Whitespace-only token does not count as logged in.
  const ws = await loadCodebuddyHealth({
    env: { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile, CODEBUDDY_AUTH_TOKEN: "   " },
    platform: "win32",
    configDir: sb.configDir,
    force: true,
  });
  assert.equal(ws.status, "not_logged_in");
});

test("health: official catalog cache and custom models mark ready without exposing metadata secrets", async (t) => {
  const sbCatalog = createSandbox(t);
  const jsFile = installFakeJs(sbCatalog);
  const storageDir = path.join(sbCatalog.configDir, "local_storage");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "entry_0123456789abcdef.info"), JSON.stringify({
    data: {
      models: [{ id: "cb-x", name: "CB X", credits: "1", vendor: "x", token: "catalog-secret-token" }],
    },
  }), "utf8");
  const hc = await loadCodebuddyHealth({
    env: { ...sbCatalog.env, CODEBUDDY_BINARY_PATH: jsFile },
    platform: "win32",
    configDir: sbCatalog.configDir,
    force: true,
  });
  assert.equal(hc.status, "ready");
  assert.equal(hc.loggedIn, true);
  assertNoLeak(hc, sbCatalog.root, "catalog-secret-token");

  const sbCustom = createSandbox(t);
  const jsFile2 = installFakeJs(sbCustom);
  fs.writeFileSync(path.join(sbCustom.configDir, "models.json"), JSON.stringify([
    { id: "custom-local:m1", name: "Local M1", apiKey: "sk-live-secret-999" },
  ]), "utf8");
  const hm = await loadCodebuddyHealth({
    env: { ...sbCustom.env, CODEBUDDY_BINARY_PATH: jsFile2 },
    platform: "win32",
    configDir: sbCustom.configDir,
    force: true,
  });
  assert.equal(hm.status, "ready");
  assert.equal(hm.loggedIn, true);
  assertNoLeak(hm, sbCustom.root, "sk-live-secret-999");
});

test("health: auth .info files require non-empty content and no logout marker", async (t) => {
  const authDirs = (sb) => [
    path.join(sb.configDir, "auth"),
    path.join(sb.localAppData, "codebuddy", "auth"),
    path.join(sb.appData, "codebuddy", "auth"),
    path.join(sb.localAppData, "CodeBuddyExtension", "Data", "Public", "auth"),
  ];
  for (const which of [0, 1, 2, 3]) {
    const sb = createSandbox(t);
    const jsFile = installFakeJs(sb);
    const env = { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile };
    const dir = authDirs(sb)[which];
    fs.mkdirSync(dir, { recursive: true });

    // Empty .info does not count.
    fs.writeFileSync(path.join(dir, "acct.info"), "", "utf8");
    assert.equal((await loadCodebuddyHealth({ env, platform: "win32", configDir: sb.configDir, force: true })).status, "not_logged_in");

    fs.writeFileSync(path.join(dir, "acct.info"), "{}", "utf8");
    assert.equal((await loadCodebuddyHealth({ env, platform: "win32", configDir: sb.configDir, force: true })).status, "ready");

    for (const marker of ["acct.info.logged-out", "acct.info.logout", "acct.logged-out", "acct.logout"]) {
      const markerPath = path.join(dir, marker);
      fs.writeFileSync(markerPath, "marker", "utf8");
      const h = await loadCodebuddyHealth({ env, platform: "win32", configDir: sb.configDir, force: true });
      assert.equal(h.status, "not_logged_in", `${marker} should mark logged out`);
      assert.equal(h.loggedIn, false);
      fs.rmSync(markerPath);
    }
  }
});

test("health: existing project session .jsonl counts as logged in", async (t) => {
  const sb = createSandbox(t);
  const jsFile = installFakeJs(sb);
  const projDir = path.join(sb.configDir, "projects", "some-proj");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "session-1.jsonl"), "{}\n", "utf8");
  const h = await loadCodebuddyHealth({
    env: { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile },
    platform: "win32",
    configDir: sb.configDir,
    force: true,
  });
  assert.equal(h.status, "ready");
  assert.equal(h.loggedIn, true);
});

test("health: caching TTL (60s ready / 10s non-ready), force refresh, inflight dedup and reset", async (t) => {
  const sb = createSandbox(t);
  const jsFile = installFakeJs(sb);
  const baseEnv = { ...sb.env, CODEBUDDY_BINARY_PATH: jsFile };

  const h1 = await loadCodebuddyHealth({ env: baseEnv, platform: "win32", configDir: sb.configDir, now: 100_000 });
  assert.equal(h1.status, "not_logged_in");
  assert.equal(h1.checkedAt, new Date(100_000).toISOString());
  assert.equal(getCachedCodebuddyHealth(), h1);

  // Within 10s non-ready TTL -> cached even after credentials appear.
  const tokenEnv = { ...baseEnv, CODEBUDDY_AUTH_TOKEN: "tok-cache-test" };
  const h2 = await loadCodebuddyHealth({ env: tokenEnv, platform: "win32", configDir: sb.configDir, now: 105_000 });
  assert.equal(h2.status, "not_logged_in");
  assert.equal(h2.checkedAt, h1.checkedAt);

  // Past 10s TTL -> refreshes to ready.
  const h3 = await loadCodebuddyHealth({ env: tokenEnv, platform: "win32", configDir: sb.configDir, now: 111_000 });
  assert.equal(h3.status, "ready");
  assert.equal(h3.checkedAt, new Date(111_000).toISOString());

  // Within 60s ready TTL -> cached despite token removal.
  const h4 = await loadCodebuddyHealth({ env: baseEnv, platform: "win32", configDir: sb.configDir, now: 140_000 });
  assert.equal(h4.status, "ready");
  assert.equal(h4.checkedAt, h3.checkedAt);

  // force: true bypasses TTL.
  const h5 = await loadCodebuddyHealth({ env: baseEnv, platform: "win32", configDir: sb.configDir, force: true, now: 150_000 });
  assert.equal(h5.status, "not_logged_in");

  // inflight dedup returns consistent results.
  resetCodebuddyHealthForTest();
  const [p1, p2] = await Promise.all([
    loadCodebuddyHealth({ env: tokenEnv, platform: "win32", configDir: sb.configDir, force: true }),
    loadCodebuddyHealth({ env: tokenEnv, platform: "win32", configDir: sb.configDir, force: true }),
  ]);
  assert.deepEqual(p1, p2);
  assert.equal(p1.status, "ready");

  resetCodebuddyHealthForTest();
  assert.equal(getCachedCodebuddyHealth().status, "checking");
  assert.equal(DEFAULT_CLI_COMMANDS.installCommand, "npm install -g @tencent-ai/codebuddy-code");
});

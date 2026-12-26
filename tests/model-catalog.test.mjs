import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatCreditRate,
  getCachedModelCatalog,
  loadCodebuddyModelCatalog,
  parseHelpModels,
  readCustomModelsMeta,
  readOfficialCatalogMeta,
} from "../src/codebuddy-models.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  });
  return dir;
}

test("parseHelpModels parses official and custom-local ids from help text", () => {
  const out = [
    "Usage: codebuddy [options]",
    "  --model <model>  Model to use. Currently supported: (glm-5.3, deepseek-v4.1-flash,",
    "    custom-local:my-llama, glm-5.3)",
    "  --version",
  ].join("\n");
  assert.deepEqual(parseHelpModels(out), ["glm-5.3", "deepseek-v4.1-flash", "custom-local:my-llama"]);
  assert.deepEqual(parseHelpModels("no supported section"), []);
  assert.deepEqual(parseHelpModels(""), []);
});

test("readCustomModelsMeta strictly whitelists fields and drops secrets", (t) => {
  const configDir = makeTempDir(t, "cb-cfg-");
  fs.writeFileSync(path.join(configDir, "models.json"), JSON.stringify([
    {
      id: "local-llama",
      name: "My Local Llama",
      maxInputTokens: "256000",
      reasoning: { defaultEffort: "high", internalToken: "nested-secret" },
      apiKey: "super-secret-api-key",
      token: "super-secret-token",
      baseUrl: "https://internal-secret-endpoint.invalid/v1",
    },
    { id: "no-meta-model", maxInputTokens: -5, reasoning: { defaultEffort: "" } },
    { name: "missing id" },
  ]), "utf8");

  const meta = readCustomModelsMeta(configDir);
  assert.equal(meta.length, 2);
  assert.deepEqual(meta[0], { id: "local-llama", name: "My Local Llama", contextWindow: 256000, defaultEffort: "high" });
  assert.deepEqual(meta[1], { id: "no-meta-model", name: "no-meta-model" });
  for (const item of meta) {
    for (const bannedKey of ["apiKey", "token", "baseUrl", "reasoning", "maxInputTokens"]) {
      assert.equal(bannedKey in item, false, `forbidden key ${bannedKey} leaked`);
    }
  }
  const serialized = JSON.stringify(meta);
  for (const secret of ["super-secret-api-key", "super-secret-token", "internal-secret", "internal-secret-endpoint"]) {
    assert.equal(serialized.includes(secret), false, `secret value leaked: ${secret}`);
  }

  assert.deepEqual(readCustomModelsMeta(path.join(configDir, "missing-dir")), []);
  fs.writeFileSync(path.join(configDir, "models.json"), "{bad json", "utf8");
  assert.deepEqual(readCustomModelsMeta(configDir), []);
});

test("formatCreditRate and readOfficialCatalogMeta enrich official names/credits safely", (t) => {
  assert.equal(formatCreditRate("x0.10 credits"), "x0.10");
  assert.equal(formatCreditRate("x0.00 credits"), "免费");
  assert.equal(formatCreditRate("x1.62"), "x1.62");
  assert.equal(formatCreditRate(""), undefined);

  const configDir = makeTempDir(t, "cb-official-");
  const storageDir = path.join(configDir, "local_storage");
  fs.mkdirSync(storageDir, { recursive: true });
  // Unrelated JSON file & corrupt file should be skipped safely.
  fs.writeFileSync(path.join(storageDir, "entry_aaaa.info"), JSON.stringify({ productFeatures: {} }), "utf8");
  fs.writeFileSync(path.join(storageDir, "entry_bbbb.info"), "{corrupt", "utf8");
  fs.writeFileSync(path.join(storageDir, "entry_1111abcd.info"), JSON.stringify([
    {
      schemaVersion: 1,
      ownerHash: "secret-owner-hash",
      data: {
        models: [
          {
            id: "kimi-k3-2",
            name: "Kimi-K3",
            vendor: "f",
            credits: "x1.62",
            maxInputTokens: 1000000,
            descriptionZh: "前代模型",
            apiKey: "should-never-leak",
          },
          {
            id: "hy4.1-flash",
            name: "Hy4.1 flash",
            vendor: "j",
            credits: "x0.00 credits",
            maxInputTokens: 960000,
          },
        ],
      },
    },
  ]), "utf8");

  const meta = readOfficialCatalogMeta(configDir);
  assert.equal(meta.length, 2);
  assert.deepEqual(meta[0], {
    id: "kimi-k3-2",
    name: "Kimi-K3",
    credits: "x1.62",
    contextWindow: 1000000,
    descriptionZh: "前代模型",
  });
  assert.deepEqual(meta[1], {
    id: "hy4.1-flash",
    name: "Hy4.1 flash",
    credits: "免费",
    contextWindow: 960000,
  });
  const serialized = JSON.stringify(meta);
  assert.equal(serialized.includes("should-never-leak"), false);
  assert.equal(serialized.includes("secret-owner-hash"), false);
});

test("loadCodebuddyModelCatalog caches, dedupes inflight calls, force-refreshes and degrades safely", async (t) => {
  const tmp = makeTempDir(t, "cb-cat-");
  const configDir = path.join(tmp, "cfg");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "models.json"), JSON.stringify({
    models: [{ id: "fake-local", name: "Fake Local Model", maxInputTokens: 131072, apiKey: "leak-me-not", reasoning: { defaultEffort: "medium" } }],
  }), "utf8");

  const helpScript = path.join(tmp, "fake-help.mjs");
  fs.writeFileSync(helpScript, 'console.log("Currently supported: (official-a, custom-local:fake-local)");\n', "utf8");

  const prevBin = process.env.CODEBUDDY_BINARY_PATH;
  const prevCfg = process.env.CODEBUDDY_CONFIG_DIR;
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEBUDDY_BINARY_PATH;
    else process.env.CODEBUDDY_BINARY_PATH = prevBin;
    if (prevCfg === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
    else process.env.CODEBUDDY_CONFIG_DIR = prevCfg;
  });
  process.env.CODEBUDDY_BINARY_PATH = helpScript;
  process.env.CODEBUDDY_CONFIG_DIR = configDir;

  const [first, concurrent] = await Promise.all([
    loadCodebuddyModelCatalog({ force: true }),
    loadCodebuddyModelCatalog({ force: true }),
  ]);
  assert.equal(first, concurrent, "concurrent calls must share the inflight promise result");
  assert.equal(first.source, "codebuddy --help");
  assert.equal(first.models.length, 2);
  const official = first.models.find((m) => m.id === "official-a");
  const custom = first.models.find((m) => m.id === "custom-local:fake-local");
  assert.deepEqual(official, { id: "official-a", name: "official-a", custom: false });
  assert.deepEqual(custom, { id: "custom-local:fake-local", name: "Fake Local Model", custom: true, contextWindow: 131072, defaultEffort: "medium" });
  assert.equal(JSON.stringify(first).includes("leak-me-not"), false);
  assert.equal(getCachedModelCatalog(), first);

  // Cache hit within TTL: editing help script must not change non-forced result.
  fs.writeFileSync(helpScript, 'console.log("Currently supported: (official-b)");\n', "utf8");
  const cached = await loadCodebuddyModelCatalog();
  assert.equal(cached.models.some((m) => m.id === "official-a"), true);
  assert.equal(cached.models.some((m) => m.id === "official-b"), false);

  // Force refresh picks up new list.
  const refreshed = await loadCodebuddyModelCatalog({ force: true });
  assert.deepEqual(refreshed.models.map((m) => m.id), ["official-b"]);

  // Failure path returns structured unavailable result without throwing.
  process.env.CODEBUDDY_BINARY_PATH = path.join(tmp, "missing-cli.js");
  const unavailable = await loadCodebuddyModelCatalog({ force: true });
  assert.equal(unavailable.source, "unavailable");
  assert.deepEqual(unavailable.models, []);
  assert.equal(typeof unavailable.error, "string");
  assert.ok(unavailable.error.length > 0);
  assert.ok(typeof unavailable.fetchedAt === "string");

  // Cached failure uses short error TTL (15s), recovers automatically once expired or when forced.
  process.env.CODEBUDDY_BINARY_PATH = helpScript;
  const stillCached = await loadCodebuddyModelCatalog();
  assert.equal(stillCached.source, "unavailable");
  const autoRecovered = await loadCodebuddyModelCatalog({ now: Date.now() + 20_000 });
  assert.equal(autoRecovered.source, "codebuddy --help");
  assert.deepEqual(getCachedModelCatalog().models.map((m) => m.id), ["official-b"]);
});

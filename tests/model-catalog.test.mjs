import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatContextLengthLabel,
  formatCreditRate,
  formatModelCatalogForModel,
  getCachedModelCatalog,
  loadCodebuddyModelCatalog,
  normalizeContextWindowValue,
  parseContextWindowTokens,
  parseHelpModels,
  readCustomModelsMeta,
  readOfficialCatalogMeta,
  resolveEffectiveContextWindow,
  resolveEffectiveEffort,
  resolveRequestedModel,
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

const SAMPLE_CATALOG = {
  source: "codebuddy --help",
  models: [
    {
      id: "kimi-k3-2",
      name: "Kimi-K3",
      custom: false,
      credits: "x1.62",
      descriptionZh: "擅长长上下文与代码生成的深度思考模型，适合复杂工程任务与多文件重构场景使用",
    },
    { id: "minimax-m4", name: "MiniMax M4", custom: false, credits: "x0.50", descriptionZh: "高性价比通用编码模型" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", custom: false, credits: "x0.20", descriptionZh: "极速轻量模型" },
    {
      id: "custom-local:DeepSeek-V4.1-Flash",
      name: "DeepSeek-V4.1-Flash",
      custom: true,
      contextWindow: 128000,
      defaultEffort: "medium",
    },
    { id: "glm-5.3", name: "GLM-5.3", custom: false, credits: "免费" },
    { id: "custom-local:my-llama", name: "My Local Llama", custom: true },
  ],
};

test("resolveRequestedModel handles empty input and unavailable catalog passthrough", () => {
  assert.deepEqual(resolveRequestedModel("", SAMPLE_CATALOG), { ok: true, modelId: "", note: "" });
  assert.deepEqual(resolveRequestedModel("   ", SAMPLE_CATALOG), { ok: true, modelId: "", note: "" });
  for (const badCatalog of [null, undefined, {}, { models: [] }, { models: "bad" }]) {
    assert.deepEqual(resolveRequestedModel("any-model-x", badCatalog), { ok: true, modelId: "any-model-x", note: "" });
  }
});

test("resolveRequestedModel exact id, case-insensitive id and natural aliases", () => {
  const exact = resolveRequestedModel("deepseek-v4.1-flash", SAMPLE_CATALOG);
  assert.equal(exact.ok, true);
  assert.equal(exact.modelId, "deepseek-v4.1-flash");
  assert.equal(exact.matchedModel.id, "deepseek-v4.1-flash");
  assert.equal(exact.note, "");

  const ci = resolveRequestedModel("MINIMAX-M4", SAMPLE_CATALOG);
  assert.equal(ci.ok, true);
  assert.equal(ci.modelId, "minimax-m4");

  const m4 = resolveRequestedModel("minimax m4", SAMPLE_CATALOG);
  assert.equal(m4.ok, true);
  assert.equal(m4.modelId, "minimax-m4");
  assert.match(m4.note, /已将模型 "minimax m4" 解析为 "minimax-m4"/);

  const kimi = resolveRequestedModel("Kimi-K3", SAMPLE_CATALOG);
  assert.equal(kimi.ok, true);
  assert.equal(kimi.modelId, "kimi-k3-2");
  assert.match(kimi.note, /kimi-k3-2/);

  const underscore = resolveRequestedModel("deepseek_v4.1_flash", SAMPLE_CATALOG);
  assert.equal(underscore.ok, true);
  assert.equal(underscore.modelId, "deepseek-v4.1-flash");
});

test("resolveRequestedModel official-first disambiguation vs explicit custom-local", () => {
  const auto = resolveRequestedModel("deepseek v4.1 flash", SAMPLE_CATALOG);
  assert.equal(auto.ok, true);
  assert.equal(auto.modelId, "deepseek-v4.1-flash");
  assert.match(auto.note, /官方模型 "deepseek-v4\.1-flash"/);
  assert.match(auto.note, /custom-local:DeepSeek-V4\.1-Flash/);
  assert.match(auto.note, /如需本地版请传完整 ID/);

  const explicitCustom = resolveRequestedModel("custom-local:DeepSeek-V4.1-Flash", SAMPLE_CATALOG);
  assert.equal(explicitCustom.ok, true);
  assert.equal(explicitCustom.modelId, "custom-local:DeepSeek-V4.1-Flash");
  assert.equal(explicitCustom.note, "");

  const ciCustom = resolveRequestedModel("custom-local:deepseek-v4.1-flash", SAMPLE_CATALOG);
  assert.equal(ciCustom.ok, true);
  assert.equal(ciCustom.modelId, "custom-local:DeepSeek-V4.1-Flash");

  // Ambiguity among multiple non-custom matches is rejected with suggestions.
  const ambiguousCatalog = {
    models: [
      { id: "vendor-a/dup", name: "Dup Model", custom: false },
      { id: "vendor-b/dup", name: "Dup Model", custom: false },
    ],
  };
  const amb = resolveRequestedModel("Dup Model", ambiguousCatalog);
  assert.equal(amb.ok, false);
  assert.equal(Array.isArray(amb.suggestions), true);
  assert.equal(amb.suggestions.length, 2);
});

test("resolveRequestedModel rejects unknown models with top-5 fuzzy candidates", () => {
  const partial = resolveRequestedModel("minimax", SAMPLE_CATALOG);
  assert.equal(partial.ok, false);
  assert.equal(partial.suggestions[0].id, "minimax-m4");
  assert.ok(partial.suggestions.length <= 5);
  assert.match(partial.error, /未找到模型 "minimax"。相近候选：/);
  assert.match(partial.error, /codebuddy_status\(include_context=true, include_models=true\)/);

  const missing = resolveRequestedModel("totally-bogus-model-zzz-999", SAMPLE_CATALOG);
  assert.equal(missing.ok, false);
  assert.ok(Array.isArray(missing.suggestions));
  assert.ok(missing.suggestions.length <= 5);
  assert.match(missing.error, /未找到模型 "totally-bogus-model-zzz-999"/);
  assert.equal(missing.suggestions.some((m) => m.id === "totally-bogus-model-zzz-999"), false);
});

test("formatModelCatalogForModel formats compact official/custom lines and degrades safely", () => {
  const text = formatModelCatalogForModel(SAMPLE_CATALOG);
  const lines = text.split("\n");
  assert.match(lines[0], /6/);
  assert.match(lines[0], /第一列精确 ID/);
  assert.match(text, /- kimi-k3-2 \| Kimi-K3 \| x1\.62 \| /);
  const kimiLine = lines.find((l) => l.startsWith("- kimi-k3-2 |"));
  assert.ok(kimiLine.split(" | ").at(-1).length <= 42);
  assert.match(text, /- glm-5\.3 \| GLM-5\.3 \| 免费/);
  assert.ok(!text.includes("- glm-5.3 | GLM-5.3 | 免费 |"));
  assert.match(text, /- custom-local:DeepSeek-V4\.1-Flash \| DeepSeek-V4\.1-Flash \[本地自定义\] \| ctx=128000, effort=medium/);
  assert.match(text, /- custom-local:my-llama \| My Local Llama \[本地自定义\]/);

  const sameName = formatModelCatalogForModel({
    models: [{ id: "same-id", name: "same-id", custom: false, descriptionZh: "x".repeat(60) }],
  });
  const sameLine = sameName.split("\n")[1];
  assert.ok(sameLine.startsWith("- same-id | - | "));
  assert.equal(sameLine.split(" | ").at(-1).length, 42);

  for (const bad of [null, undefined, {}, { models: [] }]) {
    const fallback = formatModelCatalogForModel(bad);
    assert.equal(typeof fallback, "string");
    assert.ok(fallback.length > 0 && fallback.length < 200);
  }
});

test("readOfficialCatalogMeta/readCustomModelsMeta whitelist new effort/context fields without secrets or fetchCatalog passthrough", async (t) => {
  const tmp = makeTempDir(t, "cb-v03-meta-");
  const storageDir = path.join(tmp, "local_storage");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "entry_abc12345.info"), JSON.stringify({
    data: {
      models: [
        {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          vendor: "deepseek",
          maxInputTokens: 1000000,
          apiKey: "official-secret-key",
          reasoning: {
            supportedEfforts: ["high", "low", "bogus-effort", "high", 42, "medium"],
            defaultEffort: "high",
            effort: "low",
            secretToken: "reasoning-secret-token",
          },
          contextWindow: {
            defaultLength: 300000,
            supportedLengths: [600000, 300000, 960000, 300000, -1, "bad"],
            apiKey: "cw-secret-key",
          },
        },
        {
          id: "minimax-m4",
          name: "MiniMax M4",
          vendor: "minimax",
          maxInputTokens: 1000000,
          reasoning: { supportedEfforts: ["low", "medium", "high", "xhigh", "max"], effort: "medium" },
        },
        {
          id: "bad-meta",
          name: "Bad Meta",
          vendor: "x",
          reasoning: { supportedEfforts: ["not-an-effort"], defaultEffort: "ultra" },
          contextWindow: { defaultLength: 0, supportedLengths: [0, -10, "abc"] },
        },
      ],
    },
  }), "utf8");

  const officialMeta = readOfficialCatalogMeta(tmp);
  assert.equal(officialMeta.length, 3);
  assert.deepEqual(officialMeta[0], {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    contextWindow: 1000000,
    defaultEffort: "high",
    supportedEfforts: ["high", "low", "medium"],
    defaultContextLength: 300000,
    supportedContextLengths: [300000, 600000, 960000],
  });
  assert.deepEqual(officialMeta[1].supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(officialMeta[1].defaultEffort, "medium", "falls back to reasoning.effort");
  assert.equal("defaultContextLength" in officialMeta[1], false);
  assert.equal("supportedContextLengths" in officialMeta[1], false);
  assert.deepEqual(officialMeta[2], { id: "bad-meta", name: "Bad Meta" });

  fs.writeFileSync(path.join(tmp, "models.json"), JSON.stringify([
    {
      id: "my-local",
      name: "Local Ctx",
      maxInputTokens: "131072",
      apiKey: "custom-secret-api-key",
      baseUrl: "https://secret-custom-url.invalid",
      reasoning: { supportedEfforts: ["low", "max", "nope", "low"], defaultEffort: "low", token: "nested-tok" },
      contextWindow: { defaultLength: 65536, supportedLengths: [131072, 32768, 65536] },
    },
  ]), "utf8");
  const customMeta = readCustomModelsMeta(tmp);
  assert.deepEqual(customMeta, [{
    id: "my-local",
    name: "Local Ctx",
    contextWindow: 131072,
    defaultEffort: "low",
    supportedEfforts: ["low", "max"],
    defaultContextLength: 65536,
    supportedContextLengths: [32768, 65536, 131072],
  }]);
  const allSerialized = JSON.stringify({ officialMeta, customMeta });
  for (const secret of ["official-secret-key", "reasoning-secret-token", "cw-secret-key", "custom-secret-api-key", "secret-custom-url", "nested-tok"]) {
    assert.equal(allSerialized.includes(secret), false, `secret leaked: ${secret}`);
  }

  // fetchCatalog surfaces the new metadata on catalog items when present.
  const helpScript = path.join(tmp, "fake-help.mjs");
  fs.writeFileSync(helpScript, 'console.log("Currently supported: (deepseek-v4.1-flash, minimax-m4, bad-meta, custom-local:my-local, no-meta)");\n', "utf8");
  const prevBin = process.env.CODEBUDDY_BINARY_PATH;
  const prevCfg = process.env.CODEBUDDY_CONFIG_DIR;
  t.after(() => {
    if (prevBin === undefined) delete process.env.CODEBUDDY_BINARY_PATH;
    else process.env.CODEBUDDY_BINARY_PATH = prevBin;
    if (prevCfg === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
    else process.env.CODEBUDDY_CONFIG_DIR = prevCfg;
  });
  process.env.CODEBUDDY_BINARY_PATH = helpScript;
  process.env.CODEBUDDY_CONFIG_DIR = tmp;

  const cat = await loadCodebuddyModelCatalog({ force: true });
  assert.equal(cat.source, "codebuddy --help");
  const byId = new Map(cat.models.map((m) => [m.id, m]));
  assert.deepEqual(byId.get("deepseek-v4.1-flash").supportedEfforts, ["high", "low", "medium"]);
  assert.equal(byId.get("deepseek-v4.1-flash").defaultContextLength, 300000);
  assert.deepEqual(byId.get("deepseek-v4.1-flash").supportedContextLengths, [300000, 600000, 960000]);
  assert.deepEqual(byId.get("custom-local:my-local").supportedEfforts, ["low", "max"]);
  assert.equal(byId.get("custom-local:my-local").defaultContextLength, 65536);
  assert.deepEqual(byId.get("custom-local:my-local").supportedContextLengths, [32768, 65536, 131072]);
  assert.equal("supportedEfforts" in byId.get("bad-meta"), false);
  assert.equal("supportedEfforts" in byId.get("no-meta"), false);
  assert.equal(JSON.stringify(cat).includes("secret"), false);
});

test("context window value/token/label helpers normalize strictly", () => {
  assert.equal(normalizeContextWindowValue(""), "");
  assert.equal(normalizeContextWindowValue("  "), "");
  assert.equal(normalizeContextWindowValue("auto"), "");
  assert.equal(normalizeContextWindowValue("DEFAULT"), "");
  assert.equal(normalizeContextWindowValue("Auto"), "");
  assert.equal(normalizeContextWindowValue("max"), "max");
  assert.equal(normalizeContextWindowValue("MAX"), "max");
  assert.equal(normalizeContextWindowValue("300K"), "300k");
  assert.equal(normalizeContextWindowValue("1M"), "1m");
  assert.equal(normalizeContextWindowValue("131072"), "131072");
  for (const bad of ["0", "0k", "-100", "abc", "300kb", "1.5", null, undefined, {}]) {
    assert.equal(normalizeContextWindowValue(bad), null, `invalid: ${JSON.stringify(bad)}`);
  }

  assert.equal(parseContextWindowTokens("300k"), 300000);
  assert.equal(parseContextWindowTokens("1m"), 1000000);
  assert.equal(parseContextWindowTokens("1M"), 1000000);
  assert.equal(parseContextWindowTokens("960000"), 960000);
  for (const bad of ["", "max", "auto", "default", "bogus", null, undefined]) {
    assert.equal(parseContextWindowTokens(bad), null);
  }

  assert.equal(formatContextLengthLabel(1000000), "1M");
  assert.equal(formatContextLengthLabel(960000), "960k");
  assert.equal(formatContextLengthLabel(300000), "300k");
});

test("resolveEffectiveEffort keeps supported/unknown and falls back unsupported efforts to CLI default", () => {
  const catalog = {
    models: [
      { id: "deepseek-v4.1-flash", supportedEfforts: ["low", "medium", "high"] },
      { id: "minimax-m4", supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { id: "no-efforts" },
      { id: "empty-efforts", supportedEfforts: [] },
    ],
  };

  assert.deepEqual(resolveEffectiveEffort("", "deepseek-v4.1-flash", catalog), { effort: "", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort(undefined, "deepseek-v4.1-flash", catalog), { effort: "", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort("max", "unknown-model", catalog), { effort: "max", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort("xhigh", "no-efforts", catalog), { effort: "xhigh", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort("xhigh", "empty-efforts", catalog), { effort: "xhigh", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort("high", "deepseek-v4.1-flash", catalog), { effort: "high", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveEffort("xhigh", "minimax-m4", catalog), { effort: "xhigh", fallback: false, note: "" });

  const fb = resolveEffectiveEffort("xhigh", "deepseek-v4.1-flash", catalog);
  assert.equal(fb.effort, "");
  assert.equal(fb.fallback, true);
  assert.match(fb.note, /deepseek-v4\.1-flash/);
  assert.match(fb.note, /xhigh/);
  assert.match(fb.note, /low\/medium\/high/);
  assert.match(fb.note, /CLI 默认/);
});

test("resolveEffectiveContextWindow validates supportedLengths, maxInputTokens, and auto/max passthrough", () => {
  const catalog = {
    models: [
      {
        id: "hy4.1-flash",
        contextWindow: 960000,
        defaultContextLength: 300000,
        supportedContextLengths: [300000, 600000, 960000],
      },
      { id: "minimax-m4", contextWindow: 1000000 },
      { id: "small-model", contextWindow: 131072 },
    ],
  };

  for (const v of ["", "auto", "AUTO", "default", "DEFAULT"]) {
    assert.deepEqual(resolveEffectiveContextWindow(v, "hy4.1-flash", catalog), { contextWindow: "", fallback: false, note: "" });
  }
  for (const v of ["max", "MAX"]) {
    assert.deepEqual(resolveEffectiveContextWindow(v, "hy4.1-flash", catalog), { contextWindow: "max", fallback: false, note: "" });
  }

  assert.deepEqual(resolveEffectiveContextWindow("600k", "hy4.1-flash", catalog), { contextWindow: "600k", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveContextWindow("600K", "hy4.1-flash", catalog), { contextWindow: "600k", fallback: false, note: "" });
  const missTier = resolveEffectiveContextWindow("500k", "hy4.1-flash", catalog);
  assert.equal(missTier.contextWindow, "");
  assert.equal(missTier.fallback, true);
  assert.match(missTier.note, /500k/);
  assert.match(missTier.note, /300k\/600k\/960k/);

  // Without supportedContextLengths, falls back on maxInputTokens (contextWindow) overflow.
  assert.deepEqual(resolveEffectiveContextWindow("1m", "minimax-m4", catalog), { contextWindow: "1m", fallback: false, note: "" });
  const overCap = resolveEffectiveContextWindow("1.5m", "minimax-m4", catalog);
  assert.equal(overCap.contextWindow, "");
  assert.equal(overCap.fallback, true);
  assert.match(overCap.note, /超出上限/);

  const customOver = resolveEffectiveContextWindow("200k", "small-model", catalog);
  assert.equal(customOver.contextWindow, "");
  assert.equal(customOver.fallback, true);
  assert.deepEqual(resolveEffectiveContextWindow("128k", "small-model", catalog), { contextWindow: "128k", fallback: false, note: "" });

  assert.deepEqual(resolveEffectiveContextWindow("200k", "unknown-model", catalog), { contextWindow: "200k", fallback: false, note: "" });
  assert.deepEqual(resolveEffectiveContextWindow("", "", catalog), { contextWindow: "", fallback: false, note: "" });
});

test("formatModelCatalogForModel appends compact official effort and context info", () => {
  const text = formatModelCatalogForModel({
    models: [
      {
        id: "minimax-m4", name: "MiniMax M4", custom: false, credits: "x0.5",
        supportedEfforts: ["low", "high", "max"], supportedContextLengths: [300000, 600000, 1000000],
        descriptionZh: "全能编码模型",
      },
      {
        id: "deepseek-v4.1-flash", name: "DS Flash", custom: false, credits: "x0.2",
        contextWindow: 1000000, supportedEfforts: ["low", "high"],
      },
      { id: "bare-model", name: "Bare", custom: false },
    ],
  });
  const lines = text.split("\n");
  const mLine = lines.find((l) => l.startsWith("- minimax-m4 |"));
  assert.ok(mLine.includes("effort:low/high/max"));
  assert.ok(mLine.includes("ctx:300k/600k/1M"));
  assert.ok(mLine.endsWith("| 全能编码模型"));

  const dLine = lines.find((l) => l.startsWith("- deepseek-v4.1-flash |"));
  assert.ok(dLine.includes("effort:low/high"));
  assert.ok(dLine.includes("ctx<=1M"));

  const bLine = lines.find((l) => l.startsWith("- bare-model |"));
  assert.equal(bLine, "- bare-model | Bare | -");
});

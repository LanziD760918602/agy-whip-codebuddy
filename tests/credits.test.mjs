import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AUTO_REFRESH_MS,
  extractCreditEntry,
  loadCodebuddyCredits,
  localDateKey,
  parseJsonlCredits,
  readSessionCredits,
  resetCreditsCacheForTest,
} from "../src/codebuddy-credits.mjs";

function writeLines(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n", "utf8");
}

test("extractCreditEntry & parseJsonlCredits mirror official CLI deduplication", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-credits-parse-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const todayIso = new Date(now).toISOString();
  const filePath = path.join(dir, "session-dedup.jsonl");

  writeLines(filePath, [
    // Duplicate credit-usage with same requestId + stageId -> counted once (0.75)
    {
      type: "credit-usage",
      timestamp: todayIso,
      providerData: { conversationRequestId: "req-1", stageId: "s-1", credit: 0.5 },
    },
    {
      type: "credit-usage",
      timestamp: todayIso,
      providerData: { conversationRequestId: "req-1", stageId: "s-1", credit: 0.75 },
    },
    // Different stageId under same requestId -> counted separately (+0.25)
    {
      type: "credit-usage",
      timestamp: todayIso,
      providerData: { conversationRequestId: "req-1", stageId: "s-2", credit: 0.25 },
    },
    // Duplicate rawUsage.credit with same requestId + messageId -> counted once (+1.2)
    {
      type: "assistant",
      timestamp: todayIso,
      providerData: { requestId: "req-2", messageId: "m-1", rawUsage: { credit: 1.2 } },
    },
    {
      type: "assistant",
      timestamp: todayIso,
      providerData: { requestId: "req-2", messageId: "m-1", rawUsage: { credit: 1.2 } },
    },
    // Invalid/zero/malformed lines must be ignored
    "{ broken json with \"credit\": 99",
    { type: "credit-usage", timestamp: todayIso, providerData: { requestId: "req-3", credit: 0 } },
    { type: "credit-usage", timestamp: todayIso, providerData: { credit: 5 } },
    { type: "assistant", timestamp: todayIso, text: "plain message without credit" },
  ]);

  assert.equal(extractCreditEntry(null, 0, now), null);
  assert.equal(extractCreditEntry({ type: "credit-usage", providerData: { requestId: "r", credit: -1 } }, 0, now), null);

  const parsed = await parseJsonlCredits(filePath, now);
  assert.equal(parsed.total, 2.2);
  assert.equal(parsed.byDay[localDateKey(now)], 2.2);
});

test("readSessionCredits locates project jsonl and rejects unsafe ids", async (t) => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-credits-sess-"));
  t.after(() => fs.rmSync(cfgDir, { recursive: true, force: true }));

  const nowIso = new Date().toISOString();
  writeLines(path.join(cfgDir, "projects", "demo-proj", "sess-abc-123.jsonl"), [
    { type: "credit-usage", timestamp: nowIso, providerData: { requestId: "r1", stageId: "a", credit: 0.1 } },
    { type: "credit-usage", timestamp: nowIso, providerData: { requestId: "r2", stageId: "b", credit: 0.2 } },
  ]);

  assert.equal(await readSessionCredits("sess-abc-123", { configDir: cfgDir }), 0.3);
  assert.equal(await readSessionCredits("missing-session", { configDir: cfgDir }), undefined);
  assert.equal(await readSessionCredits("../escape", { configDir: cfgDir }), undefined);
});

test("loadCodebuddyCredits aggregates today/7-day window, uses incremental disk cache, and honors TTL", async (t) => {
  resetCreditsCacheForTest();
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-credits-cfg-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-credits-data-"));
  t.after(() => {
    resetCreditsCacheForTest();
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Missing projects dir -> graceful unavailable
  const missing = await loadCodebuddyCredits({ dataDir, configDir: cfgDir, force: true });
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.todayCredits, 0);

  const baseNow = new Date(2026, 11, 26, 15, 0, 0).getTime();
  const todayIso = new Date(baseNow - 60_000).toISOString();
  const threeDaysAgoIso = new Date(baseNow - 3 * 86_400_000).toISOString();
  const tenDaysAgoIso = new Date(baseNow - 10 * 86_400_000).toISOString();

  const fileA = path.join(cfgDir, "projects", "proj-a", "s1.jsonl");
  const fileB = path.join(cfgDir, "projects", "proj-b", "s2.jsonl");
  writeLines(fileA, [
    { type: "credit-usage", timestamp: todayIso, providerData: { requestId: "a1", stageId: "1", credit: 3.5 } },
    { type: "credit-usage", timestamp: threeDaysAgoIso, providerData: { requestId: "a2", stageId: "1", credit: 10.25 } },
    { type: "credit-usage", timestamp: tenDaysAgoIso, providerData: { requestId: "a3", stageId: "1", credit: 99 } },
  ]);
  writeLines(fileB, [
    { type: "assistant", timestamp: todayIso, providerData: { requestId: "b1", messageId: "m1", rawUsage: { credit: 1.5 } } },
  ]);
  // Ensure mtimes are within the 7-day window relative to baseNow
  const touchDate = new Date(baseNow - 30_000);
  fs.utimesSync(fileA, touchDate, touchDate);
  fs.utimesSync(fileB, touchDate, touchDate);

  // Cold scan parses both files and writes credits-cache.json
  const cold = await loadCodebuddyCredits({ dataDir, configDir: cfgDir, force: true, nowMs: baseNow });
  assert.equal(cold.status, "available");
  assert.equal(cold.todayCredits, 5);
  assert.equal(cold.weekCredits, 15.25);
  assert.equal(cold.parsedFiles, 2);
  assert.ok(fs.existsSync(path.join(dataDir, "credits-cache.json")));

  // Forced refresh with unchanged files hits disk cache (parsedFiles === 0)
  const warm = await loadCodebuddyCredits({ dataDir, configDir: cfgDir, force: true, nowMs: baseNow + 1000 });
  assert.equal(warm.parsedFiles, 0);
  assert.equal(warm.todayCredits, 5);
  assert.equal(warm.weekCredits, 15.25);

  // Append a new credit record to fileB -> within TTL non-forced returns cached value
  fs.appendFileSync(
    fileB,
    JSON.stringify({ type: "credit-usage", timestamp: todayIso, providerData: { requestId: "b2", stageId: "1", credit: 2.25 } }) + "\n",
    "utf8",
  );
  const laterTouch = new Date(baseNow + 2000);
  fs.utimesSync(fileB, laterTouch, laterTouch);

  const cachedWithinTtl = await loadCodebuddyCredits({ dataDir, configDir: cfgDir, force: false, nowMs: baseNow + 60_000 });
  assert.equal(cachedWithinTtl.todayCredits, 5);

  // After TTL expires, non-forced refresh re-parses only the changed file (parsedFiles === 1)
  const afterTtl = await loadCodebuddyCredits({
    dataDir,
    configDir: cfgDir,
    force: false,
    nowMs: baseNow + AUTO_REFRESH_MS + 5_000,
  });
  assert.equal(afterTtl.parsedFiles, 1);
  assert.equal(afterTtl.todayCredits, 7.25);
  assert.equal(afterTtl.weekCredits, 17.5);
});

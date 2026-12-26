import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compareSemver,
  createUpdateChecker,
  isUpdateAvailable,
  parseGithubRepoSlug,
  parseSemver,
  validateReleaseUrl,
} from "../src/update-check.mjs";

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("semver parsing, comparison, repo slug and release URL validation work strictly", () => {
  assert.equal(parseSemver("0.1.0")?.canonical, "0.1.0");
  assert.equal(parseSemver("v1.2.3", { allowLeadingV: true })?.canonical, "1.2.3");
  assert.equal(parseSemver("v1.2.3"), null);
  assert.equal(parseSemver("01.2.3"), null);

  assert.equal(compareSemver("0.2.0", "0.1.0"), 1);
  assert.equal(compareSemver("0.1.0", "0.1.0"), 0);
  assert.equal(compareSemver("0.1.0-alpha.1", "0.1.0"), -1);

  assert.equal(isUpdateAvailable("0.1.0", "v0.2.0"), true);
  assert.equal(isUpdateAvailable("0.1.0", "v0.2.0-rc.1"), false);
  assert.equal(isUpdateAvailable("0.2.0", "v0.1.0"), false);

  assert.equal(
    parseGithubRepoSlug({ url: "https://github.com/LanziD760918602/agy-whip-codebuddy.git" }),
    "LanziD760918602/agy-whip-codebuddy",
  );
  assert.equal(parseGithubRepoSlug("not-a-repo"), "LanziD760918602/agy-whip-codebuddy");

  assert.equal(
    validateReleaseUrl(
      "https://github.com/LanziD760918602/agy-whip-codebuddy/releases/tag/v0.2.0",
      "LanziD760918602/agy-whip-codebuddy",
      "v0.2.0",
    ),
    "https://github.com/LanziD760918602/agy-whip-codebuddy/releases/tag/v0.2.0",
  );
  assert.equal(
    validateReleaseUrl(
      "https://evil.example/LanziD760918602/agy-whip-codebuddy/releases/tag/v0.2.0",
      "LanziD760918602/agy-whip-codebuddy",
      "v0.2.0",
    ),
    null,
  );
});

test("createUpdateChecker caches releases, supports dismiss, handles 404 silently, and honors disable env", async (t) => {
  const dataDir = makeTempDir(t, "cb-upd-");
  const repoSlug = "LanziD760918602/agy-whip-codebuddy";
  let fetchCalls = 0;

  const checker = createUpdateChecker({
    dataDir,
    instanceId: "inst_test",
    currentVersion: "0.1.0",
    repoSlug,
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          tag_name: "v0.2.0",
          html_url: `https://github.com/${repoSlug}/releases/tag/v0.2.0`,
          draft: false,
          prerelease: false,
        }),
      };
    },
  });

  const baseNow = Date.parse("2026-12-26T10:00:00Z");
  checker.maybeScheduleCheck(baseNow);
  await new Promise((r) => setTimeout(r, 80));

  const view = checker.getUpdateView();
  assert.equal(fetchCalls, 1);
  assert.equal(view.status, "update_available");
  assert.equal(view.latestVersion, "0.2.0");
  assert.deepEqual(view.availableUpdate, {
    version: "0.2.0",
    releaseUrl: `https://github.com/${repoSlug}/releases/tag/v0.2.0`,
  });

  // Dismissed version hides banner while keeping status accurate.
  const dismissed = checker.getUpdateView({ dismissedVersion: "0.2.0" });
  assert.equal(dismissed.status, "update_available");
  assert.equal(dismissed.availableUpdate, null);

  // Within 6h TTL, scheduling again must not re-fetch.
  checker.maybeScheduleCheck(baseNow + 60_000);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fetchCalls, 1);

  // Disabled via env var: no fetch and status is "disabled".
  const disabledDir = makeTempDir(t, "cb-upd-dis-");
  let disabledCalls = 0;
  const disabledChecker = createUpdateChecker({
    dataDir: disabledDir,
    instanceId: "inst_test",
    currentVersion: "0.1.0",
    repoSlug,
    env: { CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK: "1" },
    fetchImpl: async () => {
      disabledCalls += 1;
      throw new Error("should not be called");
    },
  });
  disabledChecker.maybeScheduleCheck(baseNow);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(disabledCalls, 0);
  assert.equal(disabledChecker.getUpdateView().status, "disabled");

  // 404 (e.g. private repo or no release yet) negative-caches cleanly without throwing.
  const privDir = makeTempDir(t, "cb-upd-404-");
  let privCalls = 0;
  const privChecker = createUpdateChecker({
    dataDir: privDir,
    instanceId: "inst_test",
    currentVersion: "0.1.0",
    repoSlug,
    env: {},
    fetchImpl: async () => {
      privCalls += 1;
      return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
    },
  });
  privChecker.maybeScheduleCheck(baseNow);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(privCalls, 1);
  assert.equal(privChecker.getUpdateView().status, "unknown");
  privChecker.maybeScheduleCheck(baseNow + 60_000);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(privCalls, 1);
});

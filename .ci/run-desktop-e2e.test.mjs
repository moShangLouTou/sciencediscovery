import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const runner = new URL("./run-desktop-e2e.mjs", import.meta.url);

for (const [mode, platform, host] of [["round2-native", "win32", "Windows"], ["round2-macos", "darwin", "macOS"]]) {
  test(`${mode} on a host that is not ${host} is BLOCKED before anything is collected`, { skip: process.platform === platform && `this host is ${host}` }, async t => {
    const root = await mkdtemp(join(tmpdir(), "desktop-native-guard-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const run = spawnSync(process.execPath, [runner.pathname, mode], { encoding: "utf8", env: { ...process.env, CI_RESULTS_DIR: root } });
    const summary = JSON.parse(await readFile(join(root, `desktop-${mode}.json`), "utf8"));
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /BLOCKED: desktop .*requires a real (Windows|macOS) host/);
    assert.equal(summary.result, "BLOCKED");
    assert.equal(summary.status, "blocked");
    assert.equal(summary.planned, 0);
  });
}

test("an unknown Desktop mode is a usage error, not a run", () => {
  const run = spawnSync(process.execPath, [runner.pathname, "round2-native-windows"], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^Usage: node \.ci\/run-desktop-e2e\.mjs /);
});

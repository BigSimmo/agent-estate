import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

const CLAUDE_DESKTOP_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude-desktop.mjs";
const HERMES_LOCAL_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-local.mjs";
const LAUNCHER_PATH = "C:\\Users\\joshs\\.gemini\\config\\launch-paperclip-mcp.mjs";
const ACTIVE_RUNS_ROOT = "C:\\Users\\joshs\\.paperclip\\adapters\\.active-runs";

test("run-claude-desktop.mjs --check and --dry-run return valid JSON", () => {
  const checkOut = execFileSync(process.execPath, [CLAUDE_DESKTOP_ADAPTER, "--check"], {
    encoding: "utf8",
  }).trim();
  const checkJson = JSON.parse(checkOut);
  assert.equal(checkJson.ok, true);
  assert.equal(checkJson.wrapper, "run-claude-desktop");

  const dryOut = execFileSync(process.execPath, [CLAUDE_DESKTOP_ADAPTER, "--dry-run", "--prompt", "test"], {
    encoding: "utf8",
  }).trim();
  const dryJson = JSON.parse(dryOut);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.wrapper, "run-claude-desktop");
  assert.equal(dryJson.mode, "interactive_mcp");
});

function snapshotActiveRuns() {
  const out = new Set();
  if (!existsSync(ACTIVE_RUNS_ROOT)) return out;
  for (const entry of readdirSync(ACTIVE_RUNS_ROOT)) {
    const sub = path.join(ACTIVE_RUNS_ROOT, entry);
    if (!existsSync(sub)) continue;
    for (const f of readdirSync(sub)) {
      if (f.endsWith(".json")) out.add(path.join(sub, f));
    }
  }
  return out;
}

test("run-hermes-local.mjs --dry-run returns expected config and leaves no active-runs files", () => {
  const before = snapshotActiveRuns();
  const dryOut = execFileSync(process.execPath, [HERMES_LOCAL_ADAPTER, "--dry-run", "--prompt", "test"], {
    encoding: "utf8",
  }).trim();
  const dryJson = JSON.parse(dryOut);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.wrapper, "run-hermes-local");
  assert.equal(dryJson.shell, false);
  assert.equal(dryJson.windowsHide, true);

  const after = snapshotActiveRuns();
  const created = [...after].filter((p) => !before.has(p));
  assert.equal(created.length, 0, `Expected --dry-run to create no active-run files, found: ${created.join(", ")}`);
});

test("launch-paperclip-mcp.mjs dynamic runId resolves newest live PID, prunes dead PIDs, and respects static override", () => {
  const src = readFileSync(LAUNCHER_PATH, "utf8");
  const mNormalize = src.match(/function normalizeApiUrl\([\s\S]*?\n\}/);
  const mAlive = src.match(/function isPidAlive\([\s\S]*?\n\}/);
  const mResolve = src.match(/function resolveDynamicRunId\([\s\S]*?\n\}/);
  assert.ok(mNormalize, "normalizeApiUrl helper must exist");
  assert.ok(mAlive, "isPidAlive helper must exist");
  assert.ok(mResolve, "resolveDynamicRunId helper must exist");

  const ctx = {
    existsSync,
    readdirSync,
    readFileSync,
    unlinkSync,
    path,
    process,
    ACTIVE_RUNS_ROOT,
    ACTIVE_RUN_MAX_AGE_MS: 30 * 60 * 1000,
    UUID_RE: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  };
  vm.runInNewContext(`${mNormalize[0]}\n${mAlive[0]}\n${mResolve[0]}`, ctx);

  assert.equal(ctx.normalizeApiUrl("http://127.0.0.1:3100"), "http://127.0.0.1:3100/api");
  assert.equal(ctx.normalizeApiUrl("http://127.0.0.1:3100/api/"), "http://127.0.0.1:3100/api");

  const testAgent = "00000000-0000-4000-8000-000000000098";
  const testDir = path.join(ACTIVE_RUNS_ROOT, testAgent);
  mkdirSync(testDir, { recursive: true });
  try {
    assert.equal(ctx.resolveDynamicRunId("", testAgent), null);

    const deadRun = "11111111-1111-4111-8111-111111111111";
    const badPidRun = "55555555-5555-4555-8555-555555555555";
    const liveOlder = "22222222-2222-4222-8222-222222222222";
    const liveNewer = "33333333-3333-4333-8333-333333333333";

    writeFileSync(
      path.join(testDir, `${deadRun}.json`),
      JSON.stringify({ runId: deadRun, agentId: testAgent, pid: 9999999, startedAt: new Date().toISOString() }),
    );
    writeFileSync(
      path.join(testDir, `${badPidRun}.json`),
      JSON.stringify({ runId: badPidRun, agentId: testAgent, pid: 1, startedAt: new Date().toISOString() }),
    );
    writeFileSync(
      path.join(testDir, `${liveOlder}.json`),
      JSON.stringify({
        runId: liveOlder,
        agentId: testAgent,
        pid: process.pid,
        startedAt: new Date(Date.now() - 5000).toISOString(),
      }),
    );
    writeFileSync(
      path.join(testDir, `${liveNewer}.json`),
      JSON.stringify({ runId: liveNewer, agentId: testAgent, pid: process.pid, startedAt: new Date().toISOString() }),
    );

    const resolved = ctx.resolveDynamicRunId("", testAgent);
    assert.equal(resolved, liveNewer);
    assert.equal(existsSync(path.join(testDir, `${deadRun}.json`)), false);
    assert.equal(existsSync(path.join(testDir, `${badPidRun}.json`)), false);
    assert.equal(
      ctx.resolveDynamicRunId("44444444-4444-4444-8444-444444444444", testAgent),
      "44444444-4444-4444-8444-444444444444",
    );
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseUpgradeArgs, runStagedUpgrade } from "./upgrade-paperclip-staged.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "upgrade-paperclip-staged.mjs");

function baseOpts(overrides = {}) {
  return {
    targetVersion: "2026.1221.0",
    currentVersion: "2026.1214.0",
    runtimeDir: "/opt/fake-paperclip/runtime",
    backupDir: "/opt/fake-backups/paperclip",
    service: "paperclip.service",
    healthUrl: "http://127.0.0.1:3100/api/health",
    healthAttempts: 3,
    healthDelayMs: 0,
    orphanDrainCmd: "echo draining",
    patches: [
      "vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
      "vm/services/patch-claude-process-quota.mjs",
    ],
    rollbackPatches: null,
    compatReport: null,
    json: true,
    execute: false,
    backupStamp: "test-stamp",
    ...overrides,
  };
}

test("dry-run emits full plan including orphan-drain hook and rollback plan with zero side effects", async () => {
  const called = [];
  const res = await runStagedUpgrade(baseOpts(), {
    existsSync: () => false,
    runCommand: (step) => { called.push(step.name); },
    checkHealth: async () => { called.push("health"); return { ok: true, status: 200 }; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "dry-run");
  assert.deepEqual(called, []);
  assert.deepEqual(
    res.plan.map((s) => s.name),
    [
      "preflight",
      "backup",
      "orphan-drain",
      "install",
      "patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
      "patch:vm/services/patch-claude-process-quota.mjs",
      "restart",
      "health",
    ],
  );
  assert.deepEqual(
    res.rollbackPlan.map((s) => s.name),
    [
      "rollback:restore-version",
      "rollback:patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
      "rollback:patch:vm/services/patch-claude-process-quota.mjs",
      "rollback:restart",
      "rollback:health",
    ],
  );
  assert.match(res.plan.find((s) => s.name === "install").command, /@paperclipai\/server@2026\.1221\.0/);
  assert.match(res.rollbackPlan[0].command, /@paperclipai\/server@2026\.1214\.0/);
});

test("CLI defaults to dry-run and validates inputs", () => {
  const dry = spawnSync(process.execPath, [SCRIPT, "--target-version", "2026.1221.0", "--current-version", "2026.1214.0", "--json"], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.mode, "dry-run");
  assert.equal(parsed.ok, true);

  const badVer = spawnSync(process.execPath, [SCRIPT, "--target-version", "2026.1221.0;rm -rf /"], { encoding: "utf8" });
  assert.equal(badVer.status, 2);

  const badBackup = spawnSync(process.execPath, [SCRIPT, "--target-version", "2026.1221.0", "--runtime-dir", "/tmp/rt", "--backup-dir", "/tmp/rt/bak"], { encoding: "utf8" });
  assert.equal(badBackup.status, 2);
});

test("--execute happy path runs every step in order without rollback", async () => {
  const log = [];
  const res = await runStagedUpgrade(baseOpts({ execute: true }), {
    runCommand: (step) => { log.push(step.name); },
    checkHealth: async (url) => { log.push(`health:${url}`); return { ok: true, status: 200 }; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "execute");
  assert.equal(res.rolledBack, false);
  assert.deepEqual(res.rollbackSteps, []);
  assert.deepEqual(log, [
    "backup",
    "orphan-drain",
    "install",
    "patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
    "patch:vm/services/patch-claude-process-quota.mjs",
    "restart",
    "health:http://127.0.0.1:3100/api/health",
  ]);
});

test("--execute automatically rolls back on failed health check", async () => {
  const log = [];
  let healthCalls = 0;
  const res = await runStagedUpgrade(baseOpts({ execute: true }), {
    runCommand: (step) => { log.push(step.name); },
    checkHealth: async () => {
      healthCalls += 1;
      log.push(`health#${healthCalls}`);
      return healthCalls === 1
        ? { ok: false, error: "HTTP 503", attempts: 3 }
        : { ok: true, status: 200, attempt: 1 };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.failedStep, "health");
  assert.equal(res.rolledBack, true);
  assert.deepEqual(log, [
    "backup",
    "orphan-drain",
    "install",
    "patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
    "patch:vm/services/patch-claude-process-quota.mjs",
    "restart",
    "health#1",
    "rollback:restore-version",
    "rollback:patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
    "rollback:patch:vm/services/patch-claude-process-quota.mjs",
    "rollback:restart",
    "health#2",
  ]);
});

test("--execute automatically rolls back when patch re-apply fails", async () => {
  const log = [];
  const res = await runStagedUpgrade(baseOpts({ execute: true }), {
    runCommand: (step) => {
      log.push(step.name);
      if (step.name === "patch:vm/services/patch-claude-process-quota.mjs") {
        throw new Error("anchor drift");
      }
    },
    checkHealth: async () => {
      log.push("health");
      return { ok: true, status: 200 };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.failedStep, "patch:vm/services/patch-claude-process-quota.mjs");
  assert.match(res.error, /anchor drift/);
  assert.equal(res.rolledBack, true);
  assert.deepEqual(log, [
    "backup",
    "orphan-drain",
    "install",
    "patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
    "patch:vm/services/patch-claude-process-quota.mjs",
    "rollback:restore-version",
    "rollback:patch:vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs",
    "rollback:patch:vm/services/patch-claude-process-quota.mjs",
    "rollback:restart",
    "health",
  ]);
});

test("--execute blocks before backup when compat report has broken server patches", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-compat-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify({
    version: "2026.1221.0",
    patches: [{ path: "vm/services/patch-dot-offer-expiry.mjs", classification: "server", status: "broken" }],
  }));

  const called = [];
  await assert.rejects(
    () => runStagedUpgrade(parseUpgradeArgs([
      "--target-version", "2026.1221.0",
      "--current-version", "2026.1214.0",
      "--compat-report", reportPath,
      "--execute",
    ]), { runCommand: (s) => called.push(s.name) }),
    /broken server patch/,
  );
  assert.deepEqual(called, []);
});

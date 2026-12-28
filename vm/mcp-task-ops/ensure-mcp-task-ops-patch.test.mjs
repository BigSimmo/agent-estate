import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OLD_ASSERT_MCP,
  OLD_BOARD_OVERRIDE,
  OLD_CANCEL_ACTIVE,
  applyPatchText,
  isPatchedText,
  runPatchCli,
} from "./ensure-mcp-task-ops-patch.mjs";

function makeFixtureIssuesJs() {
  return `// Fixture routes/issues.js
export function makeIssueHandlers({ heartbeat, heartbeatRuns, and, eq, inArray, sql, forbidden, conflict }) {
${OLD_ASSERT_MCP}

  function makeTransitionOpts(req) {
    return {
      ${OLD_BOARD_OVERRIDE}
    };
  }

  function makeSecondTransitionOpts(req) {
    return {
      ${OLD_BOARD_OVERRIDE}
    };
  }

  function checkCancel(req, existing, updateFields) {
    ${OLD_CANCEL_ACTIVE}
    return shouldCancelActiveRunForCancelledStatus;
  }

  return { assertMcpTaskParticipation, makeTransitionOpts, makeSecondTransitionOpts, checkCancel };
}
`;
}

function createTempRuntime(content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-task-ops-test-"));
  const runtimeDir = path.join(root, "runtime");
  const backupDir = path.join(root, "backups");
  const targetDir = path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist", "routes");
  fs.mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, "issues.js");
  fs.writeFileSync(target, content, "utf8");
  return { root, runtimeDir, backupDir, target };
}

test("apply, check, idempotency, and undo restore exact original bytes", () => {
  const original = makeFixtureIssuesJs();
  const originalSha = crypto.createHash("sha256").update(original, "utf8").digest("hex");
  const { root, runtimeDir, backupDir, target } = createTempRuntime(original);

  try {
    // --check fails before apply
    assert.throws(
      () => runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--check"]),
      /patch missing/,
    );

    // --apply succeeds (with --allow-unverified-sha for fixture)
    const r1 = runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--apply", "--allow-unverified-sha"]);
    assert.equal(r1.status, "applied");
    assert.equal(r1.originalSha256, originalSha);
    assert.ok(isPatchedText(fs.readFileSync(target, "utf8")));

    // --check succeeds after apply
    const c1 = runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--check"]);
    assert.equal(c1.status, "ok");

    // Second --apply is idempotent
    const r2 = runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--apply", "--allow-unverified-sha"]);
    assert.equal(r2.status, "already_applied");

    // --undo restores exact original bytes and SHA-256
    const u1 = runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--undo"]);
    assert.equal(u1.status, "restored");
    assert.equal(u1.sha256, originalSha);
    assert.equal(fs.readFileSync(target, "utf8"), original);

    // --check fails again after undo
    assert.throws(
      () => runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--check"]),
      /patch missing/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("patched assertMcpTaskParticipation allows in_review, clears queued/scheduled_retry, blocks active running", async () => {
  const { text } = applyPatchText(makeFixtureIssuesJs());
  const tmpFile = path.join(os.tmpdir(), `mcp-task-ops-behavior-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmpFile, text, "utf8");
  try {
    const mod = await import(`file://${tmpFile}`);
    const cancelled = [];
    let rows = [];
    const handlers = mod.makeIssueHandlers({
      heartbeat: { cancelRun: async (id, reason) => { cancelled.push({ id, reason }); } },
      heartbeatRuns: { id: "id", status: "status", companyId: "companyId", nativeIssueId: "nativeIssueId", contextSnapshot: "contextSnapshot" },
      and: (...a) => a,
      eq: (...a) => a,
      inArray: (...a) => a,
      sql: (s, ...v) => ({ s, v }),
      forbidden: (msg, details) => Object.assign(new Error(msg), { status: 403, details }),
      conflict: (msg, details) => Object.assign(new Error(msg), { status: 409, details }),
    });
    const query = {
      select: () => ({
        from: () => ({
          where: async () => rows,
        }),
      }),
    };

    // 1. in_review + pending executionState no longer throws MCP_REVIEW_REQUIRED
    rows = [];
    await handlers.assertMcpTaskParticipation(query, {
      id: "issue-1",
      companyId: "co-1",
      status: "in_review",
      executionState: { status: "pending" },
    });

    // 2. Stale queued + scheduled_retry runs are cancelled instead of throwing MCP_ACTIVE_EXECUTION
    rows = [
      { id: "run-q1", status: "queued" },
      { id: "run-r1", status: "scheduled_retry" },
    ];
    await handlers.assertMcpTaskParticipation(query, { id: "issue-2", companyId: "co-1", status: "todo" });
    assert.deepEqual(cancelled.map((c) => c.id), ["run-q1", "run-r1"]);

    // 3. Actively running execution still throws 409 MCP_ACTIVE_EXECUTION
    rows = [{ id: "run-active", status: "running" }];
    await assert.rejects(
      () => handlers.assertMcpTaskParticipation(query, { id: "issue-3", companyId: "co-1", status: "in_progress" }),
      (err) => err.status === 409 && err.details?.code === "MCP_ACTIVE_EXECUTION",
    );

    // 3b. A running run listed after queued/scheduled_retry runs throws 409 without cancelling them
    cancelled.length = 0;
    rows = [
      { id: "run-q2", status: "queued" },
      { id: "run-r2", status: "scheduled_retry" },
      { id: "run-active2", status: "running" },
    ];
    await assert.rejects(
      () => handlers.assertMcpTaskParticipation(query, { id: "issue-4", companyId: "co-1", status: "in_progress" }),
      (err) => err.status === 409 && err.details?.code === "MCP_ACTIVE_EXECUTION",
    );
    assert.deepEqual(cancelled, []);

    // 4. mcp_oauth board actor gets allowBoardOverride: true and cancels active run on cancelled status
    const mcpReq = { actor: { type: "board", source: "mcp_oauth" } };
    assert.equal(handlers.makeTransitionOpts(mcpReq).allowBoardOverride, true);
    assert.equal(handlers.makeSecondTransitionOpts(mcpReq).allowBoardOverride, true);
    assert.equal(handlers.checkCancel(mcpReq, { status: "in_progress" }, { status: "cancelled" }), true);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('patch removes 403 MCP_REVIEW_REQUIRED but preserves the 409 MCP_ACTIVE_EXECUTION guard for running executions', async () => {
  const mod = await import('./ensure-mcp-task-ops-patch.mjs');
  assert.ok(mod.OLD_ASSERT_MCP.includes('MCP_REVIEW_REQUIRED'));
  assert.ok(!mod.NEW_ASSERT_MCP.includes('MCP_REVIEW_REQUIRED'));
  assert.ok(!mod.NEW_ASSERT_MCP.includes('forbidden('));
  assert.match(mod.NEW_ASSERT_MCP, /run\.status === "running"\)\) \{\s*throw conflict\([^)]*\{ code: "MCP_ACTIVE_EXECUTION" \}\)/);
  // The running check throws BEFORE any queued/scheduled_retry run is cancelled.
  const runningAt = mod.NEW_ASSERT_MCP.indexOf('run.status === "running"');
  const throwAt = mod.NEW_ASSERT_MCP.indexOf('MCP_ACTIVE_EXECUTION');
  const cancelAt = mod.NEW_ASSERT_MCP.indexOf('heartbeat.cancelRun');
  assert.ok(runningAt > 0 && throwAt > runningAt && cancelAt > throwAt, 'running check must precede cancellation');
});

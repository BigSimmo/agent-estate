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
  OLD_RUN_CAP_GUARD,
  NEW_ASSERT_MCP,
  NEW_BOARD_OVERRIDE,
  NEW_CANCEL_ACTIVE,
  NEW_RUN_CAP_GUARD,
  applyPatchText,
  isPatchedText,
  runPatchCli,
} from "./ensure-mcp-task-ops-patch.mjs";

function makeFixtureIssuesJs() {
  return `// Fixture routes/issues.js
export function makeIssueHandlers({
  heartbeat,
  heartbeatRuns,
  and,
  eq,
  inArray,
  sql,
  forbidden,
  conflict,
  db,
  logActivity,
  observeCrossIssueInfluence,
  crossIssueInfluenceRunContextError,
  issueWriteDenialLabels,
  crossIssueInfluenceLimitError,
}) {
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

${OLD_RUN_CAP_GUARD}
        const decision = await observeCrossIssueInfluence(db, {
            companyId: issue.companyId,
            runId: req.actor.runId,
            agentId: req.actor.agentId,
            responsibleUserId: req.actor.onBehalfOfUserId ?? null,
            targetIssueId: issue.id,
            targetIssueIdentifier: issue.identifier ?? null,
            kind,
        });
        if (!decision || decision.allowed)
            return true;
        const labels = await issueWriteDenialLabels(req, {
            identifier: issue.identifier ?? null,
            assigneeAgentId: null,
        });
        res.status(429).json(crossIssueInfluenceLimitError(decision, {
            actorLabel: labels.actorLabel,
            issueIdentifier: labels.issueIdentifier,
        }));
        return false;
    }

  return {
    assertMcpTaskParticipation,
    makeTransitionOpts,
    makeSecondTransitionOpts,
    checkCancel,
    assertCrossIssueInfluenceWithinRunCap,
  };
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

test("upgrades cleanly from V1-only patched file to V2 patched file and rejects partial marker corruption", () => {
  const v1Only = makeFixtureIssuesJs()
    .replace(OLD_ASSERT_MCP, NEW_ASSERT_MCP)
    .replaceAll(OLD_BOARD_OVERRIDE, NEW_BOARD_OVERRIDE)
    .replace(OLD_CANCEL_ACTIVE, NEW_CANCEL_ACTIVE);

  assert.equal(isPatchedText(v1Only), false);
  const upgraded = applyPatchText(v1Only);
  assert.equal(upgraded.changed, true);
  assert.equal(isPatchedText(upgraded.text), true);

  // Re-applying on upgraded text is a no-op
  const second = applyPatchText(upgraded.text);
  assert.equal(second.changed, false);
  assert.equal(second.text, upgraded.text);

  // Corrupted/partial V1 text must fail closed
  const corruptedV1 = makeFixtureIssuesJs().replace(OLD_ASSERT_MCP, NEW_ASSERT_MCP);
  assert.throws(() => applyPatchText(corruptedV1), /partial or corrupted patch marker/);

  // Corrupted/partial runless marker must fail closed
  const corruptedV2 = makeFixtureIssuesJs().replace(OLD_RUN_CAP_GUARD, NEW_RUN_CAP_GUARD);
  assert.throws(() => applyPatchText(corruptedV2), /partial or corrupted patch marker/);

  // runPatchCli must refuse in-place V1 -> V2 upgrade so active-install.json keeps the original backup
  const { root, runtimeDir, backupDir } = createTempRuntime(v1Only);
  try {
    const sentinel = JSON.stringify({ backupFile: "orig.bak", originalSha256: "deadbeef" });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, "active-install.json"), sentinel, "utf8");
    assert.throws(
      () => runPatchCli(["--runtime-dir", runtimeDir, "--backup-dir", backupDir, "--apply", "--allow-unverified-sha"]),
      /existing V1 patch detected; run --undo first/,
    );
    assert.equal(fs.readFileSync(path.join(backupDir, "active-install.json"), "utf8"), sentinel);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("patched assertCrossIssueInfluenceWithinRunCap allows runless agent_key only and keeps all other guards", async () => {
  const { text } = applyPatchText(makeFixtureIssuesJs());
  const tmpFile = path.join(os.tmpdir(), `mcp-task-ops-runless-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(tmpFile, text, "utf8");
  const prevEnv = process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES;
  try {
    const mod = await import(`file://${tmpFile}`);
    const observed = [];
    const auditLogs = [];
    let observeResult = { allowed: true };
    const handlers = mod.makeIssueHandlers({
      heartbeat: { cancelRun: async () => {} },
      heartbeatRuns: {},
      and: (...a) => a,
      eq: (...a) => a,
      inArray: (...a) => a,
      sql: (s, ...v) => ({ s, v }),
      forbidden: (msg, details) => Object.assign(new Error(msg), { status: 403, details }),
      conflict: (msg, details) => Object.assign(new Error(msg), { status: 409, details }),
      db: {},
      logActivity: async (_db, entry) => { auditLogs.push(entry); },
      observeCrossIssueInfluence: async (_db, input) => {
        observed.push(input);
        if (input.runId === "not-a-uuid" || String(input.runId).trim() === "") {
          throw Object.assign(new Error("run context required"), {
            status: 403,
            code: "cross_issue_influence_run_context_required",
          });
        }
        return observeResult;
      },
      crossIssueInfluenceRunContextError: () =>
        Object.assign(new Error("run context required"), {
          status: 403,
          code: "cross_issue_influence_run_context_required",
        }),
      issueWriteDenialLabels: async () => ({ actorLabel: "agent", issueIdentifier: "JOSA-1" }),
      crossIssueInfluenceLimitError: (decision) => ({ error: "cap exceeded", decision }),
    });

    const issue = { id: "issue-uuid-1", companyId: "co-1", identifier: "JOSA-1" };
    const makeRes = () => ({
      statusCode: 200,
      payload: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.payload = body; return this; },
    });

    // 1. Default (unset, "", "1", "true", "on", "yes"): allows runless agent_key and writes audit log
    for (const onVal of [undefined, "", "   ", "1", "true", "on", "yes", "TRUE"]) {
      if (onVal === undefined) {
        delete process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES;
      } else {
        process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES = onVal;
      }
      observed.length = 0;
      auditLogs.length = 0;
      assert.equal(
        await handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: "ag-1", keyId: "key-1", onBehalfOfUserId: "u-1", runId: undefined } },
          makeRes(),
          issue,
          "update",
        ),
        true,
      );
      assert.equal(observed.length, 0);
      assert.equal(auditLogs.length, 1);
      assert.equal(auditLogs[0].action, "issue.runless_agent_key_write_allowed");
      assert.equal(auditLogs[0].agentApiKeyId, "key-1");
      assert.equal(auditLogs[0].details.agentApiKeyId, "key-1");
      assert.equal(auditLogs[0].responsibleUserIdOverride, "u-1");
      assert.equal("responsibleUserId" in auditLogs[0], false);
      assert.equal(auditLogs[0].issueId, "issue-uuid-1");
    }

    // 1b. Falsy runId variants (null, "", 0, false) also allow interactive agent_key
    delete process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES;
    for (const falsyRunId of [null, "", 0, false]) {
      auditLogs.length = 0;
      assert.equal(
        await handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: "ag-1", keyId: "key-1", runId: falsyRunId } },
          makeRes(),
          issue,
          "comment",
        ),
        true,
      );
      assert.equal(auditLogs.length, 1);
    }

    // 2. Opt-out values AND unrecognized typos fail closed to strict 403
    for (const offVal of ["0", "false", " false ", "off", "no", "FALSE", "disabled", "falsee", "n"]) {
      process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES = offVal;
      auditLogs.length = 0;
      await assert.rejects(
        () => handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: "ag-1", runId: undefined } },
          makeRes(),
          issue,
          "update",
        ),
        (err) => err.status === 403 && err.code === "cross_issue_influence_run_context_required",
      );
      assert.equal(auditLogs.length, 0);
    }
    delete process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES;

    // 2b. Scoped non-interactive agent_key kinds (task_bridge, skill_test) still throw 403
    for (const kind of ["task_bridge", "skill_test"]) {
      auditLogs.length = 0;
      await assert.rejects(
        () => handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: "ag-1", keyScope: { kind }, runId: undefined } },
          makeRes(),
          issue,
          "update",
        ),
        (err) => err.status === 403 && err.code === "cross_issue_influence_run_context_required",
      );
      assert.equal(auditLogs.length, 0);
    }

    // 3. agent_jwt, undefined source, and mcp_oauth (as agent type) with runId: null still throw 403
    for (const badSource of ["agent_jwt", undefined, "mcp_oauth"]) {
      await assert.rejects(
        () => handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: badSource, agentId: "ag-1", runId: null } },
          makeRes(),
          issue,
          "update",
        ),
        (err) => err.status === 403 && err.code === "cross_issue_influence_run_context_required",
      );
    }

    // 4. agent_key with missing agentId (null, "", undefined) still throws 403
    for (const badAgentId of [null, "", undefined]) {
      await assert.rejects(
        () => handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: badAgentId, runId: null } },
          makeRes(),
          issue,
          "update",
        ),
        (err) => err.status === 403 && err.code === "cross_issue_influence_run_context_required",
      );
    }

    // 5a. agent_key with spoofed/malformed or whitespace runId still enters observeCrossIssueInfluence and gets 403
    for (const badRunId of ["not-a-uuid", "   "]) {
      observed.length = 0;
      await assert.rejects(
        () => handlers.assertCrossIssueInfluenceWithinRunCap(
          { actor: { type: "agent", source: "agent_key", agentId: "ag-1", runId: badRunId } },
          makeRes(),
          issue,
          "update",
        ),
        (err) => err.status === 403 && err.code === "cross_issue_influence_run_context_required",
      );
      assert.equal(observed.length, 1);
    }

    // 5b. agent_key with explicit runId still enforces the 20-write cross-issue cap (429)
    observed.length = 0;
    observeResult = { allowed: false, cap: 20, count: 21 };
    const res429 = makeRes();
    const ok429 = await handlers.assertCrossIssueInfluenceWithinRunCap(
      { actor: { type: "agent", source: "agent_key", agentId: "ag-1", runId: "11111111-1111-4111-8111-111111111111" } },
      res429,
      issue,
      "update",
    );
    assert.equal(ok429, false);
    assert.equal(res429.statusCode, 429);
    assert.equal(observed.length, 1);

    // 6. board actor returns true without calling observeCrossIssueInfluence or logActivity
    observed.length = 0;
    auditLogs.length = 0;
    assert.equal(
      await handlers.assertCrossIssueInfluenceWithinRunCap(
        { actor: { type: "board", source: "session" } },
        makeRes(),
        issue,
        "update",
      ),
      true,
    );
    assert.equal(observed.length, 0);
    assert.equal(auditLogs.length, 0);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES;
    } else {
      process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES = prevEnv;
    }
    fs.rmSync(tmpFile, { force: true });
  }
});

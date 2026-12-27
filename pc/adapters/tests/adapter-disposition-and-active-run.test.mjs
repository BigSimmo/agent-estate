import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { adapterTaskDisposition } from "../codex-task-disposition.mjs";
import {
  isBlockedRunReport,
  registerActiveRun,
  resolvePaperclipTaskBrief,
} from "../paperclip-run-helper.mjs";

const VALID_RUN_ID = "11111111-2222-4333-8444-555555555555";
const VALID_AGENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ISSUE_ID = "99999999-8888-4777-8666-555555555555";
const COMPANY_ID = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01";

test("registerActiveRun writes valid UUID active-run metadata and cleans up idempotently", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "active-runs-test-"));
  try {
    const reg = registerActiveRun({
      issue: { id: ISSUE_ID, identifier: "JOSA-2102" },
      activeRunsRoot: root,
      env: { PAPERCLIP_RUN_ID: VALID_RUN_ID, PAPERCLIP_AGENT_ID: VALID_AGENT_ID },
      pid: 42424,
    });
    const expectedPath = path.join(root, VALID_AGENT_ID, `${VALID_RUN_ID}.json`);
    assert.equal(reg.filePath, expectedPath);
    assert.equal(existsSync(expectedPath), true);

    const parsed = JSON.parse(readFileSync(expectedPath, "utf8"));
    assert.equal(parsed.runId, VALID_RUN_ID);
    assert.equal(parsed.agentId, VALID_AGENT_ID);
    assert.equal(parsed.issueId, ISSUE_ID);
    assert.equal(parsed.issueIdentifier, "JOSA-2102");
    assert.equal(parsed.pid, 42424);
    assert.equal(Number.isFinite(Date.parse(parsed.startedAt)), true);

    reg.cleanup();
    assert.equal(existsSync(expectedPath), false);
    // Second cleanup call must be a safe no-op.
    assert.doesNotThrow(() => reg.cleanup());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerActiveRun is a safe no-op when runId or agentId is missing or non-UUID", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "active-runs-noop-"));
  try {
    for (const env of [
      {},
      { PAPERCLIP_RUN_ID: "not-a-uuid", PAPERCLIP_AGENT_ID: VALID_AGENT_ID },
      { PAPERCLIP_RUN_ID: VALID_RUN_ID, PAPERCLIP_AGENT_ID: "agent" },
      { PAPERCLIP_RUN_ID: "", PAPERCLIP_AGENT_ID: "" },
    ]) {
      const reg = registerActiveRun({ issue: { id: ISSUE_ID }, activeRunsRoot: root, env });
      assert.equal(reg.filePath, "");
      assert.doesNotThrow(() => reg.cleanup());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [label, input, expected] of [
  ["explicit Status: blocked", { stdout: "Status: blocked\nBlackout window active.", exitCode: 0, timedOut: false }, "blocked"],
  ["explicit Status: in_review", { stdout: "Status: in_review\nReady for peer check.", exitCode: 0, timedOut: false }, "in_review"],
  ["explicit Status: in_progress", { stdout: "Status: in_progress\nStill running.", exitCode: 0, timedOut: false }, undefined],
  ["explicit Status: done", { stdout: "Status: done\nFinished.\n[PROOF] command=test exit_code=0 scope=assignment", exitCode: 0, timedOut: false }, "done"],
  ["leading bold Outcome: BLOCKED", { stdout: "**Outcome: BLOCKED — closed window**\nWaiting until 03:30 AWST.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold key Outcome**: BLOCKED", { stdout: "**Outcome**: BLOCKED — closed window\nWaiting.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold key Status:** blocked", { stdout: "**Status:** blocked — held\nPending.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold Status: blocked", { stdout: "**Status: blocked — held**\nPending approval.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading backtick Outcome: BLOCKED", { stdout: "`Outcome: BLOCKED`\nCannot proceed.", exitCode: 0, timedOut: false }, "blocked"],
  ["triple-backtick fence starting with Status: blocked ignored", { stdout: "```Status: blocked```", exitCode: 0, timedOut: false }, "done"],
  ["conflicting Status lines", { stdout: "Status: done\nStatus: blocked", exitCode: 0, timedOut: false }, undefined],
  ["fenced code example ignored", { stdout: "Example:\n```\nStatus: blocked\n```", exitCode: 0, timedOut: false }, "done"],
  ["non-zero exit code", { stdout: "Status: blocked", exitCode: 1, timedOut: false }, undefined],
  ["timed out run", { stdout: "Status: done", exitCode: 0, timedOut: true }, undefined],
  ["plain reply fallback", { stdout: "Completed all verification checks.", exitCode: 0, timedOut: false }, "done"],
  ["empty stdout fallback", { stdout: "", exitCode: 0, timedOut: false }, "done"],
]) {
  test(`adapterTaskDisposition: ${label}`, () => {
    assert.equal(adapterTaskDisposition(input, { id: ISSUE_ID }), expected);
  });
}

for (const [label, body, expected] of [
  ["antigravity Completed run + bold Outcome: BLOCKED", "[antigravity] Completed run:\n**Outcome: BLOCKED — maintenance window closed**", true],
  ["antigravity Completed run + bold key Outcome**: BLOCKED", "[antigravity] Completed run:\n**Outcome**: BLOCKED — maintenance window closed", true],
  ["antigravity Completed run + bold key Status:** blocked", "[antigravity] Completed run:\n**Status:** blocked — waiting", true],
  ["underscore slug + Status: blocked", "[hermes_local] Run result:\nStatus: blocked", true],
  ["triple-backtick fence on first line ignored", "[antigravity] Completed run:\n```Status: blocked```", false],
  ["antigravity Completed run + Status: blocked", "[antigravity] Completed run:\nStatus: blocked\nNeeds VM window.", true],
  ["routed codex Run result + Status: blocked", "[HERMES_ROUTE cid=1 hops=1 visited=paperclip mode=dispatch]\n[codex] Run result:\nStatus: blocked\nWaiting.", true],
  ["inline header + Status: blocked", "[claude-cli] Completed run: Status: blocked", true],
  ["fenced code block mentioning blocked", "[antigravity] Completed run:\nExample output:\n```\nStatus: blocked\n```", false],
  ["mid-body blocked mention", "[antigravity] Completed run:\nChecked all services.\nStatus: blocked", false],
  ["normal completed run with proof", "[antigravity] Completed run:\nStatus: done\nAll green.\n[PROOF] command=node --test exit_code=0 scope=assignment", false],
  ["empty text", "", false],
]) {
  test(`isBlockedRunReport: ${label}`, () => {
    assert.equal(isBlockedRunReport(body), expected);
  });
}

async function runRepairWakeScenario(priorCommentBody) {
  const patchBodies = [];
  const priorRunId = "22222222-3333-4444-8555-666666666666";
  const currentRunId = "33333333-4444-4555-8666-777777777777";
  const issue = {
    id: ISSUE_ID,
    identifier: "JOSA-2102",
    companyId: COMPANY_ID,
    title: "Synthetic repair wake test",
    description: "Verify repair wake honors blocked vs done prior comments.",
    status: "in_progress",
    statusVersion: 4,
    assigneeAgentId: VALID_AGENT_ID,
    assigneeUserId: null,
    executionRunId: currentRunId,
    checkoutRunId: currentRunId,
    startedAt: "2026-12-27T10:00:00.000Z",
    executionLockedAt: "2026-12-27T10:00:00.000Z",
    blockedBy: [],
  };
  let currentIssue = { ...issue };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    res.setHeader("Content-Type", "application/json");

    if (req.method === "GET" && req.url === `/api/heartbeat-runs/${currentRunId}`) {
      res.end(JSON.stringify({
        id: currentRunId,
        startedAt: "2026-12-27T10:05:00.000Z",
        retryOfRunId: priorRunId,
        contextSnapshot: {
          issueId: ISSUE_ID,
          wakeReason: "issue_disposition_repair",
          retryOfRunId: priorRunId,
        },
      }));
      return;
    }
    if (req.method === "GET" && req.url === `/api/issues/${ISSUE_ID}`) {
      res.end(JSON.stringify(currentIssue));
      return;
    }
    if (req.method === "GET" && req.url.startsWith(`/api/issues/${ISSUE_ID}/comments`)) {
      res.end(JSON.stringify([
        {
          id: "cmt-1",
          authorType: "agent",
          authorAgentId: VALID_AGENT_ID,
          createdByRunId: priorRunId,
          createdAt: "2026-12-27T10:02:00.000Z",
          body: priorCommentBody,
        },
      ]));
      return;
    }
    if (req.method === "GET" && req.url.startsWith(`/api/issues/${ISSUE_ID}/activity`)) {
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === "PATCH" && req.url === `/api/issues/${ISSUE_ID}`) {
      patchBodies.push(body);
      currentIssue = {
        ...currentIssue,
        status: body.status ?? currentIssue.status,
        executionRunId: null,
        checkoutRunId: null,
        executionLockedAt: null,
      };
      res.end(JSON.stringify(currentIssue));
      return;
    }
    res.end(JSON.stringify([]));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  const savedEnv = {};
  const overrides = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${port}`,
    PAPERCLIP_API_KEY: "test-api-key",
    PAPERCLIP_COMPANY_ID: COMPANY_ID,
    PAPERCLIP_AGENT_ID: VALID_AGENT_ID,
    PAPERCLIP_RUN_ID: currentRunId,
    PAPERCLIP_TASK_ID: ISSUE_ID,
    PAPERCLIP_WAKE_REASON: "issue_disposition_repair",
  };
  for (const [k, v] of Object.entries(overrides)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }

  try {
    const brief = await resolvePaperclipTaskBrief({
      parsedArgs: { promptArg: "", extraArgs: [], session: "" },
      supportsReview: true,
    });
    return { brief, patchBodies };
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.close();
  }
}

test("resolvePaperclipTaskBrief repairWake patches status=blocked when prior run comment reported a blocker", async () => {
  const { brief, patchBodies } = await runRepairWakeScenario(
    "[antigravity] Completed run:\n**Outcome: BLOCKED — paperclip-vm maintenance blackout active until 03:30 AWST**",
  );
  assert.equal(brief.dispositionRecorded, true);
  assert.equal(patchBodies.length, 1);
  assert.equal(patchBodies[0].status, "blocked");
  assert.match(patchBodies[0].unblockDescriptor?.action || "", /prior run comment/i);
});

test("resolvePaperclipTaskBrief repairWake preserves in_review (non-blocked) recovery for prior completed run comment", async () => {
  const { brief, patchBodies } = await runRepairWakeScenario(
    "[antigravity] Completed run:\nStatus: done\nAll checks verified.\n[PROOF] command=node --test exit_code=0 scope=assignment",
  );
  assert.equal(brief.dispositionRecorded, true);
  assert.equal(patchBodies.length, 1);
  // Prior-run recovery intentionally holds completion for review (fromPriorRun guard), never misclassifying it as blocked.
  assert.equal(patchBodies[0].status, "in_review");
});

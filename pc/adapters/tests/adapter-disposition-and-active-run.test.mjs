import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { adapterTaskDisposition } from "../codex-task-disposition.mjs";
import {
  isBlockedRunReport,
  registerActiveRun,
  resolvePaperclipTaskBrief,
  statedEnding,
} from "../paperclip-run-helper.mjs";

const execNode = promisify(execFile);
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

test("registerActiveRun fails gracefully when activeRunsRoot cannot be created", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "active-runs-unwritable-"));
  const blockerFile = path.join(dir, "not-a-directory");
  writeFileSync(blockerFile, "file", "utf8");
  try {
    const reg = registerActiveRun({
      issue: { id: ISSUE_ID, identifier: "JOSA-2102" },
      activeRunsRoot: blockerFile,
      env: { PAPERCLIP_RUN_ID: VALID_RUN_ID, PAPERCLIP_AGENT_ID: VALID_AGENT_ID },
    });
    assert.equal(reg.filePath, "");
    assert.doesNotThrow(() => reg.cleanup());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, input, expected] of [
  ["explicit Status: blocked", { stdout: "Status: blocked\nBlackout window active.", exitCode: 0, timedOut: false }, "blocked"],
  ["explicit Status: in_review", { stdout: "Status: in_review\nReady for peer check.", exitCode: 0, timedOut: false }, "in_review"],
  ["bold Status: in_review", { stdout: "**Status: in_review**\nReady for peer check.", exitCode: 0, timedOut: false }, "in_review"],
  ["Status: in_review with inline reason", { stdout: "Status: in_review — ready for peer check", exitCode: 0, timedOut: false }, "in_review"],
  ["explicit Status: in_progress", { stdout: "Status: in_progress\nStill running.", exitCode: 0, timedOut: false }, undefined],
  ["preamble + Status: in_progress", { stdout: "Checked half the hosts.\nStatus: in_progress", exitCode: 0, timedOut: false }, undefined],
  ["explicit Status: done", { stdout: "Status: done\nFinished.\n[PROOF] command=test exit_code=0 scope=assignment", exitCode: 0, timedOut: false }, "done"],
  ["leading bold Outcome: BLOCKED", { stdout: "**Outcome: BLOCKED — closed window**\nWaiting until 03:30 AWST.", exitCode: 0, timedOut: false }, "blocked"],
  ["preamble + bold Outcome: BLOCKED", { stdout: "Checked the clock.\n**Outcome: BLOCKED — closed window**", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold key Outcome**: BLOCKED", { stdout: "**Outcome**: BLOCKED — closed window\nWaiting.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold key Status:** blocked", { stdout: "**Status:** blocked — held\nPending.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading bold Status: blocked", { stdout: "**Status: blocked — held**\nPending approval.", exitCode: 0, timedOut: false }, "blocked"],
  ["leading backtick Outcome: BLOCKED", { stdout: "`Outcome: BLOCKED`\nCannot proceed.", exitCode: 0, timedOut: false }, "blocked"],
  ["triple-backtick fence starting with Status: blocked ignored", { stdout: "```Status: blocked```", exitCode: 0, timedOut: false }, "done"],
  ["conflicting Status lines", { stdout: "Status: done\nStatus: blocked", exitCode: 0, timedOut: false }, undefined],
  ["conflicting Status: blocked with reason + Status: done", { stdout: "Status: blocked — waiting\nStatus: done", exitCode: 0, timedOut: false }, undefined],
  ["fenced code example ignored", { stdout: "Example:\n```\nStatus: blocked\n```", exitCode: 0, timedOut: false }, "done"],
  ["blockquoted Status: blocked ignored", { stdout: "> Status: blocked", exitCode: 0, timedOut: false }, "done"],
  ["non-zero exit code", { stdout: "Status: blocked", exitCode: 1, timedOut: false }, undefined],
  ["timed out run", { stdout: "Status: done", exitCode: 0, timedOut: true }, undefined],
  ["plain reply fallback", { stdout: "Completed all verification checks.", exitCode: 0, timedOut: false }, "done"],
  ["empty stdout fallback", { stdout: "", exitCode: 0, timedOut: false }, "done"],
]) {
  test(`adapterTaskDisposition: ${label}`, () => {
    assert.equal(adapterTaskDisposition(input, { id: ISSUE_ID }), expected);
  });
}

test("adapterTaskDisposition does not block ACK-only issues", () => {
  assert.equal(
    adapterTaskDisposition(
      { stdout: "Status: blocked\nNo login.", exitCode: 0, timedOut: false },
      { id: ISSUE_ID, title: "ACK-only: check in" },
    ),
    "done",
  );
});

for (const [label, body, expected] of [
  ["antigravity Completed run + bold Outcome: BLOCKED", "[antigravity] Completed run:\n**Outcome: BLOCKED — maintenance window closed**", true],
  ["antigravity Completed run + preamble + bold Outcome: BLOCKED", "[antigravity] Completed run:\nChecked the clock.\n**Outcome: BLOCKED — maintenance window closed**", true],
  ["antigravity Completed run + bold key Outcome**: BLOCKED", "[antigravity] Completed run:\n**Outcome**: BLOCKED — maintenance window closed", true],
  ["antigravity Completed run + bold key Status:** blocked", "[antigravity] Completed run:\n**Status:** blocked — waiting", true],
  ["underscore slug + Status: blocked", "[hermes_local] Run result:\nStatus: blocked", true],
  ["triple-backtick fence on first line ignored", "[antigravity] Completed run:\n```Status: blocked```", false],
  ["antigravity Completed run + Status: blocked", "[antigravity] Completed run:\nStatus: blocked\nNeeds VM window.", true],
  ["routed codex Run result + Status: blocked", "[HERMES_ROUTE cid=1 hops=1 visited=paperclip mode=dispatch]\n[codex] Run result:\nStatus: blocked\nWaiting.", true],
  ["inline header + Status: blocked", "[claude-cli] Completed run: Status: blocked", true],
  ["fenced code block mentioning blocked", "[antigravity] Completed run:\nExample output:\n```\nStatus: blocked\n```", false],
  ["blockquoted Status: blocked ignored", "[antigravity] Completed run:\n> Status: blocked", false],
  ["conflicting Status: done and Outcome: BLOCKED ignored", "[antigravity] Completed run:\nStatus: done\nOutcome: BLOCKED", false],
  ["normal completed run with proof", "[antigravity] Completed run:\nStatus: done\nAll green.\n[PROOF] command=node --test exit_code=0 scope=assignment", false],
  ["empty text", "", false],
]) {
  test(`isBlockedRunReport: ${label}`, () => {
    assert.equal(isBlockedRunReport(body), expected);
  });
}

test("statedEnding extracts clean reason from bold Outcome: BLOCKED", () => {
  assert.deepEqual(
    statedEnding("[antigravity] Completed run:\n**Outcome: BLOCKED — paperclip-vm maintenance blackout active until 03:30 AWST**"),
    { status: "blocked", reason: "paperclip-vm maintenance blackout active until 03:30 AWST" },
  );
});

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

test("resolvePaperclipTaskBrief repairWake patches status=blocked and preserves stated reason", async () => {
  const { brief, patchBodies } = await runRepairWakeScenario(
    "[antigravity] Completed run:\n**Outcome: BLOCKED — paperclip-vm maintenance blackout active until 03:30 AWST**",
  );
  assert.equal(brief.dispositionRecorded, true);
  assert.equal(patchBodies.length, 1);
  assert.equal(patchBodies[0].status, "blocked");
  assert.equal(
    patchBodies[0].unblockDescriptor?.action,
    "paperclip-vm maintenance blackout active until 03:30 AWST",
  );
});

test("resolvePaperclipTaskBrief repairWake uses fallback unblockAction only when prior blocked comment has no reason", async () => {
  const { brief, patchBodies } = await runRepairWakeScenario(
    "[antigravity] Completed run:\nStatus: blocked",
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

const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

async function runAdapterE2E(wrapper, { childStdout, issueOverrides = {}, wakeReason = "issue_assigned" }) {
  const baseIssue = {
    id: ISSUE_ID,
    identifier: "JOSA-2102",
    companyId: COMPANY_ID,
    title: "Synthetic adapter E2E",
    description: "Verify adapter disposition and review handling.",
    assigneeAgentId: VALID_AGENT_ID,
    assigneeUserId: null,
    status: "in_progress",
    statusVersion: 7,
    executionRunId: VALID_RUN_ID,
    checkoutRunId: VALID_RUN_ID,
    executionLockedAt: "2026-12-27T10:00:00Z",
    blockedBy: [],
    ...issueOverrides,
  };
  let snapshot = baseIssue;
  const writes = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    res.setHeader("Content-Type", "application/json");
    if (req.method !== "GET") writes.push({ method: req.method, url: req.url, body });
    if (req.url === `/api/issues/${ISSUE_ID}`) {
      if (req.method === "PATCH") {
        snapshot = { ...snapshot, status: body.status ?? snapshot.status };
      }
      res.end(JSON.stringify(snapshot));
      return;
    }
    if (req.method === "POST" && req.url === `/api/issues/${ISSUE_ID}/comments`) {
      res.statusCode = 201;
      res.end(JSON.stringify({ id: "c-new" }));
      return;
    }
    res.end(JSON.stringify([]));
  });

  const activeRunsDir = mkdtempSync(path.join(os.tmpdir(), "adapter-e2e-active-"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const entry = new URL(`../run-${wrapper}.mjs`, import.meta.url);
    const helper = dataModule(`
      export * from ${JSON.stringify(new URL("../paperclip-run-helper.mjs", import.meta.url).href)};
      export const recordBridgeTelemetry = () => {};
      export const recordAdapterFinish = ({ cliExitCode = 0, reported = true } = {}) => cliExitCode || (reported ? 0 : 1);
      export const checkAndAdvanceRoute = () => ({ allowed: true, routePresent: false });
      export const resolvePaperclipTaskBrief = async () => ({
        issue: ${JSON.stringify(baseIssue)},
        prompt: "Synthetic job",
        wakeReason: ${JSON.stringify(wakeReason)},
      });
      export const execChecked = async () => ({
        exitCode: 0,
        timedOut: false,
        stderr: "",
        stdout: ${JSON.stringify(childStdout)},
      });
    `);
    const fsMod = dataModule(`
      import * as fs from "node:fs";
      export * from "node:fs";
      export const existsSync = (p) => /^[A-Z]:/i.test(String(p)) || fs.existsSync(p);
    `);
    const source = `
      import { registerHooks } from "node:module";
      const entry = ${JSON.stringify(entry.href)};
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL === entry) {
          if (specifier === "node:fs") return { url: ${JSON.stringify(fsMod)}, shortCircuit: true };
          if (specifier === "./paperclip-run-helper.mjs") return { url: ${JSON.stringify(helper)}, shortCircuit: true };
        }
        return next(specifier, context);
      } });
      process.argv.splice(1, Infinity, ${JSON.stringify(fileURLToPath(entry))});
      await import(entry);
    `;
    const env = {
      ...process.env,
      PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`,
      PAPERCLIP_API_KEY: "synthetic",
      PAPERCLIP_AGENT_ID: VALID_AGENT_ID,
      PAPERCLIP_COMPANY_ID: COMPANY_ID,
      PAPERCLIP_RUN_ID: VALID_RUN_ID,
      PAPERCLIP_WAKE_REASON: wakeReason,
      PAPERCLIP_ACTIVE_RUNS_DIR: activeRunsDir,
      PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
    };
    const res = await execNode(process.execPath, ["--input-type=module", "--eval", source], {
      env,
      timeout: 15_000,
      windowsHide: true,
    }).then(
      (out) => ({ ...out, code: 0 }),
      (err) => ({ code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout || "", stderr: err.stderr || "" }),
    );
    return { ...res, writes };
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(activeRunsDir, { recursive: true, force: true });
  }
}

test("run-agy E2E preserves stated blocker reason from preamble + bold Outcome: BLOCKED", async () => {
  const { code, writes, stderr } = await runAdapterE2E("agy", {
    childStdout: "Checked the clock.\n**Outcome: BLOCKED — paperclip-vm blackout until 03:30 AWST**",
  });
  assert.equal(code, 0, stderr);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "PATCH");
  assert.equal(writes[0].body.status, "blocked");
  assert.equal(writes[0].body.unblockDescriptor?.action, "paperclip-vm blackout until 03:30 AWST");
});

test("run-agy E2E keeps ACK-only issue comment-only even if reply says Status: blocked", async () => {
  const { code, writes, stderr } = await runAdapterE2E("agy", {
    childStdout: "Status: blocked\nNo login.",
    issueOverrides: { title: "ACK-only: ping check" },
  });
  assert.equal(code, 0, stderr);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "POST");
  assert.equal(writes[0].body.status, undefined);
});

test("run-agy E2E handles execution_review_requested without patching issue status", async () => {
  const { code, writes, stderr } = await runAdapterE2E("agy", {
    childStdout: "Review complete.",
    wakeReason: "execution_review_requested",
    issueOverrides: {
      status: "in_review",
      checkoutRunId: null,
      executionRunId: null,
      executionState: {
        status: "pending",
        currentStageId: "stage-1",
        currentParticipant: { type: "agent", agentId: VALID_AGENT_ID },
      },
    },
  });
  assert.equal(code, 0, stderr);
  assert.deepEqual(writes, []);
});

test("run-claude E2E preserves stated blocker reason from Status: blocked", async () => {
  const { code, writes, stderr } = await runAdapterE2E("claude", {
    childStdout: "Status: blocked\nNeeds owner sign-off before deploy.",
  });
  assert.equal(code, 0, stderr);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "PATCH");
  assert.equal(writes[0].body.status, "blocked");
  assert.equal(writes[0].body.unblockDescriptor?.action, "Needs owner sign-off before deploy.");
});

// Isolated fixture tests for verified owner approvals that carry through to Paperclip.
// Throwaway Ed25519 keys are generated in this process. No live issue is read or written.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import {
  MCP_REVIEW_REQUIRED,
  applyVerifiedOwnerChange,
  askForOwnerChange,
  boundStep,
  canonicalV2,
  completedReviewEvidence,
  createIsolatedBoard,
  issueVersion,
  josa2090StyleIssue,
  loadOwnerPublicKeys,
  mcpFinishTask,
  mcpUpdateTask,
} from "./verified-change.mjs";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const NOW = Date.parse("2026-12-27T15:00:00.000Z");
const SAID = "2026-12-27T22:50:00+08:00";
const EXPIRES = "2026-12-27T23:50:00+08:00";
const CHANNELS = ["grok-bot", "codex"];

const kp = generateKeyPairSync("ed25519");
const rawPub = kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const tmp = mkdtempSync(path.join(tmpdir(), "verified-change-"));
const keyFile = path.join(tmp, "keys.json");
writeFileSync(keyFile, JSON.stringify({ "test-k1": rawPub }));
const keys = loadOwnerPublicKeys({ path: keyFile });
test.after(() => rmSync(tmp, { recursive: true, force: true }));

function sign(record) {
  const rec = { ...record };
  delete rec.sig;
  rec.sig = edSign(null, canonicalV2(rec), kp.privateKey).toString("base64");
  return rec;
}

function typedRecord({ issue, requestId, identifier = issue.identifier, action, change, executor, words, expiresAt = EXPIRES, saidAt = SAID, id = "rec-1" }) {
  return sign({
    v: 1,
    id,
    kind: "typed",
    words,
    claude_msg_id: `msg-${id}`,
    said_at: saidAt,
    issued_at: saidAt,
    expires_at: expiresAt,
    scope: {
      targets: [identifier],
      steps: [boundStep({ action, change, issue, executor, requestId })],
    },
    risk: "low",
    key_id: "test-k1",
  });
}

function editRequest(board, executor, over = {}) {
  const issue = board.issues.get("JOSA-EDIT");
  const change = over.change ?? { title: "Ordinary fixture edit, approved" };
  const requestId = over.requestId ?? `edit-${executor}`;
  return {
    requestId,
    issueId: issue.id,
    action: "edit",
    change,
    issueVersion: over.issueVersion ?? issueVersion(issue),
    executor,
    record: over.record ?? typedRecord({
      issue,
      action: "edit",
      change,
      requestId,
      executor,
      words: `yes, change the title of ${issue.identifier}`,
      id: over.recordId ?? `edit-${executor}`,
    }),
    publicKeys: keys,
    now: NOW,
    ...over,
  };
}

function closeRequest(board, executor, over = {}) {
  const issue = board.issues.get("JOSA-2090");
  const change = over.change ?? { status: "done", acceptCompletedReview: true };
  const requestId = over.requestId ?? `close-${executor}`;
  return {
    requestId,
    issueId: issue.id,
    action: "close-done",
    change,
    issueVersion: over.issueVersion ?? issueVersion(issue),
    executor,
    record: over.record ?? typedRecord({
      issue,
      action: "close-done",
      change,
      requestId,
      executor,
      words: `yes, close ${issue.identifier} using the completed review`,
      id: over.recordId ?? `close-${executor}`,
    }),
    publicKeys: keys,
    now: NOW,
    ...over,
  };
}

test("isolated JOSA-2090 fixture reproduces MCP_REVIEW_REQUIRED and keeps the failed run", () => {
  const board = createIsolatedBoard();
  const issue = board.issues.get("JOSA-2090");
  assert.equal(issue.status, "blocked");
  assert.equal(issue.executionState.status, "pending");
  assert.equal(issue.executionState.currentStageType, "review");
  assert.equal(issue.executionState.lastDecisionId, null);
  assert.equal(issue.executionState.reviewRequest, null);
  assert.deepEqual(issue.pendingApprovals, []);
  assert.equal(issue.failedRuns[0].exit, 75);
  assert.equal(issue.failedRuns[0].preserved, true);

  assert.throws(() => mcpFinishTask(board, { taskId: issue.id }), (err) => err.code === MCP_REVIEW_REQUIRED);
  assert.throws(
    () => mcpUpdateTask(board, { taskId: issue.id, changes: { status: "done" } }),
    (err) => err.code === MCP_REVIEW_REQUIRED,
  );
  assert.equal(board.issues.get("JOSA-2090").status, "blocked");
  assert.equal(board.issues.get("JOSA-2090").failedRuns[0].id, "run-failed-fixture");
  assert.equal(board.mutations, 0);
  assert.equal(board.wakes.length, 0);
});

test("the ask shows the exact change, version, executor and expiry", () => {
  const board = createIsolatedBoard();
  const issue = board.issues.get("JOSA-2090");
  const change = { status: "done", acceptCompletedReview: true };
  const ask = askForOwnerChange(issue, {
    action: "close-done",
    change,
    issueVersion: issueVersion(issue),
    executor: "grok-bot",
    requestId: "ask-2090",
    expiresAt: EXPIRES,
  });
  assert.match(ask.text, /Issue: JOSA-2090/);
  assert.match(ask.text, /Proposed change: \{"acceptCompletedReview":true,"status":"done"\}/);
  assert.match(ask.text, /Issue version: 2026-12-27T09:22:18.701Z/);
  assert.match(ask.text, /Authorised executor: grok-bot/);
  assert.match(ask.text, /Request id: ask-2090/);
  assert.match(ask.text, /Expires: 2026-12-27T23:50:00\+08:00/);
  assert.match(ask.text, /Approval ref: target=JOSA-2090 step=paperclip-change\.close-done\./);
});

for (const executor of CHANNELS) {
  test(`${executor}: a normal issue edit applies once and records the audit`, () => {
    const board = createIsolatedBoard();
    const result = applyVerifiedOwnerChange(board, editRequest(board, executor));
    assert.equal(result.ok, true);
    assert.equal(result.issue.title, "Ordinary fixture edit, approved");
    assert.equal(result.audit.approvedBy, "josh");
    assert.equal(result.audit.executedBy, executor);
    assert.equal(result.audit.agentIdentity, executor);
    assert.equal(result.audit.outcome, "applied");
    assert.equal(board.mutations, 1);
    assert.match(board.issues.get("JOSA-EDIT").comments.at(-1).body, new RegExp(`executed_by=${executor}`));
  });

  test(`${executor}: a JOSA-2090-style close uses existing review evidence and preserves the failed run`, () => {
    const board = createIsolatedBoard();
    const beforeHistory = structuredClone(board.issues.get("JOSA-2090").history);
    const beforeRun = structuredClone(board.issues.get("JOSA-2090").failedRuns);
    const result = applyVerifiedOwnerChange(board, closeRequest(board, executor));
    const issue = board.issues.get("JOSA-2090");
    assert.equal(result.ok, true);
    assert.equal(issue.status, "done");
    assert.equal(issue.executionState.lastDecisionOutcome, "approved");
    assert.equal(issue.executionState.reviewAcceptedByOwnerApproval, true);
    assert.equal(issue.reviewEvidence.verdict, "APPROVE");
    assert.deepEqual(issue.failedRuns, beforeRun);
    assert.equal(issue.history.length, beforeHistory.length + 1);
    assert.equal(board.wakes.length, 0);
    assert.equal(result.audit.wokeFailedRun, false);
    assert.equal(result.audit.failedRunsPreserved, true);
    assert.equal(result.audit.executedBy, executor);
  });
}

test("expired approval is refused and the issue is unchanged", () => {
  const board = createIsolatedBoard();
  const req = editRequest(board, "grok-bot", {
    record: typedRecord({
      issue: board.issues.get("JOSA-EDIT"),
      requestId: "edit-grok-bot",
      action: "edit",
      change: { title: "Ordinary fixture edit, approved" },
      executor: "grok-bot",
      words: "yes, change the title of JOSA-EDIT",
      expiresAt: "2026-12-27T14:00:00+00:00",
      saidAt: "2026-12-27T13:00:00+00:00",
    }),
  });
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "expired");
  assert.equal(board.issues.get("JOSA-EDIT").title, "Ordinary fixture edit");
  assert.equal(board.mutations, 0);
});

test("forged approval is refused", () => {
  const board = createIsolatedBoard();
  const req = editRequest(board, "codex");
  req.record = { ...req.record, words: "yes, change everything", sig: req.record.sig };
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "forged");
  assert.equal(board.mutations, 0);
});

test("wrong-scope approval is refused", () => {
  const board = createIsolatedBoard();
  const req = editRequest(board, "grok-bot");
  req.record = typedRecord({
    issue: board.issues.get("JOSA-EDIT"),
    requestId: req.requestId,
    identifier: "JOSA-OTHER",
    action: "edit",
    change: req.change,
    executor: "grok-bot",
    words: "yes, change the title of JOSA-OTHER",
  });
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "wrong-scope");
  assert.equal(board.mutations, 0);
});

test("the approval rejects a different request id", () => {
  const board = createIsolatedBoard();
  const approved = editRequest(board, "codex");
  const reused = { ...approved, requestId: "second-submission" };
  assert.throws(() => applyVerifiedOwnerChange(board, reused), (error) => error.code === "wrong-scope");
  assert.equal(board.mutations, 0);
  assert.equal(applyVerifiedOwnerChange(board, approved).ok, true);
});

for (const [field, next] of Object.entries({
  companyId: "other-company",
  id: "another-issue",
  description: "A concurrent edit at the same timestamp",
  statusVersion: 1,
})) {
  test(`the approval rejects a different ${field} at the same timestamp`, () => {
    const board = createIsolatedBoard();
    const approved = editRequest(board, "codex");
    const current = board.issues.get(approved.issueId);
    current[field] = next;
    assert.throws(() => applyVerifiedOwnerChange(board, approved), (error) => error.code === "wrong-scope");
    assert.equal(board.mutations, 0);
  });
}

test("a receipt requires the identical signed record", () => {
  const board = createIsolatedBoard();
  const approved = editRequest(board, "codex");
  applyVerifiedOwnerChange(board, approved);
  const reply = { ...approved, record: { ...approved.record, words: "different words" } };
  assert.throws(() => applyVerifiedOwnerChange(board, reply), (error) => error.code === "idempotency-conflict");
  assert.equal(board.mutations, 1);
});

test("missing review evidence is refused even with a valid owner approval", () => {
  const board = createIsolatedBoard({
    reviewIssue: josa2090StyleIssue({ reviewEvidence: null }),
  });
  const req = closeRequest(board, "codex");
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "missing-review-evidence");
  assert.equal(board.issues.get("JOSA-2090").status, "blocked");
  assert.equal(board.mutations, 0);
});

test("changed issue state is refused", () => {
  const board = createIsolatedBoard();
  const req = editRequest(board, "grok-bot");
  board.issues.get("JOSA-EDIT").updatedAt = "2026-12-27T14:30:00.000Z";
  board.issues.get("JOSA-EDIT").title = "Someone else edited this";
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "issue-version-changed");
  assert.equal(board.issues.get("JOSA-EDIT").title, "Someone else edited this");
  assert.equal(board.mutations, 0);
});

test("unauthorised executor is refused", () => {
  const board = createIsolatedBoard();
  const req = editRequest(board, "grok-bot");
  req.executor = "not-an-agent";
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "unauthorised-executor");

  const mismatch = editRequest(board, "grok-bot", { requestId: "mismatch" });
  mismatch.executor = "codex";
  assert.throws(() => applyVerifiedOwnerChange(board, mismatch), (err) => err.code === "wrong-scope");
  assert.equal(board.mutations, 0);
});

test("duplicate submission returns the existing result without a second change", () => {
  const board = createIsolatedBoard();
  const req = closeRequest(board, "grok-bot", { requestId: "dup-1" });
  const first = applyVerifiedOwnerChange(board, req);
  const second = applyVerifiedOwnerChange(board, req);
  assert.deepEqual(second, first);
  assert.equal(board.mutations, 1);
  assert.equal(board.audit.length, 1);
  assert.equal(board.issues.get("JOSA-2090").failedRuns[0].preserved, true);
  assert.equal(board.wakes.length, 0);
});

test("a lost response retry returns the stored result and does not wake the failed run", () => {
  const board = createIsolatedBoard();
  const req = closeRequest(board, "codex", { requestId: "lost-1", loseResponse: true });
  assert.throws(() => applyVerifiedOwnerChange(board, req), (err) => err.code === "lost-response");
  assert.equal(board.mutations, 1);
  assert.equal(board.issues.get("JOSA-2090").status, "done");
  const retry = applyVerifiedOwnerChange(board, { ...req, loseResponse: false });
  assert.equal(retry.ok, true);
  assert.equal(retry.issue.status, "done");
  assert.equal(board.mutations, 1);
  assert.equal(board.wakes.length, 0);
  assert.equal(board.issues.get("JOSA-2090").failedRuns[0].id, "run-failed-fixture");
});

test("card consent, ESTOP, and in_progress are refused", () => {
  const board = createIsolatedBoard();
  const card = editRequest(board, "grok-bot");
  card.record = sign({
    ...card.record,
    kind: "card",
    card: { id: "card-1", question: "Change the title?", option: "Yes" },
    words: undefined,
  });
  assert.throws(() => applyVerifiedOwnerChange(board, card), (err) => err.code === "typed-consent-required");

  board.estopActive = true;
  assert.throws(() => applyVerifiedOwnerChange(board, editRequest(board, "codex", { requestId: "estop" })), (err) => err.code === "estop-active");
  board.estopActive = false;

  const progress = editRequest(board, "grok-bot", {
    requestId: "progress",
    change: { status: "in_progress" },
    record: typedRecord({
      issue: board.issues.get("JOSA-EDIT"),
      requestId: "progress",
      action: "edit",
      change: { status: "in_progress" },
      executor: "grok-bot",
      words: "yes, start JOSA-EDIT",
    }),
  });
  assert.throws(() => applyVerifiedOwnerChange(board, progress), (err) => err.code === "in-progress-forbidden");
});

test("completed review evidence helper stays independent of the live issue", () => {
  const evidence = completedReviewEvidence();
  assert.equal(evidence.complete, true);
  assert.equal(evidence.verdict, "APPROVE");
});

test("an edit that sets done on a pending review uses the same close checks and stage completion", () => {
  const board = createIsolatedBoard();
  const issue = board.issues.get("JOSA-2090");
  const change = { status: "done" };
  const result = applyVerifiedOwnerChange(board, {
    requestId: "edit-close-2090",
    issueId: issue.id,
    action: "edit",
    change,
    issueVersion: issueVersion(issue),
    executor: "grok-bot",
    record: typedRecord({
      issue,
      action: "edit",
      change,
      requestId: "edit-close-2090",
      executor: "grok-bot",
      words: "yes, mark JOSA-2090 done using the completed review",
      id: "edit-close-2090",
    }),
    publicKeys: keys,
    now: NOW,
  });
  const after = board.issues.get("JOSA-2090");
  assert.equal(result.ok, true);
  assert.equal(after.status, "done");
  assert.equal(after.executionState.lastDecisionOutcome, "approved");
  assert.equal(after.executionState.reviewAcceptedByOwnerApproval, true);
  assert.equal(after.executionState.status, "completed");
  assert.equal(after.failedRuns[0].preserved, true);
  assert.equal(board.wakes.length, 0);
});

test("an edit that sets done without review evidence is refused and leaves the issue unchanged", () => {
  const board = createIsolatedBoard({
    reviewIssue: josa2090StyleIssue({ reviewEvidence: null }),
  });
  const issue = board.issues.get("JOSA-2090");
  const before = structuredClone(issue);
  const change = { status: "done", title: "Should not land" };
  assert.throws(() => applyVerifiedOwnerChange(board, {
    requestId: "edit-close-missing",
    issueId: issue.id,
    action: "edit",
    change,
    issueVersion: issueVersion(issue),
    executor: "codex",
    record: typedRecord({
      issue,
      action: "edit",
      change,
      requestId: "edit-close-missing",
      executor: "codex",
      words: "yes, mark JOSA-2090 done",
      id: "edit-close-missing",
    }),
    publicKeys: keys,
    now: NOW,
  }), (err) => err.code === "missing-review-evidence");
  const after = board.issues.get("JOSA-2090");
  assert.equal(after.status, before.status);
  assert.equal(after.title, before.title);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.executionState.lastDecisionId, null);
  assert.equal(board.mutations, 0);
  assert.equal(board.audit.length, 0);
  assert.equal(board.receipts.size, 0);
});

test("an edit that sets done while review is required but not pending still needs evidence", () => {
  const board = createIsolatedBoard({
    extraIssues: [{
      id: "issue-review-required",
      identifier: "JOSA-REVREQ",
      title: "Review already marked required",
      description: "reviewPending is false, but review is still required.",
      status: "blocked",
      updatedAt: "2026-12-27T14:10:00.000Z",
      reviewRequired: true,
      executionState: {
        status: "completed",
        currentStageType: "review",
        lastDecisionId: "dec-already-recorded",
        lastDecisionOutcome: null,
        completedStageIds: [],
        reviewRequest: null,
      },
      reviewEvidence: null,
      comments: [],
      history: [],
      failedRuns: [],
      pendingApprovals: [],
    }],
  });
  const issue = board.issues.get("JOSA-REVREQ");
  const before = structuredClone(issue);
  const change = { status: "done" };
  assert.equal(issue.executionState.status, "completed");
  assert.throws(() => applyVerifiedOwnerChange(board, {
    requestId: "edit-required-review",
    issueId: issue.id,
    action: "edit",
    change,
    issueVersion: issueVersion(issue),
    executor: "codex",
    record: typedRecord({
      issue,
      action: "edit",
      change,
      requestId: "edit-required-review",
      executor: "codex",
      words: "yes, mark JOSA-REVREQ done",
      id: "edit-required-review",
    }),
    publicKeys: keys,
    now: NOW,
  }), (err) => err.code === "missing-review-evidence");
  const after = board.issues.get("JOSA-REVREQ");
  assert.equal(after.status, before.status);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(board.mutations, 0);
  assert.equal(board.audit.length, 0);
  assert.equal(board.receipts.size, 0);
});

test("an edit that mixes a title change with in_progress is refused before any mutation", () => {
  const board = createIsolatedBoard();
  const issue = board.issues.get("JOSA-EDIT");
  const before = structuredClone(issue);
  const change = { title: "Must not stick", description: "Must not stick either", status: "in_progress" };
  assert.throws(() => applyVerifiedOwnerChange(board, {
    requestId: "mixed-progress",
    issueId: issue.id,
    action: "edit",
    change,
    issueVersion: issueVersion(issue),
    executor: "grok-bot",
    record: typedRecord({
      issue,
      action: "edit",
      change,
      requestId: "mixed-progress",
      executor: "grok-bot",
      words: "yes, start JOSA-EDIT and rename it",
      id: "mixed-progress",
    }),
    publicKeys: keys,
    now: NOW,
  }), (err) => err.code === "in-progress-forbidden");
  const after = board.issues.get("JOSA-EDIT");
  assert.equal(after.title, before.title);
  assert.equal(after.description, before.description);
  assert.equal(after.status, before.status);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.comments.length, before.comments.length);
  assert.equal(board.mutations, 0);
  assert.equal(board.audit.length, 0);
  assert.equal(board.receipts.size, 0);
});

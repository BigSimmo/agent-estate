// Carry Josh's typed chat approval through to one exact Paperclip change.
// Reuses the existing v2 signed owner-approval record and verifyOwnerApprovalV2.
// Paperclip (or this isolated board) verifies the record server-side, then applies
// the change through the normal workflow. A chat quote or unsigned comment never counts.
import { createHash } from "node:crypto";
import {
  canonicalV2,
  loadOwnerPublicKeys,
  verifyOwnerApprovalV2,
} from "../../pc/adapters/owner-approval.mjs";

export const SUPPORTED_EXECUTORS = Object.freeze([
  "hermes-local", "hermes-cloud", "openclaw-local", "openclaw-cloud",
  "codex", "claude-cli", "dot", "grok-bot", "antigravity",
]);

export const MCP_REVIEW_REQUIRED = "MCP_REVIEW_REQUIRED";
export const MCP_REVIEW_REQUIRED_MESSAGE =
  "A review is pending. Make the review decision in Paperclip before changing status or ownership.";

const ACTIONS = new Set(["edit", "close-done"]);
const TERMINAL_STATUSES = new Set(["done", "cancelled"]);

export class ChangeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function stable(value) {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    }
    return v;
  });
}

export function changeDigest(change) {
  return createHash("sha256").update(stable(change ?? {})).digest("hex");
}

export function issueVersion(issue) {
  return String(issue?.updatedAt ?? "");
}

// The v2 verifier checks the entire step. Keep the approved contents out of
// the step itself, while binding the full snapshot and single submission.
export function boundStep({ action, change, issue, executor, requestId }) {
  const { companyId, id: issueId, updatedAt, statusVersion, title, description, status, executionState } = issue ?? {};
  if (![companyId, issueId, updatedAt, status, requestId].every((value) => typeof value === "string" && value.length > 0)
      || !Number.isSafeInteger(statusVersion) || statusVersion < 0
      || typeof title !== "string" || (description !== null && typeof description !== "string")) {
    throw new ChangeError("incomplete-snapshot", "A complete Paperclip issue snapshot and request id are required.");
  }
  const snapshot = { companyId, issueId, updatedAt, statusVersion, title, description, status, executionState: executionState ?? null };
  return `paperclip-change.${action}.${executor}.${changeDigest({ requestId, snapshot, change })}`;
}

export function ownerChangeReceiptArgs({ companyId, issueId, requestId, action, change, issueVersion, executor, record }) {
  return { companyId, issueId, requestId, action, change, issueVersion, executor, recordId: record?.id ?? null, recordDigest: changeDigest(record) };
}

export function reviewPending(issue) {
  const state = issue?.executionState;
  if (!state || typeof state !== "object") return issue?.status === "in_review";
  if (state.status === "pending") return true;
  if (state.currentStageType === "review" && !state.lastDecisionId) return true;
  return issue?.status === "in_review";
}

// Review can still be required after the pending flag clears: a decided review
// stage, an explicit reviewRequired mark, or in_review. Terminal edits must not
// skip evidence just because reviewPending is false.
export function reviewRequired(issue) {
  if (reviewPending(issue)) return true;
  if (issue?.reviewRequired === true) return true;
  if (issue?.status === "in_review") return true;
  const state = issue?.executionState;
  if (state && typeof state === "object" && (state.currentStageType === "review" || state.reviewRequest)) return true;
  return false;
}

export function askForOwnerChange(issue, request) {
  if (issueVersion(issue) !== request.issueVersion) {
    throw new ChangeError("issue-version-changed", "Refresh the issue before asking for approval.");
  }
  const step = boundStep({ ...request, issue });
  const lines = [
    "Approve this exact Paperclip change?",
    `Issue: ${issue.identifier} (${issue.title})`,
    `Current status: ${issue.status}`,
    `Issue version: ${request.issueVersion}`,
    `Action: ${request.action}`,
    `Proposed change: ${stable(request.change)}`,
    `Authorised executor: ${request.executor}`,
    `Request id: ${request.requestId}`,
    `Expires: ${request.expiresAt}`,
    request.action === "close-done"
      ? "This accepts an already completed independent review. It does not invent missing review evidence, rerun the failed execution, or deploy anything."
      : "This edits only the fields named above.",
    `Approval ref: target=${issue.identifier} step=${step}`,
  ];
  return { text: lines.join("\n"), target: issue.identifier, step, ask: lines };
}

function clone(value) {
  return structuredClone(value);
}

export function createIsolatedBoard(seed = {}) {
  const board = {
    now: seed.now ?? Date.parse("2026-12-27T15:00:00.000Z"),
    estopActive: Boolean(seed.estopActive),
    issues: new Map(),
    receipts: new Map(),
    audit: [],
    wakes: [],
    mutations: 0,
  };

  const put = (issue) => {
    board.issues.set(issue.id, clone({ companyId: "c", statusVersion: 0, ...issue }));
    board.issues.set(issue.identifier, board.issues.get(issue.id));
  };

  put(seed.editIssue ?? ordinaryEditIssue());
  put(seed.reviewIssue ?? josa2090StyleIssue());
  if (Array.isArray(seed.extraIssues)) for (const issue of seed.extraIssues) put(issue);
  return board;
}

export function ordinaryEditIssue() {
  return {
    id: "issue-edit-1",
    identifier: "JOSA-EDIT",
    title: "Ordinary fixture edit",
    description: "A normal issue with no pending review.",
    status: "todo",
    updatedAt: "2026-12-27T14:00:00.000Z",
    executionState: null,
    reviewEvidence: null,
    comments: [],
    history: [{ action: "issue.created", at: "2026-12-27T14:00:00.000Z" }],
    failedRuns: [],
    pendingApprovals: [],
  };
}

// Isolated stand-in for live JOSA-2090: blocked, pending execution review, no
// stage decision, no linked approval card, failed run preserved.
export function josa2090StyleIssue({ reviewEvidence = completedReviewEvidence() } = {}) {
  return {
    id: "issue-2090-fixture",
    identifier: "JOSA-2090",
    title: "Independent review of agent-estate PR 519, Paperclip worker MCP roles",
    description: "Fixture copy of the blocked review task. Not the live issue.",
    status: "blocked",
    updatedAt: "2026-12-27T09:22:18.701Z",
    executionState: {
      status: "pending",
      reviewRequest: null,
      currentStageId: "stage-review-1",
      lastDecisionId: null,
      lastDecisionOutcome: null,
      currentStageType: "review",
      completedStageIds: [],
      currentStageIndex: 0,
    },
    reviewEvidence,
    comments: [
      { id: "c-review", body: "Independent review complete. REVIEW: APPROVE d6fcf633b209c11503efea2d3c3081c612410e54" },
    ],
    history: [
      { action: "issue.created", at: "2026-12-27T08:43:14.670Z" },
      { action: "issue.execution_recovery_settled", at: "2026-12-27T09:22:18.908Z" },
    ],
    failedRuns: [
      {
        id: "run-failed-fixture",
        exit: 75,
        started: "2026-12-27T09:17:11.029Z",
        ended: "2026-12-27T09:22:13.119Z",
        preserved: true,
      },
    ],
    pendingApprovals: [],
  };
}

export function completedReviewEvidence() {
  return {
    complete: true,
    kind: "independent-review",
    head: "d6fcf633b209c11503efea2d3c3081c612410e54",
    verdict: "APPROVE",
    source: "https://github.com/BigSimmo/agent-estate/pull/519#issuecomment-8116523494",
  };
}

function getIssue(board, issueId) {
  const issue = board.issues.get(issueId);
  if (!issue) throw new ChangeError("not-found", "Issue is not on this isolated board.");
  return issue;
}

function refuseReviewGate(issue) {
  if (reviewPending(issue)) {
    throw new ChangeError(MCP_REVIEW_REQUIRED, MCP_REVIEW_REQUIRED_MESSAGE, { status: 409 });
  }
}

// Current Paperclip MCP behaviour: status or ownership changes stop here.
export function mcpUpdateTask(board, { taskId, changes }) {
  const issue = getIssue(board, taskId);
  if (reviewPending(issue)) refuseReviewGate(issue);
  if (changes?.status === "in_progress") {
    throw new ChangeError("in-progress-forbidden", "This path never sets a task to in_progress.");
  }
  throw new ChangeError("mcp-direct-write", "Direct MCP writes are not used by the verified path.");
}

export function mcpFinishTask(board, { taskId }) {
  const issue = getIssue(board, taskId);
  if (reviewPending(issue)) refuseReviewGate(issue);
  throw new ChangeError("mcp-direct-write", "Direct MCP finish is not used by the verified path.");
}

function requireSupportedExecutor(executor) {
  if (!SUPPORTED_EXECUTORS.includes(executor)) {
    throw new ChangeError("unauthorised-executor", "Executor is not a supported agent channel.");
  }
}

function reviewEvidencePresent(issue) {
  const evidence = issue.reviewEvidence;
  return Boolean(evidence && evidence.complete === true && evidence.verdict === "APPROVE" && evidence.head);
}

function requestedStatus(action, change) {
  if (action === "close-done") return "done";
  return change?.status ?? null;
}

function needsCloseWorkflow(issue, action, change) {
  const status = requestedStatus(action, change);
  if (!TERMINAL_STATUSES.has(status)) return false;
  // Independent of the requested action: any terminal status on an issue that
  // still requires review uses the close workflow and evidence check.
  return action === "close-done" || reviewRequired(issue);
}

// Check every proposed field before any assignment. A refusal must leave the
// issue, version, audit trail and receipt unchanged.
export function validateProposedChange(issue, action, change) {
  if (!ACTIONS.has(action)) throw new ChangeError("bad-action", "Action is not supported.");
  if (change != null && (typeof change !== "object" || Array.isArray(change))) {
    throw new ChangeError("bad-change", "The proposed change must be an object.");
  }
  if (change && "title" in change && typeof change.title !== "string") {
    throw new ChangeError("bad-change", "Title must be a string.");
  }
  if (change && "description" in change && typeof change.description !== "string") {
    throw new ChangeError("bad-change", "Description must be a string.");
  }
  if (change?.status === "in_progress") {
    throw new ChangeError("in-progress-forbidden", "This path never sets a task to in_progress.");
  }
  if (needsCloseWorkflow(issue, action, change) && !reviewEvidencePresent(issue)) {
    throw new ChangeError("missing-review-evidence", "Required review evidence is missing.");
  }
}

function completeReviewStage(issue, recordId) {
  issue.executionState = {
    ...issue.executionState,
    status: "completed",
    lastDecisionId: `owner-accepted-${recordId}`,
    lastDecisionOutcome: "approved",
    completedStageIds: [...(issue.executionState?.completedStageIds ?? []), issue.executionState?.currentStageId].filter(Boolean),
    currentStageType: null,
    reviewAcceptedByOwnerApproval: true,
  };
}

function applyNormalWorkflow(board, issue, request) {
  validateProposedChange(issue, request.action, request.change);

  if (request.action === "edit") {
    if (typeof request.change?.title === "string") issue.title = request.change.title;
    if (typeof request.change?.description === "string") issue.description = request.change.description;
  }

  const nextStatus = requestedStatus(request.action, request.change);
  if (needsCloseWorkflow(issue, request.action, request.change)) {
    // Owner approval accepts the already completed review. The evidence stays.
    completeReviewStage(issue, request.recordId);
  }
  if (nextStatus) {
    issue.status = nextStatus;
    if (TERMINAL_STATUSES.has(nextStatus)) issue.completedAt = new Date(board.now).toISOString();
  }

  issue.updatedAt = new Date(board.now).toISOString();
  board.mutations += 1;
  // Closing or editing must not wake or rewrite the failed run.
  for (const run of issue.failedRuns ?? []) run.preserved = true;
}

export function applyVerifiedOwnerChange(board, input) {
  const {
    requestId,
    issueId,
    action,
    change,
    issueVersion: expectedVersion,
    executor,
    record,
    publicKeys,
    now = board.now,
    loseResponse = false,
  } = input ?? {};

  if (!requestId) throw new ChangeError("missing-request-id", "A request id is required.");
  const receiptKey = String(requestId);
  const receiptArgs = ownerChangeReceiptArgs(input);

  if (board.receipts.has(receiptKey)) {
    const stored = board.receipts.get(receiptKey);
    if (stable(stored.args) !== stable(receiptArgs)) {
      throw new ChangeError("idempotency-conflict", "This request id was already used with different arguments.");
    }
    return clone(stored.result);
  }

  if (board.estopActive) throw new ChangeError("estop-active", "Emergency stop is active.");
  if (!ACTIONS.has(action)) throw new ChangeError("bad-action", "Action is not supported.");
  requireSupportedExecutor(executor);

  const issue = getIssue(board, issueId);
  const currentVersion = issueVersion(issue);
  if (currentVersion !== expectedVersion) {
    throw new ChangeError("issue-version-changed", "The issue changed after the approval was asked.");
  }

  validateProposedChange(issue, action, change);

  if (!record || record.kind !== "typed") {
    throw new ChangeError("typed-consent-required", "Only typed owner consent is accepted.");
  }

  const request = {
    target: issue.identifier,
    step: boundStep({ action, change, issue, executor, requestId }),
    // boundStep signs the issue snapshot and the version check above refuses a changed issue.
    snapshotBound: true,
  };
  const keys = publicKeys instanceof Map ? publicKeys : loadOwnerPublicKeys({ path: publicKeys });
  const verified = verifyOwnerApprovalV2(record, request, {
    publicKeys: keys,
    agent: executor,
    now,
  });
  if (!verified.ok) {
    const code = verified.reason === "expired" ? "expired"
      : verified.reason === "bad-signature" || verified.reason === "unknown-key" ? "forged"
      : verified.reason === "scope-mismatch" ? "wrong-scope"
      : verified.reason;
    throw new ChangeError(code, `Approval refused: ${verified.reason}`, { verifier: verified.reason });
  }

  const before = { status: issue.status, title: issue.title, description: issue.description, version: currentVersion };
  applyNormalWorkflow(board, issue, { ...input, recordId: record.id });

  const audit = {
    approvedBy: "josh",
    executedBy: executor,
    agentIdentity: executor,
    recordId: record.id,
    issue: issue.identifier,
    action,
    change: clone(change),
    before,
    after: { status: issue.status, title: issue.title, description: issue.description, version: issue.updatedAt },
    outcome: "applied",
    reviewEvidence: issue.reviewEvidence ? clone(issue.reviewEvidence) : null,
    failedRunsPreserved: (issue.failedRuns ?? []).every((run) => run.preserved === true),
    wokeFailedRun: false,
  };
  board.audit.push(audit);
  issue.comments.push({
    id: `audit-${requestId}`,
    body: `[verified-owner-change] approved_by=josh executed_by=${executor} record=${record.id} action=${action} outcome=applied`,
  });
  issue.history.push({ action: "issue.verified_owner_change", actor: executor, at: issue.updatedAt });

  const result = {
    ok: true,
    requestId,
    issue: clone({
      id: issue.id,
      identifier: issue.identifier,
      status: issue.status,
      title: issue.title,
      description: issue.description,
      updatedAt: issue.updatedAt,
      executionState: issue.executionState,
      failedRuns: issue.failedRuns,
    }),
    audit,
  };
  board.receipts.set(receiptKey, { args: receiptArgs, result: clone(result) });
  if (loseResponse) throw new ChangeError("lost-response", "The response was lost after the change was stored.");
  return result;
}

export { canonicalV2, loadOwnerPublicKeys, verifyOwnerApprovalV2 };

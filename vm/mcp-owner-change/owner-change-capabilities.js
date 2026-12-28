// One Paperclip MCP operation that carries Josh's typed chat approval through
// to applyVerifiedOwnerChange. Installed beside capabilities.js by
// ensure-mcp-owner-change-patch.mjs. No new key: the existing public-key file
// named by OWNER_APPROVAL_PUBKEYS_PATH is enough. Not installed by this PR.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { McpCapabilityError, company, requestId } from "./contracts.js";
import {
  ChangeError,
  SUPPORTED_EXECUTORS,
  applyVerifiedOwnerChange,
  boundStep,
  loadOwnerPublicKeys,
  ownerChangeReceiptArgs,
  reviewRequired,
  stable,
} from "./verified-change.mjs";

export const OWNER_CHANGE_TOOL = "paperclip_apply_verified_owner_change";
const REVIEW_APPROVE = /\bREVIEW:\s*APPROVE\s+([0-9a-f]{40})\b/i;

export const ownerChangeSettings = {
  estopFile: "/var/lib/paperclip-control/ESTOP",
  keysPath: process.env.OWNER_APPROVAL_PUBKEYS_PATH || "",
  board: null, // Tests inject the isolated board. Live use builds one from the API.
  receipts: new Map(),
};

const taskId = z.string().uuid();
const changeSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  status: z.string().optional(),
  acceptCompletedReview: z.boolean().optional(),
}).strict();

function estopActive() {
  try {
    if (!existsSync(ownerChangeSettings.estopFile)) return false;
    return readFileSync(ownerChangeSettings.estopFile, "utf8").trim().length > 0;
  } catch {
    return true; // Unreadable ESTOP is treated as on.
  }
}

function refuse(message) {
  throw new McpCapabilityError(message);
}

function rows(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.comments)) return value.comments;
  if (Array.isArray(value?.documents)) return value.documents;
  if (Array.isArray(value?.items)) return value.items;
  if (Array.isArray(value?.runs)) return value.runs;
  return [];
}

function receiptKey(id) {
  return `voc-${String(id).toLowerCase()}`;
}

function receiptArgs(args) {
  return ownerChangeReceiptArgs({ ...args, issueId: args.taskId });
}

// Agent principals carry a Paperclip agent id, not the chat-channel slug.
// If the connection names a supported channel, it must match the bound executor.
export function callerChannel(principal) {
  const actor = principal?.actor ?? {};
  const names = [actor.channel, actor.slug, actor.adapterType, actor.name, principal?.grant?.clientId];
  for (const name of names) {
    if (typeof name === "string" && SUPPORTED_EXECUTORS.includes(name)) return name;
  }
  return null;
}

export function admitOwnerChangeCaller(principal, executor) {
  if (!SUPPORTED_EXECUTORS.includes(executor)) return false;
  if (principal?.actor?.type !== "agent") return true;
  const channel = callerChannel(principal);
  return channel != null && channel === executor;
}

function evidenceFromText(text, source) {
  if (typeof text !== "string") return null;
  const match = REVIEW_APPROVE.exec(text);
  if (!match) return null;
  return {
    complete: true,
    kind: "independent-review",
    head: match[1].toLowerCase(),
    verdict: "APPROVE",
    source,
  };
}

export function reviewEvidenceFromLive({ issue, comments, documents }) {
  if (issue?.reviewEvidence?.complete === true && issue.reviewEvidence.verdict === "APPROVE" && issue.reviewEvidence.head) {
    return issue.reviewEvidence;
  }
  for (const comment of comments) {
    if (typeof comment?.body === "string" && comment.body.includes("[verified-owner-change]")) continue;
    const found = evidenceFromText(comment?.body, `comment:${comment?.id ?? "unknown"}`);
    if (found) return found;
  }
  for (const document of documents) {
    const found = evidenceFromText(document?.body ?? document?.latestBody, `document:${document?.key ?? "unknown"}`);
    if (found) return found;
  }
  return null;
}

function auditComment(result, args) {
  const audit = result.audit;
  return [
    `[verified-owner-change] approved_by=${audit.approvedBy} executed_by=${audit.executedBy} record=${audit.recordId} action=${audit.action} outcome=${audit.outcome} request=${args.requestId}`,
    `binding=${stable(receiptArgs(args))}`,
    `snapshot=${JSON.stringify(result)}`,
    audit.reviewEvidence?.head ? `Accepted completed review evidence for head ${audit.reviewEvidence.head}` : null,
  ].filter(Boolean).join("\n");
}

function parseAuditComment(body) {
  if (typeof body !== "string" || !body.includes("[verified-owner-change]")) return null;
  const bindingLine = /^binding=(.*)$/m.exec(body);
  const snapshotLine = /^snapshot=(.*)$/m.exec(body);
  if (!bindingLine || !snapshotLine) return null;
  try {
    return { binding: JSON.parse(bindingLine[1]), snapshot: JSON.parse(snapshotLine[1]) };
  } catch {
    return null;
  }
}

async function readReceipt(principal, args, api) {
  try {
    const document = await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/documents/${receiptKey(args.requestId)}`);
    const body = document?.body ?? document?.latestBody;
    if (typeof body !== "string" || !body.trim()) return null;
    const stored = JSON.parse(body);
    if (!stored?.args || !stored?.result) return null;
    if (stable(stored.args) !== stable(receiptArgs(args))) {
      refuse("idempotency-conflict: This request id was already used with different arguments.");
    }
    return stored.result;
  } catch (error) {
    if (error instanceof McpCapabilityError) throw error;
    return null;
  }
}

async function writeReceipt(principal, args, api, result) {
  await api(principal, "PUT", `/issues/${encodeURIComponent(args.taskId)}/documents/${receiptKey(args.requestId)}`, {
    title: "Verified owner-change receipt",
    format: "markdown",
    baseRevisionId: null,
    body: JSON.stringify({ args: receiptArgs(args), result }),
  });
}

function withPersistedIssue(result, issue) {
  if (!issue?.updatedAt) return result;
  return {
    ...result,
    issue: {
      ...result.issue,
      id: issue.id ?? result.issue.id,
      identifier: issue.identifier ?? result.issue.identifier,
      status: issue.status ?? result.issue.status,
      title: issue.title ?? result.issue.title,
      description: issue.description ?? result.issue.description,
      updatedAt: issue.updatedAt,
      executionState: issue.executionState ?? result.issue.executionState,
      failedRuns: issue.failedRuns ?? result.issue.failedRuns,
    },
    audit: {
      ...result.audit,
      after: {
        status: issue.status ?? result.audit.after.status,
        title: issue.title ?? result.audit.after.title,
        description: issue.description ?? result.audit.after.description,
        version: issue.updatedAt,
      },
    },
  };
}

async function recoverCommittedChange(principal, args, api) {
  let comments = [];
  try {
    comments = rows(await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/comments?limit=50`));
  } catch {
    return null;
  }
  const parsed = comments.map((comment) => parseAuditComment(comment?.body)).find((entry) => {
    const committedRequestId = entry?.snapshot?.requestId;
    return typeof committedRequestId === "string" && receiptKey(committedRequestId) === receiptKey(args.requestId);
  });
  if (!parsed?.snapshot) return null;
  if (stable(parsed.binding) !== stable(receiptArgs(args))) {
    refuse("idempotency-conflict: This request id was already used with different arguments.");
  }
  let result = parsed.snapshot;
  try {
    const current = await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}`);
    if (
      current
      && current.title === result.issue?.title
      && current.status === result.issue?.status
      && current.description === result.issue?.description
    ) {
      result = withPersistedIssue(result, current);
    }
  } catch {
    // Keep the committed snapshot if the issue cannot be read back.
  }
  try {
    await writeReceipt(principal, args, api, result);
  } catch {
    // The committed audit snapshot is enough to recover; a later retry can store the receipt.
  }
  return result;
}

async function loadLiveIssue(principal, args, api) {
  const issue = await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}`);
  if (!issue || issue.companyId !== args.companyId) refuse("Task is not in the authorized company.");
  let comments = [];
  let documents = [];
  try {
    comments = rows(await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/comments?limit=50`));
  } catch {
    comments = [];
  }
  try {
    documents = rows(await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/documents`));
  } catch {
    documents = [];
  }
  const loadedDocuments = [];
  for (const document of documents) {
    if (typeof document?.body === "string" || typeof document?.latestBody === "string") {
      loadedDocuments.push(document);
      continue;
    }
    if (!document?.key) continue;
    try {
      loadedDocuments.push(await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/documents/${encodeURIComponent(document.key)}`));
    } catch {
      // A document that cannot be read is not treated as review evidence.
    }
  }
  let failedRuns = Array.isArray(issue.failedRuns) ? issue.failedRuns : [];
  if (!failedRuns.length) {
    try {
      failedRuns = rows(await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}/runs`))
        .filter((run) => run && (run.status === "failed" || run.exitCode === 75 || run.exit === 75));
    } catch {
      failedRuns = [];
    }
  }
  const reviewEvidence = reviewEvidenceFromLive({ issue, comments, documents: loadedDocuments });
  return {
    ...issue,
    comments,
    history: Array.isArray(issue.history) ? issue.history : [],
    executionState: issue.executionState ?? null,
    reviewEvidence,
    failedRuns,
    pendingApprovals: Array.isArray(issue.pendingApprovals) ? issue.pendingApprovals : [],
  };
}

async function boardFromApi(principal, args, api) {
  if (ownerChangeSettings.board) {
    ownerChangeSettings.board.estopActive = estopActive();
    return ownerChangeSettings.board;
  }
  const issue = await loadLiveIssue(principal, args, api);
  return {
    now: Date.now(),
    estopActive: estopActive(),
    issues: new Map([[issue.id, issue], [issue.identifier, issue]]),
    receipts: new Map(),
    audit: [],
    wakes: [],
    mutations: 0,
  };
}

async function persistLiveChange(principal, args, api, result, before) {
  if (ownerChangeSettings.board) return;
  const current = await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}`);
  if (!current || boundStep({ ...args, issue: current }) !== before.signedStep) {
    refuse("issue-version-changed: The issue changed after the approval was asked.");
  }
  const comment = auditComment(result, args);
  const patch = {
    comment,
    commentClientRequestId: args.requestId,
  };
  if (typeof args.change?.title === "string") patch.title = args.change.title;
  if (typeof args.change?.description === "string") patch.description = args.change.description;
  if (result.issue.status && result.issue.status !== before.status) patch.status = result.issue.status;
  patch.expectedStatusVersion = before.statusVersion;
  // Review approval is a stage decision. Paperclip requires the decision comment
  // in the same PATCH; a status-only write is the original MCP_REVIEW_REQUIRED path.
  if (before.reviewPending && patch.status) {
    if (!before.stageId) refuse("missing-review-stage: The live issue has no review stage to decide.");
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(before.stageId)) {
      patch.expectedExecutionStageId = before.stageId;
    }
  }
  const patched = await api(principal, "PATCH", `/issues/${encodeURIComponent(args.taskId)}`, patch);
  const persisted = patched?.updatedAt
    ? patched
    : await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}`);
  const stored = withPersistedIssue(result, persisted);
  await writeReceipt(principal, args, api, stored);
  return stored;
}

export const ownerChangeMcpCapabilities = [
  {
    name: OWNER_CHANGE_TOOL,
    description: "Apply one Paperclip change after Josh's typed chat approval. The signed v2 record is verified on the server. Review gates, ESTOP and role boundaries still apply.",
    schema: z.object({
      ...company,
      taskId,
      requestId,
      action: z.enum(["edit", "close-done"]),
      change: changeSchema,
      issueVersion: z.string().min(1),
      executor: z.string().min(1),
      record: z.record(z.unknown()),
    }).strict(),
    write: true,
    admitted: (principal) => principal?.actor?.type !== "agent" || Boolean(callerChannel(principal)),
    run: async (principal, args, api) => {
      if (!admitOwnerChangeCaller(principal, args.executor)) {
        refuse("This executor is not authorised to apply an owner approval.");
      }
      if (estopActive()) refuse("Emergency stop is active.");
      if (args.change?.status === "in_progress") refuse("This path never sets a task to in_progress.");
      if (!ownerChangeSettings.board) {
        const stored = await readReceipt(principal, args, api);
        if (stored) return stored;
        const recovered = await recoverCommittedChange(principal, args, api);
        if (recovered) return recovered;
      }
      const keys = loadOwnerPublicKeys({ path: ownerChangeSettings.keysPath });
      const board = await boardFromApi(principal, args, api);
      const liveIssue = board.issues.get(args.taskId) ?? board.issues.get([...board.issues.keys()][0]);
      const before = {
        status: liveIssue?.status,
        statusVersion: liveIssue?.statusVersion,
        reviewPending: Boolean(liveIssue && reviewRequired(liveIssue) && (liveIssue.executionState?.status === "pending" || liveIssue.executionState?.currentStageType === "review")),
        stageId: liveIssue?.executionState?.currentStageId ?? null,
      };
      try {
        if (!ownerChangeSettings.board) before.signedStep = boundStep({ ...args, issue: liveIssue });
        const result = applyVerifiedOwnerChange(board, {
          companyId: args.companyId,
          requestId: args.requestId,
          issueId: args.taskId,
          action: args.action,
          change: args.change,
          issueVersion: args.issueVersion,
          executor: args.executor,
          record: args.record,
          publicKeys: keys,
        });
        const persisted = await persistLiveChange(principal, args, api, result, before);
        return persisted ?? result;
      } catch (error) {
        if (!ownerChangeSettings.board) {
          const recovered = await recoverCommittedChange(principal, args, api);
          if (recovered) return recovered;
        }
        if (error instanceof ChangeError) refuse(`${error.code}: ${error.message}`);
        throw error;
      }
    },
  },
];

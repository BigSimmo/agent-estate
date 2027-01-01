// Mechanical blocked-task recovery: retry-cap / Paperclip disposition-repair dead-ends, and hermes-cloud
// replies that finished without accepted completion proof. Never closes without assignment-scoped proof,
// never touches clinical / waiting-on-Josh / tracking-only / locked / ESTOP tasks, and never requeues a
// task a person marked needs=josh.
import { allowAgentTaskOps, clinicalOrPrivateMarks, commentsSinceCheckout, completeProofList, ownerMarks, readEstop } from './paperclip-ops-common.mjs';
import { assignmentCompletionEvidence } from './paperclip-completion-evidence.mjs';
import { redactForStoreSend } from './paperclip-phi.mjs';

const HOUR_MS = 60 * 60 * 1000;
export const RETRY_RECOVER_MARKER = '[retry-cap recover]';
export const RETRY_CAP_MARKER = '[retry-cap I87]';
export const RETRY_RECOVER_MAX = 3;
export const RETRY_RECOVER_BACKOFF_MS = Object.freeze([2 * HOUR_MS, 6 * HOUR_MS, 12 * HOUR_MS]);
export const RETRY_RECOVER_MAX_READS = 80;
export const PROOF_REQUEST_MARKER = '[sweeper:proof-request]';
export const MISSING_PROOF_MAX_READS = 40;
export const MISSING_PROOF_ACTION = /without accepted completion proof/i;
export const EXHAUSTED_NOTICE = /disposition repair exhausted|unchanged_source_state_exhausted|press Retry to let the agent continue|automatic repair attempts exhausted/i;

const locked = (issue) => Boolean(issue?.executionLockedAt || issue?.checkoutRunId || issue?.executionRunId);

function trackingOnly(issue) {
  return String(issue?.kvLabels?.['tracking-only']) === 'true' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}

function liveComments(comments) {
  return (Array.isArray(comments) ? comments : []).filter((c) => c && !c.deletedAt && typeof c.body === 'string');
}

const MECHANICAL_ACTION = /retry|repair exhaust|without accepted completion proof|Check what the task needs|press Retry|automatic repair/i;
const AGENT_BLOCKED = /(?:^|\n)\s*(?:\[[\w-]+\]\s*)?Status:\s*blocked\b/i;

function commentMs(comment) {
  return Date.parse(comment?.createdAt) || 0;
}

function mechanicalNotice(comment) {
  if (typeof comment?.body !== 'string') return false;
  if (comment.body.includes(RETRY_CAP_MARKER)) return true;
  return (comment.authorType === 'system' || (!comment.authorAgentId && !comment.authorUserId)) && EXHAUSTED_NOTICE.test(comment.body);
}

/** True only for the current blocked episode: a later named blocker is left alone. */
export function isRetryStrand(issue, comments) {
  if (issue?.status !== 'blocked') return false;
  const rows = liveComments(comments).slice().sort((a, b) => commentMs(a) - commentMs(b));
  const recoveredAt = lastRecoverAt(comments) ?? 0;
  const blockedAt = Date.parse(issue?.blockedTransitionAt);
  const episodeStart = Number.isFinite(blockedAt) && blockedAt > 0 ? Math.max(recoveredAt, blockedAt) : recoveredAt;
  const episode = rows.filter((c) => commentMs(c) >= episodeStart && mechanicalNotice(c));
  if (!episode.length) return false;
  const episodeAt = commentMs(episode.at(-1));
  const action = String(issue?.unblockDescriptor?.action ?? '');
  if (action && !MECHANICAL_ACTION.test(action)) return false;
  return !rows.some((c) => commentMs(c) > episodeAt && c.authorAgentId && c.authorAgentId === issue.assigneeAgentId && AGENT_BLOCKED.test(c.body));
}

export function recoverCount(comments) {
  return liveComments(comments).filter((c) => c.body.includes(RETRY_RECOVER_MARKER)).length;
}

export function lastRecoverAt(comments) {
  const times = liveComments(comments).filter((c) => c.body.includes(RETRY_RECOVER_MARKER))
    .map((c) => Date.parse(c.createdAt)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

export function strandStartedAt(issue, comments) {
  const recoveredAt = lastRecoverAt(comments) ?? 0;
  const marked = liveComments(comments).filter((c) => commentMs(c) >= recoveredAt && mechanicalNotice(c))
    .map(commentMs).filter(Number.isFinite);
  if (marked.length) return Math.max(...marked);
  return Date.parse(issue?.updatedAt || issue?.createdAt) || 0;
}

export function recoverBackoffMs(count) {
  return RETRY_RECOVER_BACKOFF_MS[Math.min(count, RETRY_RECOVER_BACKOFF_MS.length - 1)];
}

export function hasProofRequest(comments) {
  return liveComments(comments).some((c) => c.body.includes(PROOF_REQUEST_MARKER));
}

export function missingProofBlock(issue) {
  const action = issue?.unblockDescriptor?.action ?? '';
  return issue?.status === 'blocked' && MISSING_PROOF_ACTION.test(String(action));
}

// Josh, 1 Jan 2027 23:08 AWST: "Agents may close finished read-only checks and reviews without another reviewer, except
// clinical, patient and emergency stop tasks." The task must be marked read-only. Any sign of those three, of Josh or of a
// reviewer someone chose keeps the old review path. Words are matched widely: a false match only means a reviewer is asked.
const KEEPS_REVIEWER = /clinic|patient|medic|prescri|diagnos|discharge|referral|\bward\b|wa[\s_-]*health|(?:^|[^a-z])(?:phi|u?mrns?)(?:[^a-z]|$)|e[\s_-]?stop|(?:emergency|safety)[\s_-]*(?:stop|brake)|stop[\s_-]*(?:test|drill|check)|kill[\s_-]*switch/i;
const REVIEWER_BLOCK = 'Needs a reviewer: assign one or give a review path before resuming.';
// Codex's "done" without a proof line stays open; the follow-up wake then parks it with this action and this notice, both
// written by pc/adapters/paperclip-run-helper.mjs (seen live 2 Jan 2027).
const NO_RESULT_BLOCK = 'Read the last result, then close this task, ask for a review, or say what to do next.';
const NO_RESULT_NOTICE = '[paperclip-wrapper] The last run ended without a usable result';
const REVIEW_PARKED = '[paperclip-wrapper] Completion not recorded: explicit task proof or approval is missing.';
// Put off until later, by key or label. Any such mark keeps the old path, even once its date has passed.
const PUT_OFF = /^(?:revisit|deferred(?:-until:.*)?|put[-_]?off|parked|snoozed)$/i;
const ASKS_REVIEW = /\b(?:please|kindly|can (?:you|someone)|could (?:you|someone)) (?:\w+ ){0,2}(?:re-?)?review\b|\b(?:needs?|awaiting|waiting (?:for|on)|ready for|request(?:ing|s)?|requires?) (?:(?:an?|your|another|independent|second|further|final|josh's|peer|human) ){0,3}(?:re-?)?review(?:er|ed|ing)?\b|\b(?:re-?)?review (?:is )?(?:requested|required|needed|pending)\b/i;
export function closesWithoutReviewer(issue) {
  const kv = issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
  const names = (Array.isArray(issue?.labels) ? issue.labels : []).map((l) => String(l?.name ?? l ?? '').trim().toLowerCase());
  if (String(kv.read_only ?? '').toLowerCase() !== 'true' && !names.includes('read-only')) return false;
  if (kv.reviewer || kv.reviewPolicy || kv.review_policy || issue.reviewPolicy || issue.executionPolicy?.stages?.length) return false;
  if (Object.entries(kv).some(([key, value]) => PUT_OFF.test(key) && value) || names.some((name) => PUT_OFF.test(name))) return false;
  if (!issue.assigneeAgentId || issue.assigneeUserId || trackingOnly(issue)) return false;
  if (issue.projectId && !issue.project?.name) return false; // it could be a clinical project
  if (clinicalOrPrivateMarks(issue).length > 0 || ownerMarks(issue).length > 0) return false;
  return !KEEPS_REVIEWER.test(JSON.stringify([issue.title, issue.description, issue.acceptanceCriteria, kv, names, issue.project?.name]));
}

/** A read-only task parked for a reviewer only because its finished reply carried no proof line. */
function readOnlyParked(issue) {
  return closesWithoutReviewer(issue) && (issue.status === 'in_review' ||
    (issue.status === 'blocked' && [REVIEWER_BLOCK, NO_RESULT_BLOCK].includes(String(issue.unblockDescriptor?.action ?? '').trim())));
}

/**
 * The agent's finished reply, when it is the newest word on the task. Anything newer from a person or another agent, a reply
 * that asks for a review, or one that does not say it is finished returns null, and the task keeps its usual review path.
 */
function finishedReply(issue, comments) {
  const last = liveComments(comments).filter((c) => (c.authorAgentId || c.authorUserId) &&
    !(!c.authorUserId && c.authorAgentId === issue.assigneeAgentId && c.body.startsWith(NO_RESULT_NOTICE))).sort((a, b) => commentMs(a) - commentMs(b)).at(-1);
  if (!last || last.authorUserId || last.authorAgentId !== issue.assigneeAgentId) return null;
  if (/^[\s*_`]*status[*_`]*\s*:[\s*_`]*(?:in[_ ]review|blocked)\b/im.test(last.body)) return null;
  if (ASKS_REVIEW.test(last.body.replace(/^\[paperclip-wrapper\] Completion not recorded:.*$/gm, ''))) return null; // the wrapper's own note says "Waiting for review"
  return last.body.includes(REVIEW_PARKED) || /^[\s*_`]*status[*_`]*\s*:[\s*_`]*done\b/im.test(last.body) ? last : null;
}

/** True only when both lists were read and nothing on them is waiting for an answer. */
async function nothingToApprove(call, route) {
  for (const list of ['interactions', 'approvals']) {
    const res = await call('GET', `${route}/${list}`).catch(() => null);
    if (res?.statusCode === 404) continue;
    if (res?.statusCode !== 200 || !Array.isArray(res.json)) return false;
    if (res.json.some((item) => ['pending', 'revision_requested'].includes(item?.status))) return false;
  }
  return true;
}

function assignmentProved(issue, comments) {
  return liveComments(comments).some((c) => c.authorAgentId === issue?.assigneeAgentId &&
    Boolean(assignmentCompletionEvidence(c.body, issue)));
}

function revisionChanged(issue, current) {
  return Boolean(issue?.updatedAt && current?.updatedAt && current.updatedAt !== issue.updatedAt);
}

function ownerHoldReason(issue, { enforceOwnerHold = true } = {}) {
  // With agent task ops allowed (the default) only a clinical or private mark keeps a stranded task blocked.
  if (clinicalOrPrivateMarks(issue).length > 0) return 'owner_closes_only';
  if (!enforceOwnerHold) return null;
  if (ownerMarks(issue).length > 0) return 'owner_closes_only';
  if (String(issue?.kvLabels?.needs ?? '').toLowerCase() === 'josh') return 'owner_closes_only';
  if (issue?.assigneeUserId && !issue?.assigneeAgentId) return 'owner_closes_only';
  return null;
}

const BOARD_WAIT_RE = /\b(?:waiting\s+for\s+josh|josh(?:'s)?\s+pc|unblock\s+owner\s*:\s*josh|typed\s+yes|waiting\s+on\s+(?:josh|an?\s+)?approval|needs?\s+(?:josh(?:'s)?\s+)?(?:typed\s+)?(?:yes|approval))\b/i;
const OPEN_TASK_WAIT_RE = /\bwaiting\s+on\s+([A-Z][A-Z0-9]+-\d+)\b/gi;
const CLOSED_STATUSES = new Set(['done', 'cancelled']);

function unblockOwnerIsBoardUser(issue) {
  const owner = issue?.unblockDescriptor?.owner;
  if (owner == null) return false;
  if (typeof owner === 'string') return /^(?:board|josh)$/i.test(owner.trim()) && BOARD_WAIT_RE.test(String(issue?.unblockDescriptor?.action ?? ''));
  return Boolean(owner.userId) && !owner.agentId;
}

/** Comments from the current blocked episode: since the last recovery or the blocked transition. */
function currentEpisodeComments(issue, comments) {
  const recoveredAt = lastRecoverAt(comments) ?? 0;
  const blockedAt = Date.parse(issue?.blockedTransitionAt);
  if (Number.isFinite(blockedAt) && blockedAt > 0) {
    const since = Math.max(recoveredAt, blockedAt);
    return liveComments(comments).filter((c) => commentMs(c) >= since);
  }
  const marked = liveComments(comments).filter((c) => commentMs(c) >= recoveredAt && mechanicalNotice(c))
    .map(commentMs).filter(Number.isFinite);
  const since = marked.length ? Math.max(recoveredAt, Math.max(...marked)) : recoveredAt;
  return liveComments(comments).filter((c) => commentMs(c) >= since);
}

const WAIT_RELEASE_RE = /^\s*(?:confirmed|approved|unblocked|resolved)(?:\s*[.!])?(?:\s+please continue)?\s*[.!]?\s*$|^\s*(?:please continue|go ahead)\s*[.!]?\s*$/i;
const WAIT_RELEASE_MARKER_RE = /(?:^|\n)\s*(?:\[wait-release\]|WAIT-RELEASE:)\s*(?:confirmed|approved|continue)\s*$/i;
const WAIT_ASK_RE = /\?|\b(?:can|could|would|will) you confirm\b|\bplease confirm\b|\bconfirm (?:which|whether|if)\b/i;
const WAIT_KEPT_RE = /\b(?:keep(?:s|ing)?(?:\s+\w+){0,3}\s+blocked|stay(?:s|ing)?\s+blocked|do not (?:continue|proceed|requeue|confirm)|don't (?:continue|proceed|confirm)|not yet|not confirm)\b/i;

function namedOwnerIds(issue, boardUserId) {
  const ids = new Set();
  const owner = issue?.unblockDescriptor?.owner;
  if (owner && typeof owner === 'object' && owner.userId && !owner.agentId) ids.add(String(owner.userId));
  if (issue?.assigneeUserId && !issue?.assigneeAgentId) ids.add(String(issue.assigneeUserId));
  if (boardUserId) ids.add(String(boardUserId));
  return ids;
}

function joshResolvedWait(issue, comments, boardUserId) {
  const owners = namedOwnerIds(issue, boardUserId);
  if (!owners.size) return false;
  const rows = comments.slice().sort((a, b) => commentMs(a) - commentMs(b));
  let lastWaitAt = 0;
  for (const comment of rows) {
    if (BOARD_WAIT_RE.test(comment.body)) lastWaitAt = commentMs(comment);
  }
  if (!lastWaitAt) return false;
  const later = rows.filter((comment) => commentMs(comment) > lastWaitAt && owners.has(String(comment.authorUserId || '')));
  if (!later.length) return false;
  const last = later.at(-1);
  const released = WAIT_RELEASE_MARKER_RE.test(last.body) || WAIT_RELEASE_RE.test(last.body);
  return released && !WAIT_ASK_RE.test(last.body) && !WAIT_KEPT_RE.test(last.body) && !BOARD_WAIT_RE.test(last.body);
}

/** Josh / board-user waits stay blocked, same as owner-closes-only. Mechanical retry-cap text is not a Josh wait. */
export function boardUserHold(issue, comments = [], boardUserId = '', { enforceOwnerHold = true } = {}) {
  // With agent task ops allowed (the default) no admin owner mark keeps a stranded task blocked. A task that is
  // genuinely waiting on the board user, or on another open task, is not an owner-mark hold and still waits.
  if (ownerHoldReason(issue, { enforceOwnerHold })) return 'owner_closes_only';
  if (unblockOwnerIsBoardUser(issue)) return 'owner_closes_only';
  const currentFields = [issue?.unblockDescriptor?.action, issue?.title, issue?.description].filter(Boolean).join('\n');
  if (BOARD_WAIT_RE.test(currentFields)) return 'owner_closes_only';
  const episode = currentEpisodeComments(issue, comments);
  if (!episode.some((comment) => BOARD_WAIT_RE.test(comment.body))) return null;
  if (joshResolvedWait(issue, episode, boardUserId)) return null;
  return 'owner_closes_only';
}

function boardUserIdFrom(options = {}, env = process.env) {
  return String(options.boardUserId ?? env.PAPERCLIP_BOARD_USER_ID ?? '').trim();
}

function mentionedOpenTaskIds(issue, comments) {
  const ids = new Set();
  for (const key of ['blockedByIssueIds', 'blockedBy']) {
    const list = issue?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = typeof item === 'string' ? item : item?.identifier || item?.id;
      if (id) ids.add(String(id));
    }
  }
  const text = [issue?.unblockDescriptor?.action, issue?.title, issue?.description,
    ...currentEpisodeComments(issue, comments).map((c) => c.body)].filter(Boolean).join('\n');
  for (const m of text.matchAll(OPEN_TASK_WAIT_RE)) ids.add(m[1].toUpperCase());
  ids.delete(String(issue?.identifier || '').toUpperCase());
  ids.delete(String(issue?.id || ''));
  return [...ids];
}

/** Hold when this task is waiting on another task that is still open. Unknown targets fail closed. */
export async function waitingOnOpenTask(issue, comments, issues, call) {
  const ids = mentionedOpenTaskIds(issue, comments);
  if (!ids.length) return null;
  const known = Array.isArray(issues) ? issues : [];
  for (const id of ids) {
    let other = null;
    if (typeof call === 'function') {
      const res = await call('GET', `/api/issues/${encodeURIComponent(id)}`).catch(() => null);
      other = res?.json?.issue ?? res?.json;
      if (res?.statusCode !== 200 || !other) return 'waiting_on_open_task';
    } else {
      other = known.find((row) => row && (row.identifier === id || row.id === id));
    }
    if (!other || !CLOSED_STATUSES.has(String(other.status || ''))) return 'waiting_on_open_task';
  }
  return null;
}

function recoverMode(options = {}, env = process.env) {
  const raw = String(options.retryCap ?? env.PAPERCLIP_RETRY_CAP ?? 'report').trim().toLowerCase();
  return raw === 'apply' || raw === 'off' ? raw : 'report';
}

function proofRequestMode(options = {}, env = process.env) {
  const raw = String(options.proofRequest ?? env.PAPERCLIP_PROOF_REQUEST ?? 'on').trim().toLowerCase();
  return /^(off|0|false|no)$/.test(raw) ? 'off' : raw === 'report' ? 'report' : 'on';
}

async function readComments(call, issue, cache) {
  if (cache?.has(issue.id)) return cache.get(issue.id);
  const res = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null);
  if (res) cache?.set(issue.id, res);
  return res;
}

function commentList(res) {
  return completeProofList(res, 'comments');
}

function activityList(res) {
  return completeProofList(res, 'activity');
}

/**
 * After a retry-cap or Paperclip repair-exhaustion block: close if accepted proof is already on the task,
 * otherwise escalate once and re-queue on a back-off instead of leaving the task blocked forever.
 */
export async function runRetryRecoverPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, commentCache = new Map() }) {
  const mode = recoverMode(options);
  const out = report.retryRecover = { mode, candidates: [], closed: [], requeued: [], held: [], failures: [], commentReads: 0 };
  if (mode === 'off') return;
  const write = mode === 'apply' && !dryRun;
  const boardUserId = boardUserIdFrom(options);
  const ownerHold = { enforceOwnerHold: !allowAgentTaskOps(options) };
  try {
    const blocked = issues.filter((i) => i.status === 'blocked' && i.assigneeAgentId && !trackingOnly(i))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, RETRY_RECOVER_MAX_READS);
    let reads = 0;
    for (const issue of blocked) {
      const cached = commentCache.has(issue.id);
      const res = await readComments(call, issue, commentCache);
      if (!cached) { reads++; out.commentReads = reads; }
      const comments = commentList(res);
      if (!comments) continue;
      if (!isRetryStrand(issue, comments)) continue;
      const label = issue.identifier || issue.id;
      const hold = (reason) => out.held.push({ issueId: issue.id, identifier: label, reason });
      if (locked(issue)) { hold('execution_locked'); continue; }
      const owner = boardUserHold(issue, comments, boardUserId, ownerHold);
      if (owner) { hold(owner); continue; }
      const waiting = await waitingOnOpenTask(issue, comments, issues, call);
      if (waiting) { hold(waiting); continue; }

      let proved = false;
      if (allowAgentTaskOps(options) && assignmentProved(issue, comments)) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null);
        const activity = activityList(activityRes);
        if (activity) proved = assignmentProved(issue, commentsSinceCheckout(issue, activity, comments));
      }

      const count = recoverCount(comments);
      const since = strandStartedAt(issue, comments);
      const due = nowMs - since >= recoverBackoffMs(count);
      // With agent task ops allowed an exhausted mechanical strand still gets a durable disposition outside blocked,
      // so it stops being a dead end. It keeps the same backoff, so it cannot spin every sweep. The flag off keeps
      // the cap hold.
      const exhausted = count >= RETRY_RECOVER_MAX;
      const action = proved ? 'close_done'
        : exhausted ? (allowAgentTaskOps(options) ? (due ? 'exhausted_requeue' : 'backoff') : 'exhausted')
        : due ? 'requeue' : 'backoff';
      out.candidates.push({ issueId: issue.id, identifier: label, action, recoveries: count });
      if (action === 'backoff') { hold('backoff'); continue; }
      if (action === 'exhausted') { hold('recover_cap'); continue; }
      if (!write) continue;
      if (!writerKey) { out.failures.push({ issueId: issue.id, reason: 'writer credential required' }); continue; }
      if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }

      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const freshRes = await call('GET', route).catch(() => null);
      const current = freshRes?.json?.issue ?? freshRes?.json;
      if (freshRes?.statusCode !== 200 || current?.id !== issue.id) { out.failures.push({ issueId: issue.id, reason: 'issue_state_unavailable' }); continue; }
      if (current.status !== 'blocked' || (current.assigneeAgentId ?? null) !== (issue.assigneeAgentId ?? null) || locked(current) ||
          revisionChanged(issue, current)) {
        hold('issue_changed'); continue;
      }
      if (boardUserHold(current, comments, boardUserId, ownerHold)) { hold('owner_closes_only'); continue; }
      commentCache.delete(issue.id);
      const freshComments = commentList(await readComments(call, current, commentCache));
      if (!freshComments || !isRetryStrand(current, freshComments)) { hold('issue_changed'); continue; }
      if (boardUserHold(current, freshComments, boardUserId, ownerHold)) { hold('owner_closes_only'); continue; }
      const stillWaiting = await waitingOnOpenTask(current, freshComments, issues, call);
      if (stillWaiting) { hold(stillWaiting); continue; }
      if (proved) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(current.id)}/activity`).catch(() => null);
        const activity = activityList(activityRes);
        proved = Boolean(activity && assignmentProved(current, commentsSinceCheckout(current, activity, freshComments)));
      }
      if (!proved) {
        const freshCount = recoverCount(freshComments);
        const freshSince = strandStartedAt(current, freshComments);
        if (freshCount >= RETRY_RECOVER_MAX && !allowAgentTaskOps(options)) { hold('recover_cap'); continue; }
        if (nowMs - freshSince < recoverBackoffMs(freshCount)) { hold('backoff'); continue; }
        // The exhausted requeue still needs a genuine strand, so a task that is no longer stranded is not moved.
      }

      if (proved) {
        const closed = await call('PATCH', route, { status: 'done',
          comment: 'Closed as done by the sweeper: valid completion proof is already on this task after a retry-cap or repair-exhaustion block.' }).catch(() => null);
        if (!closed || closed.statusCode < 200 || closed.statusCode >= 300) {
          out.failures.push({ issueId: issue.id, reason: closed ? `HTTP ${closed.statusCode}` : 'request failed' });
          continue;
        }
        out.closed.push({ issueId: issue.id, identifier: label });
        continue;
      }

      const next = recoverCount(freshComments) + 1;
      const pastCap = next > RETRY_RECOVER_MAX;
      const comment = redactForStoreSend(`${RETRY_RECOVER_MARKER} recovery ${next}${pastCap ? '' : `/${RETRY_RECOVER_MAX}`}. ` +
        (pastCap
          ? 'Automatic repair retries are exhausted and the task was left blocked. The sweeper is putting it back to todo so the assigned agent can finish it with proof, or name a real blocker. '
          : 'Automatic repair retries ran out and the task was left blocked. The sweeper is putting it back to todo so the assigned agent can finish it with proof, or name a real blocker. ') +
        'This needs no manual Retry from Josh.');
      const patched = await call('PATCH', route, { status: 'todo', unblockDescriptor: null, comment }).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        out.failures.push({ issueId: issue.id, reason: patched ? `HTTP ${patched.statusCode}` : 'request failed' });
        continue;
      }
      out.requeued.push({ issueId: issue.id, identifier: label, recovery: next });
    }
  } catch (error) {
    out.error = String(error?.message || error).slice(0, 200);
  }
}

/**
 * Hermes-cloud (and similar) finished replies that blocked for missing proof: close if proof is now present,
 * otherwise ask the assignee once for Status + [PROOF] lines instead of leaving the task blocked in silence.
 */
export async function runMissingProofPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, commentCache = new Map() }) {
  const mode = proofRequestMode(options);
  const out = report.missingProof = { mode, candidates: [], closed: [], requested: [], held: [], failures: [], commentReads: 0 };
  if (mode === 'off') return;
  const write = mode === 'on' && !dryRun;
  const boardUserId = boardUserIdFrom(options);
  const ownerHold = { enforceOwnerHold: !allowAgentTaskOps(options) };
  try {
    // The task list can leave out the project name. Shortlist without it: the fresh read before any write must carry the
    // name, and a clinical or private project is refused there.
    const named = (i) => (i.projectId && !i.project?.name ? { ...i, project: { name: '-' } } : i);
    const blocked = issues.filter((i) => (missingProofBlock(i) || readOnlyParked(named(i))) && i.assigneeAgentId && !trackingOnly(i))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, MISSING_PROOF_MAX_READS);
    for (const issue of blocked) {
      const cached = commentCache.has(issue.id);
      const res = await readComments(call, issue, commentCache);
      if (!cached) out.commentReads++;
      const comments = commentList(res);
      if (!comments) continue;
      const label = issue.identifier || issue.id;
      const hold = (reason) => out.held.push({ issueId: issue.id, identifier: label, reason });
      if (locked(issue)) { hold('execution_locked'); continue; }
      if (boardUserHold(issue, comments, boardUserId, ownerHold)) { hold('owner_closes_only'); continue; }
      const waiting = await waitingOnOpenTask(issue, comments, issues, call);
      if (waiting) { hold(waiting); continue; }
      const readOnly = !missingProofBlock(issue);
      const reply = readOnly ? finishedReply(issue, comments) : null;
      if (readOnly && !reply) { hold('no_finished_reply'); continue; }

      let proved = false;
      if (allowAgentTaskOps(options) && assignmentProved(issue, readOnly ? [reply] : comments)) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null);
        const activity = activityList(activityRes);
        if (activity) proved = assignmentProved(issue, commentsSinceCheckout(issue, activity, readOnly ? [reply] : comments));
      }
      const asked = hasProofRequest(comments);
      const action = proved ? 'close_done' : asked ? 'already_requested' : 'request_proof';
      out.candidates.push({ issueId: issue.id, identifier: label, action });
      if (action === 'already_requested') { hold('already_requested'); continue; }
      if (!write) continue;
      if (!writerKey) { out.failures.push({ issueId: issue.id, reason: 'writer credential required' }); continue; }
      if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }

      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const freshRes = await call('GET', route).catch(() => null);
      const current = freshRes?.json?.issue ?? freshRes?.json;
      if (freshRes?.statusCode !== 200 || current?.id !== issue.id) { out.failures.push({ issueId: issue.id, reason: 'issue_state_unavailable' }); continue; }
      if (current.status !== issue.status || (current.assigneeAgentId ?? null) !== (issue.assigneeAgentId ?? null) || locked(current) ||
          revisionChanged(issue, current)) {
        hold('issue_changed'); continue;
      }
      if (readOnly ? !readOnlyParked(current) : !missingProofBlock(current)) { hold('issue_changed'); continue; }
      commentCache.delete(issue.id);
      const freshComments = commentList(await readComments(call, current, commentCache));
      if (!freshComments) { hold('issue_changed'); continue; }
      if (boardUserHold(current, freshComments, boardUserId, ownerHold)) { hold('owner_closes_only'); continue; }
      const stillWaiting = await waitingOnOpenTask(current, freshComments, issues, call);
      if (stillWaiting) { hold(stillWaiting); continue; }
      const freshReply = readOnly ? finishedReply(current, freshComments) : null;
      if (readOnly && !freshReply) { hold('issue_changed'); continue; }
      if (readOnly && !await nothingToApprove(call, route)) { hold('approval_waiting'); continue; }
      if (proved) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(current.id)}/activity`).catch(() => null);
        const activity = activityList(activityRes);
        proved = Boolean(activity && assignmentProved(current, commentsSinceCheckout(current, activity, readOnly ? [freshReply] : freshComments)));
      }

      if (proved) {
        const closed = await call('PATCH', route, { status: 'done',
          comment: 'Closed as done by the sweeper: accepted completion proof is now on this task.' }).catch(() => null);
        if (!closed || closed.statusCode < 200 || closed.statusCode >= 300) {
          out.failures.push({ issueId: issue.id, reason: closed ? `HTTP ${closed.statusCode}` : 'request failed' });
          continue;
        }
        out.closed.push({ issueId: issue.id, identifier: label });
        continue;
      }

      const comment = redactForStoreSend(`${PROOF_REQUEST_MARKER} The last reply was posted without accepted completion proof. ` +
        'Assigned agent: reply once with a first line Status: done, Status: blocked, or Status: in_review. ' +
        'If the whole assignment is finished, end with [PROOF] command=<actual check> exit_code=0 scope=assignment. ' +
        'If it is not finished, say what is missing. This request is made once.');
      const patched = await call('PATCH', route, { status: 'todo', unblockDescriptor: null, comment }).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        out.failures.push({ issueId: issue.id, reason: patched ? `HTTP ${patched.statusCode}` : 'request failed' });
        continue;
      }
      out.requested.push({ issueId: issue.id, identifier: label });
    }
  } catch (error) {
    out.error = String(error?.message || error).slice(0, 200);
  }
}

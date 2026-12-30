// Mechanical blocked-task recovery: retry-cap / Paperclip disposition-repair dead-ends, and hermes-cloud
// replies that finished without accepted completion proof. Never closes without assignment-scoped proof,
// never touches clinical / waiting-on-Josh / tracking-only / locked / ESTOP tasks, and never requeues a
// task a person marked needs=josh.
import { allowAgentTaskOps, commentsSinceCheckout, isCompletionProof, ownerMarks, readEstop, textHasValidProof } from './paperclip-ops-common.mjs';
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

export function isRetryStrand(issue, comments) {
  if (issue?.status !== 'blocked') return false;
  const rows = liveComments(comments);
  if (rows.some((c) => c.body.includes(RETRY_CAP_MARKER))) return true;
  return rows.some((c) => (c.authorType === 'system' || (!c.authorAgentId && !c.authorUserId)) && EXHAUSTED_NOTICE.test(c.body));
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
  const rows = liveComments(comments);
  const marked = rows.filter((c) => c.body.includes(RETRY_CAP_MARKER) || EXHAUSTED_NOTICE.test(c.body))
    .map((c) => Date.parse(c.createdAt)).filter(Number.isFinite);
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

function scopedProofOn(comments) {
  return liveComments(comments).some((c) => {
    let fence;
    for (const line of c.body.split(/\r?\n/)) {
      const marker = line.match(/^\s*(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
        continue;
      }
      if (fence) continue;
      const bare = line.replace(/^[ \t]*\[[\w-]+\][ \t]+(?=\[PROOF\])/, '').trim();
      if (textHasValidProof(line).valid && isCompletionProof(bare)) return true;
    }
    return false;
  });
}

function ownerHoldReason(issue) {
  if (ownerMarks(issue).length > 0) return 'owner_closes_only';
  if (String(issue?.kvLabels?.needs ?? '').toLowerCase() === 'josh') return 'owner_closes_only';
  if (issue?.assigneeUserId && !issue?.assigneeAgentId) return 'owner_closes_only';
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
  if (res?.statusCode !== 200) return null;
  if (Array.isArray(res.json)) return res.json;
  if (Array.isArray(res.json?.comments) && !res.json.hasMore && !res.json.nextCursor) return res.json.comments;
  return null;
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
      const owner = ownerHoldReason(issue);
      if (owner) { hold(owner); continue; }

      let proved = false;
      if (allowAgentTaskOps(options) && scopedProofOn(comments)) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null);
        const activity = commentList(activityRes) ?? (activityRes?.statusCode === 200 && Array.isArray(activityRes.json) ? activityRes.json : null);
        if (activity) proved = scopedProofOn(commentsSinceCheckout(issue, activity, comments));
      }

      const count = recoverCount(comments);
      const since = lastRecoverAt(comments) ?? strandStartedAt(issue, comments);
      const due = nowMs - since >= recoverBackoffMs(count);
      const action = proved ? 'close_done' : count >= RETRY_RECOVER_MAX ? 'exhausted' : due ? 'requeue' : 'backoff';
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
      if (current.status !== 'blocked' || (current.assigneeAgentId ?? null) !== (issue.assigneeAgentId ?? null) || locked(current)) {
        hold('issue_changed'); continue;
      }
      if (ownerHoldReason(current)) { hold('owner_closes_only'); continue; }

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

      const next = count + 1;
      const comment = redactForStoreSend(`${RETRY_RECOVER_MARKER} recovery ${next}/${RETRY_RECOVER_MAX}. ` +
        'Automatic repair retries ran out and the task was left blocked. The sweeper is putting it back to todo so the assigned agent can finish it with proof, or name a real blocker. ' +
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
  try {
    const blocked = issues.filter((i) => missingProofBlock(i) && i.assigneeAgentId && !trackingOnly(i))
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
      if (ownerHoldReason(issue)) { hold('owner_closes_only'); continue; }

      let proved = false;
      if (allowAgentTaskOps(options) && scopedProofOn(comments)) {
        const activityRes = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null);
        const activity = commentList(activityRes) ?? (activityRes?.statusCode === 200 && Array.isArray(activityRes.json) ? activityRes.json : null);
        if (activity) proved = scopedProofOn(commentsSinceCheckout(issue, activity, comments));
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
      if (current.status !== 'blocked' || (current.assigneeAgentId ?? null) !== (issue.assigneeAgentId ?? null) || locked(current)) {
        hold('issue_changed'); continue;
      }
      if (ownerHoldReason(current) || !missingProofBlock(current)) { hold(ownerHoldReason(current) || 'issue_changed'); continue; }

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

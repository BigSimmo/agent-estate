// What automatic recovery (repeat blocks, moves, failed-run notes) must leave alone. Pure: no reads, no writes.
import { clinicalOrPrivateMarks, ownerClosesOnly } from './paperclip-ops-common.mjs';
import { selfAssignExclusion } from './paperclip-discipline.mjs';

export const lower = (value) => String(value ?? '').trim().toLowerCase();
export const kvOf = (issue) => (issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {});
export const labelNames = (issue) => (Array.isArray(issue?.labels) ? issue.labels : []).map((l) => lower(l?.name ?? l));
const ENDED = new Set(['failed', 'succeeded', 'completed', 'cancelled', 'canceled', 'timed_out', 'interrupted']);
export const isLive = (run) => !ENDED.has(run?.status);
export const runIdOf = (run) => run?.runId ?? run?.id;
export const isLocked = (issue) => ['checkoutRunId', 'executionRunId', 'executionLockedAt', 'executionAgentId', 'checkedOutBy']
  .some((field) => issue?.[field] != null);

/** A complete list from an API answer, or null: a failed or cut-off list proves nothing. */
export function fullList(res, key) {
  const list = Array.isArray(res?.json) ? res.json : res?.json?.[key];
  return res?.statusCode === 200 && Array.isArray(list) && !res.json.hasMore && !res.json.nextCursor &&
    list.every((row) => row && typeof row === 'object') ? list : null;
}

/** Parked until a later Perth date. A date that cannot be read counts as parked. */
function parked(issue, nowMs) {
  const today = new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
  const revisit = String(kvOf(issue).revisit ?? '').trim();
  if (revisit && !(/^\d{4}-\d{2}-\d{2}$/.test(revisit) && revisit <= today)) return true;
  return labelNames(issue).some((l) => l.startsWith('deferred-until:') && !(l.slice(15) <= today));
}

/** Why automatic recovery must not touch this task, or null. */
export function handsOff(issue, nowMs, { enforceOwnerHold = true } = {}) {
  const kv = kvOf(issue);
  // With agent task ops allowed a caller passes enforceOwnerHold:false, so a stranded admin task is not left blocked on
  // an owner mark. Clinical, private, tracking-only and parked tasks stay held either way.
  if (issue?.visibility === 'private' || lower(kv.private) === 'true') return 'private';
  if (clinicalOrPrivateMarks(issue).length > 0) return 'josh_or_clinical';
  if (enforceOwnerHold) {
    if (ownerClosesOnly(issue) || issue?.assigneeUserId || lower(kv.owner_only) === 'true') return 'josh_or_clinical';
  }
  // Order matters and is the same as before this flag existed: a tracking-only brief must report tracking_only even
  // when it also carries an ordinary hold, because the brief writer compares for that exact reason.
  if (lower(kv['tracking-only']) === 'true' || lower(kv.kind) === 'tracker' ||
      /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '')) return 'tracking_only';
  if (enforceOwnerHold) {
    // The self-assign rules already name holds and the clinical lane; a missing project is not a hold here.
    const excluded = selfAssignExclusion({ ...issue, projectId: 'any' });
    if (excluded) return excluded;
  }
  return parked(issue, nowMs) ? 'parked_until_later' : null;
}

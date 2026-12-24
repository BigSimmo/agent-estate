// The checks every new sweeper pass makes before and after it changes a task. One place, so no pass can skip one.
import { readEstop } from './paperclip-ops-common.mjs';
import { fullList, isLive, isLocked } from './paperclip-recovery-guards.mjs';
import { onlyQueuedClaim, withoutLock } from './paperclip-fallback-chooser.mjs';

const SAME = ['status', 'assigneeAgentId', 'assigneeUserId', 'statusVersion', 'updatedAt'];
export const issueRoute = (id) => `/api/issues/${encodeURIComponent(id)}`;
export const ok = (res) => res?.statusCode >= 200 && res.statusCode < 300;
export async function readIssue(call, id) {
  const res = await call('GET', issueRoute(id)).catch(() => null);
  const issue = res?.json?.issue ?? res?.json;
  return res?.statusCode === 200 && issue?.id === id ? issue : null;
}

/** ESTOP, or no writer key: nothing at all may be written this pass. */
export const stopReason = ({ writerKey, estopFile }) => (!writerKey ? 'writer credential required' : readEstop(estopFile).active ? 'estop_active' : null);

/**
 * { fresh } when the task is exactly as planned and nothing is running on it, or { reason }.
 * recheck(fresh) returns this pass's own reason to leave the fresh task alone, or null.
 * queuedOk: a run that is queued for the task's own agent and never started does not count as running.
 */
export async function checkBeforeWrite(ctx, issue, recheck = () => null, { queuedOk = false } = {}) {
  const stop = stopReason(ctx);
  if (stop) return { reason: stop, stop: true };
  const runs = fullList(await ctx.call('GET', `${issueRoute(issue.id)}/runs`).catch(() => null), 'runs');
  if (!runs) return { reason: 'run_history_unavailable' };
  const onlyQueued = queuedOk && onlyQueuedClaim(issue, runs);
  if (runs.some(isLive) && !onlyQueued) return { reason: 'run_active_or_unknown' };
  const leases = await Promise.resolve(ctx.readLeases()).catch(() => null);
  if (!leases) return { reason: 'lease_state_unavailable' };
  if (leases.some((l) => l.issueId === issue.id)) return { reason: 'lease_present' };
  const fresh = await readIssue(ctx.call, issue.id);
  if (!fresh) return { reason: 'issue_state_unavailable' };
  if (isLocked(onlyQueued && onlyQueuedClaim(fresh, runs) ? withoutLock(fresh) : fresh)) return { reason: 'issue_locked' };
  if (SAME.some((f) => (fresh[f] ?? null) !== (issue[f] ?? null))) return { reason: 'issue_changed' };
  const own = recheck(fresh);
  if (own) return { reason: own };
  const late = stopReason(ctx); // ESTOP may have been set while the reads were in flight
  return late ? { reason: late, stop: true } : { fresh };
}

/** PATCH then read back. { after } when landed(after) holds, or { reason, stop }: a refused key refuses every task alike. */
export async function patchAndConfirm(call, id, body, landed) {
  const res = await call('PATCH', issueRoute(id), body).catch(() => null);
  if (!ok(res)) return { reason: res ? `HTTP ${res.statusCode}` : 'request failed', stop: res?.statusCode === 401 || res?.statusCode === 403 };
  const after = await readIssue(call, id);
  return after && landed(after) ? { after } : { reason: 'write_unconfirmed' };
}

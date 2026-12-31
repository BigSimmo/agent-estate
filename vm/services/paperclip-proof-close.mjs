// Proof close: finish a job whose agent posted valid proof from its latest run but never set it to done.
//
// PAPERCLIP_PROOF_CLOSE: off (default), report (plan only), on. At most 3 closes per sweep.
// The sweeper's older proven-close only ever lists candidates ("atomic_close_unavailable"), even with its manual flag,
// and only for blocked jobs. This pass reuses its proof test (hasAssigneeProofSinceCheckout, passed in as hasProof) and
// adds the write. Paperclip has no "close only if nothing changed", so everything is read again just before the write.
// One silent write: status done plus the label proof_closed=<run id>. No comment, so no agent is woken.
// Undo: set those jobs back to their earlier status (kept in state.proofClose.closed) and remove the label.
import { allowAgentTaskOps, readEstop, takenFromOwner } from './paperclip-ops-common.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, lower, runIdOf } from './paperclip-recovery-guards.mjs';
import { humanReviewOnly, usesReviewHandover } from './paperclip-review-handover.mjs';
import { failText, getIssue, issueRoute, lastLook, passMode, patchAndConfirm, stopsPass } from './paperclip-second-check.mjs';

export const QUIET_MS = 30 * 60_000;
export const MAX_CLOSES = 3;
export const MAX_CLOSE_READS = 20;
const OPEN = 'backlog,todo,in_progress,in_review,blocked';
const CAN_CLOSE = new Set(['todo', 'in_progress', 'blocked']);
const CLOSED = new Set(['done', 'cancelled']);

export const proofCloseMode = (options = {}, env = process.env) => passMode(options.proofClose ?? env.PAPERCLIP_PROOF_CLOSE);

/** Open work this job waits on. Paperclip shows it in several fields; with none of them, nothing is known. */
function blockerHold(issue, openIds) {
  const count = issue.blockerAttention?.unresolvedBlockerCount;
  const known = [issue.blockedBy, issue.blockedByIssueIds].filter(Array.isArray);
  if (!known.length && count === undefined) return 'blockers_unknown';
  if (count) return 'open_blocker';
  if ((issue.blockedBy ?? []).some((b) => !CLOSED.has(b?.status))) return 'open_blocker';
  return (issue.blockedByIssueIds ?? []).some((id) => openIds.has(id)) ? 'open_blocker' : null;
}

/** Why the task itself rules out an automatic close, or null. */
export function taskHold(issue, nowMs, openIds = new Set(), { enforceOwnerHold = true } = {}) {
  const kv = kvOf(issue);
  if (!CAN_CLOSE.has(issue.status) || !issue.assigneeAgentId) return 'status_or_assignee';
  const off = handsOff(issue, nowMs, { enforceOwnerHold }); // Josh's, clinical, private, held, tracking only, parked
  if (off) return off;
  if (issue.projectId && !issue.project?.name) return 'project_unavailable';
  if (isLocked(issue)) return 'issue_locked';
  if (lower(kv.second_check) === 'failed') return 'second_check_failed';
  if ((issue.executionPolicy?.stages ?? []).length || humanReviewOnly(issue) || kv.reviewer ||
    /^(?:high|top)$/.test(lower(kv.risk)) || lower(kv.kind) === 'review' || usesReviewHandover(issue)) return 'review_decides';
  if (issue.unblockDescriptor || issue.executionBlocker || issue.activeRecoveryAction || issue.metadata?.usageHold) return 'waiting_on_something';
  if (!(nowMs - Date.parse(issue.updatedAt) >= QUIET_MS)) return 'not_quiet_yet';
  return blockerHold(issue, openIds);
}

/** Whether the record proves the job finished: { runId }, or { reason } to leave it open. */
export function proofVerdict({ issue, activity, comments, runs, children, nowMs, hasProof }) {
  // The shared proof test is written for blocked jobs; it looks at the status only to skip the others.
  if (!hasProof({ ...issue, status: 'blocked' }, activity, comments)) return { reason: 'no_bound_proof' };
  const time = (row) => Date.parse(row?.createdAt);
  const live = comments.filter((c) => !c?.deletedAt);
  const proof = live.filter((c) => c.authorAgentId === issue.assigneeAgentId).sort((a, b) => time(b) - time(a))[0];
  const runId = proof?.createdByRunId ?? proof?.derivedCreatedByRunId;
  if (!runId || runIdOf(runs[0]) !== runId) return { reason: 'proof_not_from_latest_run' };
  if (runs.some(isLive)) return { reason: 'run_active' };
  if (!['succeeded', 'completed'].includes(runs[0].status)) return { reason: 'latest_run_did_not_succeed' };
  if (activity.some((e) => e?.action === 'issue.updated' && ['user', 'board'].includes(lower(e.actorType)))) return { reason: 'changed_by_person' };
  if (takenFromOwner(issue, activity)) return { reason: 'taken_from_person' };
  const newer = live.filter((c) => c !== proof && c.authorAgentId !== issue.assigneeAgentId && !(time(c) < time(proof)));
  if (newer.some((c) => c.authorUserId)) return { reason: 'newer_human_comment' };
  if (newer.some((c) => c.authorType !== 'system')) return { reason: 'newer_comment' };
  if (children.some((c) => !CLOSED.has(c.status))) return { reason: 'open_child' };
  const ended = Date.parse(runs[0].finishedAt ?? runs[0].completedAt ?? runs[0].endedAt ?? '');
  const newest = Math.max(...[...live, ...activity].map(time), Number.isFinite(ended) ? ended : -Infinity);
  return nowMs - newest >= QUIET_MS ? { runId } : { reason: 'not_quiet_yet' }; // an unreadable time is not quiet
}

export async function runProofClosePass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, state, readLeases, companyPath,
  lastRunByIssue = new Map(), hasProof, saveState = () => {} }) {
  const mode = proofCloseMode(options);
  const out = report.proofClose = { mode, planned: [], done: [], held: [], failures: [] };
  if (mode === 'off') return;
  const write = mode === 'on' && !dryRun;
  if (write && !writerKey) { out.failures.push({ issueId: '*', reason: 'writer credential required' }); return; }
  if (typeof hasProof !== 'function') { out.failures.push({ issueId: '*', reason: 'proof_test_missing' }); return; }
  try {
    const mem = write ? (state.proofClose ??= {}) : structuredClone(state.proofClose ?? {});
    const closed = mem.closed ??= {}; // issue id -> { at, from, runId }; the second check reads `at`
    const looked = mem.looked ??= {};
    for (const [id, v] of Object.entries(closed)) if (nowMs - v.at > 30 * 86400_000) delete closed[id];
    for (const [id, v] of Object.entries(looked)) if (nowMs - v > 2 * 86400_000) delete looked[id];
    if (!write && !dryRun) (state.proofClose ??= {}).looked = looked; // report mode moves on to the next jobs too
    const openIds = new Set(issues.map((i) => i.id));
    const list = async (path, key) => {
      const rows = fullList(await call('GET', path), key);
      if (!rows) throw new Error(`${key}_unavailable`);
      return rows;
    };
    // Only jobs whose newest run ended well can have proof to act on. The full checks use the task's own page.
    const due = issues.filter((i) => CAN_CLOSE.has(i.status) && i.assigneeAgentId && nowMs - Date.parse(i.updatedAt) >= QUIET_MS &&
      ['succeeded', 'completed'].includes(lastRunByIssue.get(i.id)?.status))
      .sort((a, b) => (looked[a.id] ?? 0) - (looked[b.id] ?? 0));
    if (due.length > MAX_CLOSE_READS) out.held.push({ issueId: '*', reason: 'read_limit' });
    for (const { id } of due.slice(0, MAX_CLOSE_READS)) {
      try {
        if (write && readEstop(estopFile).active) throw new Error('estop_active');
        looked[id] = nowMs;
        const hold = (reason) => out.held.push({ issueId: id, reason });
        const issue = await getIssue(call, id);
        const off = taskHold(issue, nowMs, openIds, { enforceOwnerHold: !allowAgentTaskOps(options) });
        if (off) { hold(off); continue; }
        const route = issueRoute(id);
        const read = async () => proofVerdict({ issue, nowMs, hasProof, activity: await list(`${route}/activity`, 'activity'),
          comments: await list(`${route}/comments`, 'comments'), runs: await list(`${route}/runs`, 'runs'),
          children: await list(`${companyPath}/issues?view=rows&parentIds=${encodeURIComponent(id)}&status=${OPEN}`, 'issues') });
        const verdict = await read();
        if (verdict.reason) { hold(verdict.reason); continue; }
        if (out.planned.length >= MAX_CLOSES) { hold('close_cap_reached'); continue; }
        out.planned.push({ issueId: id, runId: verdict.runId });
        if (!write) continue;
        const again = await read(); // a comment, run or child may have arrived meanwhile
        if (again.reason) { hold(again.reason); continue; }
        const late = await lastLook({ call, issue, readLeases, estopFile, hold: (fresh) => taskHold(fresh, nowMs, openIds, { enforceOwnerHold: !allowAgentTaskOps(options) }) });
        if (late) { hold(late); continue; }
        const after = await patchAndConfirm(call, id, { status: 'done', kvLabels: { proof_closed: verdict.runId } },
          (row) => row.status === 'done' && kvOf(row).proof_closed === verdict.runId);
        closed[id] = { at: Date.parse(after.completedAt ?? after.updatedAt), from: issue.status, runId: verdict.runId };
        saveState(); // the second check must know this close was ours, not a person's
        out.done.push({ issueId: id, runId: verdict.runId });
      } catch (error) {
        const reason = failText(error);
        out.failures.push({ issueId: id, reason });
        if (stopsPass(reason)) return;
      }
    }
  } catch (error) {
    out.failures.push({ issueId: '*', reason: failText(error) });
  }
}

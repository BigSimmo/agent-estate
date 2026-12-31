// Review handover (owner request, 22 Dec 2026): a review job that is not picked up, dies, or runs out of time moves
// to one other agent by itself, once, and its verdict is recorded on the task so it cannot be lost.
//
// The older review router only sees tasks in `in_review`, or with reviewer + risk=high labels. Review jobs are
// normally opened as their own task, assigned straight to the reviewer, so the router never saw them. This pass
// handles exactly those jobs, and only when the task opts in with labels (docs/review-handover.md):
//   kind=review  handover=auto  author=<agent>  head=<full 40-character commit>
// A review task without those labels is never moved. It is only closed, when the agent it is assigned to posts a verdict
// for the one commit the task names. Everything else is left alone and counted, so it is visible.
//
// Safety: the old run is cancelled and confirmed ended, and its worker lease gone. The job is then taken off the old
// reviewer, and all of that is checked again with nobody assigned, before anyone else gets it: a retry that slips in
// between is caught, never left running beside the replacement.
// A verdict counts only when the agent currently assigned wrote it, for the exact commit.
// A verdict never closes a clinical task or one of Josh's: that is held, with the reason in the report.
// It never posts to GitHub, approves, merges, or moves a job marked for one agent or mentioning private material.
import { allowAgentTaskOps, ownerClosesOnly, ownerMarks, readEstop, takenFromOwner } from './paperclip-ops-common.mjs';
import { handsOff } from './paperclip-recovery-guards.mjs';

const MIN = 60_000;
export const ENDED_GRACE_MS = 10 * MIN; // Paperclip may still continue or retry a run that has just ended
export const MAX_HANDOVERS = 1;
export const MAX_ROUNDS = 2;
export const MAX_JOBS_PER_SWEEP = 30;
export const MAX_MOVES_PER_SWEEP = 3;

/** Reviewers in order. start = minutes to begin, finish = minutes from the start to a verdict. */
export const REVIEWERS = Object.freeze({
  'hermes-cloud': { start: 30, finish: 45 },
  'openclaw-cloud': { start: 30, finish: 30, needs: ['size', 'small'] }, // long answers can be lost
  'claude-duet': { start: 75, finish: 45, polls: true, hoursAwst: [7, 21] }, // looks for work hourly, no runs
  codex: { start: 30, finish: 90, needs: ['pc', 'ok'] }, // runs on the owner's PC
});
const DEFAULT_LIMITS = { start: 30, finish: 45 };
const UNUSABLE = new Set(['paused', 'error', 'terminated', 'pending_approval']);
const ENDED = new Set(['succeeded', 'completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'timed_out']);
const OPEN = new Set(['todo', 'in_progress', 'in_review', 'blocked']);
const SENSITIVE = /\bprivate (?:code|repo(?:sitory)?|source|branch)\b|\b(?:real|identifiable) patient\b|\bpatient (?:data|details?|information|records?|names?)\b|\b(?:on )?(?:the |josh'?s )?PC only\b|\bonly on (?:the |josh'?s )?PC\b/i;

const lower = (v) => String(v ?? '').trim().toLowerCase();
const labelsOf = (issue) => (issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {});
const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);
const runId = (r) => r?.runId ?? r?.id;

export function reviewHandoverMode(options = {}, env = process.env) {
  const raw = lower(options.reviewHandover ?? env?.SWEEPER_REVIEW_HANDOVER ?? 'report');
  if (raw === 'on') return 'on';
  return /^(off|0|false|no)$/.test(raw) ? 'off' : 'report';
}

/** True once a task uses the handover labels: the older router and the 24-hour cadence then leave it alone. */
export const usesReviewHandover = (issue) => ['auto', 'stuck'].includes(lower(labelsOf(issue).handover));

/** The task's own rules leave the review to a person: agents never take it, whatever its labels say. */
export function humanReviewOnly(issue) {
  const kv = labelsOf(issue);
  const policy = issue?.reviewPolicy;
  return lower(kv.reviewPolicy || kv.review_policy) === 'human_only' ||
    lower(typeof policy === 'object' && policy ? policy.mode ?? policy.type : policy) === 'human_only' ||
    (issue?.executionPolicy?.stages || []).some((st) => st?.type === 'review' &&
      (st.participants || []).some((p) => p && (p.type !== 'agent' || !p.agentId)));
}

function recoveryPending(issue) {
  const monitor = issue.executionState?.monitor;
  return Boolean(issue.executionBlocker || issue.activeRecoveryAction || (monitor && !monitor.clearedAt));
}

function commitConflict(issue, head) {
  const text = lower(`${issue.title ?? ''}\n${issue.description ?? ''}`);
  for (const [, sha] of text.matchAll(/\/commits?\/([a-f0-9]{4,40})\b/g)) {
    if (!head.startsWith(sha)) return true;
  }
  const targets = text.matchAll(/\b(?:review:\s*(?:<[^>\n]+>|approve|changes)|verdict|sha|commit|at)\s+[`]?([a-f0-9]{7,40})\b/g);
  return [...targets].some(m => !head.startsWith(m[1]) || (/^(review:|verdict)/.test(m[0]) && m[1] !== head)) ||
    (text.match(/\b[a-f0-9]{40}\b/g) ?? []).some(id => id !== head);
}

function enrolmentProblem(issue, agentsByName) {
  if (recoveryPending(issue)) return 'recovery_pending';
  const kv = labelsOf(issue);
  if (lower(kv.kind) !== 'review') return 'not_marked_review';
  if (!/^[a-f0-9]{40}$/.test(lower(kv.head))) return 'head_missing';
  if (!agentsByName.has(lower(kv.author)) && lower(kv.author) !== 'claude-code') return 'author_unknown';
  // The task text must name the commit it asks about, so a reviewer never works from an out-of-date request.
  const heads = lower(issue.description).match(/\b[a-f0-9]{40}\b/g) ?? [];
  if (!heads.length || commitConflict(issue, lower(kv.head))) return 'text_out_of_date';
  if (issue.executionPolicy?.stages?.some(st => st?.type === 'review') && !humanReviewOnly(issue)) return 'review_stage_decides';
  if (!/^\d*$/.test(String(kv.handovers ?? '')) || !/^\d*$/.test(String(kv.round ?? ''))) return 'bad_counter';
  if (Number(kv.round || 1) > MAX_ROUNDS) return 'round_limit';
  if (issue.visibility === 'private' || issue.assigneeUserId || lower(kv.needs) === 'josh' || lower(kv.owner_only) === 'true' || humanReviewOnly(issue)) return 'owner_only';
  return null;
}

/** Why this job must not move by itself, or null. */
export function moveLimit(issue) {
  const kv = labelsOf(issue);
  if (kv.only || lower(kv.private) === 'true') return 'limited_to_one_agent';
  if (SENSITIVE.test(`${issue.title ?? ''}\n${issue.description ?? ''}`)) return 'private_material';
  return null;
}

/** A later approval cannot silently clear a same-commit objection. */
export function findVerdict(comments, { reviewerId, head, since = 0 }) {
  let best = null;
  for (const c of comments) {
    const at = time(c?.createdAt);
    if (c?.deletedAt || c?.authorAgentId !== reviewerId || !Number.isFinite(at)) continue;
    // Column 0 only: quoted or indented verdicts do not count. An optional [agent] prefix is the adapters' own.
    const re = /^(?:\[[\w-]+\] )?(?:VERDICT ([a-f0-9]{40}): (APPROVE|CHANGES)|REVIEW: (APPROVE|CHANGES) ([a-f0-9]{40}))[ \t]*\r?$/gim;
    const found = [...String(c.body ?? '').matchAll(re)]
      .filter((m) => lower(m[1] ?? m[4]) === head).map((m) => lower(m[2] ?? m[3]));
    if (!found.length) continue;
    // Two different verdicts in one comment: take the cautious one.
    if (found.includes('changes')) return { verdict: 'changes', at, commentId: c.id };
    if (at >= since && (!best || at >= best.at)) best = { verdict: 'approve', at, commentId: c.id };
  }
  return best;
}

// "Review the change", "[hermes-cloud-only] Second review of …"; not "Fix the review comments".
const REVIEW_TITLE = /^\s*(?:\[[^\]]*\]\s*)*(?:(?:code|security|independent|second|short|final|targeted|pr|peer)\s+)*re-?view\b/i;

/** For a review task without the labels: { head } when one verdict could settle it, { reason } to hold it, or null. */
export function unlabelledReview(issue, reviewer, nowMs) {
  const kv = labelsOf(issue);
  if (usesReviewHandover(issue) || !issue.assigneeAgentId || !(kv.kind ? lower(kv.kind) === 'review' : REVIEW_TITLE.test(issue.title ?? ''))) return null;
  const text = `${issue.title ?? ''}\n${issue.description ?? ''}`;
  const heads = new Set([...`${text}\n${kv.head ?? ''}`.toLowerCase().matchAll(/\b[a-f0-9]{40}\b/g)].map((m) => m[0]));
  if (!heads.size) return null;
  if (recoveryPending(issue)) return { reason: 'recovery_pending' };
  const [head] = heads;
  const author = lower(kv.author || /^AUTHOR-AGENT:\s*([\w-]+)/im.exec(text)?.[1]);
  const reason = handsOff(issue, nowMs) ?? (humanReviewOnly(issue) ? 'owner_only' : null) ??
    (heads.size > 1 ? 'several_commits_named' : null) ??
    (commitConflict(issue, head) ? 'text_out_of_date' : null) ??
    (!reviewer ? 'reviewer_unknown' : issue.createdByAgentId === reviewer.id || lower(reviewer.name) === author ? 'reviewer_is_author' : null) ??
    ((issue.executionPolicy?.stages || []).some((st) => st?.type === 'review') ? 'review_stage_decides' : null) ??
    (lower(kv.verdict_head) === head ? 'verdict_already_recorded' : null);
  return reason ? { reason } : { head };
}

const CANNOT = /^(?:\[[\w-]+\] )?CANNOT-REVIEW:/im;

/** What the evidence says about the current attempt: { due, startedAt } where due is null while it is on time. */
export function attemptState({ reviewer, runs, comments, attempt, nowMs, unavailable }) {
  const limits = REVIEWERS[lower(reviewer.name)] ?? DEFAULT_LIMITS;
  const mine = runs.filter((r) => r?.agentId === reviewer.id && time(r.startedAt ?? r.createdAt) >= attempt.since);
  const live = mine.some((r) => !ENDED.has(r.status));
  const starts = mine.map((r) => time(r.startedAt)).filter(Number.isFinite);
  if (limits.polls) for (const c of comments) {
    if (!c?.deletedAt && c?.authorAgentId === reviewer.id && time(c.createdAt) >= attempt.since) starts.push(time(c.createdAt));
  }
  // A continued job is several runs; the time limit covers all of them.
  const startedAt = starts.length ? Math.min(...starts) : null;
  // The reviewer said it cannot open or judge the change: no point waiting for the time limit.
  if (comments.some((c) => !c?.deletedAt && c?.authorAgentId === reviewer.id && time(c.createdAt) >= attempt.since && CANNOT.test(c.body ?? ''))) {
    return { startedAt, due: 'cannot_review' };
  }
  if (unavailable && !live) return { startedAt, due: 'reviewer_unavailable' };
  if (startedAt === null) return { startedAt, due: nowMs - attempt.at >= limits.start * MIN ? 'not_started' : null };
  if (nowMs - startedAt >= limits.finish * MIN) return { startedAt, due: 'out_of_time' };
  if (mine.length && !live) {
    const ended = Math.max(...mine.map((r) => time(r.finishedAt ?? r.completedAt ?? r.endedAt ?? r.updatedAt)));
    if (nowMs - ended >= ENDED_GRACE_MS) return { startedAt, due: 'ended_without_verdict' };
  }
  return { startedAt, due: null };
}

/** First suitable reviewer: allowed for this job, able to run, not the author or the last reviewer; idle ones first. */
export function chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId = null }) {
  const kv = labelsOf(issue);
  const hour = new Date(nowMs + 8 * 60 * MIN).getUTCHours();
  const usable = Object.entries(REVIEWERS).filter(([name, r]) => {
    const agent = agentsByName.get(name);
    return agent && agent.id !== notId && name !== lower(kv.author) && !UNUSABLE.has(lower(agent.status)) && !outOfUsage(agent) &&
      (!r.needs || lower(kv[r.needs[0]]) === r.needs[1]) && (!r.hoursAwst || (hour >= r.hoursAwst[0] && hour < r.hoursAwst[1]));
  }).map(([name]) => agentsByName.get(name));
  return usable.find((a) => !liveRuns.get(a.id)) ?? usable.find((a) => liveRuns.get(a.id) < 2) ?? null;
}

export async function runReviewHandoverPass({ report, issues, call, readLeases, dryRun, writerKey, estopFile, nowMs, state,
  agentsById, companyRuns, outOfUsage = () => false, newEscalations = [], options = {}, atomicReviewWrite }) {
  const mode = reviewHandoverMode(options);
  if (mode === 'off') return;
  const out = report.reviewHandover = { mode, onTime: [], assigned: [], moved: [], verdicts: [], stuck: [], held: [], notEnrolled: [], failures: [] };
  // Without the agent list or the run feed, silence cannot be told apart from an outage: change nothing.
  if (!agentsById.size || !Array.isArray(companyRuns)) { out.failures.push({ reason: 'agent_or_run_feed_unavailable' }); return; }
  const write = mode === 'on' && !dryRun;
  if (write && !writerKey) { out.failures.push({ reason: 'writer credential required' }); return; }

  const agentsByName = new Map([...agentsById.values()].map((a) => [lower(a.name), a]));
  const liveRuns = new Map();
  for (const r of companyRuns) if (r?.agentId && !ENDED.has(r.status)) liveRuns.set(r.agentId, (liveRuns.get(r.agentId) ?? 0) + 1);
  const attempts = dryRun ? { ...(state.reviewHandover ?? {}) } : (state.reviewHandover ??= {});
  const open = issues.filter((i) => OPEN.has(i.status));
  for (const id of Object.keys(attempts)) if (!open.some((i) => i.id === id)) delete attempts[id];
  out.notEnrolled = open.filter((i) => !usesReviewHandover(i) && (lower(labelsOf(i).kind) === 'review' || /\breview\b/i.test(i.title ?? '')))
    .map((i) => i.identifier ?? i.id);

  let moves = 0;
  // An ordinary PATCH cannot bind a prior read to the write. Never downgrade to call().
  // The server must check ownership, head, policy, holds, comments, leases and target
  // availability/capacity in the same transaction that accepts the operation.
  const send = async (expected, method, route, body) => {
    if (readEstop(estopFile).active) throw new Error('estop_active');
    if (typeof atomicReviewWrite !== 'function') throw new Error('atomic_review_write_unavailable');
    const res = await atomicReviewWrite({ expected, method, route, body });
    if (!(res?.statusCode >= 200 && res.statusCode < 300)) throw new Error(`HTTP ${res?.statusCode ?? 'none'}`);
    return res;
  };
  const read = async (route, key) => {
    const res = await call('GET', route);
    const json = res?.statusCode === 200 ? res.json : null;
    if (key === 'issue') { const v = json?.issue ?? json; if (!v?.id) throw new Error('issue_unavailable'); return v; }
    const list = Array.isArray(json) ? json : json?.[key];
    if (!Array.isArray(list) || json.hasMore || json.nextCursor) throw new Error(`${key}_unavailable`);
    return list;
  };

  /** Stop every live run of a job and prove nothing still holds it. Returns why not, or null. */
  const clear = async (issue, route) => {
    const live = (await read(`${route}/runs`, 'runs')).filter((r) => !ENDED.has(r.status));
    if (live.some((r) => typeof runId(r) !== 'string')) return 'run_id_missing';
    for (const r of live) await send(issue, 'POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`);
    if (live.length && (await read(`${route}/runs`, 'runs')).some((r) => !ENDED.has(r.status))) return 'old_run_not_ended';
    return leaseHold(issue);
  };
  const leaseHold = async (issue) => {
    const leases = await readLeases();
    if (!leases) return 'lease_state_unavailable';
    return leases.some((l) => l.issueId === issue.id) ? 'old_worker_still_attached' : null;
  };
  const locked = (i) => Boolean(i.checkoutRunId || i.executionRunId || i.executionLockedAt);
  const nameOf = (agentId) => agentsById.get(agentId)?.name ?? 'the earlier reviewer';
  /** A replaced reviewer's late approval counts for nothing, but a fault it found in this same commit still does. */
  const earlierFault = (issue, comments, head, since) => {
    const reviewerId = labelsOf(issue).earlier_reviewer;
    const found = reviewerId ? findVerdict(comments, { reviewerId, head, since }) : null;
    return found?.verdict === 'changes' ? { ...found, by: nameOf(reviewerId) } : null;
  };
  /** Write the verdict on the task and close it. Returns why not, or null. */
  const record = async ({ issue, route, head, verdict, by }) => {
    const enforceOwnerHold = !allowAgentTaskOps(options);
    // Clinical, private, and waiting-on-Josh marks (ownerMarks) are ALWAYS held for Josh even when allowAgentTaskOps is on.
    if (ownerMarks(issue).length > 0 || (enforceOwnerHold && ownerClosesOnly(issue))) return 'josh_or_clinical';
    if (write) {
      const fresh = await read(route, 'issue');
      if (fresh.projectId && !fresh.project?.name) return 'project_unavailable';
      if (ownerMarks(fresh).length > 0 || (enforceOwnerHold && ownerClosesOnly(fresh))) return 'josh_or_clinical';
      if (!sameJob(issue, fresh)) return 'changed';
      if (locked(fresh)) return 'still_locked';
      const lease = await leaseHold(fresh);
      if (lease) return lease;
      if ((await read(`${route}/runs`, 'runs')).some(r => !ENDED.has(r.status))) return 'verdict_given_run_finishing';
      if (verdict.verdict === 'approve') {
        const latest = await read(`${route}/comments`, 'comments');
        const current = findVerdict(latest, { reviewerId: fresh.assigneeAgentId, head });
        if (!current?.commentId || current.commentId !== verdict.commentId || current.verdict !== 'approve' ||
            earlierFault(fresh, latest, head, 0)) return 'verdict_changed';
      }
      if (enforceOwnerHold && takenFromOwner(fresh, await read(`${route}/activity`, 'activity'))) return 'josh_or_clinical';
      await send(fresh, 'PATCH', route, { status: 'done', kvLabels: { ...labelsOf(fresh), verdict: verdict.verdict, verdict_head: head },
        comment: `Review verdict recorded: ${verdict.verdict} for ${head}, by ${by} (comment ${verdict.commentId}).\n` +
          `[PROOF] command=review-handover-verdict-check verified_at=${new Date(nowMs).toISOString()}` });
    }
    out.verdicts.push({ id: issue.identifier ?? issue.id, verdict: verdict.verdict, by });
    return null;
  };
  /** Give a job that nobody holds to `next`, after checking again that nothing of it is still running. */
  const assign = async ({ issue, route, head, next, entry, due }) => {
    const id = issue.identifier ?? issue.id;
    if (!sameJob(issue, await read(route, 'issue'))) return 'changed';
    const blocked = await clear(issue, route);
    if (blocked) return blocked;
    const since = entry.from ?? entry.at;
    const fault = earlierFault(issue, await read(`${route}/comments`, 'comments'), head, lower(labelsOf(issue).verdict_head) === head ? since : 0);
    if (fault) return record({ issue, route, head, verdict: fault, by: fault.by });
    const fresh = await read(route, 'issue');
    if (!sameJob(issue, fresh)) return 'changed';
    if (locked(fresh)) return 'still_locked';
    const earlier = labelsOf(fresh).earlier_reviewer;
    const labels = { ...labelsOf(fresh) };
    for (const key of ['for', 'reviewer']) if (labels[key]) labels[key] = lower(next.name);
    if (UNUSABLE.has(lower(next.status)) || outOfUsage(next) || liveRuns.get(next.id) >= 2) return 'no_reviewer_available';
    await send(fresh, 'PATCH', route, { assigneeAgentId: next.id, assigneeUserId: null, status: 'todo', kvLabels: labels,
      ...(earlier && { comment: `Review moved from ${nameOf(earlier)} to ${next.name} (${due}; only move allowed). The earlier run was stopped ` +
        `and an approval from ${nameOf(earlier)} no longer counts. Review ${head} from the start.` }) });
    attempts[issue.id] = { agentId: next.id, head, at: nowMs, since: nowMs, from: since };
    const assigned = await read(route, 'issue');
    if (assigned.assigneeAgentId !== next.id) throw new Error('move_unconfirmed');
    if (earlier) out.moved.push({ id, from: nameOf(earlier), to: next.name, due });
    else out.assigned.push({ id, to: next.name });
    liveRuns.set(next.id, (liveRuns.get(next.id) ?? 0) + 1);
    if (recoveryPending(assigned)) return 'recovery_pending';
    // Last look: a run of anyone else on this job is stopped at once.
    for (const r of await read(`${route}/runs`, 'runs')) {
      if (!ENDED.has(r.status) && r.agentId !== next.id) await send(assigned, 'POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`);
    }
    return null;
  };

  for (const issue of open.filter(usesReviewHandover).slice(0, MAX_JOBS_PER_SWEEP)) {
    const id = issue.identifier ?? issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const hold = (reason) => out.held.push({ id, reason });
    try {
      const kv = labelsOf(issue);
      const problem = enrolmentProblem(issue, agentsByName);
      if (problem) { hold(problem); continue; }
      const head = lower(kv.head);
      const limit = moveLimit(issue);

      if (!issue.assigneeAgentId) {
        if (lower(kv.handover) !== 'auto') { hold('stuck'); continue; }
        if (limit) { hold(limit); continue; }
        // Either a new job, or one taken off its reviewer on an earlier sweep and not yet handed on.
        let entry = attempts[issue.id];
        if (!entry || entry.agentId !== null || entry.head !== head) entry = attempts[issue.id] = { agentId: null, head, at: nowMs };
        if (write && nowMs - entry.at >= 60 * MIN && !entry.reported) {
          entry.reported = true;
          newEscalations.push({ identifier: id, title: 'Review has no reviewer', reason: 'unassigned for an hour', firstAt: nowMs });
        }
        // A fault already found settles the job, whether or not anyone is free to take it.
        if (kv.earlier_reviewer) {
          const fault = earlierFault(issue, await read(`${route}/comments`, 'comments'), head, lower(kv.verdict_head) === head ? entry.from ?? entry.at : 0);
          if (fault) {
            const reason = await record({ issue, route, head, verdict: fault, by: fault.by });
            if (reason) hold(reason);
            continue;
          }
        }
        const next = chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId: kv.earlier_reviewer ?? null });
        if (!next) { hold('no_reviewer_available'); continue; }
        if (moves >= MAX_MOVES_PER_SWEEP) { hold('sweep_limit'); continue; }
        moves += 1;
        if (!write) {
          out.assigned.push({ id, to: next.name });
          liveRuns.set(next.id, (liveRuns.get(next.id) ?? 0) + 1);
          continue;
        }
        const reason = await assign({ issue, route, head, next, entry, due: entry.due ?? 'resumed' });
        if (reason) hold(reason);
        continue;
      }

      const reviewer = agentsById.get(issue.assigneeAgentId);
      if (!reviewer) { hold('reviewer_unknown'); continue; }
      if (lower(reviewer.name) === lower(kv.author)) { hold('reviewer_is_author'); continue; }
      let attempt = attempts[issue.id];
      if (attempt?.agentId !== reviewer.id || attempt.head !== head) {
        // First sight of a job counts runs that began before this sweep; a new commit or reviewer starts afresh.
        attempt = attempts[issue.id] = { agentId: reviewer.id, head, at: nowMs, since: attempt ? nowMs - 5 * MIN : 0 };
      }
      const [comments, runs] = [await read(`${route}/comments`, 'comments'), await read(`${route}/runs`, 'runs')];
      // A run of the replaced reviewer that could not be stopped before is tried again on every sweep.
      if (write && kv.earlier_reviewer && kv.earlier_reviewer !== reviewer.id) {
        if (runs.some((r) => r.agentId === kv.earlier_reviewer && !ENDED.has(r.status)) &&
            !sameJob(issue, await read(route, 'issue'))) { hold('changed'); continue; }
        for (const r of runs.filter((x) => x.agentId === kv.earlier_reviewer && !ENDED.has(x.status))) {
          try { await send(issue, 'POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`); } catch (error) {
            if (error.message === 'estop_active') throw error;
            out.failures.push({ id, reason: 'earlier_run_not_stopped' });
          }
        }
      }
      // The agent and commit identify a verdict. A job reopened on a commit already judged needs a newer one.
      const mine = { reviewerId: reviewer.id, head, since: lower(kv.verdict_head) === head ? attempt.at : 0 };
      const verdict = findVerdict(comments, mine);
      const fault = earlierFault(issue, comments, head, lower(kv.verdict_head) === head ? attempt.from ?? attempt.at : 0);
      const live = runs.some((r) => !ENDED.has(r.status));
      const unavailable = UNUSABLE.has(lower(reviewer.status)) || outOfUsage(reviewer);
      const { due } = attemptState({ reviewer, runs, comments, attempt, nowMs, unavailable });
      if (verdict) {
        // Let the reviewer finish its own run; closing now would cancel it.
        if (live) { hold('verdict_given_run_finishing'); continue; }
        const reason = await record({ issue, route, head, by: fault?.by ?? reviewer.name, verdict: fault ?? verdict });
        if (reason) hold(reason);
        continue;
      }
      // The commit already has a fault against it. Let a working replacement finish, but never lose the fault waiting for one.
      if (fault) {
        if (live) { hold('verdict_given_run_finishing'); continue; }
        const reason = await record({ issue, route, head, verdict: fault, by: fault.by });
        if (reason) hold(reason);
        continue;
      }
      if (lower(kv.handover) === 'stuck') { hold('stuck'); continue; }

      if (!due) { out.onTime.push(id); continue; }

      const used = Number(kv.handovers || 0);
      const next = limit || used >= MAX_HANDOVERS ? null
        : chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId: reviewer.id });
      if (!next) {
        const reason = limit ?? (used >= MAX_HANDOVERS ? 'already_moved_once' : 'no_reviewer_available');
        if (reason === 'no_reviewer_available') {
          if (write && !attempt.waitingReported) {
            attempt.waitingReported = true;
            newEscalations.push({ identifier: id, title: 'Review waiting for capacity', reason, firstAt: nowMs });
          }
          hold(reason);
          continue;
        }
        if (write) {
          const fresh = await read(route, 'issue');
          if (!sameJob(issue, fresh)) { hold('changed'); continue; }
          // The current reviewer keeps the job, and a late verdict from it is still recorded.
          await send(fresh, 'PATCH', route, { kvLabels: { ...labelsOf(fresh), handover: 'stuck', handover_reason: `${due}:${reason}` } });
          newEscalations.push({ identifier: id, title: 'Review stalled', reason: `${due}, ${reason}`, firstAt: nowMs });
        }
        out.stuck.push({ id, with: reviewer.name, due, reason });
        continue;
      }
      if (moves >= MAX_MOVES_PER_SWEEP) { hold('sweep_limit'); continue; }
      moves += 1;
      if (!write) {
        out.moved.push({ id, from: reviewer.name, to: next.name, due });
        liveRuns.set(next.id, (liveRuns.get(next.id) ?? 0) + 1);
        continue;
      }
      // A move that keeps failing for an hour is reported once; the job stays where it is meanwhile.
      attempt.movingSince ??= nowMs;
      if (nowMs - attempt.movingSince >= 60 * MIN && !attempt.reported) {
        attempt.reported = true;
        newEscalations.push({ identifier: id, title: 'Review could not be moved', reason: due, firstAt: nowMs });
      }

      // 1. End the old run and prove it. 2. Look once more for a verdict. 3. Take the job off the old reviewer.
      // 4. With nobody assigned, check it all again, then assign. If step 4 can't finish, the next sweep carries on from there.
      if (!sameJob(issue, await read(route, 'issue'))) { hold('changed'); continue; }
      const blocked = await clear(issue, route);
      if (blocked) { hold(blocked); continue; }
      if (findVerdict(await read(`${route}/comments`, 'comments'), mine)) { hold('verdict_arrived'); continue; } // recorded on the next sweep
      const fresh = await read(route, 'issue');
      if (!sameJob(issue, fresh)) { hold('changed'); continue; }
      if (locked(fresh)) { hold('still_locked'); continue; }
      const labels = { ...labelsOf(fresh), handovers: String(used + 1), earlier_reviewer: reviewer.id };
      for (const key of ['for', 'reviewer']) if (labels[key]) labels[key] = lower(next.name);
      const parked = { assigneeAgentId: null, assigneeUserId: null, status: 'blocked', kvLabels: labels,
        unblockDescriptor: { owner: 'board', action: `Assign the next reviewer (${lower(next.name)}).` } };
      await send(fresh, 'PATCH', route, parked);
      const entry = attempts[issue.id] = { agentId: null, head, at: nowMs, from: attempt.at, due };
      const reason = await assign({ issue: { ...fresh, ...parked }, route, head, next, entry, due });
      if (reason) hold(reason);
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) return;
    }
  }

  // Review tasks without the labels: close on a verdict, nothing else. Newest activity first, so a new verdict is seen soon.
  const plainReviews = open.map((issue) => ({ issue, found: unlabelledReview(issue, agentsById.get(issue.assigneeAgentId), nowMs) }))
    .filter(({ found }) => found).sort((a, b) => (time(b.issue.updatedAt) || 0) - (time(a.issue.updatedAt) || 0)).slice(0, MAX_JOBS_PER_SWEEP);
  for (const { issue, found: { head, reason: why } } of plainReviews) {
    const id = issue.identifier ?? issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    if (why) { out.held.push({ id, reason: why }); continue; }
    try {
      const verdict = findVerdict(await read(`${route}/comments`, 'comments'), { reviewerId: issue.assigneeAgentId, head });
      if (!verdict) continue;
      const live = (await read(`${route}/runs`, 'runs')).some((r) => !ENDED.has(r.status));
      const fresh = await read(route, 'issue');
      const now = unlabelledReview(fresh, agentsById.get(fresh.assigneeAgentId), nowMs);
      const reason = live ? 'verdict_given_run_finishing' : locked(fresh) ? 'still_locked' : now?.reason ?? (now?.head !== head ? 'changed' : null) ??
        await record({ issue, route, head, verdict, by: agentsById.get(issue.assigneeAgentId).name });
      if (reason) out.held.push({ id, reason });
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) return;
    }
  }
}

/** The task still asks for the same review of the same commit by the same agent. */
function sameJob(before, now) {
  if (recoveryPending(now) || before.title !== now.title || now.executionPolicy?.stages?.some(st => st?.type === 'review')) return false;
  const a = labelsOf(before);
  const b = labelsOf(now);
  return before.id === now.id && OPEN.has(now.status) && now.visibility !== 'private' && lower(b.needs) !== 'josh' && !now.assigneeUserId && !humanReviewOnly(now) &&
    (before.assigneeAgentId ?? null) === (now.assigneeAgentId ?? null) && (before.description ?? '') === (now.description ?? '') &&
    ['head', 'author', 'handover', 'handovers', 'round', 'only', 'private', 'owner_only', 'size', 'pc'].every((k) => (a[k] ?? null) === (b[k] ?? null));
}

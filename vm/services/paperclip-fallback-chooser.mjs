// Which agent may take over a stuck task, and whether it may move at all. Used by the sweeper's stuck-task step.
//
// PAPERCLIP_STUCK_REASSIGN_APPLY stays off by default, so this only lists what would happen until it is switched on.
// A task moves at most once, whoever moves it: the count is kept in the task's own `handovers` label, which the review
// handover also uses, and the freshness pass's `handoff_reassigned` label is read and set too.
// Only jobs marked read-only move (label `read-only`, or read_only=true): a run that went quiet may still have done
// something, and repeating a read is harmless where repeating a write is not.
// PAPERCLIP_WORKING_AGENTS=on (off by default) adds one more: a job that never started, whose agent is not working.
import { readEstop, takenFromOwner } from './paperclip-ops-common.mjs';
import { isNightTask } from './paperclip-discipline.mjs';
import { agentRunnable } from './paperclip-freshness.mjs';
import { provedNeverStarted, refusalComment, usageParked } from './paperclip-availability.mjs';
import { moveLimit, usesReviewHandover } from './paperclip-review-handover.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, labelNames, lower, runIdOf } from './paperclip-recovery-guards.mjs';
import { CLOUD_SEATS, PC_SEATS, pcOnlyJob, workingAgents, workingAgentsMode } from './paperclip-working-agents.mjs';

export { CLOUD_SEATS, PC_SEATS, pcOnlyJob };

export const MAX_MOVES = 1;
const PC_DOWN_AFTER_MS = 2 * 3600_000;
// Polls on its own timetable, so an old heartbeat says nothing about it.
const SELF_POLLING = new Set(['claude-duet']);

export const readOnlyJob = (issue) => lower(kvOf(issue).read_only) === 'true' || labelNames(issue).includes('read-only');

/** Moves this task has had from any mover. A count that cannot be read counts as used up. */
export function movesSoFar(issue, state = {}) {
  const kv = kvOf(issue);
  const labelled = String(kv.handovers ?? '').trim() === '' ? 0 : Number(kv.handovers);
  const own = Math.max(Number(state.reassignments?.[issue.id]?.count) || 0, Number.isInteger(labelled) && labelled >= 0 ? labelled : MAX_MOVES);
  return own + (lower(kv.handoff_reassigned) === 'true' || state.freshness?.[issue.id]?.handoff_reassign ? 1 : 0);
}

/** The labels to save with a move, so that every other mover sees it. */
export function movedLabels(issue, state) {
  const kv = kvOf(issue);
  return { ...kv, handovers: String(movesSoFar(issue, state) + 1), ...(kv.handoff_from && { handoff_reassigned: 'true' }) };
}

/** Why this task must stay where it is, or null. */
export function stayPut(issue, nowMs) {
  return handsOff(issue, nowMs) ?? (usesReviewHandover(issue) ? 'review_handover' : null) ?? moveLimit(issue) ??
    (/\[[a-z-]+-only\]/i.test(`${issue.title ?? ''} ${issue.description ?? ''}`) ? 'limited_to_one_agent' : null);
}

/** True when the task's agent is known and cannot work: paused, in error, silent for hours, or on a PC that is down. */
export function ownerNotWorking(owner, { nowMs, pcState }) {
  if (!owner || SELF_POLLING.has(lower(owner.name))) return false;
  return !agentRunnable(owner, nowMs) || (pcState === 'down' && PC_SEATS.has(lower(owner.name)));
}

const pinned = (issue) => labelNames(issue).some((l) => /(^|[^a-z])pin(ned)?([^a-z]|$)/.test(l)) ||
  Object.entries(kvOf(issue)).some(([key, value]) => /(^|[^a-z])pin(ned)?([^a-z]|$)/i.test(key) && !/^(|false|no|0)$/i.test(String(value ?? '').trim()));

/**
 * Why a task may not be handed over as it stands, or null. A read-only job may always go. Any other job may go only with
 * the switch on, while it looks never started and its agent is not working; cancelOldClaim({ neverStarted: true }) then
 * proves that before the move. Pass the task without its queued claim (withoutLock), or the claim counts as a lock.
 */
export function moveHold(issue, { owner, nowMs, pcState, mode = workingAgentsMode() } = {}) {
  if (owner?.availability?.blocked && pinned(issue)) return 'pinned';
  if (readOnlyJob(issue)) return null;
  if (mode === 'off' || issue.status !== 'todo' || issue.startedAt || isLocked(issue) || pinned(issue) || stayPut(issue, nowMs) ||
      !ownerNotWorking(owner, { nowMs, pcState })) return 'not_marked_read_only';
  return mode === 'on' ? null : 'never_started_report_only';
}

/** Turns "nobody on the PC took it" into a move, and a move that has already been used into an alert. */
export function recoverDecision(decision, { issue, owner, lastRun, pcState, state, nowMs, enabled = true, workingMode = workingAgentsMode() }) {
  const unclaimed = decision.action === 'escalate' && decision.reason === 'queue_unclaimed';
  // The unclaimed run belonged to the previous owner: it says nothing about the new one.
  if (unclaimed && state.reassignments?.[issue.id] && lastRun?.agentId && lastRun.agentId !== issue.assigneeAgentId) return { action: null };
  if (!enabled) return decision;
  const used = movesSoFar(issue, state) >= MAX_MOVES;
  if (used && usageParked(issue) && decision.action === 'reassign') return { action: null }; // waits for its agent's usage
  if (decision.action === 'reassign') return used ? { action: 'escalate', reason: 'already_moved_once' } : decision;
  if (workingMode === 'on' && !used && decision.action === 'rewake' && issue.status === 'todo' && issue.visibility !== 'private' &&
      !isNightTask(issue) && ownerNotWorking(owner, { nowMs })) return { action: 'reassign', reason: 'owner_not_working' };
  if (used || !['todo', 'in_progress'].includes(issue.status) || issue.visibility === 'private' || !PC_SEATS.has(lower(owner?.name))) return decision;
  if (unclaimed) return { action: 'reassign', reason: 'queue_unclaimed' };
  const waiting = decision.action === 'rewake' || decision.reason === 'no_progress_after_3_rewakes';
  if (waiting && pcState === 'down' && nowMs - Date.parse(issue.updatedAt || issue.createdAt) >= PC_DOWN_AFTER_MS) {
    return { action: 'reassign', reason: 'pc_route_down' };
  }
  return decision;
}

/**
 * The agent to take over, or null. `select(agentsById)` is the sweeper's own choice by skill and role.
 * Cloud first when the PC is down or left the job unclaimed; PC-only work never goes to a cloud agent.
 */
export function chooseFallback({ issue, agentsById, pcState, seatUnclaimed = false, outOfUsage = () => false, nowMs, select, workingMode = workingAgentsMode() }) {
  const strict = workingMode === 'on'; // cloud always first, and PC seats only while the PC is known to be up
  const all = [...agentsById.values()];
  const usable = (strict ? workingAgents(all, { nowMs, pcState }) : all.filter((a) => agentRunnable(a, nowMs)))
    .filter((a) => a.id !== issue.assigneeAgentId && !outOfUsage(a));
  const cloud = pcOnlyJob(issue) ? [] : usable.filter((a) => CLOUD_SEATS.has(lower(a.name)));
  const pc = pcState === 'down' ? [] : usable.filter((a) => PC_SEATS.has(lower(a.name)));
  const owner = agentsById.get(issue.assigneeAgentId);
  for (const group of strict || pcState === 'down' || seatUnclaimed ? [cloud, pc] : [[...cloud, ...pc]]) {
    const pick = select(new Map([...(owner ? [owner] : []), ...group].map((a) => [a.id, a])));
    // OpenClaw Cloud suits short jobs only: its long answers can be lost.
    const claw = lower(kvOf(issue).size) === 'small' ? group.find((a) => lower(a.name) === 'openclaw-cloud' && a.status === 'idle') : null;
    if (!owner?.availability?.blocked && claw && pick?.agent?.status !== 'idle') return { agent: claw };
    if (pick?.agent) return pick;
  }
  // Better than leaving a short job with an agent that is out of usage.
  const spare = owner?.availability?.blocked && lower(kvOf(issue).size) === 'small' ? cloud.find((a) => lower(a.name) === 'openclaw-cloud') : null;
  return spare ? { agent: spare } : null;
}

const neverStarted = (run) => run?.status === 'queued' && run.startedAt === null;
const lockIds = (issue) => [issue.checkoutRunId, issue.executionRunId].filter(Boolean);

/** True when the only claim on the task is its owner's queued run that never started. */
export function onlyQueuedClaim(issue, runs) {
  const live = runs.filter(isLive);
  return live.length > 0 && live.every((r) => neverStarted(r) && r.agentId === issue.assigneeAgentId && runIdOf(r)) &&
    lockIds(issue).every((id) => live.some((r) => runIdOf(r) === id));
}
export const withoutLock = (issue) => ({ ...issue, checkoutRunId: null, executionRunId: null, executionLockedAt: null, executionAgentId: null, checkedOutBy: null });

/** The task says that nobody but this agent may do it. */
export function onlyThisAgent(issue, owner) {
  const name = lower(owner?.name).replace(/[^a-z0-9-]/g, '');
  if (!name) return true;
  const names = [name, name.replace(/bot$/, ''), name.replace(/-(?:cli|local|cloud)$/, '')].join('|');
  return new RegExp(`\\b(?:only (?:for )?(?:${names})|(?:${names})(?: bot)? only)\\b`, 'i').test(`${issue.title ?? ''}\n${issue.description ?? ''}`);
}

const QUICK_MS = 10 * 60_000; // includes the wait for a free PC slot
/** Why a task parked for lack of usage may already have been worked on, or null when every attempt was simply refused. */
export function workedBeforeRefusal(issue, runs, comments) {
  if (!comments) return 'comments_unavailable';
  // Work was done, or may have been: a run that wasn't simply refused. A read-only job is safe to repeat, so a run that
  // only timed out waiting for its agent does not count against it (JOSA-2501).
  const refused = (r) => ['failed', 'cancelled'].includes(r.status) &&
    (r.startedAt === null || Date.parse(r.finishedAt) - Date.parse(r.startedAt) <= QUICK_MS);
  if (runs.some((r) => r.agentId !== issue.assigneeAgentId || !(refused(r) || (r.status === 'timed_out' && readOnlyJob(issue))))) return 'has_started_before';
  return comments.some((c) => !c.deletedAt && (c.authorAgentId || c.derivedAuthorAgentId) && !refusalComment(c.body)) ? 'has_started_before' : null;
}

/** Why this task may have been started, or was given to its agent by a person; null when neither. */
function startedOrChosen(issue, runs, activity, personOk) {
  if (issue.startedAt || runs.some((r) => r.startedAt !== null)) return 'has_started_before';
  if (!activity) return 'activity_unavailable';
  if (activity.some((e) => e.action === 'issue.checked_out')) return 'has_started_before';
  const given = activity.filter((e) => e.action === 'issue.updated' && e.details?.changes?.assigneeAgentId?.to === issue.assigneeAgentId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const byPerson = given ? ['user', 'board'].includes(lower(given.actorType)) : Boolean(issue.createdByUserId && !issue.createdByAgentId);
  return byPerson && !personOk ? 'assigned_by_person' : takenFromOwner(issue, activity) ? 'josh_or_clinical' : null;
}

/**
 * End the old owner's never-started run and prove nothing holds the task. Returns why it may not move, or null.
 * neverStarted: also refuse a task that any run or checkout ever began, or that a person gave to its agent.
 * personOk: a person's choice of agent doesn't hold the task, because that agent is out of usage (josh, 31 Dec 2026).
 * refusedOnly: every attempt so far was refused for lack of usage, so nothing was done.
 */
export async function cancelOldClaim({ issue, call, readLeases, estopFile, neverStarted: mustBeUnstarted = false, personOk = false, refusedOnly = false }) {
  const route = `/api/issues/${encodeURIComponent(issue.id)}`;
  const get = (path) => call('GET', path).catch(() => null);
  const leased = async () => {
    const leases = await readLeases();
    return !leases ? 'lease_state_unavailable' : leases.some((l) => l.issueId === issue.id) ? 'lease_present' : null;
  };
  const runs = fullList(await get(`${route}/runs`), 'runs');
  if (!runs) return 'run_history_unavailable';
  if (refusedOnly) {
    // A job that the launcher held ends cleanly. Its full record proves that its agent never started.
    const attempts = [];
    for (const run of runs) {
      const detail = run.status === 'succeeded' && run.agentId === issue.assigneeAgentId
        ? await get(`/api/heartbeat-runs/${encodeURIComponent(runIdOf(run))}`) : null;
      if (!(detail?.statusCode === 200 && provedNeverStarted(run, detail.json))) attempts.push(run);
    }
    const why = workedBeforeRefusal(issue, attempts, fullList(await get(`${route}/comments`), 'comments')) ??
      (takenFromOwner(issue, fullList(await get(`${route}/activity`), 'activity')) ? 'josh_or_clinical' : null);
    if (why) return why;
  } else if (mustBeUnstarted) {
    const why = startedOrChosen(issue, runs, fullList(await get(`${route}/activity`), 'activity'), personOk);
    if (why) return why;
  }
  const live = runs.filter(isLive);
  if (!live.length) return isLocked(issue) ? 'execution_locked' : leased();
  if (!onlyQueuedClaim(issue, runs)) return 'run_active_or_unknown';
  const attached = await leased();
  if (attached) return attached;
  for (const run of live) {
    if (readEstop(estopFile).active) return 'estop_active';
    const res = await call('POST', `/api/heartbeat-runs/${encodeURIComponent(runIdOf(run))}/cancel`).catch(() => null);
    if (!(res?.statusCode >= 200 && res.statusCode < 300)) return 'old_run_not_cancelled';
  }
  const after = fullList(await get(`${route}/runs`), 'runs');
  if (!after || after.some(isLive)) return 'old_run_not_ended';
  // A run that did start before the cancel reached it may have done something: leave the task for a person or a later sweep.
  if (live.some((r) => after.find((x) => runIdOf(x) === runIdOf(r))?.startedAt)) return 'old_run_had_started';
  const read = await get(route);
  const fresh = read?.json?.issue ?? read?.json;
  if (read?.statusCode !== 200 || fresh?.id !== issue.id) return 'issue_state_unavailable';
  if (isLocked(fresh)) return 'execution_locked';
  if (['status', 'assigneeAgentId', 'assigneeUserId', 'title', 'description'].some((f) => (fresh[f] ?? null) !== (issue[f] ?? null))) return 'issue_changed';
  return leased();
}

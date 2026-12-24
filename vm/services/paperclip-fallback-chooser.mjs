// Which agent may take over a stuck task, and whether it may move at all. Used by the sweeper's stuck-task step.
//
// PAPERCLIP_STUCK_REASSIGN_APPLY stays off by default, so this only lists what would happen until it is switched on.
// A task moves at most once, whoever moves it: the count is kept in the task's own `handovers` label, which the review
// handover also uses, and the freshness pass's `handoff_reassigned` label is read and set too.
// Only jobs marked read-only move (label `read-only`, or read_only=true): a run that went quiet may still have done
// something, and repeating a read is harmless where repeating a write is not.
import { readEstop } from './paperclip-ops-common.mjs';
import { agentRunnable } from './paperclip-freshness.mjs';
import { moveLimit, usesReviewHandover } from './paperclip-review-handover.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, labelNames, lower, runIdOf } from './paperclip-recovery-guards.mjs';

export const MAX_MOVES = 1;
const PC_DOWN_AFTER_MS = 2 * 3600_000;
// Same lists as the lease service (a test compares them); claude-desktop also lives on the PC.
export const PC_SEATS = new Set(['codex', 'claude-cli', 'antigravity', 'grokbot', 'hermes-local', 'openclaw-local', 'claude-desktop']);
export const CLOUD_SEATS = new Set(['hermes-cloud', 'openclaw-cloud']);
const PC_WORK = /\brequires=pc\b|\bPC[- ]only\b|\bJosh['’]?s PC\b|\bon (?:the|his) PC\b|\bPC worker\b|\b[A-Z]:[\\/]|\bpowershell\b|\.ps1\b|\bWindows\b/i;

export const readOnlyJob = (issue) => lower(kvOf(issue).read_only) === 'true' || labelNames(issue).includes('read-only');
export const pcOnlyJob = (issue) => lower(kvOf(issue).requires) === 'pc' || lower(kvOf(issue).pc) === 'only' ||
  PC_WORK.test(`${issue?.title ?? ''}\n${issue?.description ?? ''}`);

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

/** Turns "nobody on the PC took it" into a move, and a move that has already been used into an alert. */
export function recoverDecision(decision, { issue, owner, lastRun, pcState, state, nowMs, enabled = true }) {
  const unclaimed = decision.action === 'escalate' && decision.reason === 'queue_unclaimed';
  // The unclaimed run belonged to the previous owner: it says nothing about the new one.
  if (unclaimed && state.reassignments?.[issue.id] && lastRun?.agentId && lastRun.agentId !== issue.assigneeAgentId) return { action: null };
  if (!enabled) return decision;
  const used = movesSoFar(issue, state) >= MAX_MOVES;
  if (decision.action === 'reassign') return used ? { action: 'escalate', reason: 'already_moved_once' } : decision;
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
export function chooseFallback({ issue, agentsById, pcState, seatUnclaimed = false, outOfUsage = () => false, nowMs, select }) {
  const usable = [...agentsById.values()].filter((a) => a.id !== issue.assigneeAgentId && agentRunnable(a, nowMs) && !outOfUsage(a));
  const cloud = pcOnlyJob(issue) ? [] : usable.filter((a) => CLOUD_SEATS.has(lower(a.name)));
  const pc = pcState === 'down' ? [] : usable.filter((a) => PC_SEATS.has(lower(a.name)));
  const owner = agentsById.get(issue.assigneeAgentId);
  for (const group of pcState === 'down' || seatUnclaimed ? [cloud, pc] : [[...cloud, ...pc]]) {
    const pick = select(new Map([...(owner ? [owner] : []), ...group].map((a) => [a.id, a])));
    // OpenClaw Cloud suits short jobs only: its long answers can be lost.
    const claw = lower(kvOf(issue).size) === 'small' ? group.find((a) => lower(a.name) === 'openclaw-cloud' && a.status === 'idle') : null;
    if (claw && pick?.agent?.status !== 'idle') return { agent: claw };
    if (pick?.agent) return pick;
  }
  return null;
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

/** End the old owner's never-started run and prove nothing holds the task. Returns why it may not move, or null. */
export async function cancelOldClaim({ issue, call, readLeases, estopFile }) {
  const route = `/api/issues/${encodeURIComponent(issue.id)}`;
  const get = (path) => call('GET', path).catch(() => null);
  const leased = async () => {
    const leases = await readLeases();
    return !leases ? 'lease_state_unavailable' : leases.some((l) => l.issueId === issue.id) ? 'lease_present' : null;
  };
  const runs = fullList(await get(`${route}/runs`), 'runs');
  if (!runs) return 'run_history_unavailable';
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

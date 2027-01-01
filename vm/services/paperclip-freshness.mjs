// Paperclip freshness pass (JOSA-871, josh 19 Dec 2026: "ensure paperclip is setup so it will never be
// stale ... and they all communicate with each other seamlessly via paperclip").
//
// Runs inside the sweeper after the stale-issue pass. It plans small board edits and applies them only
// after re-reading each issue and confirming that nothing it depends on has changed:
// 1. "Needs a reviewer" blocks older than 1 h, and in_review tasks with no review stage: the existing
//    executionPolicy is kept whole and one review stage with the routed reviewer is appended
//    (josa-board-rules rule 15). A blocked case moves straight to in_review, which wakes the reviewer.
// 2. PC-waiting blocks: resumed only when an independent PC health check (PAPERCLIP_PC_HEALTH_FILE,
//    written by the route checks of JOSA-872) is fresh and ok AND hermes-local is heartbeating; at most
//    3 per sweep. A task blocked again within 6 h of a resume is escalated, not resumed again.
//    With no health file the resume is report-only.
// 3. Dependency blocks: resumed only when every blocker reads back explicitly done or cancelled.
// 4. Silent blocks (no unblockDescriptor): given owner = assignee and a concrete action.
// 5. Board-owned blocks without needs=josh: labelled needs=josh so they reach the morning Needs-you list.
// 6. Handoffs (handoff_from=...): measured from the handoff's creation; nudged at 2 h, reassigned to the
//    fallback at 6 h if the receiver is not running, labelled needs=josh at 24 h; skipped once the
//    receiver has posted an ACK or moved the task on.
// Deferred tasks with a future revisit=YYYY-MM-DD, owner_only, tracking-only and kind=tracker are skipped.
// Off switch: PAPERCLIP_FRESHNESS=off (also restores the sweeper's original 48 h, one-time escalation).

import fs from 'node:fs';
import { closesWithoutReviewer } from './paperclip-friction-recover.mjs';

const HOUR_MS = 60 * 60 * 1000;

export const FRESHNESS_LIMITS = {
  pcHeartbeatFreshMs: 15 * 60 * 1000,
  pcHealthFreshMs: 15 * 60 * 1000,
  agentSilentMs: 6 * HOUR_MS,
  resumeEveryMs: 6 * HOUR_MS,
  maxPcResumesPerSweep: 3, // do not flood a PC that has just come back
  reviewCaseAfterMs: HOUR_MS,
  readOnlyProofWaitMs: 3 * HOUR_MS,
  silentBlockAfterMs: HOUR_MS,
  handoffRewakeMs: 2 * HOUR_MS,
  handoffReassignMs: 6 * HOUR_MS,
  handoffEscalateMs: 24 * HOUR_MS,
  maxWritesPerSweep: 25,
  uncertainHoldMs: HOUR_MS,
};

export const DEFAULT_PC_HEALTH_FILE = '/var/lib/paperclip-control/pc-health.json';

// josa-board-rules rule 15: author -> [reviewer, fallback]. Agent names in lower case.
export const REVIEW_ROUTES = {
  codex: ['claude-cli', 'hermes-cloud'],
  'claude-cli': ['codex'],
  antigravity: ['codex', 'claude-cli'],
  'hermes-local': ['codex', 'claude-cli'],
  'hermes-cloud': ['codex', 'claude-cli'],
  'claude-desktop': ['codex', 'claude-cli'],
  'openclaw-local': ['hermes-cloud', 'codex'],
  'openclaw-cloud': ['hermes-cloud', 'codex'],
  dot: ['hermes-cloud', 'codex'],
};

// Who takes over a handoff the receiver never picked up (receiver -> fallback).
export const HANDOFF_FALLBACK = {
  codex: 'claude-cli',
  'claude-cli': 'codex',
  antigravity: 'codex',
  'hermes-local': 'claude-cli',
  'hermes-cloud': 'codex',
  'openclaw-local': 'openclaw-cloud',
  'openclaw-cloud': 'openclaw-local',
  dot: 'hermes-cloud',
  'claude-desktop': 'codex',
};

const NEEDS_REVIEWER = /needs a reviewer|review path/i;
const PC_WAIT = /\bPC (?:is )?online\b|\bPC route\b|requires=pc|Josh's PC|PC worker/i;
// The whole block is "the PC is off" and nothing else. Any other wording may be held for another reason, so it is only reported.
const PC_WAS_OFF = new RegExp('^\\s*(?:' + [
  "(?:waiting|wait|blocked) (?:on|for|until) (?:josh's |the )?pc (?:to (?:be|come) |is )?(?:back )?online(?: for (?:hermes|codex|claude|openclaw|antigravity|grokbot|cursor)(?:[- ](?:local|cloud))? to (?:finish|continue|resume))?",
  'resume when the pc is (?:back )?online',
  "(?:josh's |the )?pc (?:is )?(?:off|offline|asleep|unavailable|unreachable)",
].join('|') + ')\\.?\\s*$', 'i');
const CLOSED = new Set(['done', 'cancelled']);
const OPEN = new Set(['todo', 'in_progress', 'in_review', 'blocked']);

export function freshnessEnabled(env = process.env) {
  return !/^(off|0|false|no)$/i.test(String(env?.PAPERCLIP_FRESHNESS ?? '').trim());
}

function ms(iso) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : NaN;
}

function labels(issue) {
  return issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
}

function isHeld(issue) {
  const kv = labels(issue);
  return String(kv.owner_only) === 'true' || String(kv['tracking-only']) === 'true' || kv.kind === 'tracker' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}

/** An agent can take work: not paused/error and its last heartbeat is recent. */
export function agentRunnable(agent, nowMs, limits = FRESHNESS_LIMITS) {
  if (!agent || agent.availability?.blocked || ['paused', 'error', 'terminated', 'pending_approval'].includes(agent.status)) return false;
  const beat = ms(agent.lastHeartbeatAt);
  return Number.isFinite(beat) && nowMs - beat <= limits.agentSilentMs;
}

/** Read the independent PC health record: { ok: boolean, checkedAt: ISO }. Missing or unreadable -> null. */
export function readPcHealth(file = process.env.PAPERCLIP_PC_HEALTH_FILE || DEFAULT_PC_HEALTH_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

const HUB_HEALTH_URL = 'https://edge.joshsimpson.me/api/health';
/**
 * The hub's own checks say nothing on the PC answers: an independent "off" sign when no health record is written here.
 * Only ever says off. Any doubt (no key, an error, an old or odd answer, or the PC answering) gives null, as if unknown.
 */
export async function readHubPcOff({ tokenFile = process.env.EDGE_HUB_TOKEN_FILE, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!tokenFile) return null;
  try {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!token) return null;
    // Fixed address and no redirects: the hub's key goes nowhere else.
    const res = await fetchImpl(HUB_HEALTH_URL, { method: 'GET', redirect: 'manual', credentials: 'omit',
      headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) return null;
    const report = await res.json();
    const age = now() - ms(report?.generatedAt);
    // pc.status is "down" only on a recent check; pcOff alone could be an old one if the hub's checks have stopped.
    return report?.pcOff === true && report.pc?.status === 'down' && Math.abs(age) <= 5 * 60_000 ? { ok: false, checkedAt: report.generatedAt } : null;
  } catch {
    return null;
  }
}

/** A check dated in the future proves nothing; a minute covers clocks that differ slightly. */
const checkedLately = (pcHealth, nowMs, limits) => {
  const age = nowMs - ms(pcHealth?.checkedAt);
  return age >= -60_000 && age <= limits.pcHealthFreshMs;
};

/**
 * PC route state: 'healthy' only with BOTH a fresh ok health check and a fresh hermes-local heartbeat;
 * 'unknown' when no health check exists (resumes are then report-only); otherwise 'down'.
 */
export function pcRouteState(agents, pcHealth, nowMs, limits = FRESHNESS_LIMITS) {
  const local = agents.find((a) => String(a?.name || '').toLowerCase() === 'hermes-local');
  const beat = ms(local?.lastHeartbeatAt);
  const localOk = Boolean(local) && !['error', 'paused'].includes(local.status) && Number.isFinite(beat) &&
    nowMs - beat <= limits.pcHeartbeatFreshMs;
  if (!pcHealth) return 'unknown';
  const healthOk = pcHealth.ok === true && checkedLately(pcHealth, nowMs, limits);
  return healthOk && localOk ? 'healthy' : 'down';
}

/** The PC itself is off: a recent health check failed, and both its local agent and its worker are silent. Any one sign alone is not enough. */
export function pcIsOff(agents, pcHealth, nowMs, workerSeenAt, limits = FRESHNESS_LIMITS) {
  if (pcHealth?.ok !== false || !checkedLately(pcHealth, nowMs, limits)) return false;
  const beat = ms(agents.find((a) => String(a?.name || '').toLowerCase() === 'hermes-local')?.lastHeartbeatAt);
  return ![beat, workerSeenAt].some((at) => Number.isFinite(at) && nowMs - at <= limits.pcHeartbeatFreshMs);
}

const PC_OFF_KEEP_MS = 14 * 24 * HOUR_MS;
/** Remember when the PC was off, as [from, to] pairs. Sweeps up to 45 minutes apart belong to one spell, so the 30-minute full sweep is enough on its own. */
export function notePcOff(state, off, nowMs) {
  const spells = (Array.isArray(state.pcOffSpells) ? state.pcOffSpells : []).filter(([, to]) => nowMs - to < PC_OFF_KEEP_MS);
  const last = spells.at(-1);
  if (off && last && !state.pcOn && nowMs - last[1] <= 45 * 60_000) last[1] = nowMs;
  else if (off) spells.push([nowMs, nowMs]);
  state.pcOn = !off;
  state.pcOffSpells = spells;
}

/** How long the PC was off between two times. */
export const pcOffMsBetween = (spells, from, to) =>
  (spells ?? []).reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0);

/** Pick the reviewer for work done by `authorName`; never the author, and skip agents that cannot run. */
export function pickReviewer(authorName, agentsByName, nowMs, limits = FRESHNESS_LIMITS) {
  const author = String(authorName || '').toLowerCase();
  const route = (REVIEW_ROUTES[author] || ['codex', 'claude-cli']).filter((name) => name !== author);
  for (const name of route) {
    const agent = agentsByName.get(name);
    if (agent && agentRunnable(agent, nowMs, limits)) return agent;
  }
  // Deterministic fallback: any other runnable non-author agent, A–Z by name.
  const fallback = [...agentsByName.values()]
    .filter((agent) => agent && String(agent.name || '').toLowerCase() !== author && agentRunnable(agent, nowMs, limits) &&
      !['switchboard', 'summarizer', 'claude-desktop', 'claude-duet', 'dot'].includes(String(agent.name || '').toLowerCase()))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en'));
  return fallback[0] ?? null;
}

/** Human review: reviewPolicy=human_only, or a reviewer label that is not an agent's name. */
function humanReview(kv, agentsByName, issue = null) {
  if (String(kv.reviewPolicy || kv.review_policy || '').toLowerCase() === 'human_only') return true;
  const policy = issue?.reviewPolicy;
  if (String(typeof policy === 'object' && policy ? policy.mode ?? policy.type ?? '' : policy ?? '').toLowerCase() === 'human_only') return true;
  return Boolean(kv.reviewer) && !agentsByName.has(String(kv.reviewer).toLowerCase());
}

function stageReviewerName(issue, agentsById) {
  for (const stage of issue?.executionPolicy?.stages || []) {
    for (const p of stage?.participants || []) {
      const a = p?.agentId ? agentsById.get(p.agentId) : null;
      if (a) return String(a.name || '').toLowerCase();
    }
  }
  return null;
}

function hasReviewStage(issue) {
  const stages = issue?.executionPolicy?.stages;
  return Array.isArray(stages) && stages.some((s) => s && (s.type === 'review' || s.type === 'approval') &&
    Array.isArray(s.participants) && s.participants.length > 0);
}

/** Keep every existing policy field and stage (approval gates, authorization rules); append one review stage. */
export function reviewPolicyFor(issue, reviewer) {
  const current = issue?.executionPolicy && typeof issue.executionPolicy === 'object' ? issue.executionPolicy : {};
  const stages = Array.isArray(current.stages) ? current.stages : [];
  return {
    mode: 'normal',
    commentRequired: true,
    ...current,
    stages: [...stages, { type: 'review', participants: [{ type: 'agent', agentId: reviewer.id }] }],
  };
}

/** A live run holds the task: never write under it. */
function isLocked(issue) {
  // Same fields as the sweeper's executionLocked(): any live checkout or run holds the task.
  return ['checkoutRunId', 'executionRunId', 'executionLockedAt', 'executionAgentId', 'checkedOutBy']
    .some((field) => issue?.[field] != null);
}

/** Backlog the per-item stale escalation must skip: trackers, held work, and future revisit= dates. */
export function backlogExempt(issue, nowMs) {
  return isHeld(issue) || parkedUntilLater(issue, nowMs);
}

/** Deferred with revisit=YYYY-MM-DD still in the future (Perth date): leave it parked. */
function parkedUntilLater(issue, nowMs) {
  const revisit = String(labels(issue).revisit || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(revisit)) return false;
  const todayPerth = new Date(nowMs + 8 * HOUR_MS).toISOString().slice(0, 10);
  return revisit > todayPerth;
}

function descriptorText(issue) {
  return issue?.unblockDescriptor ? String(issue.unblockDescriptor.action || '') : '';
}
function ownerIsBoard(issue) {
  return issue?.unblockDescriptor?.owner === 'board';
}
function ownerIsUser(issue) {
  const owner = issue?.unblockDescriptor?.owner;
  return Boolean(owner && typeof owner === 'object' && owner.userId);
}

// Lists can carry only a blocker count. Zero permits planning, never a write without detail.
function resumeDependencies(issue, allowSummary = false) {
  const count = issue.blockerAttention?.unresolvedBlockerCount;
  if (count !== undefined && count !== 0) return null;
  const ids = new Set();
  let explicit = false;
  for (const key of ['blockedByIssueIds', 'blockedBy']) {
    if (!Object.hasOwn(issue, key)) continue;
    const rows = issue[key];
    if (!Array.isArray(rows)) return null;
    explicit = true;
    for (const row of rows) {
      const id = key === 'blockedBy' ? row?.id : row;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || id === issue.id) return null;
      if (key === 'blockedBy' && row.status !== undefined && !CLOSED.has(row.status)) return null;
      ids.add(id);
    }
  }
  return explicit || (allowSummary && count === 0) ? [...ids] : null;
}

/** Fingerprint of the fields a planned write depends on; the write is skipped if any of them moved. */
export function snapshotOf(issue) {
  return JSON.stringify({
    status: issue?.status ?? null,
    assigneeAgentId: issue?.assigneeAgentId ?? null,
    assigneeUserId: issue?.assigneeUserId ?? null,
    unblockDescriptor: issue?.unblockDescriptor ?? null,
    dependencies: resumeDependencies(issue),
    executionPolicy: issue?.executionPolicy ?? null,
    kvLabels: issue?.kvLabels ?? null,
    executionRunId: issue?.executionRunId ?? null,
    executionLockedAt: issue?.executionLockedAt ?? null,
    checkoutRunId: issue?.checkoutRunId ?? null,
    statusVersion: issue?.statusVersion ?? null,
    updatedAt: issue?.updatedAt ?? null,
  });
}

/**
 * Plan freshness writes. Pure: returns [{ issueId, identifier, kind, patch, snapshot, verify?, reportOnly?,
 * escalate? }] in issue order. `state.freshness[issueId][kind]` holds the last time a kind was applied.
 */
const REVIEW_KINDS = new Set(['review_path', 'reviewer_label']);

export function planFreshness({ issues, agents, nowMs, state = {}, pcHealth = null, limits = FRESHNESS_LIMITS, reviewRouter = 'off', estopActive = false }) {
  // With the sweeper's review router on (or reporting), every reviewer assignment goes through its gate
  // (author and usage checks); this pass never adds a review stage itself.
  const routerOwnsReview = reviewRouter === 'on' || reviewRouter === 'report';
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const agentsByName = new Map(agents.map((a) => [String(a.name || '').toLowerCase(), a]));
  const openIds = new Set(issues.map((i) => i.id));
  const memory = state.freshness || {};
  const lastAt = (id, kind) => memory[id]?.[kind] || 0;
  const recently = (id, kind, windowMs) => nowMs - lastAt(id, kind) < windowMs;
  const pcState = pcRouteState(agents, pcHealth, nowMs, limits);
  const pcOff = pcIsOff(agents, pcHealth, nowMs, state.pcLife?.lastSeenAt, limits);
  // With no health record here, the PC's own worker asking for work within the last few minutes shows the PC is back.
  // It lifts only a block that says the PC was off.
  const workerAge = nowMs - ms(state.pcLife?.lastPollAt);
  const workerBack = !pcHealth && workerAge >= -60_000 && workerAge <= limits.pcHeartbeatFreshMs;
  const actions = [];
  let pcResumes = 0, pcReports = 0;

  for (const issue of issues) {
    if (!OPEN.has(issue.status) || isHeld(issue) || parkedUntilLater(issue, nowMs) || isLocked(issue)) continue;
    if (nowMs - (memory[issue.id]?.uncertainAt || 0) < limits.uncertainHoldMs) continue; // reconcile first
    const kv = labels(issue);
    const owner = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
    if (owner?.availability?.blocked) continue;
    const ownerName = String(owner?.name || '').toLowerCase();
    const idle = nowMs - ms(issue.updatedAt || issue.createdAt);
    const text = descriptorText(issue);
    const id = issue.id;
    // Review writes (moves into review, review stages, reviewer labels) are report-only while the review router is
    // reporting or ESTOP is active, whichever branch planned them.
    const reviewHold = reviewRouter === 'report' ? 'review_router_report' : estopActive ? 'estop_active' : null;
    const push = (kind, patch, extra = {}) => {
      const held = reviewHold && REVIEW_KINDS.has(kind) && !extra.reportOnly;
      actions.push({ issueId: id, identifier: issue.identifier || id, kind, patch: held ? {} : patch,
        snapshot: snapshotOf(issue), ...extra, ...(held ? { reportOnly: reviewHold } : {}) });
    };

    // 1. Review path, only for the aged review cases.
    const reviewerBlock = issue.status === 'blocked' && NEEDS_REVIEWER.test(text);
    const reviewCase = owner && (reviewerBlock || issue.status === 'in_review');
    if (reviewCase && humanReview(kv, agentsByName, issue)) continue; // a person reviews this one: never route an agent
    if (reviewCase && hasReviewStage(issue) && !kv.reviewer) {
      const named = stageReviewerName(issue, agentsById);
      if (named && !recently(id, 'reviewer_label', 24 * HOUR_MS)) push('reviewer_label', { kvLabels: { ...kv, reviewer: named } });
      continue;
    }
    // A finished read-only task closes on its own proof (Josh, 1 Jan 2027): the missing-proof pass asks the agent for it once.
    // If three hours pass with nothing new, a reviewer is asked as before, so none is left stuck.
    if (reviewCase && closesWithoutReviewer(issue) && idle < limits.readOnlyProofWaitMs) continue;
    if (owner && (reviewerBlock || issue.status === 'in_review') && !hasReviewStage(issue)) {
      // The router only sees cases with a PR link or a reviewer label; anything else keeps the old stage-adding path.
      const routerCanSee = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(String(issue.description ?? '')) || Boolean(kv.reviewer);
      if (routerOwnsReview && routerCanSee) {
        // The router picks the reviewer; a "needs a reviewer" block is only moved into review so it can.
        // Cases the router refuses (owner-only, needs josh, tracker, private) stay blocked.
        const refused = String(kv.owner_only) === 'true' || String(kv.needs).toLowerCase() === 'josh' ||
          kv.kind === 'tracker' || issue.visibility === 'private';
        if (reviewerBlock && !refused && idle >= limits.reviewCaseAfterMs && !recently(id, 'review_path', 24 * HOUR_MS)) {
          // Report mode and ESTOP keep this read-only (see reviewHold): the move is planned and reported, never written.
          push('review_path', { status: 'in_review', unblockDescriptor: null,
            comment: 'Sweeper: the "needs a reviewer" block is cleared; the review router will ask a reviewer.' });
        }
        continue;
      }
      if (idle >= limits.reviewCaseAfterMs && !recently(id, 'review_path', 24 * HOUR_MS)) {
        // An existing reviewer label is respected; routing only fills a gap.
        const labelled = kv.reviewer ? agentsByName.get(String(kv.reviewer).toLowerCase()) : null;
        const reviewer = labelled && agentRunnable(labelled, nowMs, limits) && labelled.id !== owner.id
          ? labelled : kv.reviewer ? null : pickReviewer(ownerName, agentsByName, nowMs, limits);
        if (!reviewer) {
          push('review_path', {}, { reportOnly: kv.reviewer ? 'labelled_reviewer_unavailable' : 'no_reviewer_available' });
        } else if (reviewer.id !== owner.id) {
          push('review_path', {
            executionPolicy: reviewPolicyFor(issue, reviewer),
            kvLabels: { ...kv, reviewer: String(reviewer.name || '').toLowerCase() },
            ...(reviewerBlock ? { status: 'in_review', unblockDescriptor: null } : {}),
            comment: `Sweeper: review stage added for ${reviewer.name} (josa-board-rules rule 15).` +
              (reviewerBlock ? ' The "needs a reviewer" block is cleared and the task is sent for review.' : ''),
          });
        }
      }
      continue;
    }

    if (issue.status === 'blocked') {
      // Held for spend, or sent to josh after two failed checks: closed blockers or a working PC do not settle either.
      if (kv.paid_pause_prev || (kv.second_check === 'failed' && kv.needs === 'josh')) continue;
      // 3. Dependencies: the applier confirms each blocker is explicitly done/cancelled. A PC-waiting task
      // also needs the PC route healthy, so it is left to the PC branch below.
      const deps = resumeDependencies(issue, true);
      // The requires=pc label alone gates every automatic resume on PC health, whatever the blocker text says.
      const pcWait = String(kv.requires) === 'pc' || PC_WAIT.test(text);
      if (pcWait && !deps) continue;
      if (deps?.some((d) => openIds.has(d))) continue; // a blocker is still open: no resume of any kind
      if (deps?.length && !pcWait) {
        if (!recently(id, 'deps_resume', limits.resumeEveryMs)) {
          push('deps_resume', { status: 'todo', unblockDescriptor: null,
            comment: 'Sweeper: every blocking task reads done or cancelled, so this task is resumed.' },
          { verify: { depsClosed: deps } });
        }
        continue;
      }

      // 2. PC-waiting blocks.
      if (pcWait && owner && !ownerIsUser(issue)) {
        const resumedAt = lastAt(id, 'pc_resume');
        if (resumedAt && nowMs - resumedAt < limits.resumeEveryMs) {
          // The PC went off again: that is a pause, not a fault. The task waits and resumes when it is back.
          if (pcOff) continue;
          // Blocked again soon after a resume: raise it once instead of looping.
          if (!recently(id, 'pc_repeat', 24 * HOUR_MS)) {
            push('pc_repeat', { kvLabels: { ...kv, needs: 'josh' } }, { escalate: 'pc_resume_did_not_hold' });
          }
          continue;
        }
        const byWorker = pcState === 'unknown' && workerBack && !estopActive && PC_WAS_OFF.test(text);
        const resumes = pcState === 'healthy' || byWorker;
        // Tasks that are only reported have a count of their own, so they can't use up the places of tasks that can resume.
        if (pcState !== 'down' && (resumes ? pcResumes : pcReports) < limits.maxPcResumesPerSweep && agentRunnable(owner, nowMs, limits)) {
          if (resumes) pcResumes += 1; else pcReports += 1;
          push('pc_resume', { status: 'todo', unblockDescriptor: null,
            comment: `Sweeper: ${byWorker ? 'the PC worker is asking for work again' : 'PC health check ok and hermes-local heartbeating'} at ${new Date(nowMs).toISOString()}; resumed.` },
          { verify: { depsClosed: deps }, ...(byWorker ? { byWorker } : {}), ...(resumes ? {} : { reportOnly: 'no_pc_health_check' }) });
          continue;
        }
        if (ownerIsBoard(issue) && !recently(id, 'pc_owner', 24 * HOUR_MS)) {
          const local = agentsByName.get('hermes-local');
          if (local) {
            push('pc_owner', { kvLabels: { ...kv, requires: 'pc' },
              unblockDescriptor: { owner: { agentId: local.id }, action: PC_WAS_OFF.test(text) ? 'Resume when the PC is online.'
                // The first reason is kept: without it the task would look as if it waited only for the PC.
                : `Resume when the PC route is healthy. First reason: ${text.trim().slice(0, 300) || 'none given'}` } });
            continue;
          }
        }
      }

      // 4. Silent block.
      if (!issue.unblockDescriptor && owner && idle >= limits.silentBlockAfterMs && !recently(id, 'silent_block', 24 * HOUR_MS)) {
        push('silent_block', {
          unblockDescriptor: { owner: { agentId: owner.id }, action: 'State the blocker and who owns it, or resume this task.' },
        // Paperclip refused this descriptor and a comment in one PATCH (HTTP 422, 1 Jan 2027), so the comment follows on its own.
        }, { note: `Sweeper: ${owner.name}, this task was blocked without a reason. Name the blocker and its owner, or resume it.` });
        continue;
      }

      // 5. Board-owned asks become visible asks of Josh.
      if (ownerIsBoard(issue) && kv.needs !== 'josh' && !pcWait && !recently(id, 'needs_josh', 24 * HOUR_MS)) {
        push('needs_josh', { kvLabels: { ...kv, needs: 'josh' } });
        continue;
      }
    }

    // 6. Handoff watch, measured from the handoff's creation. The applier skips it once the receiver ACKed.
    if (kv.handoff_from && issue.status === 'todo' && owner) {
      const age = nowMs - ms(issue.createdAt);
      if (!Number.isFinite(age)) continue;
      const verify = { noAckFrom: owner.id };
      if (age >= limits.handoffEscalateMs) {
        if (kv.needs !== 'josh' && !recently(id, 'handoff_escalate', 24 * HOUR_MS)) {
          push('handoff_escalate', { kvLabels: { ...kv, needs: 'josh' },
            comment: 'Sweeper: this handoff has not been picked up for 24 h. Listed for Josh.' }, { verify });
        }
      } else if (age >= limits.handoffReassignMs) {
        // One fallback attempt per handoff, recorded on the task so it survives lost sweeper state.
        const alreadyMoved = kv.handoff_reassigned === 'true' || lastAt(id, 'handoff_reassign') > 0;
        const fallback = alreadyMoved ? null : agentsByName.get(HANDOFF_FALLBACK[ownerName] || '');
        const source = String(kv.handoff_from).toLowerCase();
        if (fallback && fallback.id !== owner.id && String(fallback.name).toLowerCase() !== source &&
            agentRunnable(fallback, nowMs, limits)) {
          push('handoff_reassign', { assigneeAgentId: fallback.id, kvLabels: { ...kv, handoff_reassigned: 'true' },
            comment: `Sweeper: ${owner.name} has not acknowledged this handoff in 6 h; reassigned to ${fallback.name}.` },
          { verify });
        } else if (!recently(id, 'handoff_rewake', limits.handoffRewakeMs)) {
          push('handoff_rewake', { comment: `Sweeper: ${owner.name}, please ACK this handoff (josa-board-rules rule 13). No fallback agent is available.` }, { verify });
        }
      } else if (age >= limits.handoffRewakeMs && !recently(id, 'handoff_rewake', limits.handoffRewakeMs)) {
        push('handoff_rewake', { comment: `Sweeper: ${owner.name}, please ACK this handoff (josa-board-rules rule 13).` }, { verify });
      }
    }
  }
  return actions.slice(0, limits.maxWritesPerSweep);
}

function commentsOf(res) {
  const j = res?.json;
  return Array.isArray(j) ? j : Array.isArray(j?.comments) ? j.comments : [];
}

/** Check that every field we wrote reads back as written (status, assignee, descriptor, review stage, labels). */
function readBackMatches(after, patch) {
  if (!after) return false;
  if ('status' in patch && after.status !== patch.status) return false;
  if ('assigneeAgentId' in patch && after.assigneeAgentId !== patch.assigneeAgentId) return false;
  if ('unblockDescriptor' in patch &&
      JSON.stringify(after.unblockDescriptor ?? null) !== JSON.stringify(patch.unblockDescriptor ?? null)) return false;
  if (patch.executionPolicy) {
    const wanted = patch.executionPolicy.stages.at(-1)?.participants?.[0]?.agentId;
    const stages = after.executionPolicy?.stages || [];
    if (stages.length !== patch.executionPolicy.stages.length) return false;
    if (!stages.some((st) => (st?.participants || []).some((p) => p?.agentId === wanted))) return false;
  }
  if (patch.kvLabels) {
    for (const [k, v] of Object.entries(patch.kvLabels)) if (String(after.kvLabels?.[k]) !== String(v)) return false;
  }
  return true;
}

/**
 * Apply planned writes with the writer credential. `call(method, route, body)` is the sweeper's HTTP helper.
 * Paperclip has no conditional PATCH, so each write is guarded by a fresh re-read and re-plan (skipped unless
 * the same write is still due, with its body rebuilt from the fresh issue), positive evidence checks
 * (dependencies, ACKs), and a read-back receipt. A write whose outcome is unknown holds that issue for an hour.
 * The remaining GET-to-PATCH window is milliseconds; tasks under a live run lock are never written.
 */
export async function applyFreshness({ actions, call, nowMs, state, dryRun, replan = null, estopNow = null }) {
  const report = { planned: actions.map((a) => `${a.identifier}:${a.kind}${a.reportOnly ? ' (report only)' : ''}`),
    applied: [], skipped: [], failed: [], escalations: [] };
  if (dryRun) {
    // A no-write preview still says why each report-only action would not be written.
    for (const a of actions) if (a.reportOnly) report.skipped.push(`${a.identifier}:${a.kind}:${a.reportOnly}`);
    return report;
  }
  state.freshness = state.freshness || {};
  for (const action of actions) {
    if (action.reportOnly) { report.skipped.push(`${action.identifier}:${action.kind}:${action.reportOnly}`); continue; }
    const route = `/api/issues/${encodeURIComponent(action.issueId)}`;
    try {
      const current = await call('GET', route);
      if (current.statusCode !== 200 || current.json?.id !== action.issueId) throw new Error(`HTTP ${current.statusCode}`);
      // Re-plan on the fresh read: the write goes ahead only if the same kind of write is still due, and its
      // body is rebuilt from the fresh issue (so a newer policy, label or deferral is kept, not overwritten).
      let todo = action;
      if (isHeld(current.json) || isLocked(current.json)) {
        todo = null;
      } else if (replan) {
        const again = replan(current.json);
        todo = again && again.kind === action.kind && !again.reportOnly ? again : null;
      } else if (snapshotOf(current.json) !== action.snapshot) {
        todo = null;
      }
      if (!todo) {
        report.skipped.push(`${action.identifier}:${action.kind}:changed`);
        continue;
      }
      if (todo.verify?.depsClosed) {
        const freshDeps = resumeDependencies(current.json);
        if (!freshDeps) {
          report.skipped.push(`${action.identifier}:${action.kind}:dependencies_unconfirmed`);
          continue;
        }
        // A detail re-plan may omit blockers seen on the list. Verify the union.
        const deps = new Set([...action.verify.depsClosed, ...todo.verify.depsClosed, ...freshDeps]);
        let allClosed = true;
        for (const dep of deps) {
          const d = await call('GET', `/api/issues/${encodeURIComponent(dep)}`);
          if (d.statusCode !== 200 || d.json?.id !== dep || !CLOSED.has(d.json.status)) { allClosed = false; break; }
        }
        if (!allClosed) { report.skipped.push(`${action.identifier}:${action.kind}:dependency_not_closed`); continue; }
      }
      if (todo.verify?.noAckFrom) {
        const c = await call('GET', `${route}/comments`);
        if (c.statusCode !== 200) throw new Error(`HTTP ${c.statusCode}`);
        const acked = commentsOf(c).some((m) => m?.authorAgentId === todo.verify.noAckFrom && /\bACK\b/.test(String(m.body || '')));
        if (acked) { report.skipped.push(`${action.identifier}:${action.kind}:acked`); continue; }
      }
      // ESTOP can be set while the issue was being re-read: check it again right before a review write
      // or a resume that rests only on the PC worker's poll.
      if ((REVIEW_KINDS.has(todo.kind) || todo.byWorker) && typeof estopNow === 'function' && estopNow()) {
        report.skipped.push(`${action.identifier}:${action.kind}:estop_active`); continue;
      }
      let result;
      try {
        result = await call('PATCH', route, todo.patch);
      } catch {
        result = null; // outcome unknown
      }
      if (!result || result.statusCode >= 500) {
        // The write may or may not have landed: hold this issue for an hour and let the next plan re-read it.
        markUncertain(state, todo, nowMs);
        throw new Error('write outcome unknown');
      }
      if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`HTTP ${result.statusCode}`);
      const after = await call('GET', route);
      if (after.statusCode !== 200 || !readBackMatches(after.json, todo.patch)) {
        markUncertain(state, todo, nowMs);
        throw new Error('read-back mismatch');
      }
      state.freshness[action.issueId] = { ...(state.freshness[action.issueId] || {}), [action.kind]: nowMs };
      report.applied.push(`${action.identifier}:${action.kind}`);
      if (todo.escalate) report.escalations.push({ identifier: action.identifier, reason: todo.escalate });
      if (todo.note) {
        // Sent once: the write above already ended the reason for this action, so a lost note is reported, never repeated.
        if (typeof estopNow === 'function' && estopNow()) { report.skipped.push(`${action.identifier}:${action.kind}:note:estop_active`); continue; }
        const noted = await call('POST', `${route}/comments`, { body: todo.note }).catch(() => null);
        if (!noted) throw new Error('write outcome unknown');
        if (noted.statusCode < 200 || noted.statusCode >= 300) throw new Error(`HTTP ${noted.statusCode}`);
      }
    } catch (error) {
      report.failed.push({ id: action.identifier, kind: action.kind,
        reason: /^HTTP \d+$/.test(error.message) || ['read-back mismatch', 'write outcome unknown'].includes(error.message) ?
          error.message : 'request failed' });
    }
  }
  return report;
}

function markUncertain(state, action, nowMs) {
  state.freshness[action.issueId] = { ...(state.freshness[action.issueId] || {}), uncertainAt: nowMs, uncertainKind: action.kind };
}

/** Drop memory for issues that are no longer open. */
export function pruneFreshnessState(state, openIds) {
  if (!state?.freshness) return;
  for (const id of Object.keys(state.freshness)) if (!openIds.has(id)) delete state.freshness[id];
}
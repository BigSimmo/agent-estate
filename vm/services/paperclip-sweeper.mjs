#!/usr/bin/env node
// Paperclip 5-Minute Sweeper
// - Report expired leases and hold wake/retry candidates pending reconciliation
// - Faster escalation (urgent 1h/4h, normal 6/12/24/36h) paused during waiting-for-pc & 21:00-07:00 AWST
// - Deterministic cloud deputy (requeue/reassign/escalate only, max 3 retries / 2 handoffs)
// - Report due deferred-until:YYYY-MM-DD wakes
// - 07:00 AWST morning brief and Sunday review saved in Paperclip
// - Report canaries older than 24h; never cancel from age alone
// - Weekly 10% Done spot-audit
// Node 24 ESM, zero external deps.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { allowAgentTaskOps, clinicalOrPrivateMarks, commentsSinceCheckout, completeProofList, isCompletionProof, findStoredAssigneeProof, hasStalledClosure, latestHumanStatusChange, ownerClosesOnly, ownerMarks, readEstop, storedAssigneeProofRefusal, takenFromOwner, textHasValidProof, WorkerKeyStore } from './paperclip-ops-common.mjs';
import { loadPaperclipConfig } from './paperclip-config-schema.mjs';
import { redactForStoreSend } from './paperclip-phi.mjs';
import { reconcileShadow } from './paperclip-shadow.mjs';
import { completeCheckOverdue, DEFAULT_CHECK_INTERVAL_MS, DEFAULT_REGISTER_PATH, ensureHubOpen, loadRegister, parseDocKeys, resolveRegister, runAutomationCheck, STALE_TITLE_PREFIX } from './paperclip-automation-checker.mjs';
import { notePcLife } from './paperclip-automation-direct-checks.mjs';
import { missingReportOwner, titleKey } from './paperclip-b10-gate.mjs';
import { assignmentCompletionEvidence, assignmentEvidencePlan } from './paperclip-completion-evidence.mjs';
import { isPaidTask, paidAgentNames, autoHandoffNote, checkHandoff, evaluateRepair, handoffBySkillEnabled, handoffNoteMode, loungeEnabled, LOUNGE_DESCRIPTION, LOUNGE_PREFIX, nightShiftEnabled, nightShiftGate, nightWindow, onPlan, pickAgentBySkill, planHoldEnabled, planLounge, planSelfAssign, recordRepair, repairGraceMs, repairSelfcheckEnabled, selfAssignEnabled, selfAssignExclusion, selfAssignMax, skillReasonLine, unprovenRepairComment } from './paperclip-discipline.mjs';
import { FRESHNESS_LIMITS, applyFreshness, backlogExempt, freshnessEnabled, notePcOff, pcIsOff, pcOffMsBetween, pcRouteState, planFreshness, pruneFreshnessState, readHubPcOff, readPcHealth } from './paperclip-freshness.mjs';
import { humanReviewOnly, runReviewHandoverPass, usesReviewHandover } from './paperclip-review-handover.mjs';
import { adapterRefusal, availabilityMode, availabilityBlocked, trialAgents, refreshAvailability, refusal, limited, low, usageParked } from './paperclip-availability.mjs';
import { availabilityAlerts, deliverAllowanceNotices, markUsageTitles, publishAllowanceStatus } from './paperclip-availability-alerts.mjs';
import { requiredSkills } from './paperclip-discipline.mjs';
import { agentsOutOfCredits } from './paperclip-agent-credits.mjs';
import { runHubClearedAlertsPass } from './paperclip-hub-cleared-alerts.mjs';
import { runFailedRunNotes } from './paperclip-failed-run-notes.mjs';
import { runWorkAlertsPass } from './paperclip-work-alerts.mjs';
import { cancelOldClaim, chooseFallback, movedLabels, moveHold, onlyQueuedClaim, onlyThisAgent, readOnlyJob, recoverDecision, stayPut, withoutLock } from './paperclip-fallback-chooser.mjs';
import { runRepeatBlockPass, runRepeatBlockUndo } from './paperclip-repeat-block.mjs';
import { workingAgentsMode } from './paperclip-working-agents.mjs';
import { heldByPaidPause, runPaidPausePass } from './paperclip-paid-pause.mjs';
import { runNightSafePass } from './paperclip-night-safe.mjs';
import { runDailyCheckJobPass } from './paperclip-daily-check-job.mjs';
import { runSecondCheckPass } from './paperclip-second-check.mjs';
import { runProofClosePass } from './paperclip-proof-close.mjs';
import { runBlockedSortPass, runBlockedSortUndo } from './paperclip-blocked-sort.mjs';
import { runMissingProofPass, runRetryRecoverPass } from './paperclip-friction-recover.mjs';
import { runSeenBeforePass } from './paperclip-seen-before.mjs';
import { collectSpend, JOB_ID as SPEND_JOB_ID, publishSpend } from './paperclip-spend-meter.mjs';
import { spendReaders } from './paperclip-spend-readers.mjs';
import { runHygienePass } from './paperclip-hygiene.mjs';
import { runCostLedgerPass } from './paperclip-cost-ledger.mjs';
import { runAgentErrorRecoverPass } from './paperclip-agent-error-recover.mjs';

function trackingOnly(issue) {
  return String(issue?.kvLabels?.['tracking-only']) === 'true' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}


export { reconcileShadow };

const AWST_OFFSET_MS = 8 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RUN_FEED_LIMIT = 200;
const REQUEST_TIMEOUT_MS = 15_000;
// The board computes blocker, review and recovery details for every open issue before it answers, so a
// whole-list read takes longer than any other call (15.5 and 17.9 s live on 22 Dec 2026).
const ISSUE_LIST_TIMEOUT_MS = 60_000;
// paperclip.service recovery after a restart is about 30–40 s, while the guard proxy on 3101 is already
// listening and answers 502. Allow at most three open-issues reads within the time window.
export const OPEN_ISSUES_RETRY_WINDOW_MS = 60_000;
export const OPEN_ISSUES_RETRY_INTERVAL_MS = 20_000;
export const OPEN_ISSUES_MAX_ATTEMPTS = 3;
const TRANSIENT_PAPERCLIP_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'TimeoutError', 'AbortError',
]);
// How far the board's clock may be behind this one when judging whether a stop happened during this sweep.
const EXPIRY_CLOCK_SKEW_MS = 60_000;

export const ESCALATION_THRESHOLDS_HOURS = {
  urgent: [1, 4],
  normal: [6, 12, 24, 36],
};

export function toAwstParts(utcMs) {
  const d = new Date(utcMs + AWST_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    dayOfWeek: d.getUTCDay(), // 0 = Sun
  };
}

/**
 * Perth quiet hours: 21:00 - 07:00 AWST (UTC+8, no DST), matching AGENT-CONTRACT.md.
 */
export function isQuietHoursAWST(utcMs) {
  const { minutesOfDay } = toAwstParts(utcMs);
  return minutesOfDay >= 21 * 60 || minutesOfDay < 7 * 60;
}

/**
 * Compute active (non-paused) escalation milliseconds between startMs and endMs.
 * Excludes Perth quiet hours (21:00-07:00 AWST) and any explicit pauseWindows ([start, end]).
 * Uses 1-minute resolution for exactness without floating-point drift.
 */
export function computeActiveEscalationMs(startMs, endMs, { waitingForPc = false, pauseWindows = [] } = {}) {
  if (waitingForPc || endMs <= startMs) return 0;
  const STEP_MS = 60 * 1000;
  let activeMs = 0;

  for (let t = startMs; t < endMs; t += STEP_MS) {
    const sliceEnd = Math.min(t + STEP_MS, endMs);
    const mid = Math.floor((t + sliceEnd) / 2);
    if (isQuietHoursAWST(mid)) continue;
    const inWindow = pauseWindows.some(([wStart, wEnd]) => mid >= wStart && mid < wEnd);
    if (inWindow) continue;
    activeMs += sliceEnd - t;
  }
  return activeMs;
}

export function getEscalationLevel(issue, nowMs = Date.now()) {
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  const waitingForPc =
    issue.status === 'waiting-for-pc' ||
    labels.includes('waiting-for-pc') ||
    Boolean(issue.waitingForPc);

  if (waitingForPc) {
    return { paused: true, reason: 'waiting-for-pc', activeHours: 0, tier: null };
  }

  const startMs = new Date(issue.escalatedBaseAt || issue.updatedAt || issue.createdAt || nowMs).getTime();
  const activeMs = computeActiveEscalationMs(startMs, nowMs, {
    waitingForPc: false,
    pauseWindows: issue.pauseWindows || [],
  });
  const activeHours = activeMs / HOUR_MS;
  const isUrgent = String(issue.priority || '').toLowerCase() === 'urgent';
  const thresholds = isUrgent ? ESCALATION_THRESHOLDS_HOURS.urgent : ESCALATION_THRESHOLDS_HOURS.normal;

  let tier = null;
  for (let i = 0; i < thresholds.length; i += 1) {
    if (activeHours >= thresholds[i]) {
      tier = i + 1;
    }
  }
  return {
    paused: isQuietHoursAWST(nowMs),
    reason: isQuietHoursAWST(nowMs) ? 'quiet-hours-awst' : null,
    activeHours,
    tier,
    thresholdHours: tier ? thresholds[tier - 1] : null,
  };
}

/**
 * Deterministic cloud deputy: requeue / reassign / escalate only.
 * Enforces max 3 retries / 2 handoffs before escalating to needs-josh.
 */
export function decideDeputyAction(issue, escalation) {
  const retries = Number(issue.retryCount ?? issue.metadata?.retryCount ?? 0);
  const handoffs = Number(issue.handoffCount ?? issue.metadata?.handoffCount ?? 0);

  if (retries >= 3 || handoffs >= 2 || (escalation.tier !== null && escalation.tier >= 2)) {
    return { action: 'escalate', targetLabel: 'needs-josh', reason: retries >= 3 ? 'max_retries' : handoffs >= 2 ? 'max_handoffs' : 'escalation_tier' };
  }
  if (issue.fallbackAgentId && handoffs < 2) {
    return { action: 'reassign', targetAgentId: issue.fallbackAgentId, reason: 'deputy_handoff' };
  }
  if (retries < 3) {
    return { action: 'requeue', status: 'todo', reason: 'deputy_retry' };
  }
  return { action: 'escalate', targetLabel: 'needs-josh', reason: 'fallback_escalate' };
}

/**
 * Format 08:30 AWST Needs-Josh digest with strict store_send redaction.
 */
export function formatNeedsJoshDigest(issues, nowMs = Date.now()) {
  const { dateStr } = toAwstParts(nowMs);
  const items = issues.filter((i) => {
    const labels = Array.isArray(i.labels) ? i.labels : [];
    return labels.includes('needs-josh') || i.needsJosh === true;
  });

  if (items.length === 0) {
    return `[Paperclip 08:30 AWST Digest — ${dateStr}] 0 items needing Josh.`;
  }

  const lines = [`[Paperclip 08:30 AWST Digest — ${dateStr}] ${items.length} item(s) need Josh:`];
  for (const item of items) {
    const idLabel = item.identifier || item.id;
    const safeTitle = redactForStoreSend(item.title || '(untitled)');
    const safeSummary = item.summary ? ` — ${redactForStoreSend(item.summary)}` : '';
    const priority = item.priority ? `[${String(item.priority).toUpperCase()}] ` : '';
    lines.push(`- ${idLabel}: ${priority}${safeTitle}${safeSummary}`);
  }
  return lines.join('\n');
}

/**
 * Weekly 10% Done spot-audit selector.
 */
export function selectWeeklyDoneSpotAudit(issues, nowMs = Date.now(), rng = Math.random) {
  const sevenDaysAgo = nowMs - 7 * DAY_MS;
  const recentDone = issues.filter((i) => {
    if (i.status !== 'done') return false;
    const doneAt = new Date(i.completedAt || i.updatedAt || 0).getTime();
    return doneAt >= sevenDaysAgo && doneAt <= nowMs;
  });
  if (recentDone.length === 0) return [];
  const sampleSize = Math.max(1, Math.ceil(recentDone.length * 0.1));
  const pool = [...recentDone];
  const selected = [];
  while (selected.length < sampleSize && pool.length > 0) {
    const idx = Math.floor(rng() * pool.length);
    selected.push(pool.splice(idx, 1)[0]);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// 12 Dec 2026: anti-staleness actions (re-wake, escalate, notify, digest).
// The old deputy PATCHed any 6h-old todo/in_progress/blocked task back to
// `todo` (which also un-blocked blocked work); that is replaced by targeted
// re-wakes for agent-owned active work and one-time escalations otherwise.
// ---------------------------------------------------------------------------

export const OPEN_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'];
export const DEFAULT_MAX_CONTINUATIONS_PER_ISSUE = 5;
export const DEFAULT_CONTINUATION_WINDOW_MS = 6 * HOUR_MS;

export function resolveMaxContinuationsPerIssue(options = {}, env = process.env) {
  const raw = options.maxContinuationsPerIssue ?? env?.PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_CONTINUATIONS_PER_ISSUE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MAX_CONTINUATIONS_PER_ISSUE;
  return Math.floor(n);
}

export function countRecentIssueRuns(runs, issueId, windowMs = DEFAULT_CONTINUATION_WINDOW_MS, nowMs = Date.now()) {
  if (!Array.isArray(runs) || !issueId) return 0;
  const cutoff = nowMs - Math.max(60_000, Number(windowMs) || DEFAULT_CONTINUATION_WINDOW_MS);
  let count = 0;
  for (const r of runs) {
    const iid = r?.issueId || r?.contextSnapshot?.issueId;
    if (iid !== issueId) continue;
    const rawTs = r?.createdAt ?? r?.startedAt ?? r?.finishedAt ?? r?.updatedAt;
    if (!rawTs) {
      count += 1;
      continue;
    }
    const ts = typeof rawTs === 'number' ? rawTs : Date.parse(rawTs);
    if (Number.isFinite(ts) && ts >= cutoff) count += 1;
  }
  return count;
}
// Interactive seats, agents that must be re-paired first, and paused agents are never auto-woken.
export const NO_REWAKE_AGENT_NAMES = new Set(['claude-desktop', 'dot', 'grokbot']);
// Agents that run in their own cloud and poll Paperclip for their assigned tasks (no Paperclip-started run).
// Never re-woken (a wake starts nothing) and never reassigned for being idle between polls (Claude Duet polls
// hourly 07:00-22:00 AWST, so an overnight gap is normal); escalated to Josh only after ownerCannotRun hours.
export const SELF_POLLING_AGENT_NAMES = new Set(['claude-duet']);
export const FALLBACK_LIVE_ROLES = ['codex', 'antigravity', 'claude-cli', 'hermes-local', 'hermes-cloud'];
const FALLBACK_LIVE_ROLE_SET = new Set(FALLBACK_LIVE_ROLES);
const FALLBACK_ELIGIBLE_STATUSES = new Set(['idle', 'running']);
const FALLBACK_ORDER_BY_ROLE = {
  engineer: ['codex', 'claude-cli', 'antigravity', 'hermes-local', 'hermes-cloud'],
  devops: ['hermes-local', 'hermes-cloud', 'codex', 'claude-cli', 'antigravity'],
  ceo: ['hermes-cloud', 'hermes-local', 'codex', 'claude-cli', 'antigravity'],
  coordinator: ['hermes-cloud', 'hermes-local', 'codex', 'claude-cli', 'antigravity'],
  general: ['hermes-cloud', 'hermes-local', 'codex', 'claude-cli', 'antigravity'],
  researcher: ['codex', 'claude-cli', 'antigravity', 'hermes-cloud', 'hermes-local'],
};
const INFERRED_ROLE_BY_AGENT_NAME = {
  codex: 'engineer',
  antigravity: 'engineer',
  'claude-cli': 'engineer',
  'hermes-local': 'devops',
  'hermes-cloud': 'ceo',
  'openclaw-local': 'devops',
  'claude-desktop': 'devops',
  grokbot: 'researcher',
  'openclaw-cloud': 'general',
  dot: 'general',
  'claude-duet': 'general',
};
export const STALE_HOURS = {
  rewakeAfter: 1, // todo/in_progress owned by a runnable agent, untouched this long -> re-wake
  rewakeEvery: 3, // at most one re-wake per issue per 3h
  maxRewakes: 3, // then escalate
  ownerCannotRunReassign: 2, // owner paused/error/NO_REWAKE and task untouched this long -> reassign
  maxReassigns: 1, // one move per task, whoever makes it (paperclip-fallback-chooser.mjs), then escalate as today
  ownerCannotRun: 24, // agent paused/error/interactive and task untouched this long -> escalate
  todoUnowned: 4,
  backlogUnowned: 24,
  inReview: 24,
  blocked: 48,
  blockedFresh: 24, // JOSA-871, with the freshness pass on: raise blocked tasks at 24 h and repeat every 24 h
  reEscalateEvery: 24,
};
export const DEFAULT_STATE_FILE = '/var/lib/paperclip-control/sweeper-state.json';

export function isB10StuckCanary(issue) {
  return issue?.kvLabels?.b10_gate === 'stuck-canary';
}

export function stuckReassignMode(options = {}, env = process.env) {
  const rawEnabled = options.stuckReassign ?? env?.PAPERCLIP_STUCK_REASSIGN ?? 'dry-run';
  const enabled = !['off', '0', 'false', 'no'].includes(String(rawEnabled).trim().toLowerCase());
  if (!enabled) return { enabled: false, write: false };
  const rawWrite = options.stuckReassignApply ?? env?.PAPERCLIP_STUCK_REASSIGN_APPLY ?? 'off';
  const writeRequested = ['on', '1', 'true', 'yes'].includes(String(rawWrite).trim().toLowerCase());
  const quotaOnly = String(rawEnabled).trim().toLowerCase() === 'allowance-only';
  return { enabled: true, ...(quotaOnly && { quotaOnly }), write: writeRequested && !options.dryRun && options.closeOnly !== true };
}

function sanitizeAgentLabel(value, fallback = 'unknown') {
  const cleaned = String(value ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40);
  return cleaned || fallback;
}

export function selectFallbackAgent(issue, agentsById, priorOwnerIds = []) {
  if (!agentsById || typeof agentsById.values !== 'function') return null;
  const currentOwner = issue?.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
  const currentName = String(currentOwner?.name || '').trim().toLowerCase();
  const explicitRole = String(currentOwner?.role || '').trim().toLowerCase();
  const ownerRole = explicitRole || INFERRED_ROLE_BY_AGENT_NAME[currentName] || 'general';
  const order = FALLBACK_ORDER_BY_ROLE[ownerRole] || FALLBACK_LIVE_ROLES;
  const orderIndex = new Map(order.map((roleName, idx) => [roleName, idx]));
  const priorSet = new Set(Array.isArray(priorOwnerIds) ? priorOwnerIds : []);

  const candidates = [];
  for (const agent of agentsById.values()) {
    if (!agent || typeof agent.id !== 'string' || !agent.id) continue;
    if (limited(agent) || agent.id === issue?.assigneeAgentId) continue;
    if (agent.type === 'user' || agent.kind === 'user' || agent.isHuman === true) continue;
    const name = String(agent.name || '').trim().toLowerCase();
    if (!FALLBACK_LIVE_ROLE_SET.has(name) || NO_REWAKE_AGENT_NAMES.has(name)) continue;
    const status = String(agent.status || '').trim().toLowerCase();
    if (!FALLBACK_ELIGIBLE_STATUSES.has(status)) continue;
    const agentRole = String(agent.role || '').trim().toLowerCase() || INFERRED_ROLE_BY_AGENT_NAME[name] || 'general';
    candidates.push({
      agent,
      sameRole: agentRole === ownerRole ? 0 : 1,
      prior: priorSet.has(agent.id) ? 1 : 0,
      busy: status === 'idle' ? 0 : 1,
      rank: orderIndex.has(name) ? orderIndex.get(name) : order.length,
    });
  }

  candidates.sort((a, b) =>
    a.sameRole - b.sameRole || low(a.agent) - low(b.agent) ||
    a.prior - b.prior ||
    a.busy - b.busy ||
    a.rank - b.rank ||
    a.agent.id.localeCompare(b.agent.id));
  return candidates[0]?.agent ?? null;
}

export function formatReassignHandoffComment({ oldOwnerName, newOwnerName, reason, attempt, maxAttempts = STALE_HOURS.maxReassigns }) {
  const from = sanitizeAgentLabel(oldOwnerName, 'unknown');
  const to = sanitizeAgentLabel(newOwnerName, 'unknown');
  const safeReason = String(reason ?? 'owner_cannot_run').replace(/[^a-zA-Z0-9._:()-]/g, '').slice(0, 80) || 'owner_cannot_run';
  const hop = Number.isFinite(Number(attempt)) ? `${Number(attempt)}/${Number(maxAttempts)}` : '';
  const prefix = hop ? `Sweeper hand-off (reassignment ${hop})` : 'Sweeper hand-off';
  return redactForStoreSend(`${prefix}: reassigned from ${from} to ${to}. Reason: ${safeReason}.`);
}

export function loadSweeperState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { rewakes: {}, escalations: {}, pendingNotify: [], timeoutRetries: {}, reassignments: {}, ...s };
  } catch {
    return { rewakes: {}, escalations: {}, pendingNotify: [], timeoutRetries: {}, reassignments: {} };
  }
}

export function saveSweeperState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

function hoursSince(iso, nowMs) {
  const t = new Date(iso || 0).getTime();
  return Number.isFinite(t) && t > 0 ? (nowMs - t) / HOUR_MS : Infinity;
}

/**
 * Decide what (if anything) the sweeper should do about one open issue.
 * Returns { action: 'rewake' | 'escalate' | null, reason }.
 */
/**
 * Agents in error get one alert; recovery gets one alert. Paused agents are tracked silently. An agent that is only
 * out of credits isn't down, so it gets neither until its credits should be back.
 */
export function agentDriftChanges(agents, prev = {}, nowMs = Date.now(), outOfCredits = new Set()) {
  const next = {};
  const changes = [];
  for (const a of agents) {
    const name = String(a.name || a.id);
    if (outOfCredits.has(a.id)) {
      if (prev[a.id]) next[a.id] = prev[a.id];
    } else if (a.status === 'error') {
      next[a.id] = prev[a.id] || { name, since: nowMs };
      if (!prev[a.id]) changes.push({ identifier: `agent ${name}`, title: 'went into error (check its last run)', reason: 'agent_error', firstAt: nowMs });
    } else if (prev[a.id] && a.status === 'paused') {
      next[a.id] = prev[a.id];
    } else if (prev[a.id]) {
      changes.push({ identifier: `agent ${name}`, title: `recovered (${a.status})`, reason: 'agent_recovered', firstAt: nowMs });
    }
  }
  return { changes, next };
}

const USAGE_RUNS_READ = 12;
const USAGE_LIMIT_ERROR = /\b(?:usage|rate|quota)[_\s-]+limit(?:s|ed)?(?=\W|_|$)|\b(?:insufficient|exceeded|exhausted)[_\s-]+quota\b|\bquota\b.{0,40}\b(?:exceeded|exhausted|reached)\b|\btoo many requests\b|\bhit your limit\b|\b(?:http|status(?: code)?)\s*[:=]?\s*(?:429\b|402 payment required\b)|\busage balance (?:is )?exhausted\b/i;
const TIMEOUT = /(?:^|[^a-z0-9])(?:time[_\s-]*out|timed[_\s-]*out|etimedout|deadline[_\s-]*exceeded)(?![a-z0-9])/i;

function runError(run) {
  return [run?.errorCode, run?.error, run?.errorMessage, run?.stderrExcerpt, run?.stdoutExcerpt]
    .filter(Boolean).map((part) => typeof part === 'string' ? part : JSON.stringify(part)).join(' ');
}

// A worker may itself return 75. Only the shim marker supports a queue hold, never a replay.
function queueUnclaimed(run) {
  return run?.status === 'failed' && (run.exitCode == null || run.exitCode === 75) &&
    /^\[remote-run\] queue_unclaimed\r?$/m.test(run.stderrExcerpt || '');
}

function runTimedOut(run) {
  return TIMEOUT.test(run?.status || '') || (run?.status === 'failed' &&
    (String(run.exitCode) === '124' || TIMEOUT.test(runError(run))));
}

const RECOVERY_HOLD = /uncertain|ambiguous|unknown[_\s-]+(?:execution|outcome)|(?:execution|run|outcome)[_\s-]+unknown|execution[_\s-]*recovery|recovery[_\s-]*(?:hold|required|pending|action)|reconcile the .{0,80}\brun/i;
const INTERRUPTED_RUN = /\b(?:lease[_\s-]+lost|lost[_\s-]+lease|worker[_\s-]+shutdown)\b/i;
const TERMINAL_RUN_STATUSES = new Set(['failed', 'succeeded', 'completed', 'cancelled', 'canceled', 'timed_out']);

// The API gives newest-first rows. Tied or unorderable histories are not replay evidence.
function runOrderHold(history) {
  if (history.length < 2) return null;
  const ids = history.map((r) => r.runId || r.id);
  // Don't compare one run's start time with another run's creation time.
  const field = history.every((r) => r.createdAt == null) ? 'startedAt' : 'createdAt';
  const times = history.map((r) => trustedTimestamp(r[field]));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length || times.some((ts) => !Number.isFinite(ts)) ||
      new Set(times).size !== times.length) return 'run_history_order_ambiguous';
  if (times.some((ts, i) => i > 0 && ts > times[i - 1])) return 'run_history_out_of_order';
  return null;
}

function runReplayHold(run) {
  if (!run) return null;
  if (runTimedOut(run)) return 'run_timed_out';
  if (queueUnclaimed(run)) return 'queue_unclaimed';
  const recovery = run.executionRecovery ?? run.metadata?.executionRecovery;
  if (run.executionUncertain || run.recoveryHold || run.providerWorkStarted === true ||
      (recovery && !(recovery.kind === 'bootstrap' && recovery.providerWorkStarted === false)) ||
      String(run.exitCode) === '143' || INTERRUPTED_RUN.test(`${run.status} ${run.reason ?? ''} ${runError(run)}`) ||
      RECOVERY_HOLD.test(runError(run))) return 'execution_uncertain_or_held';
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return 'run_active_or_unknown';
  return null;
}

function executionLocked(issue) {
  return ['checkoutRunId', 'executionRunId', 'executionLockedAt', 'executionAgentId', 'checkedOutBy']
    .some((field) => issue[field] != null);
}

export function issueReplayHold(issue) {
  if (executionLocked(issue)) return 'issue_locked';
  if (issue.executionUncertain || issue.recoveryHold || issue.executionRecovery || issue.executionRecoveryAction ||
      issue.metadata?.executionRecovery || issue.metadata?.recoveryHold || issue.unblockDescriptor ||
      issue.kvLabels?.needs === 'josh' ||
      issueLabels(issue).some((label) => RECOVERY_HOLD.test(label) || ['needs=josh', 'needs_josh', 'needs-josh'].includes(label))) {
    return 'execution_uncertain_or_held';
  }
  return null;
}

export function decideUsageRetry(run, prior, nowMs, agentName) {
  if (!run?.id || run.status !== 'failed' || runReplayHold(run)) return null;
  // The process adapter hands typed Claude quota failures to Paperclip's durable scheduler.
  if (agentName === 'claude-cli' && run.errorCode === 'provider_quota') return null;
  const error = runError(run);
  if (!USAGE_LIMIT_ERROR.test(error)) return null;
  if (prior?.count >= 3) return 'exhausted';
  if (prior?.runId === run.id) return 'already_attempted';
  const failedAt = Date.parse(run.finishedAt || run.updatedAt || run.startedAt || run.createdAt);
  if (!Number.isFinite(failedAt)) return 'waiting';

  const reset = error.match(/\breset(?:s| time|_at)?["']?\s*(?:(?:at|on)\s+|[:=]\s*)?["']?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  const delay = error.match(/\b(?:reset(?:s)? in|retry[- ]after|try again in)\s*[:=]?\s*(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)?\b/i);
  const clock = error.match(/\breset(?:s)?\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(Z\b|UTC\b|\(UTC\)|AWST\b|\(Australia\/Perth\))/i);
  let retryAt = reset ? Date.parse(reset[1]) : NaN;
  if (!Number.isFinite(retryAt) && delay) {
    const unit = delay[2]?.toLowerCase();
    retryAt = failedAt + Number(delay[1]) * (unit?.startsWith('h') ? HOUR_MS : unit?.startsWith('m') ? 60_000 : 1000);
  }
  if (!Number.isFinite(retryAt) && clock) {
    const offset = /AWST|Perth/i.test(clock[4]) ? AWST_OFFSET_MS : 0;
    const hours = clock[3] ? Number(clock[1]) % 12 + (/pm/i.test(clock[3]) ? 12 : 0) : Number(clock[1]);
    const minutes = Number(clock[2] || 0);
    if (hours < 24 && minutes < 60) {
      retryAt = Math.floor((failedAt + offset) / DAY_MS) * DAY_MS - offset + hours * HOUR_MS + minutes * 60_000;
      if (retryAt < failedAt) retryAt += DAY_MS;
    }
  }
  return nowMs >= (Number.isFinite(retryAt) ? retryAt : failedAt + HOUR_MS) ? 'retry' : 'waiting';
}

export function classifyStaleIssue(issue, agentsById, nowMs, state = { rewakes: {} }, lastRunByIssue = new Map(), options = {}) {
  const age = hoursSince(issue.updatedAt || issue.createdAt, nowMs);
  const agent = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
  const owned = Boolean(issue.assigneeAgentId || issue.assigneeUserId);
  const s = issue.status;
  const canary = isB10StuckCanary(issue);
  // F16: the weekly lounge is intentionally unassigned and long-lived; never a work-stall alert.
  if (typeof issue.title === 'string' && issue.title.startsWith(LOUNGE_PREFIX)) return { action: null };
  const reassignEnabled = options.stuckReassignEnabled !== false;
  const reassignCount = Number(state?.reassignments?.[issue.id]?.count || 0);

  if (runTimedOut(lastRunByIssue.get(issue.id))) return { action: 'escalate', reason: 'run_timed_out' };
  if (queueUnclaimed(lastRunByIssue.get(issue.id))) return { action: 'escalate', reason: 'queue_unclaimed' };

  // Parked because its agent ran out of usage: hand it to an agent that has some. Never raised to josh while it waits.
  if (usageParked(issue) && limited(agent) && !issue.assigneeUserId && issue.visibility !== 'private') {
    return reassignEnabled && !reassignCount && workingAgentsMode() === 'on' && agent.status !== 'paused'
      ? { action: 'reassign', reason: 'allowance_unavailable' } : { action: null };
  }
  if (s === 'blocked') {
    const limit = freshnessEnabled(process.env) ? STALE_HOURS.blockedFresh : STALE_HOURS.blocked;
    return age >= limit ? { action: 'escalate', reason: `blocked_over_${limit}h` } : { action: null };
  }
  if (s === 'in_review') return age >= STALE_HOURS.inReview ? { action: 'escalate', reason: 'in_review_over_24h' } : { action: null };
  if (s === 'backlog') {
    // Owned backlog is parked by design (mirrors, Josh's list); only ownerless backlog goes stale.
    if (freshnessEnabled(process.env)) {
      // JOSA-871: trackers and future revisit= dates are skipped; the rest is listed once a week (Monday),
      // not escalated item by item.
      if (owned || backlogExempt(issue, nowMs) || age < STALE_HOURS.backlogUnowned) return { action: null };
      return { action: 'backlog_digest', reason: 'unowned_backlog_over_24h' };
    }
    return !owned && age >= STALE_HOURS.backlogUnowned ? { action: 'escalate', reason: 'unowned_backlog_over_24h' } : { action: null };
  }
  if (s !== 'todo' && s !== 'in_progress') return { action: null };
  if (options.planHoldEnabled && !canary && owned && onPlan(issue, nowMs)) return { action: null }; // F104: on plan, next milestone in the future
  if (!owned) {
    if (canary && reassignEnabled && issue.visibility !== 'private') {
      if (reassignCount >= STALE_HOURS.maxReassigns) {
        return { action: 'escalate', reason: `b10_gate_stuck_canary_after_${STALE_HOURS.maxReassigns}_reassignments` };
      }
      return { action: 'reassign', reason: 'b10_gate_stuck_canary(unassigned)' };
    }
    return age >= STALE_HOURS.todoUnowned ? { action: 'escalate', reason: 'unassigned_todo_over_4h' } : { action: null };
  }
  if (!issue.assigneeAgentId) return { action: null }; // Josh's own task: listed in the digest, never nagged.

  const name = String(agent?.name || '').trim().toLowerCase();
  const safeName = sanitizeAgentLabel(name, 'unknown');
  if (agent && SELF_POLLING_AGENT_NAMES.has(name) && agent.status !== 'paused' && agent.status !== 'error') {
    if (issue.visibility === 'private') return age >= STALE_HOURS.ownerCannotRun ? { action: 'escalate', reason: `private_task_agent_cannot_run(${safeName})` } : { action: null };
    return age >= STALE_HOURS.ownerCannotRun ? { action: 'escalate', reason: `self_polling_owner_idle(${safeName})` } : { action: null };
  }
  if (limited(agent)) {
    if (s !== 'todo' || issue.startedAt || issue.visibility === 'private' || !reassignEnabled ||
        workingAgentsMode() !== 'on' || agent.status === 'paused') return { action: null };
    return { action: 'reassign', reason: 'allowance_unavailable' };
  }
  const ownerCannotRun = Boolean(agent && (agent.status === 'paused' || agent.status === 'error' || NO_REWAKE_AGENT_NAMES.has(name)));
  // Agents are never woken on private tasks (Paperclip skips those wakes), so such a task needs Josh.
  const runnable = agent && issue.visibility !== 'private' && ['idle', 'running', 'active'].includes(agent.status) && !NO_REWAKE_AGENT_NAMES.has(name);
  if (!runnable) {
    if (issue.visibility !== 'private' && ownerCannotRun && reassignEnabled) {
      const threshold = canary ? 0 : STALE_HOURS.ownerCannotRunReassign;
      if (age < threshold) return { action: null };
      const statusTag = agent.status === 'paused' || agent.status === 'error' ? agent.status : 'no_rewake';
      if (reassignCount >= STALE_HOURS.maxReassigns) {
        return { action: 'escalate', reason: `owner_cannot_run_after_${STALE_HOURS.maxReassigns}_reassignments(${safeName}:${statusTag})` };
      }
      return { action: 'reassign', reason: canary ? `b10_gate_stuck_canary(${safeName}:${statusTag})` : `owner_cannot_run(${safeName}:${statusTag})` };
    }
    return age >= STALE_HOURS.ownerCannotRun ? { action: 'escalate', reason: issue.visibility === 'private' ? `private_task_agent_cannot_run(${safeName})` : `owner_cannot_run(${safeName}:${agent?.status || 'missing'})` } : { action: null };
  }
  if (canary && reassignEnabled && reassignCount === 0) {
    if (agent.status === 'running' && issue.executionLockedAt) return { action: null };
    return { action: 'reassign', reason: `b10_gate_stuck_canary(${safeName}:${agent.status})` };
  }
  if (age < STALE_HOURS.rewakeAfter) return { action: null };
  if (agent.status === 'running' && issue.executionLockedAt) return { action: null }; // live run on it now
  const rw = state.rewakes?.[issue.id] || { count: 0, lastAt: 0 };
  if (rw.count >= STALE_HOURS.maxRewakes) return { action: 'escalate', reason: 'no_progress_after_3_rewakes' };
  if (nowMs - (rw.lastAt || 0) < STALE_HOURS.rewakeEvery * HOUR_MS) return { action: null };
  return { action: 'rewake', reason: 'stale_agent_work' };
}

export function hasAssigneeProofSinceCheckout(issue, activity, comments) {
  return Boolean(checkAssigneeProof(issue, activity, comments));
}

// null means the latest checkout cannot be established, not that proof is absent.
function checkAssigneeProof(issue, activity, comments) {
  if (issue.status !== 'blocked' || !issue.assigneeAgentId) return false;
  const boardRuns = [issue.executionRunId, issue.checkoutRunId].filter(id => id != null);
  const checkouts = [];
  const addCheckout = (at, ...ids) => checkouts.push([typeof at === 'string' ? Date.parse(at) : NaN, ids.filter(id => id != null)]);
  if (issue.executionLockedAt != null || boardRuns.length) addCheckout(issue.executionLockedAt, ...boardRuns);
  for (const event of activity) {
    if (event?.action === 'issue.checked_out') addCheckout(event.createdAt, event.details?.checkoutRunId, event.runId);
    // A status change can clear the checkout and record its old lock timestamp.
    const changes = event?.details?.changes;
    const previous = event?.details?._previous;
    const times = [changes?.executionLockedAt?.from, previous?.executionLockedAt].filter(at => at != null);
    const ids = [previous?.checkoutRunId, changes?.checkoutRunId?.from].filter(id => id != null);
    for (const at of times) addCheckout(at, ...ids);
    if (!times.length && ids.length) addCheckout(null, ...ids);
  }
  if (!checkouts.length) return false;
  if (checkouts.some(([at]) => !Number.isFinite(at))) return null;
  const lastCheckout = checkouts.reduce((max, [at]) => Math.max(max, at), -Infinity);
  if (Date.parse(issue.createdAt) > lastCheckout) return null;
  const latest = checkouts.filter(([at]) => at === lastCheckout);
  // An unidentified latest checkout may be a different run, even when its timestamp ties the board lock.
  if (latest.some(([, ids]) => !ids.length)) return null;
  const runs = new Set(latest.flatMap(([, ids]) => ids));
  if (runs.size !== 1) return null;
  const [runId] = runs;
  if (typeof runId !== 'string' || !runId.trim() || boardRuns.some(id => id !== runId)) return null;
  // Like the stored-proof close (#27/#48), a reassignment also starts a new assignment.
  const newest = commentsSinceCheckout(issue, activity, comments).filter(comment => {
    const authors = [comment?.authorAgentId, comment?.derivedAuthorAgentId].filter(id => id != null);
    const origins = [comment?.createdByRunId, comment?.derivedCreatedByRunId].filter(id => id != null);
    return !comment?.deletedAt && !comment?.authorUserId && authors.length && authors.every(id => id === issue.assigneeAgentId) &&
      origins.length && origins.every(id => id === runId) && Date.parse(comment.createdAt) >= lastCheckout;
  }).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return newest.length > 0 && newest.filter(comment => Date.parse(comment.createdAt) === Date.parse(newest[0].createdAt))
    .every(comment => assignmentCompletionEvidence(comment.body, issue, lastCheckout, runId)) ? runId : false;
}

export { completeProofList };

export function staleDigestLists(issues, nowMs) {
  const stale = issues
    .filter((i) => i.assigneeAgentId && ['todo', 'in_progress'].includes(i.status))
    .map((i) => ({ identifier: i.identifier || i.id, age: hoursSince(i.updatedAt || i.createdAt, nowMs) }))
    .filter((i) => Number.isFinite(i.age) && i.age >= 48)
    .sort((a, b) => b.age - a.age);
  return {
    stale48h: stale.map((i) => i.identifier),
    stale72h: stale.filter((i) => i.age >= 72).map((i) => i.identifier),
    stale7d: stale.filter((i) => i.age >= 168).map((i) => i.identifier),
  };
}

// JOSA-1099: dry-run owner suggestions for open tasks with no owner. Reads only; never assigns or writes.
// Keywords match whole words (case-insensitive), so "testing" does NOT match "test" and "PR" does not match "primary".
// Rules are checked in order; the first rule whose agent is idle/running wins. Output never contains titles.
export const OWNER_SUGGESTION_RULES = [
  { name: 'code_pr_test', agent: 'codex', words: ['code', 'pr', 'test'] },
  { name: 'pc_windows_outlook_local', agent: 'hermes-local', words: ['pc', 'windows', 'outlook', 'local'] },
  { name: 'coordination_paperclip_cloud_vm', agent: 'hermes-cloud', words: ['coordination', 'paperclip', 'cloud', 'vm'] },
  { name: 'browser_site_phone', agent: 'openclaw-cloud', words: ['browser', 'site', 'phone'] },
];
export const OWNER_SUGGESTION_DEFAULT = { name: 'default', agent: 'hermes-cloud' };
const OWNER_SUGGESTION_STATUSES = new Set(['idle', 'running']);

function matchesWholeWord(text, words) {
  const tokens = new Set(String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return words.some((word) => tokens.has(word));
}

export function suggestOwnersForUnownedTasks(issues, agentsById, deferredProjectIds = new Set()) {
  const available = new Map();
  for (const agent of agentsById?.values?.() ?? []) {
    const name = String(agent?.name || '').trim().toLowerCase();
    if (!name || !OWNER_SUGGESTION_STATUSES.has(String(agent.status || '').trim().toLowerCase())) continue;
    if (!available.has(name)) available.set(name, sanitizeAgentLabel(agent.name));
  }
  const suggestions = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue?.id || !OPEN_STATUSES.includes(issue.status)) continue;
    if (issue.assigneeAgentId || issue.assigneeUserId) continue;
    if (issue.projectId && deferredProjectIds.has(issue.projectId)) continue;
    const text = `${issue.title ?? ''} ${issue.description ?? ''}`;
    const matched = OWNER_SUGGESTION_RULES.filter((rule) => matchesWholeWord(text, rule.words));
    const pick = [...matched, OWNER_SUGGESTION_DEFAULT].find((rule) => available.has(rule.agent));
    suggestions.push(pick
      ? { id: issue.id, suggested: available.get(pick.agent), rule: pick.name }
      : { id: issue.id, suggested: null, reason: 'no_available_agent' });
  }
  return suggestions;
}

const KEY_WARNING_DAYS = [14, 7, 3, 1, 0];

/**
 * Worker sign-in keys that are close to running out, each reported once at 14, 7, 3 and 1 days and once when it has run out.
 * Reads seat names and expiry dates only: no key, hash or id is returned. `next` is the saved memory, `lines` what is new.
 */
export function keyExpiryWarnings(store, prev = {}, nowMs = Date.now()) {
  const next = { seen: false, sent: {} };
  const lines = [];
  const seenBefore = Boolean(prev.seen);
  if (!store.hasKeys() || store.loadError) {
    // Only a file that could be read before is worth an alert: say so once, until it can be read again.
    if (seenBefore && !prev.unreadable) lines.push('The list of Paperclip worker keys can no longer be read, so their end dates are not being watched.');
    return { lines, next: { seen: seenBefore, sent: prev.sent || {}, unreadable: seenBefore } };
  }
  next.seen = true;
  const live = store.keys.filter((k) => !k.revoked)
    .map((k) => ({ seat: `${k.profile === 'cloud' || k.profile === 'coder' ? k.profile : 'PC'} worker${k.agent && k.agent !== '*' ? ` (${k.agent})` : ''}`, exp: Date.parse(k.expiresAt || '') }));
  for (const { seat, exp } of live) {
    const id = `${seat}|${exp}`;
    if (!Number.isFinite(exp)) {
      if (!prev.sent?.[id]) lines.push(`The ${seat} key has no end date, so Paperclip refuses it.`);
      next.sent[id] = 'no-date';
      continue;
    }
    const stage = KEY_WARNING_DAYS.findLast((days) => exp - nowMs <= days * DAY_MS);
    if (stage === undefined) continue;
    // A key that has run out needs nothing once the same seat has a longer-lived one. Before then it may still be in use.
    if (stage === 0 && live.some((o) => o.seat === seat && o.exp > nowMs)) continue;
    next.sent[id] = stage;
    if (prev.sent?.[id] !== undefined && prev.sent[id] <= stage) continue;
    const at = toAwstParts(exp);
    const when = `${at.dateStr} ${String(at.hour).padStart(2, '0')}:${String(at.minute).padStart(2, '0')} Perth`;
    lines.push(stage === 0
      ? `The ${seat} key ran out at ${when}. Jobs that use it have stopped.`
      : `The ${seat} key runs out at ${when}, in ${Math.ceil((exp - nowMs) / DAY_MS)} day(s). Jobs that use it stop then.`);
  }
  return { lines, next };
}

const OPENCLAW_GUARDS_FILE = '/var/lib/paperclip-worker/openclaw-guards.json'; // the cloud worker's own home
const GUARD_WAIT_MS = 15 * 60 * 1000;

/**
 * What to say about the OpenClaw safety-guard check that jobs save. One message per outage, plus one when it clears.
 * A guard named as missing is news at once; "could not confirm" only when a later check, or 15 minutes of checks, agree.
 * `next` is the saved memory: use it once `text` has been sent, or straight away when there is no text.
 */
export function openclawGuardNotice(file, prev = {}, nowMs = Date.now()) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    return { report: { read: false, reason: error?.code || 'damaged' }, text: null, next: prev };
  }
  const [since, at] = [Date.parse(saved?.since), Date.parse(saved?.at)];
  if (!Number.isFinite(since) || !Number.isFinite(at) || (saved.alert !== null && typeof saved.alert !== 'string')) {
    return { report: { read: false, reason: 'damaged' }, text: null, next: prev };
  }
  const perth = (ms) => {
    const t = toAwstParts(ms);
    const clock = `${t.hour % 12 || 12}:${String(t.minute).padStart(2, '0')} ${t.hour < 12 ? 'am' : 'pm'}`;
    return `${clock}${t.dateStr === toAwstParts(nowMs).dateStr ? '' : ` on ${t.dateStr}`} Perth`;
  };
  const names = (saved.alert?.match(/safety guard\(s\): (.+)\.$/)?.[1].split(', ') ?? []).filter((id) => /^[a-z0-9-]{1,60}$/.test(id));
  const sent = prev.sent ?? [];
  const report = { read: true, state: saved.alert === null ? 'ok' : names.join(', ') || 'unconfirmed', checkedAt: saved.at };
  if (saved.alert === null) {
    return { report, next: {}, text: sent.length ? `OpenClaw's safety guards were all loaded at the last check, ${perth(at)}.` : null };
  }
  const old = nowMs - at > HOUR_MS;
  const tail = old ? `No job has checked since ${perth(at)}, so this may have changed.` : `Jobs are still running. Last checked ${perth(at)}.`;
  if (names.length) {
    if (names.every((id) => sent.includes(id))) return { report, text: null, next: { sent } };
    return { report, next: { sent: [...new Set([...sent, ...names])] },
      text: `OpenClaw ${old ? 'was' : 'is'} running without ${names.length > 1 ? 'safety guards' : 'a safety guard'} (${names.join(', ')}) ${old ? 'from' : 'since'} ${perth(since)}. ${tail}` };
  }
  if (sent.length) return { report, text: null, next: { sent } };
  const first = prev.wait?.since === saved.since ? prev.wait : { since: saved.since, at: saved.at };
  if (at - since < GUARD_WAIT_MS && first.at === saved.at) return { report, text: null, next: { wait: first } };
  return { report, next: { sent: ['unconfirmed'] },
    text: `Could not confirm that OpenClaw's safety guards are loaded, ${old ? 'from' : 'since'} ${perth(since)}. OpenClaw may be slow or unreachable. ${tail}` };
}

/**
 * One message when the OpenClaw version saved by its jobs changes, in either direction. The first version seen is only
 * remembered. `next` is the version to remember: use it once `text` has been sent, or straight away when there is none.
 */
export function openclawVersionNotice(file, prev = null) {
  let version;
  try { version = JSON.parse(fs.readFileSync(file, 'utf8'))?.version; } catch { /* reported with the guards */ }
  if (typeof version !== 'string' || !/^\d[0-9A-Za-z.+-]{0,39}$/.test(version)) return { text: null, next: prev };
  return { next: version, text: prev && prev !== version
    ? `OpenClaw's version changed from ${prev} to ${version}. If nobody planned an update, ask Claude in the main chat to check it.` : null };
}

export function formatEscalationAlert(items) {
  const agentItems = items.filter((it) => String(it.identifier || '').startsWith('agent ')).length;
  const taskItems = items.length - agentItems;
  const head = [taskItems ? `${taskItems} task(s) going stale` : '', agentItems ? `${agentItems} agent change(s)` : ''].filter(Boolean).join(', ');
  const lines = [`⏳ Paperclip: ${head} need you`];
  for (const it of items.slice(0, 15)) {
    lines.push(`• ${it.identifier}: ${redactForStoreSend(it.title || '(untitled)').slice(0, 90)} (${it.reason})`);
  }
  if (items.length > 15) lines.push(`… and ${items.length - 15} more`);
  return lines.join('\n');
}

// Waiting, unowned or unassigned tasks are for the agents to pick up, so Josh gets one line a day with a count.
// A first notice whose title touches safety, backups, keys or an approval is still sent by name.
const ROUTINE_STALE = /^(?:blocked|unowned_backlog|unassigned_todo)_over_\d+h$/;
const NOT_ROUTINE = /safe|secur|guard|backup|restor|emergency|e-?stop|estop|approv|sign.?off|patient|clinical|\bphi\b|\bkeys?\b|password|credential|secret|leak|breach|payment|outage|\bdown\b/i;
export const isRoutineStale = (item) => ROUTINE_STALE.test(String(item?.reason ?? '')) &&
  (item.repeat === true || !NOT_ROUTINE.test(String(item.title ?? '')));

export function routineStaleLine(items) {
  const latest = new Map(items.map((it) => [it.identifier, it])); // the same task may be held more than once
  const count = (part) => [...latest.values()].filter((it) => String(it.reason).startsWith(part)).length;
  const blocked = count('blocked');
  const unowned = latest.size - blocked;
  const parts = [blocked ? `${blocked} blocked` : '', unowned ? `${unowned} without an owner` : ''].filter(Boolean).join(' and ');
  return `📋 Paperclip tasks waiting: ${parts}. For information only. The list is in Paperclip.`;
}

/** Send one Telegram message using the VM's notify env. Returns {sent, error}. */
export function sendTelegram(text, env = process.env) {
  const token = env.PAPERCLIP_NOTIFY_TELEGRAM_TOKEN;
  const chatId = env.PAPERCLIP_NOTIFY_TELEGRAM_CHAT;
  if (!token || !chatId) return Promise.resolve({ sent: false, error: 'notify_not_configured' });
  const body = JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 3900), disable_web_page_preview: true });
  return new Promise((resolve) => {
    const req = https.request(
      // family 4: the VM has no IPv6 route and Node otherwise times out on Telegram's AAAA record.
      { hostname: 'api.telegram.org', family: 4, method: 'POST', path: `/bot${token}/sendMessage`, timeout: 15000,
        headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 200 ? { sent: true } : { sent: false, error: `telegram_http_${res.statusCode}` }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ sent: false, error: e.message === 'timeout' ? 'telegram_timeout' : 'telegram_error' }));
    req.write(body);
    req.end();
  });
}

function retryMs(value, fallback) {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function isTransientPaperclipError(error) {
  const codes = [error?.code, error?.cause?.code, error?.name, error?.cause?.name];
  if (codes.some((code) => TRANSIENT_PAPERCLIP_ERROR_CODES.has(code))) return true;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network|timeout/i.test(error?.message ?? '');
}

// 4xx is a real refusal (auth, missing route) and must fail immediately. 5xx, a missing body, or a
// 2xx/3xx reply that is not an issue list is treated as Paperclip still starting or the proxy upstream
// being down.
function isTransientIssuesResponse(res) {
  if (!res) return true;
  if (res.statusCode >= 500) return true;
  if (res.statusCode >= 400) return false;
  return !(Array.isArray(res.json) || Array.isArray(res.json?.issues));
}

function httpJson(host, port, method, reqPath, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }
    // This deadline covers connect, headers and the full body, even if it keeps dripping.
    const signal = AbortSignal.timeout(timeoutMs);
    const req = http.request({ hostname: host, port, method, path: reqPath, headers: reqHeaders, signal }, (res) => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // ignore
        }
        resolve({ statusCode: res.statusCode || 500, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}


const ALERT_CLEAR_MS = 30 * 60 * 1000;
const AGENT_ERROR_TITLE = /^\s*Agent in error:\s*(.+?)\s*$/i;

// Stale execution-lock reconciler (19 Dec 2026). A run that ended without releasing its issue leaves
// checkoutRunId/executionRunId set, and the board then refuses close/cancel with HTTP 409 "an agent
// currently owns execution". Upstream Paperclip treats these statuses (and a missing run) as stale:
// server/src/services/issues.ts TERMINAL_HEARTBEAT_RUN_STATUSES and heartbeatRunIsTerminalOrMissing.
export const STALE_LOCK_MIN_AGE_MS = 30 * 60 * 1000;
export const STALE_LOCK_MAX_RELEASES_PER_PASS = 10;
export const STALE_LOCK_TERMINAL = new Set(['succeeded', 'completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'timed_out']);
const LOCK_FIELDS = ['checkoutRunId', 'executionRunId', 'executionLockedAt', 'executionAgentId', 'checkedOutBy',
  'assigneeAgentId', 'assigneeUserId', 'status'];

export function staleLockReleaseEnabled(options = {}, env = process.env) {
  const raw = options.staleLockRelease ?? env.PAPERCLIP_STALE_LOCK_RELEASE ?? 'on';
  return !['off', '0', 'false', 'no'].includes(String(raw).trim().toLowerCase());
}

function lockRunIds(issue) {
  return [...new Set([issue.checkoutRunId, issue.executionRunId].filter((id) => typeof id === 'string' && id))];
}

function runEndedMs(run) {
  for (const key of ['finishedAt', 'completedAt', 'endedAt', 'updatedAt']) {
    const ms = trustedTimestamp(run?.[key]);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

// Queued-run holds (19 Dec 2026). A task assigned to an agent that is at its concurrency cap gets a heartbeat
// run in status `queued` (cause agent_at_capacity) that has never started. While it exists, Paperclip refuses
// any assignee change with 409 MCP_ACTIVE_EXECUTION, although the issue carries no lock fields, so the
// stale-lock pass above never sees it. A board takeover can precede the queued run. For open tasks,
// cancel the hold and unassign only while the takeover still stands. Done tasks only need cancellation.
// Results: report.queuedHolds.
export const QUEUED_HOLD_MAX_RELEASES_PER_PASS = 10;
export const QUEUED_HOLD_MARKER = /^\s*TAKEN IN-THREAD\b/i;
const BOARD_HAND_BACK = /\b(?:hand(?:ed|ing)? (?:it |this |the task )?back|reassign(?:ed|ing)?|reopen(?:ed|ing)? for|please (?:run|resume|continue|start|take over)|you (?:can|should) (?:run|resume|continue|start|take over))\b/i;
export const QUEUED_HOLD_BACKLOG_COUNT = 10;
export const QUEUED_HOLD_BACKLOG_AGE_MIN = 60;
const QUEUED_HOLD_MAX_ISSUES_SCANNED = 300;
// Run reads added on top of the todo/backlog scan: at most this many in-progress and this many done tasks.
const QUEUED_HOLD_MAX_EXTRA_READS = 10;
const QUEUED_HOLD_DONE_WINDOW_MS = DAY_MS;
const QUEUED_HOLD_RECEIPT = /^Released a queued-run hold \(sweeper\): cancelled never-started queued run [\w-]+(?:, [\w-]+)* after a board note that the task was taken over in-thread\. The assignee was cleared; status is unchanged\.$/;
const STALE_LOCK_RECEIPT = /^Released a stale execution lock \(sweeper\): [^\n]+ with no live run or worker lease on this issue\. Assignee and status are unchanged\.$/;
// A status prefix alone cannot authorize a release. Accept only complete,
// declarative progress reports. Any extra instruction keeps the hold.
const COUNT_WORD = String.raw`(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)`;
const FILE_PROGRESS = new RegExp(String.raw`^${COUNT_WORD} of ${COUNT_WORD} files? (?:is|are) (?:finished|complete|done)\.?$`, 'i');
const CHECK_PROGRESS = /^(?:PR #?\d+ (?:opened|merged), )?checks (?:are green|passed)\.?$/i;
function isHarmlessBoardNote(body) {
  if (QUEUED_HOLD_RECEIPT.test(body) || STALE_LOCK_RECEIPT.test(body)) return true;
  const note = body.trim();
  if (/^I(?: am|['\u2019]m) still (?:on|working on) this in-thread\.?$/i.test(note)) return true;
  if (/^\[PROOF\] command="node --test" exit_code=0$/.test(note)) return true;
  const status = /^(?:progress|status|update|evidence|fyi) *[:\u2013-] *(.+)$/i.exec(note);
  return Boolean(status && (FILE_PROGRESS.test(status[1]) || CHECK_PROGRESS.test(status[1])));
}

export function queuedHoldReleaseEnabled(options = {}, env = process.env) {
  const raw = options.queuedHoldRelease ?? env.PAPERCLIP_QUEUED_HOLD_RELEASE ?? 'on';
  return !['off', '0', 'false', 'no'].includes(String(raw).trim().toLowerCase());
}

const isNeverStartedQueued = (run) => run?.status === 'queued' && run.startedAt === null;
const isAtCapacityRun = (run) => isNeverStartedQueued(run) && run.execution?.cause === 'agent_at_capacity';

// Read-only per-agent summary. Ids and numbers only, never titles.
export function queuedHoldReport(queuedRuns, nowMs) {
  const byAgent = new Map();
  for (const run of queuedRuns) {
    const agentId = run.agentId ?? run.execution?.agentQueue?.agentId;
    if (!agentId) continue;
    const entry = byAgent.get(agentId) ?? { agentId, ids: new Set(), runningCount: null, maxConcurrentRuns: null, reportedQueued: 0, oldestMs: Infinity };
    entry.ids.add(run.runId ?? run.id);
    const q = run.execution?.agentQueue ?? {};
    if (Number.isFinite(q.runningCount)) entry.runningCount = q.runningCount;
    if (Number.isFinite(q.maxConcurrentRuns)) entry.maxConcurrentRuns = q.maxConcurrentRuns;
    if (Number.isFinite(q.queuedCount)) entry.reportedQueued = Math.max(entry.reportedQueued, q.queuedCount);
    const created = Date.parse(run.createdAt);
    if (Number.isFinite(created)) entry.oldestMs = Math.min(entry.oldestMs, created);
    byAgent.set(agentId, entry);
  }
  return [...byAgent.values()].map((e) => {
    const queuedCount = Math.max(e.ids.size, e.reportedQueued);
    const oldestAgeMinutes = Number.isFinite(e.oldestMs) ? Math.max(0, Math.floor((nowMs - e.oldestMs) / 60000)) : null;
    return { agentId: e.agentId, queuedCount, runningCount: e.runningCount, maxConcurrentRuns: e.maxConcurrentRuns, oldestAgeMinutes,
      backlog: queuedCount >= QUEUED_HOLD_BACKLOG_COUNT || (oldestAgeMinutes ?? 0) >= QUEUED_HOLD_BACKLOG_AGE_MIN };
  }).sort((a, b) => a.agentId < b.agentId ? -1 : 1);
}

// The only run holds are never-started queued runs (finished runs do not hold).
function onlyQueuedHolds(runs) {
  const live = runs.filter((r) => !STALE_LOCK_TERMINAL.has(r?.status));
  return live.length > 0 && live.every(isNeverStartedQueued) ? live : null;
}

function boardTakeoverHold(response) {
  const comments = completeProofList(response, 'comments');
  if (!comments || comments.some(c => !c || typeof c !== 'object' || Array.isArray(c))) {
    return 'comments_unavailable';
  }
  const board = comments.filter(c => !c.deletedAt && c.authorType !== 'system' && !c.authorAgentId && !c.derivedAuthorAgentId);
  if (board.some(c => typeof c.authorUserId !== 'string' || !c.authorUserId.trim())) {
    return 'comments_unavailable';
  }
  if (board.some(c => !Number.isFinite(Date.parse(c.createdAt)) || typeof c.body !== 'string')) {
    return 'board_followup_unclear';
  }
  const markers = board.filter(c => QUEUED_HOLD_MARKER.test(c.body));
  if (!markers.length) return 'no_board_takeover_marker';
  const latestMarker = Math.max(...markers.map(c => Date.parse(c.createdAt)));
  for (const comment of board) {
    if (Date.parse(comment.createdAt) < latestMarker) continue;
    if (BOARD_HAND_BACK.test(comment.body)) return 'board_hand_back';
  }
  // A board comment that cannot be ordered before the takeover might change who owns the work.
  // Ignore the sweeper's own receipts (posted with the board credential) and plain status notes.
  const followup = board.some(c => Date.parse(c.createdAt) >= latestMarker &&
    !QUEUED_HOLD_MARKER.test(c.body) && !isHarmlessBoardNote(c.body));
  return followup ? 'board_followup_unclear' : null;
}

export function logQueuedHolds(holds, log = console.log) {
  if (!holds) return;
  const line = (entry) => log(`[paperclip-sweeper] queuedHolds ${JSON.stringify(entry)}`);
  for (const { issueId, reason } of [...holds.held, ...holds.failures]) line({ issueId, reason });
  for (const { issueId, runIds } of holds.released) {
    for (const runId of runIds) line({ issueId, runId, reason: 'released' });
  }
  if (holds.error) line({ reason: 'pass_failed' });
}

// Bounded-parallel map: at most `limit` calls in flight, results in input order. Reads only; writes stay serial.
export const READ_CONCURRENCY = 5;
export async function mapLimit(items, limit, fn) {
  const list = Array.from(items);
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      results[i] = await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), list.length) }, worker));
  return results;
}

// Most recent done issues checked for [PROOF] comments per pass; the rest are counted, not read.
export const HYGIENE_MAX_DONE_COMMENT_CHECKS = 150;

export async function runQueuedHoldPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, commentCache = null,
  doneIssues = [], queuedIds = new Set() }) {
  const qh = report.queuedHolds = { enabled: queuedHoldReleaseEnabled(options), report: [], released: [], held: [], failures: [] };
  try {
    const cap = Number.isInteger(options.queuedHoldMaxReleases) && options.queuedHoldMaxReleases >= 0
      ? options.queuedHoldMaxReleases : QUEUED_HOLD_MAX_RELEASES_PER_PASS;
    const held = (issue, reason) => qh.held.push({ issueId: issue.id, reason });
    // Tasks whose queued run the company run feed already shows come first within each small cap.
    const knownFirst = (a, b) => Number(queuedIds.has(b.id)) - Number(queuedIds.has(a.id));
    const owned = issues.filter((i) => i.assigneeAgentId);
    // A locked task cannot be released, so it is reported when known to be queued but never read.
    for (const i of owned) {
      if (['todo', 'backlog', 'in_progress'].includes(i.status) && executionLocked(i) && queuedIds.has(i.id)) held(i, 'execution_locked');
    }
    const free = owned.filter((i) => !executionLocked(i));
    const recentDone = doneIssues.filter((i) => i.status === 'done' && !executionLocked(i) &&
      (queuedIds.has(i.id) || nowMs - Date.parse(i.completedAt) <= QUEUED_HOLD_DONE_WINDOW_MS));
    const scanned = [
      ...free.filter((i) => ['todo', 'backlog'].includes(i.status)).slice(0, QUEUED_HOLD_MAX_ISSUES_SCANNED),
      ...free.filter((i) => i.status === 'in_progress').sort(knownFirst).slice(0, QUEUED_HOLD_MAX_EXTRA_READS),
      ...recentDone.sort((a, b) => knownFirst(a, b) || (Date.parse(b.completedAt) || 0) - (Date.parse(a.completedAt) || 0))
        .slice(0, QUEUED_HOLD_MAX_EXTRA_READS),
    ];
    const candidates = [];
    const allQueued = [];
    const runResponses = await mapLimit(scanned, READ_CONCURRENCY,
      (issue) => call('GET', `/api/issues/${encodeURIComponent(issue.id)}/runs`).catch(() => null));
    for (const [index, issue] of scanned.entries()) {
      const runs = completeProofList(runResponses[index], 'runs');
      if (!runs || runs.some(run => typeof run?.status !== 'string')) {
        held(issue, 'runs_unavailable');
        continue;
      }
      const atCap = runs.filter(isAtCapacityRun);
      allQueued.push(...atCap);
      if (runs.some(run => run.status === 'queued')) candidates.push({ issue, runs });
    }
    qh.report = queuedHoldReport(allQueued, nowMs);
    if (!qh.enabled) return;
    let stopped = false;
    // The cap counts every issue whose runs we try to cancel, not only clean releases, so a pass whose
    // unassigns keep failing still cancels runs on at most `cap` issues.
    let attempted = 0;
    for (const { issue, runs } of candidates) {
      if (stopped) break;
      if (trackingOnly(issue)) { held(issue, 'tracking_only'); continue; }
      const holds = onlyQueuedHolds(runs);
      if (!holds) { held(issue, 'run_started_or_other_hold'); continue; }
      if (!holds.every(isAtCapacityRun)) { held(issue, 'queued_cause_not_agent_at_capacity'); continue; }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const done = issue.status === 'done';
      const readBoardHold = async () => {
        if (done) return null;
        const response = await call('GET', `${route}/comments`).catch(() => null);
        commentCache?.set(issue.id, response);
        return boardTakeoverHold(response);
      };
      const boardHold = await readBoardHold();
      if (boardHold) { held(issue, boardHold); continue; }
      if (dryRun) { held(issue, 'dry_run'); continue; }
      if (attempted >= cap) { held(issue, 'release_cap_reached'); continue; }
      const fail = (reason) => qh.failures.push({ issueId: issue.id, reason });
      if (!writerKey) { fail('writer credential required'); continue; }
      if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }
      const remaining = new Set(holds.map(r => r.runId ?? r.id));
      if (remaining.size !== holds.length || [...remaining].some(id => typeof id !== 'string' || !id)) {
        held(issue, 'run_id_unavailable'); continue;
      }
      const cancelled = [];
      for (const runId of remaining) {
        // Re-read board intent, issue and runs (last) before every cancel.
        const freshBoardHold = await readBoardHold();
        if (freshBoardHold) { held(issue, freshBoardHold); break; }
        const reread = await call('GET', route).catch(() => null);
        const fresh = reread?.json?.issue ?? reread?.json;
        if (reread?.statusCode !== 200 || fresh?.id !== issue.id) { held(issue, 'issue_state_unavailable'); break; }
        if (fresh.status !== issue.status || fresh.assigneeAgentId !== issue.assigneeAgentId ||
            fresh.assigneeUserId !== issue.assigneeUserId || executionLocked(fresh) || trackingOnly(fresh)) {
          held(issue, 'issue_changed'); break;
        }
        const current = completeProofList(await call('GET', `${route}/runs`).catch(() => null), 'runs');
        const live = current && onlyQueuedHolds(current);
        if (!live || live.length !== remaining.size || new Set(live.map(r => r.runId ?? r.id)).size !== remaining.size ||
            !live.every(r => isAtCapacityRun(r) && remaining.has(r.runId ?? r.id))) {
          held(issue, 'run_state_changed'); break;
        }
        if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; break; }
        if (!cancelled.length) attempted += 1;
        const res = await call('POST', `/api/heartbeat-runs/${encodeURIComponent(runId)}/cancel`).catch(() => null);
        if (!res || res.statusCode < 200 || res.statusCode >= 300) {
          fail(res ? `cancel HTTP ${res.statusCode}` : 'cancel request failed');
          if (res?.statusCode === 401 || res?.statusCode === 403) stopped = true;
          break;
        }
        cancelled.push(runId);
        remaining.delete(runId);
      }
      if (remaining.size) {
        if (cancelled.length) report.pendingReconciliation.push({ issueId: issue.id, action: 'queued_hold_release',
          runId: cancelled.join(','), reason: 'partial_cancel', nextStep: done
            ? 'Some queued runs remain on the completed issue.'
            : 'Some queued runs were cancelled but the assignee was not cleared.' });
        continue;
      }
      if (done) {
        qh.released.push({ issueId: issue.id, runIds: cancelled });
        continue;
      }
      const patched = await call('PATCH', route, { assigneeAgentId: null }).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        fail(patched ? `unassign HTTP ${patched.statusCode}` : 'unassign request failed');
        report.pendingReconciliation.push({ issueId: issue.id, action: 'queued_hold_release', runId: cancelled.join(','),
          reason: 'cancelled_but_not_unassigned', nextStep: 'Runs were cancelled; clear the assignee manually.' });
        if (patched?.statusCode === 401 || patched?.statusCode === 403) stopped = true;
        continue;
      }
      qh.released.push({ issueId: issue.id, runIds: cancelled });
      // Worded so it never contains the marker itself: the writer is a board key, so its own comment would
      // otherwise count as a board takeover note for a run queued just before it was posted.
      const text = redactForStoreSend(`Released a queued-run hold (sweeper): cancelled never-started queued run ${cancelled.join(', ')} ` +
        'after a board note that the task was taken over in-thread. The assignee was cleared; status is unchanged.');
      const posted = await call('POST', `${route}/comments`, { body: text }).catch(() => null);
      if (!posted || posted.statusCode < 200 || posted.statusCode >= 300) {
        fail(posted ? `comment HTTP ${posted.statusCode}` : 'comment request failed');
      }
    }
  } catch (error) {
    qh.error = String(error?.message || error).slice(0, 200);
  }
}

// Close requests (21 Dec 2026). The claude.ai Paperclip connector and agent keys get 409 MCP_ACTIVE_EXECUTION
// (or 403) when they try to close a task that has a queued or running run, so a task the owner wants closed can
// stay open for days. A board user (or an agent named in PAPERCLIP_CLOSE_REQUEST_AGENT_IDS) asks for a close by
// posting a comment whose first line starts `CLOSE-REQUEST: done` or `CLOSE-REQUEST: cancelled`, with a reason.
// The sweeper's board key then sets that status. The board itself stops the issue's active run when the status
// changes; if the PATCH is still refused with 409, live runs are cancelled once and the PATCH retried once.
// A `done` request needs a real [PROOF] line on the task, and clinical tasks or ones waiting on josh are always held.
// A later `CLOSE-REQUEST: keep` from an allowed author withdraws the request. Bounds: issues updated in the last
// 48 h only, at most 120 comment reads and 10 closes per pass, ESTOP stops writes, tracking-only issues are held.
// Switch: PAPERCLIP_CLOSE_REQUEST=off (or options.closeRequest). Results: report.closeRequests.
export const CLOSE_REQUEST_MARKER = /^\s*CLOSE-REQUEST:\s*(done|cancelled|canceled|keep)\b/i;
export const CLOSE_REQUEST_MAX_PER_PASS = 10;
export const CLOSE_REQUEST_MAX_COMMENT_READS = 120;
export const CLOSE_REQUEST_WINDOW_MS = 2 * DAY_MS;
export const CLOSE_REQUEST_DONE_NOTE = /^Closed as (done|cancelled) by the sweeper on a close request/;

export function closeRequestEnabled(options = {}, env = process.env) {
  const raw = options.closeRequest ?? env.PAPERCLIP_CLOSE_REQUEST ?? 'on';
  return !['off', '0', 'false', 'no'].includes(String(raw).trim().toLowerCase());
}

export function closeRequestAgentIds(options = {}, env = process.env) {
  const raw = options.closeRequestAgentIds ?? env.PAPERCLIP_CLOSE_REQUEST_AGENT_IDS ?? '';
  return new Set(String(raw).split(',').map((s) => s.trim()).filter(Boolean));
}

// The newest close request from an allowed author (board user, or a listed agent), or null.
// Returns { status: 'done'|'cancelled', commentId, createdAt } unless the newest request is `keep`.
function latestCloseRequestEntry(comments, allowedAgents = new Set()) {
  const list = Array.isArray(comments) ? comments : Array.isArray(comments?.comments) ? comments.comments : [];
  let newest = null;
  let consumedMs = -Infinity;
  for (const c of list) {
    if (c?.deletedAt || typeof c?.body !== 'string') continue;
    // The sweeper's own close note marks every earlier request as fulfilled, so a task reopened after a close is
    // not closed again by the same old request.
    const board = Boolean(c.authorUserId) && !c.authorAgentId && !c.derivedAuthorAgentId;
    if (CLOSE_REQUEST_DONE_NOTE.test(c.body)) {
      if (!board) continue;
      const doneMs = Date.parse(c.createdAt);
      if (Number.isFinite(doneMs)) consumedMs = Math.max(consumedMs, doneMs);
      continue;
    }
    const agent = Boolean(c.authorAgentId) && allowedAgents.has(c.authorAgentId) &&
      (!c.derivedAuthorAgentId || c.derivedAuthorAgentId === c.authorAgentId);
    if (!board && !agent) continue;
    const firstLine = c.body.split('\n', 1)[0];
    const m = CLOSE_REQUEST_MARKER.exec(firstLine);
    if (!m) continue;
    const ms = Date.parse(c.createdAt);
    if (!Number.isFinite(ms)) continue;
    if (!newest || ms > newest.ms) newest = { ms, word: m[1].toLowerCase(), commentId: c.id ?? null, createdAt: c.createdAt, board };
  }
  if (!newest || newest.word === 'keep' || newest.ms <= consumedMs) return null;
  return { status: newest.word === 'done' ? 'done' : 'cancelled', commentId: newest.commentId, createdAt: newest.createdAt, board: newest.board };
}

export function latestCloseRequest(comments, allowedAgents = new Set()) {
  const entry = latestCloseRequestEntry(comments, allowedAgents);
  if (!entry) return null;
  return { status: entry.status, commentId: entry.commentId, createdAt: entry.createdAt };
}

/**
 * Why the sweeper must not close this freshly read task, or null: only josh closes a clinical task or one of his.
 * His login also makes the test, alert and weekly lounge tasks, so for those only the marks and who holds it decide.
 */
const markedOrHeldByPerson = (issue) => ownerMarks(issue).length > 0 || Boolean(issue.assigneeUserId && !issue.assigneeAgentId);
async function ownerCloseHold(fresh, call, his = markedOrHeldByPerson, options = {}) {
  // Clinical and private tasks are always Josh's to close, and an unread project could be one of those. With agent task
  // ops allowed (the default) the sweeper closes any other task. PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the rest.
  if (fresh.projectId && !fresh.project?.name) return 'project_unavailable';
  if (clinicalOrPrivateMarks(fresh).length > 0) return 'owner_closes_only';
  if (allowAgentTaskOps(options)) return null;
  if (ownerMarks(fresh).length > 0) return 'owner_closes_only';
  if (his(fresh)) return 'owner_closes_only';
  const activity = completeProofList(
    await call('GET', `/api/issues/${encodeURIComponent(fresh.id)}/activity`).catch(() => null), 'activity');
  if (!activity) return 'activity_unavailable';
  return takenFromOwner(fresh, activity) ? 'owner_closes_only' : null;
}

// Notes the automation writes itself. Several carry a [PROOF] line, or an example of one; none proves the work was done.
const AUTOMATION_NOTE = /^\s*(?:Closed (?:as (?:done|cancelled) )?by the (?:sweeper|automation checker)\b|Review verdict recorded:|\[sweeper:no-proof-reopen\])/;
const PROOF_START = /^[ \t]*(?:\[[\w-]+\][ \t]+)?\[PROOF\]/;

// A real [PROOF] line written by someone else since the automation last closed this task.
// A [PROOF] line quoted inside a fenced code block is an example, not proof.
function unfencedLines(body) {
  const out = [];
  let fence = null;
  for (const line of String(body).split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      const [, ticks, rest] = marker;
      if (!fence) {
        // CommonMark: backtick info strings cannot contain backticks (skips inline ```note``` at line start).
        if (ticks[0] === '`' && rest.includes('`')) { out.push(line); continue; }
        fence = ticks;
        continue;
      }
      if (ticks[0] === fence[0] && ticks.length >= fence.length && !rest.trim()) {
        fence = null;
        continue;
      }
      continue;
    }
    if (!fence) out.push(line);
  }
  return out;
}
function hasProofForClose(rows, accept = (line) => textHasValidProof(line).valid, allRows = rows) {
  const liveAll = allRows.filter((c) => !c?.deletedAt && typeof c?.body === 'string');
  const lastClose = Math.max(-Infinity, ...liveAll.filter((c) => AUTOMATION_NOTE.test(c.body) && /^\s*Closed /.test(c.body))
    .map((c) => Date.parse(c.createdAt)).filter(Number.isFinite));
  return rows.filter((c) => !c?.deletedAt && typeof c?.body === 'string')
    .some((c) => !AUTOMATION_NOTE.test(c.body) && Date.parse(c.createdAt) > lastClose &&
      unfencedLines(c.body).some((line) => PROOF_START.test(line) && accept(line)));
}
// Retry-cap auto-closure has no explicit finish request, so it needs assignment-scoped completion proof
// (a preflight, dry-run or diagnostic [PROOF] line keeps the unfinished task visible instead).
function hasCompletionProofForClose(rows, allRows = rows) {
  if (!Array.isArray(rows) || !Array.isArray(allRows)) return false;
  return hasProofForClose(rows, (line) => textHasValidProof(line).valid && isCompletionProof(line.replace(/^[ \t]*\[[\w-]+\][ \t]+(?=\[PROOF\])/, '').trim()), allRows);
}

export async function runCloseRequestPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, commentCache = null }) {
  const cr = report.closeRequests = { enabled: closeRequestEnabled(options), requested: [], closed: [], held: [], failures: [] };
  if (!cr.enabled) return;
  try {
    const allowedAgents = closeRequestAgentIds(options);
    const cap = Number.isInteger(options.closeRequestMaxPerPass) && options.closeRequestMaxPerPass >= 0
      ? options.closeRequestMaxPerPass : CLOSE_REQUEST_MAX_PER_PASS;
    const recent = issues
      .filter((i) => OPEN_STATUSES.includes(i.status) && nowMs - Date.parse(i.updatedAt) <= CLOSE_REQUEST_WINDOW_MS)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, CLOSE_REQUEST_MAX_COMMENT_READS);
    const responses = await mapLimit(recent, READ_CONCURRENCY, async (issue) => {
      const cached = commentCache?.get(issue.id);
      if (cached?.statusCode === 200) return cached;
      const res = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null);
      if (res && commentCache) commentCache.set(issue.id, res);
      return res;
    });
    const held = (issue, reason) => cr.held.push({ issueId: issue.id, reason });
    const fail = (issue, reason) => cr.failures.push({ issueId: issue.id, reason });
    let attempted = 0;
    let stopped = false;
    for (const [index, issue] of recent.entries()) {
      if (stopped) break;
      const res = responses[index];
      if (res?.statusCode !== 200) continue;
      const rows = completeProofList(res, 'comments');
      if (!rows) {
        // A partial comment list could hide a later keep or a fulfilled-request note: hold if any request shows.
        if (latestCloseRequest(res.json, allowedAgents)) held(issue, 'comments_incomplete');
        continue;
      }
      const request = latestCloseRequestEntry(rows, allowedAgents);
      if (!request) continue;
      cr.requested.push({ issueId: issue.id, status: request.status });
      if (trackingOnly(issue)) { held(issue, 'tracking_only'); continue; }
      if (dryRun) { held(issue, 'dry_run'); continue; }
      if (attempted >= cap) { held(issue, 'close_cap_reached'); continue; }
      if (!writerKey) { fail(issue, 'writer credential required'); continue; }
      if (readEstop(estopFile).active) { fail(issue, 'estop_active'); stopped = true; continue; }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const reread = await call('GET', route).catch(() => null);
      const fresh = reread?.json?.issue ?? reread?.json;
      if (reread?.statusCode !== 200 || fresh?.id !== issue.id) { held(issue, 'issue_state_unavailable'); continue; }
      if (!OPEN_STATUSES.includes(fresh.status)) { held(issue, 'already_closed'); continue; }
      if (trackingOnly(fresh)) { held(issue, 'tracking_only'); continue; }
      // josh, 23 Dec 2026: an agent cannot close a clinical task or one that waits on him. Agents share his login
      // through the connector, so a request from a board login is held too: he closes those himself in Paperclip.
      const ownerHold = await ownerCloseHold(fresh, call, ownerClosesOnly, options);
      if (ownerHold) { held(issue, ownerHold); continue; }
      // The sweeper's own proof line below passes the board's check, so a real one must already be on the task.
      // With agent task ops allowed, a proof-free close is accepted (as the guard proxy accepts it).
      const hasProof = hasProofForClose(rows);
      if (request.status === 'done' && !allowAgentTaskOps(options) && !hasProof) { held(issue, 'proof_missing'); continue; }
      if (readEstop(estopFile).active) { fail(issue, 'estop_active'); stopped = true; continue; }
      attempted += 1;
      const baseNote = `Closed as ${request.status} by the sweeper on a close request ` +
        `(comment ${request.commentId ?? 'unknown'}, ${request.createdAt}). Any run still active on this task was stopped.`;
      const safeCommentId = String(request.commentId ?? 'unknown').replace(/\s+/g, '_') || 'unknown';
      const proofLine = request.status === 'done' && request.board && hasProof
        ? `\n\n[PROOF] command=paperclip-sweeper-close-request comment=${safeCommentId} verified_at=${new Date(nowMs).toISOString()}`
        : '';
      const note = redactForStoreSend(baseNote + proofLine);
      const estopNow = () => readEstop(estopFile).active;
      const patch = () => call('PATCH', route, { status: request.status, comment: note }).catch(() => null);
      let result = await patch();
      const cancelledRuns = [];
      if (result?.statusCode === 409) {
        const runs = completeProofList(await call('GET', `${route}/runs`).catch(() => null), 'runs');
        if (!runs) { fail(issue, 'runs_unavailable_after_409'); continue; }
        let cancelOk = true;
        const liveIds = runs.filter((r) => !STALE_LOCK_TERMINAL.has(r?.status)).map((r) => r?.runId ?? r?.id);
        if (liveIds.some((id) => typeof id !== 'string' || !id)) { fail(issue, 'run_id_missing'); continue; }
        for (const runId of [...new Set(liveIds)]) {
          if (estopNow()) { fail(issue, 'estop_active'); stopped = true; cancelOk = false; break; }
          const c = await call('POST', `/api/heartbeat-runs/${encodeURIComponent(runId)}/cancel`).catch(() => null);
          if (!c || c.statusCode < 200 || c.statusCode >= 300) {
            fail(issue, c ? `cancel HTTP ${c.statusCode}` : 'cancel request failed');
            if (c?.statusCode === 401 || c?.statusCode === 403) stopped = true;
            cancelOk = false; break;
          }
          cancelledRuns.push(runId);
        }
        if (cancelOk && estopNow()) { fail(issue, 'estop_active'); stopped = true; cancelOk = false; }
        if (!cancelOk) {
          if (cancelledRuns.length) report.pendingReconciliation.push({ issueId: issue.id, action: 'close_request',
            runId: cancelledRuns.join(','), reason: 'partial_cancel', nextStep: 'Some runs were cancelled but the status was not changed.' });
          continue;
        }
        result = await patch();
      }
      if (!result || result.statusCode < 200 || result.statusCode >= 300) {
        fail(issue, result ? `status HTTP ${result.statusCode}` : 'status request failed');
        if (cancelledRuns.length) report.pendingReconciliation.push({ issueId: issue.id, action: 'close_request',
          runId: cancelledRuns.join(','), reason: 'cancelled_but_not_closed', nextStep: 'Runs were cancelled; set the status manually.' });
        if (result?.statusCode === 401 || result?.statusCode === 403) stopped = true;
        continue;
      }
      const saved = await call('GET', route).catch(() => null);
      const after = saved?.json?.issue ?? saved?.json;
      if (saved?.statusCode !== 200 || after?.status !== request.status) {
        fail(issue, 'status_not_saved');
        if (cancelledRuns.length) report.pendingReconciliation.push({ issueId: issue.id, action: 'close_request',
          runId: cancelledRuns.join(','), reason: 'cancelled_but_close_unconfirmed', nextStep: 'Runs were cancelled; confirm the status.' });
        continue;
      }
      cr.closed.push({ issueId: issue.id, status: request.status, cancelledRuns });
    }
  } catch (error) {
    cr.error = String(error?.message || error).slice(0, 200);
  }
}

// Plan issue I87: Paperclip core can post "disposition repair exhausted" system comments over and over
// (7 in 2 hours on one task). After 3 in 24 hours the issue can be blocked once with a note to the assigned agent.
// Never asks anyone to press Retry and never reassigns.
// Modes (env PAPERCLIP_RETRY_CAP or options.retryCap): report (default: writes nothing, lists candidates), apply
// (blocks at most PAPERCLIP_RETRY_CAP_MAX_PER_RUN, default 3, per run), off (no reads, no writes).
// Cost bound: only issues updated in the last 24 h, at most RETRY_CAP_MAX_COMMENT_READS comment reads per run
// (comments the sweeper already fetched this sweep are reused and not counted), and a time budget of ~45 s.
// Results: report.retryCapped (identifiers actually blocked), report.retryCap (mode, candidates, count, details).
// Undo: `paperclip-sweeper.mjs --retry-cap-undo [--apply]` (see runRetryCapUndo).
export const RETRY_CAP_MARKER = '[retry-cap I87]';
export const RETRY_CAP_UNDO_MARKER = '[retry-cap I87 undo]';
export const RETRY_CAP_COUNT = 3;
export const RETRY_CAP_WINDOW_MS = DAY_MS;
export const RETRY_CAP_MAX_COMMENT_READS = 40;
export const RETRY_CAP_DEFAULT_MAX_PER_RUN = 3;
export const RETRY_CAP_DEFAULT_BUDGET_MS = 45_000;
export const RETRY_CAP_UNDO_MAX_READS = 300;
// Only active looping statuses enter the retry cap: never re-comment on already-blocked issues (a board-key comment
// triggers wake_reason=issue_commented and reopens them) and skip backlog (often unassigned).
export const RETRY_CAP_ELIGIBLE_STATUSES = ['todo', 'in_progress', 'in_review'];

export function retryCapConfig(options = {}, env = process.env) {
  const raw = String(options.retryCap ?? env.PAPERCLIP_RETRY_CAP ?? 'report').trim().toLowerCase();
  const mode = raw === 'apply' || raw === 'off' ? raw : 'report';
  const intOr = (value, fallback, min) => {
    const n = Number(value);
    return value !== undefined && value !== null && value !== '' && Number.isInteger(n) && n >= min ? n : fallback;
  };
  return {
    mode,
    maxPerRun: intOr(options.retryCapMaxPerRun ?? env.PAPERCLIP_RETRY_CAP_MAX_PER_RUN, RETRY_CAP_DEFAULT_MAX_PER_RUN, 0),
    maxReads: intOr(options.retryCapMaxReads, RETRY_CAP_MAX_COMMENT_READS, 0),
    budgetMs: intOr(options.retryCapBudgetMs ?? env.PAPERCLIP_RETRY_CAP_BUDGET_MS, RETRY_CAP_DEFAULT_BUDGET_MS, 0),
  };
}

export function retryCapEvents(issue, comments, nowMs) {
  return (Array.isArray(comments) ? comments : []).filter((comment) => {
    if (comment?.deletedAt) return false;
    const recovery = comment?.metadata?.recovery;
    if (comment?.authorType !== 'system' || recovery?.kind !== 'disposition_repair_escalated') return false;
    if (recovery.assigneeAgentId && issue.assigneeAgentId && recovery.assigneeAgentId !== issue.assigneeAgentId) return false;
    const at = Date.parse(comment.createdAt);
    return Number.isFinite(at) && at <= nowMs + 60_000 && nowMs - at <= RETRY_CAP_WINDOW_MS;
  });
}

export function retryCapComment(count, latestReason, priorStatus = 'unknown', destination = 'blocked') {
  const reason = briefText(latestReason, 120) || 'not given';
  const prior = /^[a-z_]+$/.test(String(priorStatus)) ? priorStatus : 'unknown';
  const lead = destination === 'todo'
    ? 'The sweeper has put this task back to todo so Paperclip stops repeating the notice. '
    : 'The sweeper has set this task to blocked so Paperclip stops repeating the notice. ';
  return redactForStoreSend(`${RETRY_CAP_MARKER} prior_status=${prior} The automatic disposition-repair retry cap was reached: ${count} ` +
    `"disposition repair exhausted" notices in the last 24 hours. Latest recovery reason: ${reason}. ` +
    lead +
    'Assigned agent: check what the task actually needs (the last real result, any missing proof, a stuck status or lock), ' +
    'then either finish it with proof, or post one clear blocker comment naming the missing input. ' +
    'This needs no manual action from Josh.');
}

const retryCapHasMarker = (comments) => comments.some((c) => !c?.deletedAt && typeof c?.body === 'string' && c.body.includes(RETRY_CAP_MARKER));

export async function runRetryCapPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, commentCache = new Map() }) {
  const cfg = retryCapConfig(options);
  const rc = report.retryCap = { mode: cfg.mode, applied: cfg.mode === 'apply' && !dryRun, candidates: [], count: 0, capped: [], held: [], failures: [],
    scanned: 0, commentReads: 0, cacheHits: 0, readLimitHit: false, timeBudgetHit: false };
  report.retryCapped = [];
  if (cfg.mode === 'off') return;
  const write = cfg.mode === 'apply' && !dryRun;
  try {
    // Only issues touched in the last 24 h (the listing already has updatedAt), newest first. No extra listing calls.
    const updatedMs = (i) => Date.parse(i.updatedAt || i.createdAt) || 0;
    const open = issues.filter((i) => RETRY_CAP_ELIGIBLE_STATUSES.includes(i.status) && !trackingOnly(i) &&
      updatedMs(i) >= nowMs - RETRY_CAP_WINDOW_MS).sort((a, b) => updatedMs(b) - updatedMs(a));
    rc.scanned = open.length;
    const startedAt = Date.now();
    let reads = 0;
    const results = await mapLimit(open, READ_CONCURRENCY, async (issue) => {
      if (commentCache.has(issue.id)) { rc.cacheHits++; return commentCache.get(issue.id); }
      if (Date.now() - startedAt >= cfg.budgetMs) { rc.timeBudgetHit = true; return null; }
      if (reads >= cfg.maxReads) { rc.readLimitHit = true; return null; }
      reads++;
      const res = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null);
      if (res) commentCache.set(issue.id, res);
      return res;
    });
    rc.commentReads = reads;
    let keyReported = false;
    let stopped = false;
    for (const [index, issue] of open.entries()) {
      if (stopped) break;
      const comments = completeProofList(results[index], 'comments');
      if (!comments || comments.some(c => !c || typeof c !== 'object' || Array.isArray(c))) continue;
      const events = retryCapEvents(issue, comments, nowMs);
      if (events.length < RETRY_CAP_COUNT) continue;
      const label = issue.identifier || issue.id;
      if (retryCapHasMarker(comments)) continue;
      const locked = (i) => Boolean(i?.executionLockedAt || i?.checkoutRunId || i?.executionRunId);
      if (locked(issue)) { rc.held.push({ issueId: issue.id, reason: 'execution_locked' }); continue; }
      let completedWork = false;
      if (allowAgentTaskOps(options) && hasCompletionProofForClose(comments)) {
        // Reassignment is recorded in the activity feed; without it, stale proof cannot be ruled out.
        const activity = completeProofList(
          await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null), 'activity');
        if (activity) {
          completedWork = hasCompletionProofForClose(commentsSinceCheckout(issue, activity, comments), comments);
        } else {
          // Without the activity feed stale proof cannot be ruled out, so this task is held, never parked as blocked.
          rc.held.push({ issueId: issue.id, reason: 'activity_unavailable' }); continue;
        }
      }
      const latest = events.reduce((a, b) => (Date.parse(b.createdAt) > Date.parse(a.createdAt) ? b : a));
      // Report mode lists auto-close candidates too, so it shows everything apply mode will act on.
      rc.candidates.push({ issueId: issue.id, identifier: label, status: issue.status, count: events.length,
        ...(completedWork ? { action: 'close_done' } : {}) });
      rc.count = rc.candidates.length;
      if (!write) continue;
      // Auto-closes, parks and requeues all count against the per-run cap.
      if (rc.capped.length + (rc.closed?.length ?? 0) + (rc.requeued?.length ?? 0) >= cfg.maxPerRun) { rc.held.push({ issueId: issue.id, reason: 'per_run_cap' }); continue; }
      const fail = (reason) => rc.failures.push({ issueId: issue.id, reason });
      if (!writerKey) {
        if (!keyReported) { fail('writer credential required'); keyReported = true; }
        continue;
      }
      if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const fresh = await call('GET', route).catch(() => null);
      const current = fresh?.json?.issue ?? fresh?.json;
      if (fresh?.statusCode !== 200 || current?.id !== issue.id) { fail('issue_state_unavailable'); continue; }
      if (!RETRY_CAP_ELIGIBLE_STATUSES.includes(current.status) ||
          (current.assigneeAgentId ?? null) !== (issue.assigneeAgentId ?? null) ||
          (current.executionLockedAt ?? null) !== (issue.executionLockedAt ?? null) ||
          (current.updatedAt ?? null) !== (issue.updatedAt ?? null)) {
        rc.held.push({ issueId: issue.id, reason: 'issue_changed' }); continue;
      }
      if (locked(current)) { rc.held.push({ issueId: issue.id, reason: 'execution_locked' }); continue; }
      if (completedWork) {
        const ownerHold = await ownerCloseHold(current, call, ownerClosesOnly, options);
        if (ownerHold) { rc.held.push({ issueId: issue.id, reason: ownerHold }); continue; }
        const closed = await call('PATCH', route, { status: 'done',
          comment: `Closed as done by the sweeper: valid completion proof is already on this task, avoiding a blocked retry-cap dead-end (${events.length} disposition-repair notices).` }).catch(() => null);
        if (!closed || closed.statusCode < 200 || closed.statusCode >= 300) {
          fail(closed ? `HTTP ${closed.statusCode}` : 'request failed');
          if (closed?.statusCode === 401 || closed?.statusCode === 403) stopped = true;
          continue;
        }
        (rc.closed ??= []).push({ issueId: issue.id, count: events.length, priorStatus: current.status });
        continue;
      }
      // 'board', not the agent: naming the agent wakes it again, which is the loop this ends.
      // With agent task ops allowed (the default) the sweeper never parks a task as blocked: a task it cannot
      // prove finished goes back to todo so the assigned agent can finish it or name a real blocker.
      const requeue = allowAgentTaskOps(options) && clinicalOrPrivateMarks(current).length === 0;
      const parkBody = requeue
        ? { status: 'todo', unblockDescriptor: null,
            comment: retryCapComment(events.length, latest.metadata?.recovery?.reason, current.status, 'todo') }
        : { status: 'blocked',
            unblockDescriptor: { owner: 'board', action: 'Check what the task needs, then finish it with proof or name the missing input.' },
            comment: retryCapComment(events.length, latest.metadata?.recovery?.reason, current.status) };
      const patched = await call('PATCH', route, parkBody).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        fail(patched ? `HTTP ${patched.statusCode}` : 'request failed');
        if (patched?.statusCode === 401 || patched?.statusCode === 403) stopped = true;
        continue;
      }
      if (requeue) (rc.requeued ??= []).push({ issueId: issue.id, count: events.length, priorStatus: current.status });
      else {
        rc.capped.push({ issueId: issue.id, count: events.length, priorStatus: current.status });
        report.retryCapped.push(label);
      }
    }
  } catch (error) {
    rc.error = String(error?.message || error).slice(0, 200);
  }
}

// Undo for the retry cap: finds blocked issues carrying the marker comment and restores the status recorded in it
// (prior_status=...). Dry run unless apply is true. Never touches an issue that is no longer blocked, whose marker has no
// valid prior status, or that is execution-locked. Posts one "[retry-cap I87 undo]" comment, which does not re-arm the cap.
export async function runRetryCapUndo({ report, issues, call, apply, writerKey, estopFile }) {
  const un = report.retryCapUndo = { apply: Boolean(apply), candidates: [], restored: [], held: [], failures: [], commentReads: 0, readLimitHit: false };
  try {
    const blocked = issues.filter((i) => i.status === 'blocked');
    const list = blocked.slice(0, RETRY_CAP_UNDO_MAX_READS);
    un.readLimitHit = blocked.length > list.length;
    un.commentReads = list.length;
    const results = await mapLimit(list, READ_CONCURRENCY,
      (issue) => call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null));
    let keyReported = false;
    let stopped = false;
    for (const [index, issue] of list.entries()) {
      if (stopped) break;
      const res = results[index];
      if (res?.statusCode !== 200 || !Array.isArray(res.json)) continue;
      const marker = res.json.filter((c) => !c?.deletedAt && typeof c?.body === 'string' && c.body.includes(RETRY_CAP_MARKER));
      if (!marker.length) continue;
      const label = issue.identifier || issue.id;
      const latest = marker.reduce((a, b) => (Date.parse(b.createdAt) > Date.parse(a.createdAt) ? b : a));
      const prior = /\[retry-cap I87\]\s+prior_status=([a-z_]+)/.exec(latest.body)?.[1];
      if (!prior || prior === 'blocked' || !OPEN_STATUSES.includes(prior)) { un.held.push({ issueId: issue.id, reason: 'no_valid_prior_status' }); continue; }
      const undone = res.json.some((c) => !c?.deletedAt && typeof c?.body === 'string' && c.body.includes(RETRY_CAP_UNDO_MARKER) &&
        Date.parse(c.createdAt) >= Date.parse(latest.createdAt));
      if (undone) { un.held.push({ issueId: issue.id, reason: 'already_undone' }); continue; }
      un.candidates.push({ issueId: issue.id, identifier: label, restoreTo: prior });
      if (!apply) continue;
      const fail = (reason) => un.failures.push({ issueId: issue.id, reason });
      if (!writerKey) {
        if (!keyReported) { fail('writer credential required'); keyReported = true; }
        continue;
      }
      if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const fresh = await call('GET', route).catch(() => null);
      const current = fresh?.json?.issue ?? fresh?.json;
      if (fresh?.statusCode !== 200 || current?.id !== issue.id) { fail('issue_state_unavailable'); continue; }
      if (current.status !== 'blocked') { un.held.push({ issueId: issue.id, reason: 'no_longer_blocked' }); continue; }
      if (current.executionLockedAt || current.checkoutRunId || current.executionRunId) { un.held.push({ issueId: issue.id, reason: 'execution_locked' }); continue; }
      const patched = await call('PATCH', route, { status: prior,
        comment: `${RETRY_CAP_UNDO_MARKER} The retry-cap block was undone by the board; status restored to ${prior}.` }).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        fail(patched ? `HTTP ${patched.statusCode}` : 'request failed');
        if (patched?.statusCode === 401 || patched?.statusCode === 403) stopped = true;
        continue;
      }
      un.restored.push({ issueId: issue.id, identifier: label, restoredTo: prior });
    }
  } catch (error) {
    un.error = String(error?.message || error).slice(0, 200);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Review router (owner decision, 21 Dec 2026): any agent except the author may review; a request goes to the
// first agent in a rota that is active and not out of usage, and moves to the next agent when nobody
// acknowledges it within 30 minutes. Replaces the fixed author -> reviewer table for cases the router sees.
// ---------------------------------------------------------------------------------------------------------
export const REVIEW_ACK_MS = 30 * 60 * 1000;
export const REVIEW_ROUND_MS = 6 * HOUR_MS;
export const REVIEW_MAX_ASKS_PER_SWEEP = 5;
// After this many review_no_answer hand-offs, stop cycling the rota (JOSA-1629 ping-pong).
export const REVIEW_MAX_HANDOFFS = 5;
// Cheapest or cloud first. OpenClaw is left out: its adapters refuse every review wake. Override with SWEEPER_REVIEW_ROTA (comma list of agent names).
export const REVIEW_ROTA_DEFAULT = Object.freeze(['hermes-cloud', 'codex', 'claude-cli', 'antigravity']);
// pending_approval agents cannot run yet (freshness agentRunnable() excludes them too).
const REVIEW_UNUSABLE_STATUSES = new Set(['paused', 'error', 'terminated', 'pending_approval']);

export function reviewRouterMode(options = {}, env = process.env) {
  const raw = String(options.reviewRouter ?? env?.SWEEPER_REVIEW_ROUTER ?? 'report').trim().toLowerCase();
  if (raw === 'on') return 'on';
  if (/^(off|0|false|no)$/.test(raw)) return 'off';
  return 'report'; // 'report', and any unknown value, fail safe to dry-run
}

export function reviewRota(options = {}, env = process.env) {
  const raw = options.reviewRota ?? env?.SWEEPER_REVIEW_ROTA;
  const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
    .map((n) => String(n).trim().toLowerCase()).filter(Boolean);
  return list.length ? [...new Set(list)] : [...REVIEW_ROTA_DEFAULT];
}

/** Rota names -> agent objects, in rota order; names with no agent are skipped. */
function resolveRota(rota, agentsById) {
  const byName = new Map();
  for (const agent of agentsById.values()) {
    const name = String(agent?.name || '').trim().toLowerCase();
    if (name && agent.id && agent.type !== 'user' && agent.kind !== 'user' && agent.isHuman !== true && !byName.has(name)) byName.set(name, agent);
  }
  return rota.map((name) => byName.get(name)).filter(Boolean);
}

/** True when the agent cannot take a review: paused/error/terminated/pending_approval, or its newest run hit a usage limit that has not reset. */
function reviewerOutOfUsage(agent, latestRun, nowMs, selecting = true) {
  if ((selecting && limited(agent)) || REVIEW_UNUSABLE_STATUSES.has(String(agent?.status || '').trim().toLowerCase())) return true;
  if (!latestRun) return false;
  // Typed Claude quota failures are left to Paperclip for retries, but the agent is still out of usage meanwhile:
  // read them without the claude-cli carve-out, and assume an hour when no reset time is given.
  if (latestRun.status === 'failed' && latestRun.errorCode === 'provider_quota') {
    const verdict = decideUsageRetry(latestRun, null, nowMs, undefined);
    if (verdict) return verdict === 'waiting';
    const failedAt = Date.parse(latestRun.finishedAt || latestRun.updatedAt || latestRun.createdAt || '');
    return !Number.isFinite(failedAt) || nowMs - failedAt < HOUR_MS;
  }
  return decideUsageRetry(latestRun, null, nowMs, agent?.name) === 'waiting';
}

function reviewPolicyReplacing(issue, oldReviewerId, reviewer) {
  const current = issue?.executionPolicy && typeof issue.executionPolicy === 'object' ? issue.executionPolicy : {};
  const stages = Array.isArray(current.stages) ? current.stages : [];
  const participant = { type: 'agent', agentId: reviewer.id };
  let replaced = false;
  const next = stages.map((stage) => {
    if (!stage || stage.type !== 'review' || !Array.isArray(stage.participants) ||
        !stage.participants.some((p) => oldReviewerId && p?.agentId === oldReviewerId)) return stage;
    replaced = true;
    return { ...stage, participants: stage.participants.map((p) => (p?.agentId === oldReviewerId ? participant : p)) };
  });
  if (!replaced) next.push({ type: 'review', participants: [participant] });
  return { mode: 'normal', commentRequired: true, ...current, stages: next };
}

function stagedReviewerId(issue) {
  for (const stage of issue?.executionPolicy?.stages || []) {
    if (stage?.type !== 'review') continue;
    for (const p of stage.participants || []) if (p?.agentId) return p.agentId;
  }
  return null;
}

function agentReviewAllowed(issue, nowMs = Date.now()) {
  const kv = issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
  // A future revisit=YYYY-MM-DD (Perth date) parks the task: same rule as freshness parkedUntilLater().
  const revisit = String(kv.revisit || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(revisit) && revisit > new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10)) return false;
  if (String(kv.owner_only) === 'true' || String(kv.needs).toLowerCase() === 'josh') return false;
  if (usesReviewHandover(issue)) return false; // handled by runReviewHandoverPass
  if (kv.kind === 'tracker' || trackingOnly(issue) || issue.visibility === 'private') return false;
  if (humanReviewOnly(issue)) return false; // a person in the review stage runs it; no agent is added beside them
  return true;
}

function reviewCaseIsRoutable(issue, nowMs = Date.now()) {
  if (!agentReviewAllowed(issue, nowMs)) return false;
  const kv = issue.kvLabels || {};
  // Only real review cases: a PR link, a reviewer label or an agent already staged as reviewer.
  if (!reviewPrLink(issue) && !kv.reviewer && !stagedReviewerId(issue)) return false;
  return issue.status === 'in_review' || (Boolean(kv.reviewer) && String(kv.risk).toLowerCase() === 'high' &&
    ['todo', 'in_progress', 'blocked'].includes(issue.status));
}

const PR_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;
const reviewPrLink = (issue) => PR_LINK.exec(String(issue?.description ?? ''))?.[0] ?? null;

// Only read GitHub API metadata for a linked PR. Never fetch a URL supplied by the task.
const PR_RISK_CACHE_OPEN_TTL_MS = 15 * 60 * 1000;
const PR_RISK_CACHE_CLOSED_TTL_MS = 6 * 60 * 60 * 1000;
const PR_RISK_CACHE_MAX_ENTRIES = 200;

async function linkedReviewRisk(link, request = fetch, { githubToken = '' } = {}) {
  const [, , , owner, repo, , number] = link.split('/');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) ||
      [owner, repo].some((part) => part === '.' || part === '..') || !/^\d+$/.test(number)) return {};
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const token = String(githubToken || '').trim();
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'paperclip-sweeper' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const read = async (route) => {
    const res = await request(`${base}${route}`, {
      redirect: 'error', signal: AbortSignal.timeout(4000),
      headers,
    });
    if (res.status === 404) return null; // Unavailable to the public reader. An explicit task label still works.
    if (!res.ok) throw new Error(`github_http_${res.status}`);
    return res.json();
  };
  const pr = await read(`/pulls/${number}`);
  if (!pr) return { unavailable: true };
  if (pr.state !== 'open') return { closed: true };
  const author = /^AUTHOR-AGENT:[ \t]*([\w.-]+)[ \t]*$/im.exec(pr.body || '')?.[1]?.toLowerCase();
  if (/^RISK:[ \t]*(?:high|top)[ \t]*$/im.test(pr.body || '') ||
      pr.labels?.some(({ name }) => /^(?:(?:high|top)-risk|risk[:=-][ \t]*(?:high|top))$/i.test(name))) {
    return { high: true, author };
  }
  if (!/^[a-f0-9]{40}$/i.test(pr.head?.sha || '')) throw new Error('github_head_unavailable');
  const statuses = await read(`/commits/${pr.head.sha}/statuses?per_page=100`);
  if (!Array.isArray(statuses)) throw new Error('github_statuses_unavailable');
  const high = statuses.some((status) => status.context === 'guard-review' &&
    /^(?:\d+ guard files? changed|RISK: high declared|top level(?:[ (;]|$))/i.test(status.description || ''));
  return { high, author };
}

function prunePrRiskCache(raw, nowMs) {
  const entries = [];
  if (raw && typeof raw === 'object') {
    for (const [link, rec] of Object.entries(raw)) {
      if (!rec || typeof rec !== 'object' || !Number.isFinite(rec.at) || !Number.isFinite(rec.ttlMs)) continue;
      if (nowMs >= rec.at && nowMs - rec.at < rec.ttlMs && rec.value && typeof rec.value === 'object') {
        entries.push([link, rec]);
      }
    }
  }
  entries.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, PR_RISK_CACHE_MAX_ENTRIES));
}

const BOARD_CADENCE_STATUSES = new Set(['todo', 'in_progress', 'in_review', 'blocked']);
const BOARD_CADENCE_BATCH = 10;
const BOARD_CADENCE_MAX_GAP_MS = 90 * 60 * 1000; // VM timer is every 30 minutes; missed runs break the clean window.

function boardCadenceEligible(issue, nowMs) {
  const kv = issue?.kvLabels || {};
  return BOARD_CADENCE_STATUSES.has(issue?.status) && issue.visibility !== 'private' &&
    !trackingOnly(issue) && kv.kind !== 'tracker' && !kv.revisit && !expiredTest(issue, nowMs) && !isCanary(issue) &&
    !executionLocked(issue) && !issue.activeRecoveryAction && !issue.scheduledRetry &&
    (issue.status === 'blocked' || !issueReplayHold(issue));
}

function needsReviewStage(issue) {
  return agentReviewAllowed(issue) && !(issue.executionPolicy?.stages || []).some((stage) => stage?.type === 'review') &&
    (/^(high|top)$/i.test(String(issue.kvLabels?.risk ?? '').trim()) || reviewPrLink(issue));
}

function staleStateLine(issue, comments, agentsById) {
  const proof = proofReference(comments, issue, Date.parse(issue.startedAt || issue.createdAt), Infinity);
  const done = proof ? 'completion evidence is recorded' : 'completion is unconfirmed';
  const { status, unblockDescriptor, kvLabels } = issue;
  const next = { todo: 'pick up the task', in_progress: 'resume work and record the result',
    in_review: 'record the review verdict', blocked: briefText(unblockDescriptor?.action) || 'recheck the recorded blocker' }[status];
  const assigned = agentsById.get(issue.assigneeAgentId)?.name;
  const reviewer = stagedReviewerId(issue);
  const blocker = unblockDescriptor?.owner;
  const blockerAgent = typeof blocker === 'object' ? agentsById.get(blocker?.agentId)?.name : undefined;
  const owner = kvLabels?.needs === 'josh' ? 'Josh' :
    (status === 'blocked' && (blockerAgent || (blocker === 'board' && 'the board') ||
      (blocker?.userId && 'the recorded blocker owner'))) ||
    (status === 'in_review' && agentsById.get(reviewer)?.name) || assigned ||
    (issue.assigneeUserId ? 'the assigned board user' : 'an owner to be assigned');
  return `Sweeper 24-hour state: Done — ${done}. Next — ${next}. Waiting on — ${sanitizeAgentLabel(owner, 'the recorded owner')}.`;
}

export async function runBoardCadence({ report, issues, call, dryRun, writerKey, estopFile, nowMs, state, agentsById,
  companyRuns, skipIds = new Set(), options = {} }) {
  const setting = options.boardCadence ?? process.env.SWEEPER_BOARD_CADENCE ?? 'auto';
  const saved = state.boardCadence || {};
  if (setting === 'off') {
    if (!dryRun) delete state.boardCadence;
    return;
  }
  const contiguous = nowMs >= saved.lastAt && nowMs - saved.lastAt <= BOARD_CADENCE_MAX_GAP_MS;
  const cleanSince = contiguous ? saved.cleanSince ?? nowMs : nowMs;
  const active = setting === 'auto' && !dryRun && writerKey && contiguous && saved.active === true;
  // Review writes stay report-only unless the review router itself is on.
  const stageWrites = active && reviewRouterMode(options) === 'on';
  const result = report.boardCadence = { mode: active ? 'on' : 'report', cleanSince, reviewStages: [], statusLines: [], failures: [] };
  const healthy = agentsById.size > 0 && Array.isArray(companyRuns);
  const latest = new Map();
  const busy = new Set();
  for (const run of healthy ? companyRuns : []) {
    if (!latest.has(run.agentId)) latest.set(run.agentId, run);
    if (!TERMINAL_RUN_STATUSES.has(run.status)) busy.add(run.agentId);
  }
  const rota = resolveRota(reviewRota(options), agentsById);
  const stale = (issue) => (issue.assigneeAgentId || issue.assigneeUserId) &&
    nowMs - Date.parse(issue.updatedAt ?? issue.createdAt) >= DAY_MS;
  const candidates = issues.filter((i) => !skipIds.has(i.id) && boardCadenceEligible(i, nowMs) &&
    (stale(i) || needsReviewStage(i))).sort((a, b) => a.id.localeCompare(b.id));
  const first = candidates.findIndex((i) => i.id.localeCompare(saved.cursor || '') > 0);
  const ordered = first < 0 ? candidates : [...candidates.slice(first), ...candidates.slice(0, first)];
  const prRisks = new Map();
  const githubToken = String(options.githubToken ?? process.env.SWEEPER_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
  const prRiskCache = prunePrRiskCache(state.prRiskCache, nowMs);
  let cursor = saved.cursor;
  if (!healthy) result.failures.push({ reason: 'paperclip_agent_or_run_feed_unavailable' });
  for (const issue of healthy ? ordered.slice(0, BOARD_CADENCE_BATCH) : []) {
    if (readEstop(estopFile).active) { result.failures.push({ reason: 'estop_active' }); break; }
    cursor = issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const readFresh = async () => {
      const res = await call('GET', route);
      const fresh = res.json?.issue ?? res.json;
      if (res.statusCode !== 200 || fresh?.id !== issue.id) throw new Error('issue_state_unavailable');
      return fresh;
    };
    const mutate = async (method, url, body) => {
      if (readEstop(estopFile).active) throw new Error('estop_active');
      const res = await call(method, url, body);
      if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`paperclip_http_${res.statusCode}`);
    };
    try {
      const fresh = await readFresh();
      if (!boardCadenceEligible(fresh, nowMs)) continue;
      if (needsReviewStage(fresh)) {
        const kv = fresh.kvLabels || {};
        const labelled = /^(?:high|top)$/i.test(String(kv.risk ?? '').trim());
        const link = reviewPrLink(fresh);
        if (!labelled && !prRisks.has(link)) {
          const cached = prRiskCache[link];
          if (cached) {
            prRisks.set(link, Promise.resolve(cached.value));
          } else {
            const pending = linkedReviewRisk(link, options.githubRequest, { githubToken }).then((value) => {
              const ttlMs = value?.closed ? PR_RISK_CACHE_CLOSED_TTL_MS : PR_RISK_CACHE_OPEN_TTL_MS;
              prRiskCache[link] = { at: nowMs, ttlMs, value };
              return value;
            });
            prRisks.set(link, pending);
          }
        }
        const risk = labelled ? { high: true } : await prRisks.get(link);
        if (risk.unavailable) (result.unavailablePrs ||= []).push(issue.id);
        const authors = reviewAuthorIds(fresh, agentsById, state.reviewRouter?.[issue.id], null);
        if (risk.author) for (const agent of agentsById.values()) if (agent.name?.toLowerCase() === risk.author) authors.add(agent.id);
        const available = (a) => !authors.has(a.id) && !busy.has(a.id) && !reviewerOutOfUsage(a, latest.get(a.id), nowMs) &&
          !SELF_POLLING_AGENT_NAMES.has(String(a.name || '').trim().toLowerCase());
        const [named] = kv.reviewer ? resolveRota([String(kv.reviewer).trim().toLowerCase()], agentsById) : [];
        // A human label remains authoritative. An unavailable agent can fall back to the router's rota.
        const reviewer = kv.reviewer && !named ? null : [named, ...rota].find((a) => a && available(a));
        if (risk.high && authors.size && reviewer) {
          if (stageWrites) {
            const current = await readFresh();
            if (JSON.stringify(current) !== JSON.stringify(fresh)) continue;
            // Paperclip compares and sets the policy independently of task labels.
            await mutate('PATCH', route, { executionPolicy: reviewPolicyReplacing(current, null, reviewer),
              expectedExecutionPolicy: current.executionPolicy ?? null });
            const saved = await readFresh();
            if (stagedReviewerId(saved) !== reviewer.id) throw new Error('stage_unconfirmed');
          }
          result.reviewStages.push({ id: issue.id, reviewer: reviewer.name });
          // The stage patch refreshes the task. A preview should also leave its status line for a later sweep.
          // A live pass with the router held back still records the status line now.
          if (!active || stageWrites) continue;
        }
      }
      if (!stale(fresh)) continue;
      // A board comment can wake (and on some Paperclip builds reopen) an issue. The task document
      // stores the same one-line update with revision history and no dispatch side effects.
      const documentRoute = `${route}/documents/sweeper-24-hour-state`;
      const existing = await call('GET', documentRoute);
      const doc = existing.statusCode === 200 ? existing.json : null;
      if (existing.statusCode !== 404 && (!doc?.latestRevisionId || !Number.isFinite(Date.parse(doc.updatedAt)))) {
        throw new Error('status_document_unavailable');
      }
      if (doc && (doc.lockedAt || !doc.body?.startsWith('Sweeper 24-hour state: ') || Date.parse(doc.updatedAt) > nowMs - DAY_MS)) continue;
      const comments = completeProofList(await call('GET', `${route}/comments`), 'comments');
      if (!comments) throw new Error('comments_unavailable');
      if (comments.some((c) => !c.deletedAt && Date.parse(c.createdAt) > nowMs - DAY_MS)) continue;
      if (active) {
        const current = await readFresh();
        if (current.updatedAt !== fresh.updatedAt || current.status !== fresh.status || !boardCadenceEligible(current, nowMs)) continue;
        await mutate('PUT', documentRoute, { title: '24-hour state', format: 'markdown', body: staleStateLine(current, comments, agentsById),
          baseRevisionId: doc?.latestRevisionId ?? null });
      }
      result.statusLines.push(issue.id);
    } catch (error) {
      result.failures.push({ id: issue.id, reason: String(error?.message || error).slice(0, 100) });
      if (error.message === 'estop_active') break;
    }
  }
  if (!dryRun) {
    const clean = setting === 'auto' && writerKey && !result.failures.length;
    state.boardCadence = { cursor, lastAt: nowMs, active: Boolean(active || (clean && nowMs - cleanSince >= DAY_MS)),
      cleanSince: clean ? cleanSince : null };
    state.prRiskCache = prunePrRiskCache(prRiskCache, nowMs);
  }
}

/** Ids of agents that did the work: assignee, handoff_from, AUTHOR-AGENT line, plus assignees remembered in state. */
function reviewAuthorIds(issue, agentsById, entry, reviewerId) {
  const byName = new Map([...agentsById.values()].map((a) => [String(a?.name || '').trim().toLowerCase(), a.id]));
  const ids = new Set(Array.isArray(entry?.authors) ? entry.authors : []);
  const addRef = (ref) => {
    const text = String(ref ?? '').trim().toLowerCase();
    if (!text) return;
    if (byName.has(text)) ids.add(byName.get(text));
    else for (const a of agentsById.values()) if (String(a.id).toLowerCase() === text) ids.add(a.id);
  };
  addRef(issue?.kvLabels?.handoff_from);
  // The board records who gets the work back after review: that is the author.
  const back = issue?.executionState?.returnAssignee?.agentId;
  if (back) ids.add(back); // even when it is also the staged reviewer: the author never reviews their own work
  addRef(/^\s*AUTHOR-AGENT:\s*([A-Za-z0-9._-]+)/im.exec(String(issue?.description ?? ''))?.[1]);
  const askedIds = new Set((entry?.asked || []).map((a) => a.agentId));
  // Once review starts the board may move the assignee to the reviewer; never count a reviewer as the author.
  if (issue?.assigneeAgentId && issue.assigneeAgentId !== reviewerId && !askedIds.has(issue.assigneeAgentId)) ids.add(issue.assigneeAgentId);
  return ids;
}

/**
 * The single place every reviewer ask goes through. Returns 'accepted' | 'busy' | 'out_of_usage' | 'no_answer',
 * or 'pending' while an ask is still inside its 30-minute window (nothing was or should be done).
 *
 * INTERFACE IS FIXED: the Switchboard messaging service will later replace the BODY of this function (a real
 * message to the reviewer and a real acknowledgement) without changing its name, inputs or return values.
 *
 * Today's body: status (paused/error/terminated) and the newest-run usage-limit signal give 'out_of_usage'; a
 * live run on another issue gives 'busy' for a new ask; otherwise the agent is made the reviewer (review stage
 * participant + kvLabel reviewer=<name>), the ask time is kept in state, and 'accepted' is returned only once
 * that agent has commented on the issue or started a run on it after the ask.
 *   deps: { call, state, nowMs, dryRun, writerKey, estopFile, agentsById, comments, runsForIssue,
 *           activeRunIssuesByAgent, latestRunByAgent, previousReviewer, reason, attempt, maxAttempts }
 * Throws Error('estop_active' | 'writer credential required' | ...) when a needed write cannot be made.
 */
async function flagReviewCommentFailure({ call, route, estopFile, issue, fallbackLabels = {} }) {
  if (readEstop(estopFile).active) throw new Error('estop_active');
  const reread = await call('GET', route).catch(() => null);
  const fresh = reread?.json?.issue ?? reread?.json;
  const labels = (reread?.statusCode === 200 && fresh?.kvLabels && typeof fresh.kvLabels === 'object')
    ? fresh.kvLabels
    : (issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : fallbackLabels);
  if (String(labels?.needs ?? '').toLowerCase() === 'josh') return;
  if (readEstop(estopFile).active) throw new Error('estop_active');
  const flagged = await call('PATCH', route, { kvLabels: { ...labels, needs: 'josh' } }).catch(() => null);
  if (!flagged || flagged.statusCode < 200 || flagged.statusCode >= 300) {
    throw new Error(flagged ? `flag HTTP ${flagged.statusCode}` : 'flag request failed');
  }
}

export async function askReviewer({ reviewer, prLink = null, issue, ...deps }) {
  const { call, state, nowMs, dryRun = false, writerKey, estopFile, agentsById = new Map(),
    runsForIssue = [], activeRunIssuesByAgent = new Map(), latestRunByAgent = new Map(),
    previousReviewer = null, reason = 'review_requested', attempt = 1, maxAttempts = 1 } = deps;
  const fresh0 = { round: 1, roundStartedAt: nowMs, asked: [], authors: [] };
  const entry = (state.reviewRouter ||= {})[issue.id] ?? (dryRun ? fresh0 : (state.reviewRouter[issue.id] = fresh0));
  const ask = entry.asked.at(-1);
  const existing = ask && ask.agentId === reviewer.id ? ask : null;

  if (existing) {
    // A missed review-request comment is flagged needs=josh. If that PATCH failed, retry it on later sweeps.
    if (!dryRun && entry.commentFailed && !entry.commentFlagged) {
      if (!writerKey) throw new Error('writer credential required');
      await flagReviewCommentFailure({ call, route: `/api/issues/${encodeURIComponent(issue.id)}`, estopFile, issue });
      entry.commentFlagged = true;
    }
    const comments = deps.comments ?? null;
    const acted = (comments || []).some((c) => !c?.deletedAt && c?.authorAgentId === reviewer.id && Date.parse(c.createdAt) > existing.at) ||
      runsForIssue.some((r) => r?.agentId === reviewer.id && Date.parse(r.startedAt || r.createdAt) > existing.at);
    if (limited(reviewer) && acted && !reviewerOutOfUsage(reviewer, latestRunByAgent.get(reviewer.id), nowMs, false)) return 'accepted';
    // Out of usage wins over an earlier acknowledgement: a reviewer who stopped mid-review is replaced.
    if (reviewerOutOfUsage(reviewer, latestRunByAgent.get(reviewer.id), nowMs)) return 'out_of_usage';
    if (acted) return 'accepted';
    if (comments === null) return 'pending'; // cannot prove silence, so never time out
    return nowMs - existing.at >= REVIEW_ACK_MS ? 'no_answer' : 'pending';
  }

  if (reviewerOutOfUsage(reviewer, latestRunByAgent.get(reviewer.id), nowMs)) return 'out_of_usage';
  const liveElsewhere = [...(activeRunIssuesByAgent.get(reviewer.id) || [])].some((id) => id !== issue.id);
  if (liveElsewhere) return 'busy';
  if (dryRun) return 'pending';
  if (!writerKey) throw new Error('writer credential required');
  if (readEstop(estopFile).active) throw new Error('estop_active');

  const route = `/api/issues/${encodeURIComponent(issue.id)}`;
  const reread = await call('GET', route).catch(() => null);
  const fresh = reread?.json?.issue ?? reread?.json;
  if (reread?.statusCode !== 200 || fresh?.id !== issue.id) throw new Error('issue_state_unavailable');
  if (executionLocked(fresh) || issueReplayHold(fresh) || !reviewCaseIsRoutable(fresh, nowMs)) throw new Error('issue_changed');
  // A reviewer label naming a person (not an agent) added since the snapshot is that person's: never overwrite it.
  const freshLabel = String(fresh.kvLabels?.reviewer ?? '').trim().toLowerCase();
  if (freshLabel && ![...agentsById.values()].some((a) => String(a?.name || '').trim().toLowerCase() === freshLabel)) throw new Error('issue_changed');
  // Re-check authorship on the fresh copy: the author may have changed since the sweep's snapshot.
  // Reviewer identity comes from the fresh issue, so a candidate who is now the fresh assignee counts as an author.
  const freshAuthors = reviewAuthorIds(fresh, agentsById, entry, stagedReviewerId(fresh));
  if (!freshAuthors.size || freshAuthors.has(reviewer.id)) throw new Error('issue_changed');
  const freshReviewer = stagedReviewerId(fresh);
  if (freshReviewer && freshReviewer !== (previousReviewer?.id ?? null) && freshReviewer !== reviewer.id) throw new Error('issue_changed');

  const name = String(reviewer.name || '').trim().toLowerCase();
  const kvLabels = { ...(fresh.kvLabels || {}), reviewer: name };
  const executionPolicy = reviewPolicyReplacing(fresh, previousReviewer?.id ?? freshReviewer, reviewer);
  if (readEstop(estopFile).active) throw new Error('estop_active');
  const patched = await call('PATCH', route, { executionPolicy, kvLabels }).catch(() => null);
  if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
    throw new Error(patched ? `HTTP ${patched.statusCode}` : 'request failed');
  }
  const back = await call('GET', route).catch(() => null);
  const saved = back?.json?.issue ?? back?.json;
  const stages = saved?.executionPolicy?.stages || [];
  if (back?.statusCode !== 200 || saved?.id !== issue.id || String(saved.kvLabels?.reviewer) !== name ||
      !stages.some((st) => st?.type === 'review' && (st.participants || []).some((p) => p?.agentId === reviewer.id))) {
    throw new Error('review_assignment_unconfirmed');
  }
  entry.asked.push({ agentId: reviewer.id, name, at: nowMs });
  entry.acceptedBy = null;
  const body = previousReviewer
    ? formatReassignHandoffComment({ oldOwnerName: previousReviewer.name, newOwnerName: reviewer.name, reason, attempt, maxAttempts })
    : `Sweeper: review requested from ${sanitizeAgentLabel(reviewer.name, 'unknown')}.`;
  const noteMissedComment = () => {
    // Assignment is already recorded; keep the miss so a later sweep can flag once writes are allowed.
    entry.commentFailed = nowMs;
    delete entry.commentFlagged;
  };
  if (readEstop(estopFile).active) {
    noteMissedComment();
    throw new Error('estop_active');
  }
  const commentBody = `${body}${prLink ? ` PR: ${prLink}` : ''}`;
  const commentPosted = (res) => Boolean(res && res.statusCode >= 200 && res.statusCode < 300);
  const postReviewComment = () => call('POST', `${route}/comments`, { body: commentBody }).catch(() => null);
  let posted = await postReviewComment();
  if (!commentPosted(posted)) {
    // One retry: a transient comment POST must not leave the reviewer unnotified.
    if (readEstop(estopFile).active) {
      noteMissedComment();
      throw new Error('estop_active');
    }
    posted = await postReviewComment();
  }
  if (commentPosted(posted)) {
    delete entry.commentFailed;
    delete entry.commentFlagged;
    return 'pending';
  }
  noteMissedComment(); // a new missed request needs its own flag delivery
  // The reviewer is already assigned; flag the task so the missed ask is visible on the board.
  await flagReviewCommentFailure({ call, route, estopFile, issue: saved, fallbackLabels: kvLabels });
  entry.commentFlagged = true;
  return 'pending';
}

export async function runReviewRouterPass({ report, issues, call, dryRun, writerKey, estopFile, nowMs, state, agentsById,
  runHistoryByIssue = new Map(), companyRuns = [], newEscalations = [], skipIds = new Set(), options = {} }) {
  const mode = reviewRouterMode(options);
  if (mode === 'off') return;
  const rr = report.reviewRouter = { mode, rota: [], pending: [], accepted: [], asked: [], reassigned: [], noReviewer: [], skipped: [], failures: [] };
  try {
    const rotaNames = reviewRota(options);
    rr.rota = rotaNames;
    const rota = resolveRota(rotaNames, agentsById);
    const dry = dryRun || mode === 'report';
    const latestRunByAgent = new Map();
    const activeRunIssuesByAgent = new Map();
    for (const r of Array.isArray(companyRuns) ? companyRuns : []) if (r?.agentId && !latestRunByAgent.has(r.agentId)) latestRunByAgent.set(r.agentId, r);
    for (const [issueId, history] of runHistoryByIssue) for (const r of history) {
      if (!r?.agentId || TERMINAL_RUN_STATUSES.has(r.status)) continue;
      if (!activeRunIssuesByAgent.has(r.agentId)) activeRunIssuesByAgent.set(r.agentId, new Set());
      activeRunIssuesByAgent.get(r.agentId).add(issueId);
    }
    state.reviewRouter ||= {};
    let asks = 0;
    let stopped = false;
    // Remember when a tracked issue leaves review (rework), so its return starts a fresh round.
    if (!dry) for (const i of issues) if (state.reviewRouter[i?.id] && i.status !== 'in_review') state.reviewRouter[i.id].lastStatus = i.status;
    const cases = issues.filter((i) => !skipIds.has(i.id) && reviewCaseIsRoutable(i, nowMs) && !executionLocked(i) && !issueReplayHold(i));
    for (const issue of cases) {
      if (stopped) break;
      const identifier = issue.identifier || issue.id;
      const kv = issue.kvLabels || {};
      const labelled = kv.reviewer ? [...agentsById.values()].find((a) => String(a?.name || '').trim().toLowerCase() === String(kv.reviewer).trim().toLowerCase()) : null;
      if (kv.reviewer && !labelled) { rr.skipped.push({ issueId: issue.id, reason: 'human_reviewer' }); continue; }
      const current = labelled ?? agentsById.get(stagedReviewerId(issue)) ?? null;
      const blank = { round: 1, roundStartedAt: nowMs, asked: [], authors: [] };
      const entry = state.reviewRouter[issue.id] ?? (dry ? blank : (state.reviewRouter[issue.id] = blank));
      const authors = reviewAuthorIds(issue, agentsById, entry, current?.id);
      if (!dry) entry.authors = [...authors];
      // No durable record of who did the work: leave it alone rather than risk the author reviewing their own PR.
      if (!authors.size) { rr.skipped.push({ issueId: issue.id, reason: 'author_unknown' }); continue; }
      // Back in review after rework (or seen for the first time in review): any earlier acceptance is stale.
      if (!dry && entry.lastStatus && entry.lastStatus !== 'in_review' && issue.status === 'in_review') {
        entry.acceptedBy = null;
        // A new review round: only acknowledgements from now on count, and the 30 minutes start again.
        const lastAsk = entry.asked.at(-1);
        if (lastAsk) lastAsk.at = nowMs;
      }
      if (!dry) entry.lastStatus = issue.status;
      // An accepted reviewer later shown to be an author (metadata corrected) loses the acceptance.
      if (entry.acceptedBy && current && entry.acceptedBy === current.id && authors.has(current.id)) { if (!dry) entry.acceptedBy = null; }
      // An accepted reviewer who is now paused or out of usage is replaced like any other.
      if (entry.acceptedBy && current && entry.acceptedBy === current.id &&
          reviewerOutOfUsage(current, latestRunByAgent.get(current.id), nowMs, false)) { if (!dry) entry.acceptedBy = null; }
      if (entry.acceptedBy && current && entry.acceptedBy === current.id) { rr.accepted.push(identifier); continue; }
      // A reviewer found on the board with no ask on record starts its 30 minutes now (no stampede on first run).
      if (current && !authors.has(current.id) && entry.asked.at(-1)?.agentId !== current.id) {
        if (!dry) entry.asked.push({ agentId: current.id, name: String(current.name).toLowerCase(), at: nowMs, adopted: true });
      }
      const shared = { call, state, nowMs, dryRun: dry, writerKey, estopFile, agentsById, latestRunByAgent, activeRunIssuesByAgent,
        runsForIssue: runHistoryByIssue.get(issue.id) ?? [] };
      const noteCommentFailure = () => {
        // askReviewer keeps its fixed return values; a failed comment is recorded on the entry and read here.
        if (!dry && entry.commentFailed === nowMs) {
          rr.failures.push({ issueId: issue.id, identifier, reason: 'comment request failed' });
        }
      };
      const noteAskFailure = (error) => {
        const why = String(error?.message || error).slice(0, 80);
        rr.failures.push({ issueId: issue.id, identifier, reason: why });
        if (why === 'estop_active' || why === 'writer credential required' || /^(?:flag )?HTTP 40[13]$/.test(why)) stopped = true;
      };
      let outcome = 'no_reviewer';
      if (current && authors.has(current.id)) outcome = 'reviewer_is_author';
      else if (current && (dry ? entry.asked.at(-1)?.agentId === current.id : true)) {
        const cRes = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null);
        const comments = cRes?.statusCode === 200 ? (Array.isArray(cRes.json) ? cRes.json : Array.isArray(cRes.json?.comments) ? cRes.json.comments : null) : null;
        try {
          outcome = await askReviewer({ reviewer: current, prLink: reviewPrLink(issue), issue, ...shared, comments });
          noteCommentFailure();
        } catch (error) {
          // A failed flag retry must stay on this issue; ESTOP and auth failures still halt the pass.
          noteAskFailure(error);
          continue;
        }
      } else if (current) outcome = 'pending'; // dry run on a reviewer with no ask on record yet
      if (outcome === 'accepted') { if (!dry) entry.acceptedBy = current.id; rr.accepted.push(identifier); continue; }
      if (outcome === 'pending') { rr.pending.push(identifier); continue; }

      // Needs a (new) reviewer: no reviewer yet, author-as-reviewer, busy, out of usage, or no answer in 30 minutes.
      const askedNow = () => new Set(entry.asked.map((a) => a.agentId));
      const handoffs = entry.asked.length;
      const fallbackReviewers = () => [...agentsById.values()]
        .filter((a) => a?.id && !authors.has(a.id) && a.id !== current?.id &&
          !REVIEW_UNUSABLE_STATUSES.has(String(a.status || '').trim().toLowerCase()) &&
          !reviewerOutOfUsage(a, latestRunByAgent.get(a.id), nowMs) &&
          ![...(activeRunIssuesByAgent.get(a.id) || [])].some((id) => id !== issue.id) &&
          !['switchboard', 'summarizer', 'claude-desktop', 'dot'].includes(String(a.name || '').trim().toLowerCase()) &&
          !SELF_POLLING_AGENT_NAMES.has(String(a.name || '').trim().toLowerCase()))
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en'));
      let candidates = rota.filter((a) => !authors.has(a.id) && !askedNow().has(a.id) && a.id !== current?.id &&
        !SELF_POLLING_AGENT_NAMES.has(String(a.name || '').trim().toLowerCase()));
      let usedFallback = false;
      if (entry.fallbackLocked) {
        rr.skipped.push({ issueId: issue.id, reason: 'fallback_locked' });
        rr.noReviewer.push({ issueId: issue.id, identifier, reason: outcome === 'pending' ? 'fallback_locked' : outcome, rotaExhausted: true });
        if (!dry && !readEstop(estopFile).active && (!entry.escalatedAt || nowMs - entry.escalatedAt >= DAY_MS)) {
          newEscalations.push({ identifier, title: issue.title, reason: 'no reviewer available', firstAt: nowMs });
          entry.escalatedAt = nowMs;
        }
        continue;
      }
      if ((!candidates.length || handoffs >= REVIEW_MAX_HANDOFFS) && !entry.fallbackLocked) {
        const fallbacks = fallbackReviewers();
        if (fallbacks.length) {
          candidates = fallbacks;
          usedFallback = true;
          rr.skipped.push({ issueId: issue.id, reason: handoffs >= REVIEW_MAX_HANDOFFS ? 'handoff_cap_fallback' : 'rota_fallback' });
        }
      }
      // One extra round only when no fallback agent exists; never restart the ping-pong after a fallback lock.
      if (!candidates.length && nowMs - entry.roundStartedAt >= REVIEW_ROUND_MS && rota.some((a) => !authors.has(a.id)) &&
          (entry.round || 1) < 2) {
        if (!dry) { entry.round += 1; entry.roundStartedAt = nowMs; entry.asked = []; entry.acceptedBy = null; entry.reportedAt = null; }
        candidates = rota.filter((a) => !authors.has(a.id))
          .sort((a, b) => Number(a.id === current?.id) - Number(b.id === current?.id));
        rr.skipped.push({ issueId: issue.id, reason: 'new_round' });
      }
      let placed = false;
      let lastWhy = outcome;
      for (const candidate of candidates) {
        if (!dry && asks >= REVIEW_MAX_ASKS_PER_SWEEP) { rr.skipped.push({ issueId: issue.id, reason: 'ask_cap_reached' }); placed = true; break; }
        let result;
        const askedBefore = entry.asked.length;
        try {
          result = await askReviewer({ reviewer: candidate, prLink: reviewPrLink(issue), issue, ...shared, comments: null,
            previousReviewer: current, reason: `review_${outcome}`, attempt: entry.asked.length + 1, maxAttempts: rota.length });
          noteCommentFailure();
        } catch (error) {
          noteAskFailure(error);
          // Assignment can finish before the comment or flag write fails; still count it toward the sweep cap.
          if (!dry && entry.asked.length > askedBefore) asks += 1;
          placed = true;
          break;
        }
        if (result === 'pending') {
          asks += 1;
          (current ? rr.reassigned : rr.asked).push({ issueId: issue.id, identifier, from: current?.name ?? null, to: candidate.name, reason: outcome, dryRun: dry || undefined });
          if (!dry && usedFallback) entry.fallbackLocked = true;
          placed = true;
          break;
        }
        lastWhy = result; // busy or out_of_usage: try the next agent in the rota
      }
      if (placed) continue;
      // Remaining rota agents were busy or out of usage: take a deterministic fallback instead of waiting to ping-pong.
      if (!usedFallback && !entry.fallbackLocked) {
        for (const fallback of fallbackReviewers()) {
          try {
            const result = await askReviewer({ reviewer: fallback, prLink: reviewPrLink(issue), issue, ...shared, comments: null,
              previousReviewer: current, reason: `review_${outcome}`, attempt: entry.asked.length + 1, maxAttempts: rota.length });
            noteCommentFailure();
            if (result === 'pending') {
              asks += 1;
              (current ? rr.reassigned : rr.asked).push({ issueId: issue.id, identifier, from: current?.name ?? null, to: fallback.name, reason: outcome, dryRun: dry || undefined });
              if (!dry) entry.fallbackLocked = true;
              rr.skipped.push({ issueId: issue.id, reason: 'rota_fallback' });
              placed = true;
              break;
            }
            lastWhy = result;
          } catch (error) {
            noteAskFailure(error);
            placed = true;
            break;
          }
        }
        if (placed) continue;
      }
      // Every remaining candidate was busy or out of usage: once the round is old enough, start a new one so
      // reviewers asked earlier are tried again on the next sweep. Never after a fallback lock.
      if (candidates.length && !dry && !entry.fallbackLocked && nowMs - entry.roundStartedAt >= REVIEW_ROUND_MS) {
        entry.round += 1; entry.roundStartedAt = nowMs; entry.asked = current ? entry.asked.slice(-1) : []; entry.reportedAt = null;
      }
      // Nobody left: report, and escalate once per day per issue through the existing alert path.
      rr.noReviewer.push({ issueId: issue.id, identifier, reason: lastWhy, rotaExhausted: !candidates.length });
      // Report mode and dry runs only report; they never send an alert.
      if (!dry && !readEstop(estopFile).active && (!entry.escalatedAt || nowMs - entry.escalatedAt >= DAY_MS)) {
        newEscalations.push({ identifier, title: issue.title, reason: 'no reviewer available', firstAt: nowMs });
        entry.escalatedAt = nowMs;
      }
    }
  } catch (error) {
    rr.failures.push({ reason: String(error?.message || error).slice(0, 120) });
  }
}

const TEST_EXPIRY_COMMENT = 'Cancelled by the sweeper after 24 hours because this is a test issue.';

function issueLabels(issue) {
  return (Array.isArray(issue.labels) ? issue.labels : []).map((label) => typeof label === 'string' ? label : label?.name);
}

function isCanary(issue) {
  return issueLabels(issue).some((label) => /^canary$/i.test(label || '')) || Boolean(issue.metadata?.isCanary);
}

function expiredTest(issue, nowMs) {
  return !isCanary(issue) && OPEN_STATUSES.includes(issue.status) && nowMs - Date.parse(issue.createdAt) >= DAY_MS &&
    (issueLabels(issue).includes('test') || /^\[test\]/i.test(issue.title || ''));
}

function briefText(value, max = 180) {
  const line = String(value ?? '').split(/\r?\n/, 1)[0];
  // Free-form mail and links belong on the original issue.
  if (/https?:\/\/|@|\b(?:mail|email|patient|subject|bearer|password|secret|api[_ -]?key)\b/i.test(line)) return '';
  return redactForStoreSend(line).slice(0, max).replace(/[<>&\[\]\\`*_~]/g, (ch) => '\\' + ch);
}

function issueLine(issue) {
  const id = /^[A-Z0-9-]+$/i.test(issue.identifier || '') ? issue.identifier : issue.id;
  return [id, issue.visibility !== 'private' && briefText(issue.title)].filter(Boolean).join(' — ');
}

function proofReference(comments, issue, since, nowMs) {
  return comments.find((comment) => {
    const date = Date.parse(comment.createdAt);
    return !comment.deletedAt && date >= since && date <= nowMs &&
      (comment.authorAgentId && comment.authorAgentId === issue.assigneeAgentId || comment.authorUserId) &&
      /^\s*(?:\[[\w-]+\]\s*)?\[PROOF\](?=[ \t]).*\bcommand=\S+.*\b(?:exit_code=0\b|verified_at=\S+)/m.test(comment.body || '') &&
      /^[a-f0-9-]{36}$/i.test(comment.id || '');
  });
}

// JOSA-999 I88: an agent-owned task that was moved to done in the last window but carries no verified [PROOF]
// comment is reopened once, with one comment. The check is structural (a well-formed [PROOF] line by the
// assignee or Josh since the task was created); whether the proof matches the pass/fail test stays a reviewer call.
export const DONE_PROOF_WINDOW_MS = 6 * HOUR_MS;
export const NO_PROOF_STATE_KEEP_MS = 3 * DAY_MS;
const HYGIENE_PROOF_RECHECK_MS = HOUR_MS;
export const NO_PROOF_ONCE_KEEP_MS = 60 * DAY_MS;
export const NO_PROOF_MAX_REOPENS_PER_SWEEP = 5;
export const NO_PROOF_MARKER = '[sweeper:no-proof-reopen]';
// PAPERCLIP_PROOF_REOPEN: off|0|false|no disables the pass; report|dry only lists candidates; anything else reopens.
// When agent task ops are allowed (the default), an agent's proof-free done is accepted by the guard, so the sweeper
// must not undo it; PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy reopen.
export function proofReopenMode(env = process.env, options = {}) {
  if (allowAgentTaskOps(options, env)) return 'off';
  const v = String(env?.PAPERCLIP_PROOF_REOPEN ?? '').trim().toLowerCase();
  if (/^(off|0|false|no)$/.test(v)) return 'off';
  if (/^(report|dry|dry-run)$/.test(v)) return 'report';
  return 'on';
}
// JOSA-804: only a board user may change a human-set done. True when the newest human status change on the issue is done.
export function completedByPerson(activity) {
  return latestHumanStatusChange(activity)?.status === 'done';
}
export function hasPriorNoProofReopen(comments = []) {
  return comments.some((c) => !c.deletedAt && String(c.body || '').includes(NO_PROOF_MARKER));
}
export function doneWithoutProofCandidates(doneIssues, state, nowMs, options = {}, env = process.env) {
  if (allowAgentTaskOps(options, env)) return [];
  const seen = state?.noProofReopened ?? {};
  return doneIssues.filter((issue) => {
    const completed = Date.parse(issue.completedAt);
    return issue.status === 'done' && issue.assigneeAgentId && Number.isFinite(completed) &&
      nowMs - completed <= DONE_PROOF_WINDOW_MS && completed <= nowMs && seen[issue.id] !== issue.completedAt;
  });
}
export function hasDoneProof(comments, issue, nowMs) {
  return Boolean(proofReference(comments, issue, Date.parse(issue.createdAt) || 0, nowMs));
}
export function noProofComment(issue) {
  return `${NO_PROOF_MARKER} Reopened by the sweeper: ${issue.identifier || issue.id} was marked done without a [PROOF] comment. ` +
    'Add a line like `[PROOF] command=<the check you ran> exit_code=0 verified_at=<UTC time>` that matches the ' +
    'task\'s pass/fail test, then mark it done again.';
}

// Date.parse alone accepts timezone-less strings and normalizes invalid calendar dates.
function trustedTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!parts || parts[0] !== value) return NaN;
  const date = new Date(`${parts[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== parts[1]) return NaN;
  return Date.parse(value);
}

function calendarDay(value) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? value : '';
  return day && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day ? day : '';
}

/** The later of kvLabels.revisit and any deferred-until: label, or '' when the task carries no valid date. */
function revisitDay(issue) {
  const until = issueLabels(issue).map((label) => calendarDay(/^deferred-until:(.+)$/i.exec(label || '')?.[1]));
  return [calendarDay(issue.kvLabels?.revisit), ...until].sort().at(-1);
}

const PUT_OFF_KEY = /^(?:deferred|put[-_]?off|parked|snoozed)$/i;

/**
 * Why a task that asks for Josh is not listed today, or null when it is.
 * A put-off tag stops counting once the task's revisit date has arrived.
 */
export function needsJoshExclusion(issue, nowMs) {
  if (issue.status && !OPEN_STATUSES.includes(issue.status)) return 'closed';
  const day = revisitDay(issue);
  if (day) return day > toAwstParts(nowMs).dateStr ? 'later' : null;
  const tagged = issueLabels(issue).some((label) => PUT_OFF_KEY.test(label || '')) ||
    Object.entries(issue.kvLabels || {}).some(([key, value]) =>
      PUT_OFF_KEY.test(key) && !['', 'false', 'no'].includes(String(value ?? '').trim().toLowerCase()));
  return tagged ? 'put_off' : null;
}

const PRIORITY_RANK = { critical: 0, urgent: 0, high: 1 };
const priorityRank = (issue) => PRIORITY_RANK[issue.priority] ?? 2;

const UNKNOWN_NEEDS_HEADING = '## Needs you (unknown)';
function unknownBrief(dateStr) {
  return `# Morning brief — ${dateStr}\n\n${UNKNOWN_NEEDS_HEADING}\n` +
    'Unknown: Paperclip could not be read. This is not an empty list.\n';
}

/** Create-only placeholder for a failed task-list read; publishMorningBrief replaces it later the same day. */
async function publishUnknownBrief({ call, issueId, projectId, nowMs }) {
  const { dateStr } = toAwstParts(nowMs);
  const issueRoute = `/api/issues/${encodeURIComponent(issueId)}`;
  const target = await call('GET', issueRoute);
  if (target.statusCode !== 200 || target.json?.title !== 'Daily brief' || target.json.projectId !== projectId) return;
  const route = `${issueRoute}/documents/morning-brief-${dateStr}`;
  if ((await call('GET', route)).statusCode !== 404) return;
  await call('PUT', route, {
    title: `Morning brief — ${dateStr}`, format: 'markdown', body: unknownBrief(dateStr), baseRevisionId: null,
  });
}

// What the sweeper put right by itself this sweep, kept a day for the one line in the morning brief.
export function repairsIn(report, nowMs) {
  const fixed = report.agentErrorRecover ?? {};
  return [
    ...(fixed.mode === 'on' ? fixed.recover ?? [] : []).filter((r) => r.action !== 'cleared').map((r) => ['restarted', r.agentId]),
    ...(fixed.mode === 'on' ? fixed.requeued ?? [] : []).map((r) => ['retried', r.issueId]),
    ...(report.usageReleased ?? []).filter((r) => !r.held).map((r) => ['retried', r.identifier]),
    ...(report.stuckReassign?.reassigned ?? []).map((r) => ['moved', r.identifier]),
  ].map(([kind, id]) => ({ kind, id, at: nowMs }));
}
const REPAIR_TEXT = { restarted: ['agent', 'restarted after a fault'], retried: ['job', 'started again'], moved: ['job', 'handed to another agent'] };
export function repairLine(repairs = [], nowMs = Date.now()) {
  const recent = repairs.filter((r) => nowMs - r.at < DAY_MS);
  return Object.entries(REPAIR_TEXT).flatMap(([kind, [noun, text]]) => {
    const n = new Set(recent.filter((r) => r.kind === kind).map((r) => r.id)).size;
    return n ? [`${n} ${noun}${n > 1 ? 's' : ''} ${text}`] : [];
  }).join(', ');
}

export function formatMorningBrief({ repairs = [], availability = [], issues, completed, failures, agents, joshUserId, cost, spendSummary, nowMs, held = {} }) {
  const { dateStr, dayOfWeek } = toAwstParts(nowMs);
  const yesterday = Date.parse(toAwstParts(nowMs - DAY_MS).dateStr) - AWST_OFFSET_MS;
  const counts = new Map();
  for (const issue of issues) {
    for (const id of new Set(issue.blockedByIssueIds || [])) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const asks = issues.filter((i) =>
    (joshUserId && i.assigneeUserId === joshUserId) || i.kvLabels?.needs === 'josh' ||
    issueLabels(i).some(label => ['needs-josh', 'needs=josh', 'needs_josh'].includes(label)));
  const needs = asks.filter((i) => !needsJoshExclusion(i, nowMs))
    .sort((a, b) => priorityRank(a) - priorityRank(b) ||
      (revisitDay(a) || '9999').localeCompare(revisitDay(b) || '9999') ||
      (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || issueLine(a).localeCompare(issueLine(b)));
  const leftOut = [
    ['later', 'revisit date after today'],
    ['put_off', 'put off, no revisit date'],
    ['closed', 'closed'],
  ].flatMap(([reason, text]) => {
    const found = asks.filter((i) => needsJoshExclusion(i, nowMs) === reason);
    const ids = found.map((i) => issueLine({ ...i, title: '' }) + (reason === 'later' ? ` (${revisitDay(i)})` : ''));
    return found.length ? [`- ${found.length} ${text}: ${ids.sort().join(', ')}`] : [];
  });
  const deferred = issues.filter((i) => issueLabels(i).includes('deferred') &&
    /^\d{4}-\d{2}-\d{2}$/.test(i.kvLabels?.revisit || '') &&
    Number.isFinite(Date.parse(i.kvLabels.revisit)) &&
    new Date(i.kvLabels.revisit).toISOString().slice(0, 10) === i.kvLabels.revisit &&
    i.kvLabels.revisit <= dateStr);
  const doneLine = ({ issue, proof }) => `${issueLine(issue)} — ${proof ? `proof comment ${proof.id}` : '(no proof)'}`;
  const lines = [`# Morning brief — ${dateStr}`];
  const section = (title, entries) => lines.push('', `## ${title}`, ...(entries.length ? entries : ['- None']));
  const needsLines = needs.map((issue, index) => {
    // Only structured kvLabels may supply a recommendation; never mine free-text descriptions.
    const answer = issue.visibility !== 'private' &&
      briefText(issue.kvLabels?.recommended ?? issue.kvLabels?.recommendedAnswer, 140);
    const ask = issue.visibility !== 'private' && briefText(issue.kvLabels?.josh_ask, 240);
    const flags = `${priorityRank(issue) < 2 ? ` [${issue.priority}]` : ''}${revisitDay(issue) ? ` (date ${revisitDay(issue)})` : ''}`;
    return `${index + 1}. ${issueLine(issue)}${flags}${ask ? ` — ${ask}` : ''}${answer ? ` — Recommended answer: ${answer}` : ''}`;
  });
  section(`Needs you (${needs.length})`, needsLines);
  section('Left out of Needs you', leftOut);
  if (spendSummary) section('Spend meter', [spendSummary]);
  section('Deferred due', deferred.sort((a, b) => a.kvLabels.revisit.localeCompare(b.kvLabels.revisit))
    .map((i) => `- ${issueLine(i)} — ${i.kvLabels.revisit}`));
  const limitedAgents = availability.filter(a => a.blocked || a.reason === 'low');
  if (limitedAgents.length) section('Agent allowances', limitedAgents.map(a =>
    '- ' + briefText(a.name) + ' — ' + a.reason.replaceAll('_', ' ') +
    (Number.isFinite(a.remainingPercent) ? ' (' + a.remainingPercent + '% left)' : '') +
    (Number.isFinite(a.remainingCredits) ? ' (' + a.remainingCredits + ' credits left)' : '') +
    (a.until ? ' · reset ' + new Date(a.until).toLocaleString('en-AU', { timeZone: 'Australia/Perth' }) + ' AWST' : '')));
  const fixedLine = repairLine(repairs, nowMs);
  if (fixedLine) section('Put right automatically', [`- ${fixedLine}`]);
  section('What broke that agents could not fix', failures.slice(0, 3).map((entry) => `- ${entry}`));
  // JOSA-543 sweeper holds (formerly in the 08:30 digest): identifiers only, never comment text.
  const heldIds = (ids) => [...new Set((ids || []).filter((id) => /^[A-Z0-9-]+$/i.test(id ?? '')))];
  section('Held for review', [
    ['Assignment evidence reported while blocked, needs review', heldIds(held.assignmentEvidence)],
    ['Usage retry held for reconciliation', heldIds(held.usageRetryReconciliation)],
  ].filter(([, ids]) => ids.length).map(([label, ids]) => `- ${label} — ${ids.join(', ')}`));
  section('Done since yesterday', completed.filter((item) => item.at >= yesterday).map((item) => `- ${doneLine(item)}`));

  if (dayOfWeek === 0) {
    lines.push('', '# Sunday review');
    section('Agent scorecard (done / failed / blocked)', agents.map(({ agent, done, failed, blocked, unclaimed }) =>
      `- ${briefText(agent.name) || agent.id} — ${done} / ${failed} / ${blocked}` +
      (unclaimed ? ` (${unclaimed} failures before worker pickup)` : '')));
    section('Done log for the week', completed.map((item) => `- ${doneLine(item)}`));
    section('Blocked more than 3 days', issues.filter((i) => i.status === 'blocked' &&
      nowMs - Date.parse(i.blockedAt || i.updatedAt) > 3 * DAY_MS).map((i) => `- ${issueLine(i)}`));
    section('Ideas', issues.filter((i) => issueLabels(i).includes('idea')).map((i) => `- ${issueLine(i)}`));
    let vm = 'not connected (AUD 60 cap)';
    if (cost?.month === dateStr.slice(0, 7)) {
      // A numeric amount alone does not establish full billing coverage.
      const { aud, complete } = cost;
      const asOf = trustedTimestamp(cost.asOf);
      const fresh = Number.isFinite(asOf) && asOf <= nowMs && nowMs - asOf <= DAY_MS &&
        toAwstParts(asOf).dateStr.slice(0, 7) === cost.month;
      if (complete !== true || !fresh) {
        vm = 'incomplete billing data (AUD 60 cap)';
        if (Number.isFinite(aud) && aud >= 45) vm += ' — 75% warning threshold reached on reported amount';
      }
      else if (Number.isFinite(aud) && aud >= 0) {
        vm = `AUD ${aud.toFixed(2)} / AUD 60.00${aud >= 45 ? ' — 75% warning threshold reached' : ''}`;
      }
    }
    if (!spendSummary) section('Costs month to date', [`- Paperclip VM — ${vm}`, '- Other sources — not connected']);
  }
  return lines.join('\n') + '\n';
}

async function addSpendToExistingBrief({ call, issueId, date, summary, dryRun }) {
  const route = `/api/issues/${encodeURIComponent(issueId)}/documents/morning-brief-${date}`;
  const result = await call('GET', route);
  if (result.statusCode === 404) return; // The normal publisher will add the section.
  const doc = result.json;
  if (result.statusCode !== 200 || typeof doc?.body !== 'string' || !doc.latestRevisionId) {
    throw new Error('Could not read the current morning brief revision');
  }
  if (dryRun || /^## Spend meter$/m.test(doc.body)) return;
  if (doc.lockedAt) throw new Error('Morning brief is locked');
  const body = `${doc.body.trimEnd()}\n\n## Spend meter\n${summary}\n`;
  await call('PUT', route, { title: doc.title, format: 'markdown', body, baseRevisionId: doc.latestRevisionId });
  const saved = await call('GET', route);
  if (saved.statusCode !== 200 || !saved.json?.body?.includes(`## Spend meter\n${summary}\n`)) {
    throw new Error('Could not verify spend section in the morning brief');
  }
}

async function publishMorningBrief({ call, companyPath, readIssues, issues, state, report, agentsById,
  lastRunByIssue, briefing, nowMs, dryRun }) {
  const { dateStr, dayOfWeek } = toAwstParts(nowMs);
  const documentPath = `/api/issues/${encodeURIComponent(briefing.issueId)}/documents/morning-brief-${dateStr}`;
  const existing = await call('GET', documentPath);
  const placeholder = existing.statusCode === 200 && !existing.json?.lockedAt && existing.json?.latestRevisionId &&
    existing.json.body?.includes(UNKNOWN_NEEDS_HEADING) ? existing.json : null;
  if (existing.statusCode === 200 && !placeholder) {
    if (!dryRun) state.lastMorningBriefDate = dateStr;
    return;
  }
  if (existing.statusCode !== 200 && existing.statusCode !== 404) throw new Error(`Morning brief lookup failed (HTTP ${existing.statusCode})`);
  const target = issues.find((issue) => issue.id === briefing.issueId);
  if (target?.title !== 'Daily brief' || !briefing.projectId || target.projectId !== briefing.projectId) {
    throw new Error('Morning brief requires the standing Daily brief issue in Agent Ops');
  }
  const projects = await call('GET', `${companyPath}/projects`);
  if (projects.statusCode !== 200 || !Array.isArray(projects.json) ||
      !projects.json.some((project) => project.id === briefing.projectId && project.name === 'Agent Ops')) {
    throw new Error('Could not verify the Agent Ops project for the morning brief');
  }

  const cutoff = dayOfWeek === 0 ? nowMs - 7 * DAY_MS :
    Date.parse(toAwstParts(nowMs - DAY_MS).dateStr) - AWST_OFFSET_MS;
  const candidates = (await readIssues('done')).filter((issue) => issue.status === 'done' &&
    Date.parse(issue.completedAt) >= cutoff && Date.parse(issue.completedAt) <= nowMs);
  const completed = [];
  for (const issue of candidates) {
    const at = Date.parse(issue.completedAt);
    const comments = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`);
    if (comments.statusCode !== 200 || !Array.isArray(comments.json)) {
      throw new Error(`Morning brief proof lookup failed (HTTP ${comments.statusCode})`);
    }
    const proof = proofReference(comments.json, issue, Math.max(cutoff, Date.parse(issue.createdAt) || 0), nowMs);
    completed.push({ issue, proof: proof || null, at });
  }
  completed.sort((a, b) => b.at - a.at || issueLine(a.issue).localeCompare(issueLine(b.issue)));
  const current = issues.filter((issue) => issue.id !== target.id);
  const failed = (run) => ['failed', 'timed_out'].includes(run?.status);
  const activeFailures = new Set([...Object.keys(state.escalations || {}), ...report.escalated.map((i) => i.issueId)]);
  const requeued = new Set([...report.requeued, ...report.rewoken.map((i) => i.issueId)]);
  const failures = current.filter((issue) => !requeued.has(issue.id) && (
    activeFailures.has(issue.id) || (issue.status === 'blocked' && failed(lastRunByIssue.get(issue.id)))))
    .map(issueLine);

  const agents = [];
  if (dayOfWeek === 0) {
    for (const agent of agentsById.values()) {
      const runs = await call('GET', `${companyPath}/heartbeat-runs?agentId=${encodeURIComponent(agent.id)}&limit=${RUN_FEED_LIMIT}`);
      if (runs.statusCode !== 200 || !Array.isArray(runs.json)) throw new Error('Could not read runs for the Sunday scorecard');
      const recent = runs.json.filter((run) => run.agentId === agent.id &&
        Date.parse(run.finishedAt) >= cutoff && Date.parse(run.finishedAt) <= nowMs);
      // Filtered-out rows don't prove that the capped response contains the whole week.
      const count = (predicate) => {
        const n = recent.filter(predicate).length;
        return runs.json.length >= RUN_FEED_LIMIT ? `≥${n}` : n;
      };
      agents.push({ agent, unclaimed: count(queueUnclaimed), done: candidates.filter((i) => i.assigneeAgentId === agent.id).length,
        failed: count(failed),
        blocked: current.filter((i) => i.assigneeAgentId === agent.id && i.status === 'blocked').length });
    }
  }
  report.morningBrief = formatMorningBrief({ repairs: state.repairs, availability: availabilityMode() === 'on' ? report.availability : [], issues: current, completed, failures, agents,
    joshUserId: briefing.joshUserId, cost: briefing.cost, spendSummary: briefing.spendSummary, nowMs, held: {
      assignmentEvidence: report.provenButBlocked,
      usageRetryReconciliation: report.usageRetryReconciliation.map((entry) => entry.identifier),
    } });
  if (dryRun) return;

  // A date-specific key and create-only revision reconcile retries after an uncertain response.
  let body = report.morningBrief;
  if (placeholder) {
    // Keep anything another job appended to the placeholder.
    let extra = placeholder.body.replace(unknownBrief(dateStr).trimEnd(), '').trim();
    if (/^## Spend meter$/m.test(body)) extra = extra.replace(/^## Spend meter\n(?:(?!#).*(?:\n|$))*/m, '').trim();
    if (extra) body += `\n${extra}\n`;
  }
  const saved = await call('PUT', documentPath, {
    title: `Morning brief — ${dateStr}`, format: 'markdown', body,
    baseRevisionId: placeholder ? placeholder.latestRevisionId : null,
  });
  if (!placeholder && saved.statusCode === 409 && (await call('GET', documentPath)).statusCode === 200 ||
      saved.statusCode >= 200 && saved.statusCode < 300) {
    state.lastMorningBriefDate = dateStr;
    return;
  }
  throw new Error(`Morning brief write failed (HTTP ${saved.statusCode})`);
}

export async function sweepOnce(options = {}) {
  // Shadow mode is disjoint from recovery: no API calls, state, or notifications.
  if (Object.hasOwn(options, 'shadowSnapshot')) {
    return { shadow: reconcileShadow(options.shadowSnapshot, options.nowMs ?? Date.now()) };
  }
  const paperclipHost = options.paperclipHost ?? '127.0.0.1';
  const paperclipPort = options.paperclipPort ?? 3101;
  const sidecarHost = options.sidecarHost ?? '127.0.0.1';
  const sidecarPort = options.sidecarPort ?? 3102;
  const automationKey = options.automationKey ?? process.env.PAPERCLIP_AUTOMATION_KEY ?? 'automation-key';
  const workerToken = options.workerToken ?? process.env.PAPERCLIP_WORKER_TOKEN ?? 'worker-token';
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const issueListTimeoutMs = options.issueListTimeoutMs ?? options.requestTimeoutMs ?? ISSUE_LIST_TIMEOUT_MS;
  // Only whole-list reads get the longer limit; writes and single-issue reads keep the short one.
  const isIssueList = (method, route) => method === 'GET' && /^\/api\/(?:companies\/[^/]+\/)?issues\?/.test(route);
  const paperclip = (method, route, headers, body = null) =>
    httpJson(paperclipHost, paperclipPort, method, route, headers, body,
      isIssueList(method, route) ? issueListTimeoutMs : timeoutMs);
  const dryRun = Boolean(options.dryRun) || options.closeOnly === true;
  const fastPasses = options.fastPasses === true;
  const applyProvenClose = !options.dryRun && options.applyProvenClose === true;
  const reassignMode = stuckReassignMode(options);

  const authHeaders = {
    authorization: `Bearer ${automationKey}`,
  };
  const sidecarHeaders = {
    authorization: `Bearer ${workerToken}`,
  };

  const report = {
    forceReleased: [],
    expiredLeaseCandidates: [],
    replayHeld: [],
    unconfirmedWrites: [],
    pendingReconciliation: [],
    requeued: [],
    usageRetries: [],
    usageReleased: [],
    usageRetryReconciliation: [],
    usageRetryExhausted: [],
    usageChecksUnavailable: [],
    provenButBlocked: [],
    provenCloseCandidates: [],
    provenClosed: [],
    provenCloseRefused: [],
    provenCloseIneligible: [],
    proofChecksUnavailable: [],
    unsnoozed: [],
    canaryCancelled: [], // Retained for existing report consumers; never populated.
    staleCanaryCandidates: [],
    escalated: [],
    stuckReassign: { enabled: reassignMode.enabled, write: reassignMode.write, candidates: [], reassigned: [], refused: [], held: [], failures: [] },
    morningBrief: null,
    expiredTests: [],
    testExpiryStoppedRuns: [],
    testExpiryFailures: [],
    alertAutoClosed: [],
    alertAutoCloseFailures: [],
    spotAuditIds: [],
    continuationCapHit: [],
    continuationCapFailures: [], // Retained for existing report consumers; no cap writes are attempted.
  };

  let workerStatus = null;
  const readLeases = async () => {
    const res = await httpJson(sidecarHost, sidecarPort, 'GET', '/worker-leases/status', sidecarHeaders, null, timeoutMs).catch(() => null);
    workerStatus ??= res;
    const leases = res?.json?.activeLeases;
    return res?.statusCode === 200 && Array.isArray(leases) && leases.every((l) => l?.leaseId && l.issueId && Number.isFinite(l.expiresAt))
      ? leases : null;
  };
  // Force-release has no atomic expiry/ownership precondition. Even a second read cannot make it safe.
  const leases = await readLeases();
  const leasedIds = new Set(leases?.map(({ issueId }) => issueId));
  report.leaseCheckUnavailable = leases === null;
  report.expiredLeaseCandidates = (leases ?? []).filter((l) => l.expiresAt <= nowMs)
    .map(({ leaseId, issueId }) => ({ leaseId, issueId }));
  report.leaseStatusUnknown = report.leaseCheckUnavailable;
  report.expiredLeaseIssues = [...new Set(report.expiredLeaseCandidates.map(l => l.issueId))];
  // 2. Fetch open issues. Checks that need done issues fetch them separately.
  const companyId = options.companyId ?? process.env.PAPERCLIP_COMPANY_ID ?? '';
  const openQuery = `?status=${OPEN_STATUSES.join(',')}`;
  const hasValidIssuesShape = (res) =>
    Boolean(res && res.statusCode < 400 && (Array.isArray(res.json) || Array.isArray(res.json?.issues)));
  const asList = (res) => (Array.isArray(res?.json) ? res.json : Array.isArray(res?.json?.issues) ? res.json.issues : []);
  let issuesRes = null;
  try {
    const retryWindowMs = retryMs(options.openIssuesRetryWindowMs, OPEN_ISSUES_RETRY_WINDOW_MS);
    const retryIntervalMs = retryMs(options.openIssuesRetryIntervalMs, OPEN_ISSUES_RETRY_INTERVAL_MS);
    const wait = options.openIssuesRetrySleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const clock = options.openIssuesRetryClock ?? Date.now;
    const deadline = clock() + retryWindowMs;
    const legacyPath = `/api/issues${openQuery}`;
    let path = companyId && companyId !== 'default'
      ? `/api/companies/${encodeURIComponent(companyId)}/issues${openQuery}` : legacyPath;
    for (let attempt = 1; ; attempt += 1) {
      let thrown = null;
      try {
        issuesRes = await paperclip('GET', path, authHeaders);
      } catch (error) {
        thrown = error;
        issuesRes = null;
      }
      // Filter client-side too, in case a server ignores the status query.
      if (!thrown && hasValidIssuesShape(issuesRes)) break;
      // Route compatibility is not an outage retry. Never fall back after a refusal or 5xx.
      if (!thrown && attempt < OPEN_ISSUES_MAX_ATTEMPTS && path !== legacyPath &&
          [404, 405].includes(issuesRes?.statusCode)) {
        path = legacyPath;
        continue;
      }
      const transient = thrown ? isTransientPaperclipError(thrown) : isTransientIssuesResponse(issuesRes);
      const remaining = deadline - clock();
      if (!transient || attempt >= OPEN_ISSUES_MAX_ATTEMPTS || remaining <= 0 || retryWindowMs <= 0) {
        if (thrown) throw thrown;
        throw new Error('Could not read open Paperclip issues');
      }
      const waitMs = Math.min(retryIntervalMs, remaining);
      console.warn(`[paperclip-sweeper] open Paperclip issues unavailable; retrying in ${waitMs}ms`);
      await wait(waitMs);
    }
  } catch (error) {
    const writerKey = options.writerKey ?? process.env.PAPERCLIP_SWEEPER_WRITER_KEY;
    const issueId = options.briefIssueId ?? process.env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID;
    const projectId = options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
    if (!dryRun && writerKey && issueId && projectId && toAwstParts(nowMs).hour >= 7) {
      // Best effort: the read failure is what gets reported.
      await publishUnknownBrief({ issueId, projectId, nowMs,
        call: (method, route, body) => paperclip(method, route, { authorization: `Bearer ${writerKey}` }, body),
      }).catch(() => {});
    }
    throw error;
  }
  const companyPath = `/api/companies/${encodeURIComponent(companyId)}`;
  // The existing automation credential is scoped to status and lease operations.
  const writerKey = options.writerKey ?? process.env.PAPERCLIP_SWEEPER_WRITER_KEY;
  const call = (method, route, body) => paperclip(method, route,
    writerKey ? { authorization: `Bearer ${writerKey}` } : authHeaders, body);
  // A cancel that stops a live run is recorded in the issue activity feed, but the record does not say
  // which write caused it. A time is not a receipt, so any stop since the sweep began makes the expiry
  // unverified, whoever caused it. Returns 'unverified' when the feed cannot be read whole.
  const expiryCancelledRun = async (issueId, since) => {
    const response = await call('GET', `/api/issues/${encodeURIComponent(issueId)}/activity`).catch(() => null);
    const events = completeProofList(response, 'activity');
    if (!events) return 'unverified';
    // Only a stop that came from a status change counts, not an older one or a manual stop.
    const stopped = events.find((event) => event?.action === 'heartbeat.cancelled' &&
      event?.details?.source === 'issue_status_cancelled' &&
      event?.details?.issueId === issueId &&
      (!Number.isFinite(Date.parse(event?.createdAt)) || Date.parse(event.createdAt) >= since));
    if (!stopped) return null;
    // A blank id must not read as "nothing was stopped".
    return [stopped.details.runId, stopped.entityId].find((id) => typeof id === 'string' && id.trim()) ?? 'unknown';
  };
  // One read per status per sweep; a failed read is not cached, so a later caller retries as before.
  const issueReads = new Map();
  const readIssues = (status) => {
    if (!issueReads.has(status)) {
      const pending = (async () => {
        const result = await call('GET', `${companyPath}/issues?status=${status}`);
        if (!hasValidIssuesShape(result)) throw new Error(`Issue lookup failed (HTTP ${result.statusCode})`);
        return asList(result);
      })();
      pending.catch(() => { if (issueReads.get(status) === pending) issueReads.delete(status); });
      issueReads.set(status, pending);
    }
    // Done issues this sweep reopened: the memoized list is older than the write, so every consumer
    // (hygiene, morning brief, spot audit) gets it with those issues removed.
    return issueReads.get(status).then((list) => (status === 'done' ? list.filter((issue) => !reopenedThisSweep.has(issue.id)) : list));
  };
  const reopenedThisSweep = new Set();
  const open = asList(issuesRes).filter((i) => OPEN_STATUSES.includes(i.status));
  // --retry-cap-undo: a separate one-shot. Nothing else in the sweep runs, so no other write can happen.
  if (options.retryCapUndo) {
    await runRetryCapUndo({ report, issues: open, call, apply: options.retryCapUndoApply === true, writerKey, estopFile: options.estopFile });
    return report;
  }
  if (options.repeatBlockUndo) {
    await runRepeatBlockUndo({ report, issues: open, call, apply: options.repeatBlockUndoApply === true, writerKey, estopFile: options.estopFile, nowMs, options });
    return report;
  }
  if (options.blockedSortUndo) {
    const undoFile = options.stateFile ?? process.env.PAPERCLIP_SWEEPER_STATE ?? DEFAULT_STATE_FILE;
    const undoState = options.state ?? loadSweeperState(undoFile);
    await runBlockedSortUndo({ report, call, apply: options.blockedSortUndoApply === true, writerKey, estopFile: options.estopFile, state: undoState, readLeases, nowMs });
    if (options.blockedSortUndoApply === true && !options.state) saveSweeperState(undoFile, undoState);
    return report;
  }
  report.staleCanaryCandidates = open.filter((issue) => isCanary(issue) && nowMs - Date.parse(issue.createdAt) > DAY_MS)
    .map(({ id }) => id);
  const staleCanaryIds = new Set(report.staleCanaryCandidates);
  // Tracking-only issues allow no automatic closure, so test expiry leaves them alone.
  const expiring = open.filter((issue) => expiredTest(issue, nowMs) && !trackingOnly(issue));
  const expiringIds = new Set(expiring.map((issue) => issue.id));
  const issues = open.filter((issue) => !expiringIds.has(issue.id));
  for (const issue of expiring) {
    const recordFailure = (reason) => report.testExpiryFailures.push({ id: issue.id, reason });
    const snapshotHold = leasedIds.has(issue.id) ? 'lease_present'
      : executionLocked(issue) ? 'execution_locked' : !leases ? 'lease_state_unavailable' : null;
    if (snapshotHold) {
      recordFailure(snapshotHold);
      continue;
    }
    if (dryRun) {
      report.expiredTests.push(issue.id);
      continue;
    }
    try {
      if (!writerKey) throw new Error('writer credential required');
      const currentLeases = await readLeases();
      if (!currentLeases || currentLeases.some((lease) => lease.issueId === issue.id)) {
        recordFailure(currentLeases ? 'lease_present' : 'lease_state_unavailable');
        continue;
      }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const current = await call('GET', route);
      if (current.statusCode !== 200) throw new Error(`HTTP ${current.statusCode}`);
      if (current.json?.id !== issue.id || !expiredTest(current.json, nowMs) || trackingOnly(current.json)) continue;
      if (executionLocked(current.json)) {
        recordFailure('execution_locked');
        continue;
      }
      const ownerHold = await ownerCloseHold(current.json, call, markedOrHeldByPerson, options);
      if (ownerHold) {
        recordFailure(ownerHold);
        continue;
      }
      // The board cancels an issue's active run when the status becomes cancelled. A checkout
      // granted after this read is therefore stopped by our write, so the outcome is only a clean
      // expiry when the board shows it did not cancel a run.
      const result = await call('PATCH', route, { status: 'cancelled', comment: TEST_EXPIRY_COMMENT });
      if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`HTTP ${result.statusCode}`);
      const saved = await call('GET', route).catch(() => null);
      if (saved?.statusCode === 200 && saved.json?.id === issue.id && saved.json.status === 'cancelled') {
        const cancelledRun = await expiryCancelledRun(issue.id, nowMs - EXPIRY_CLOCK_SKEW_MS);
        if (cancelledRun === 'unverified') {
          // The activity feed could not be read whole, so this write may have stopped a run.
          recordFailure('run_stop_unverified');
          continue;
        }
        if (cancelledRun) {
          // Live work was stopped about now, by this write or another: report it, never as a clean expiry.
          recordFailure('run_stop_unverified');
          report.testExpiryStoppedRuns.push({ id: issue.id, runId: cancelledRun });
          continue;
        }
        report.expiredTests.push(issue.id);
      } else {
        recordFailure('cancellation_unconfirmed');
      }
    } catch (error) {
      recordFailure(/^HTTP \d+$/.test(error.message) ? error.message : writerKey ? 'request failed' : 'writer credential required');
    }
  }

  const held = new Set(issues.filter(trackingOnly).map(i => i.id));

  Object.assign(report, staleDigestLists(issues, nowMs));

  const agentsRes = companyId
    ? await paperclip('GET', `/api/companies/${encodeURIComponent(companyId)}/agents`, authHeaders)
    : null;
  const agentsById = new Map((Array.isArray(agentsRes?.json) ? agentsRes.json : []).map((a) => [a.id, a]));

  // Latest run per issue (newest first from the API), to spot runs that hit their time limit.
  const runsRes = companyId
    ? await paperclip('GET', `/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?limit=${RUN_FEED_LIMIT}`, authHeaders).catch(() => null)
    : null;
  const lastRunByIssue = new Map();
  const runHistoryByIssue = new Map();
  const runsJson = runsRes?.statusCode === 200 ? runsRes.json : null;
  const companyRuns = Array.isArray(runsJson) ? runsJson : runsJson?.runs ?? runsJson?.items;
  for (const r of Array.isArray(companyRuns) ? companyRuns : []) {
    const iid = r?.issueId || r?.contextSnapshot?.issueId;
    if (!iid) continue;
    if (!runHistoryByIssue.has(iid)) runHistoryByIssue.set(iid, []);
    runHistoryByIssue.get(iid).push(r);
  }
  for (const [id, history] of runHistoryByIssue) {
    if (!runOrderHold(history)) lastRunByIssue.set(id, history[0]);
  }
  const maxContinuations = resolveMaxContinuationsPerIssue(options, process.env);
  const continuationWindowMs = Number(options.continuationWindowMs ?? process.env.PAPERCLIP_CONTINUATION_WINDOW_MS) || DEFAULT_CONTINUATION_WINDOW_MS;
  report.runsChecked = runsRes ? runsRes.statusCode : null; // 200 = latest runs visible for the time-limit rule

  // Stale execution locks: release an issue's lock only when every run it names has ended (or no longer
  // exists) for 30+ minutes, its owner is not running it, no worker lease covers it, and a re-read just
  // before the write shows the same lock. POST /api/issues/:id/admin/force-release (board key; keeps the
  // assignee and status) has no compare-and-set, so the response's `previous` run ids are checked after
  // the write and any mismatch is reported for reconciliation. Never throws out of the sweep.
  report.staleLocks = { enabled: staleLockReleaseEnabled(options), candidates: [], released: [], held: [], failures: [] };
  try {
    const sl = report.staleLocks;
    const cap = Number.isInteger(options.staleLockMaxReleases) && options.staleLockMaxReleases >= 0
      ? options.staleLockMaxReleases : STALE_LOCK_MAX_RELEASES_PER_PASS;
    const minAge = Number.isFinite(options.staleLockMinAgeMs) ? options.staleLockMinAgeMs : STALE_LOCK_MIN_AGE_MS;
    const estopFile = options.estopFile;
    const slHold = (issue, reason) => sl.held.push({ issueId: issue.id, identifier: issue.identifier || issue.id, reason });
    const runFeedOk = Array.isArray(companyRuns);
    const liveRunOnIssue = (issueId) => (companyRuns || []).some((r) =>
      (r?.issueId || r?.contextSnapshot?.issueId) === issueId && !STALE_LOCK_TERMINAL.has(r?.status));
    const readLockRun = async (runId) => {
      const res = await paperclip('GET', `/api/heartbeat-runs/${encodeURIComponent(runId)}`, authHeaders).catch(() => null);
      if (res?.statusCode === 404) return { runId, missing: true };
      if (res?.statusCode !== 200 || res.json?.id !== runId || typeof res.json.status !== 'string') return null;
      return { runId, status: res.json.status, endedMs: runEndedMs(res.json) };
    };
    const lockedIssues = sl.enabled ? issues.filter((issue) => executionLocked(issue)) : [];
    let stopped = false;
    for (const issue of lockedIssues) {
      if (stopped) break;
      if (trackingOnly(issue)) { slHold(issue, 'tracking_only'); continue; }
      // A recovery hold is settled through the board's recovery flow, not by clearing the lock.
      if (issue.executionUncertain || issue.recoveryHold || issue.executionRecovery || issue.executionRecoveryAction ||
          issue.executionBlocker || issue.metadata?.executionRecovery || issue.metadata?.recoveryHold) {
        slHold(issue, 'execution_recovery_pending');
        continue;
      }
      const runIds = lockRunIds(issue);
      if (!runIds.length) { slHold(issue, 'no_run_id'); continue; }
      if (!leases) { slHold(issue, 'lease_state_unavailable'); continue; }
      if (leasedIds.has(issue.id)) { slHold(issue, 'lease_present'); continue; }
      const owners = [issue.executionAgentId, issue.assigneeAgentId, issue.checkedOutBy]
        .filter((id) => typeof id === 'string' && id);
      if (owners.length && !agentsById.size) { slHold(issue, 'agent_state_unavailable'); continue; }
      if (owners.some((id) => agentsById.get(id)?.status === 'running') && (!runFeedOk || liveRunOnIssue(issue.id))) {
        slHold(issue, runFeedOk ? 'agent_running_on_issue' : 'agent_running_run_feed_unavailable');
        continue;
      }
      const runs = await Promise.all(runIds.map(readLockRun));
      if (runs.some((r) => !r)) { slHold(issue, 'run_state_unavailable'); continue; }
      const live = runs.find((r) => !r.missing && !STALE_LOCK_TERMINAL.has(r.status));
      if (live) { slHold(issue, 'run_not_terminal'); continue; }
      const lockMs = trustedTimestamp(issue.executionLockedAt) || trustedTimestamp(issue.updatedAt);
      const endedMs = runs.map((r) => r.missing ? lockMs : r.endedMs);
      if (endedMs.some((ms) => !Number.isFinite(ms))) { slHold(issue, 'run_age_unknown'); continue; }
      if (endedMs.some((ms) => nowMs - ms < minAge)) { slHold(issue, 'run_recent'); continue; }
      const summary = runs.map((r) => ({ runId: r.runId, state: r.missing ? 'not_found' : r.status }));
      const candidate = { issueId: issue.id, identifier: issue.identifier || issue.id, runs: summary };
      sl.candidates.push(candidate);
      if (dryRun) continue;
      if (sl.released.length >= cap) { slHold(issue, 'release_cap_reached'); continue; }
      const fail = (reason) => sl.failures.push({ issueId: issue.id, identifier: candidate.identifier, reason });
      if (!writerKey) { fail('writer credential required'); continue; }
      if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }
      const currentLeases = await readLeases();
      if (!currentLeases) { slHold(issue, 'lease_state_unavailable'); continue; }
      if (currentLeases.some((lease) => lease.issueId === issue.id)) { slHold(issue, 'lease_present'); continue; }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const reread = await call('GET', route).catch(() => null);
      const fresh = reread?.json?.issue ?? reread?.json;
      if (reread?.statusCode !== 200 || fresh?.id !== issue.id) { slHold(issue, 'issue_state_unavailable'); continue; }
      if (LOCK_FIELDS.some((key) => (fresh[key] ?? null) !== (issue[key] ?? null))) { slHold(issue, 'lock_changed'); continue; }
      const released = await call('POST', `${route}/admin/force-release`).catch(() => null);
      if (!released || released.statusCode < 200 || released.statusCode >= 300) {
        const reason = released ? `HTTP ${released.statusCode}` : 'request failed';
        fail(reason);
        // A refused credential fails the same way for every issue: stop rather than repeat it.
        if (released?.statusCode === 401 || released?.statusCode === 403) stopped = true;
        continue;
      }
      const prev = released.json?.previous;
      const after = released.json?.issue ?? released.json;
      if (!prev || (prev.checkoutRunId ?? null) !== (issue.checkoutRunId ?? null) ||
          (prev.executionRunId ?? null) !== (issue.executionRunId ?? null)) {
        // The lock changed between the re-read and the write (or the board did not say what it cleared).
        report.unconfirmedWrites.push({ issueId: issue.id, action: 'stale_lock_release', reason: 'lock_changed_during_release' });
        report.pendingReconciliation.push({ issueId: issue.id, identifier: candidate.identifier, action: 'stale_lock_release',
          sourceStatus: issue.status, runId: runIds.join(','), reason: 'lock_changed_during_release',
          nextStep: 'Check whether a new run checked this issue out just before the release, and re-wake it if so.' });
        continue;
      }
      if (after?.checkoutRunId || after?.executionRunId) { fail('release_unconfirmed'); continue; }
      sl.released.push(candidate);
      const text = redactForStoreSend(`Released a stale execution lock (sweeper): ${summary.map((r) =>
        `run ${r.runId} is ${r.state === 'not_found' ? 'not found' : r.state}`).join('; ')}, ended 30+ minutes ago, ` +
        'with no live run or worker lease on this issue. Assignee and status are unchanged.');
      const posted = await call('POST', `${route}/comments`, { body: text }).catch(() => null);
      if (!posted || posted.statusCode < 200 || posted.statusCode >= 300) {
        fail(posted ? `comment HTTP ${posted.statusCode}` : 'comment request failed');
      }
    }
  } catch (error) {
    report.staleLocks.error = String(error?.message || error).slice(0, 200);
  }

  // The memoized done list is the one the hygiene pass reads anyway.
  const doneIssues = queuedHoldReleaseEnabled(options) ? await readIssues('done').catch(() => null) : [];
  const queuedIds = new Set([...runHistoryByIssue].filter(([, runs]) => runs.some(isNeverStartedQueued)).map(([id]) => id));
  // The retry-cap pass reuses the latest comment response from the queued-hold pass.
  const commentCache = new Map();
  await runQueuedHoldPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options, commentCache,
    doneIssues: doneIssues ?? [], queuedIds });
  if (!doneIssues) report.queuedHolds.failures.push({ reason: 'done_issues_unavailable' });
  await runRetryCapPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options, commentCache });
  await runRetryRecoverPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options, commentCache });
  await runMissingProofPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options, commentCache });
  await runCloseRequestPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options, commentCache });
  await runHubClearedAlertsPass({ report, issues, call, dryRun, writerKey, estopActive: () => readEstop(options.estopFile).active, nowMs, options,
    openStatuses: OPEN_STATUSES, replayHold: issueReplayHold, trackingOnly, ownerCloseHold: (fresh, c) => ownerCloseHold(fresh, c, markedOrHeldByPerson, options), readLeases, completeList: completeProofList,
    terminalRuns: STALE_LOCK_TERMINAL });

  const issuePath = (id) => `/api/issues/${encodeURIComponent(id)}`;
  const readIssueEvidence = (path) =>
    paperclip('GET', path, authHeaders).catch(() => null);
  const hold = (issue, reason) => {
    report.replayHeld.push({ issueId: issue.id, reason });
    return null;
  };
  const sameAssignment = (a, b) => ['assigneeAgentId', 'assigneeUserId', 'visibility']
    .every((key) => (a[key] ?? null) === (b[key] ?? null));
  const sameRevision = (a, b) => ['statusVersion', 'updatedAt']
    .every((key) => (a[key] ?? null) === (b[key] ?? null));
  const usageReleased = new Set(); // one test per allowance per sweep
  const releaseParked = async (issue) => {
    if (!writerKey) return 'writer credential required';
    if (readEstop(options.estopFile).active) return 'estop_active';
    const route = issuePath(issue.id);
    const read = await call('GET', route).catch(() => null);
    const fresh = read?.json?.issue ?? read?.json;
    if (read?.statusCode !== 200 || fresh?.id !== issue.id || !usageParked(fresh) || !sameAssignment(issue, fresh) || executionLocked(fresh)) return 'issue_changed';
    // Returning usage lifts only the usage hold. Any other hold on the task stays.
    if (issueReplayHold({ ...fresh, status: 'todo', unblockDescriptor: null }) || fresh.executionBlocker || fresh.activeRecoveryAction ||
        leasedIds.has(issue.id)) return 'held_for_another_reason';
    const currentLeases = await readLeases();
    if (!currentLeases) return 'lease_state_unavailable';
    if (currentLeases.some((l) => l.issueId === issue.id)) return 'lease_present';
    const res = await call('PATCH', route, { status: 'todo', unblockDescriptor: null }).catch(() => null);
    return res?.statusCode >= 200 && res.statusCode < 300 ? null : 'not_saved';
  };
  const readRun = async (issue) => {
    const response = await readIssueEvidence(`${issuePath(issue.id)}/runs`);
    const history = response?.json;
    if (response?.statusCode !== 200 || !Array.isArray(history) ||
        history.some((r) => !(r?.runId || r?.id) || typeof r.status !== 'string')) return { reason: 'run_history_unavailable' };
    const orderingHold = runOrderHold(runHistoryByIssue.get(issue.id) ?? []) || runOrderHold(history);
    if (orderingHold) return { reason: orderingHold };
    const snapshot = lastRunByIssue.get(issue.id);
    const snapshotId = snapshot?.runId || snapshot?.id;
    const current = history[0];
    const id = current?.runId || current?.id;
    const run = id ? { ...(snapshotId === id ? snapshot : {}), ...current, id } : null;
    // Compare the two views, and refuse if any run is still possibly active.
    const reason = runReplayHold(snapshot) || runReplayHold(run) ||
      (snapshot && (snapshotId !== id || snapshot.status !== current?.status) ? 'run_changed' : null) ||
      (history.some((r) => !TERMINAL_RUN_STATUSES.has(r.status)) ? 'run_active_or_unknown' : null);
    return { run, reason };
  };
  const checkWake = async (issue, priorRun) => {
    const snapshotHold = issueReplayHold(issue);
    if (snapshotHold) return hold(issue, snapshotHold);
    if (leasedIds.has(issue.id)) return hold(issue, 'lease_present');
    const [{ run, reason }, currentLeases] = await Promise.all([readRun(issue), readLeases()]);
    if (reason) return hold(issue, reason);
    if (!currentLeases) return hold(issue, 'lease_state_unavailable');
    if (currentLeases.some((l) => l.issueId === issue.id)) return hold(issue, 'lease_present');
    if (priorRun && (priorRun.run?.id !== run?.id || priorRun.run?.status !== run?.status)) return hold(issue, 'run_changed');
    const res = await readIssueEvidence(issuePath(issue.id));
    const current = res?.json;
    if (res?.statusCode !== 200 || current?.id !== issue.id) return hold(issue, 'issue_state_unavailable');
    const currentHold = issueReplayHold(current);
    if (currentHold) return hold(issue, currentHold);
    if (current.status !== issue.status || !sameAssignment(issue, current) || !sameRevision(issue, current)) return hold(issue, 'issue_changed');
    return { current, run };
  };
  // Reads can rule out a wake, but cannot fence a concurrent checkout or prove a dispatch.
  // No supported API atomically checks the wake preconditions and returns a wake receipt.
  const reconcileWake = (issue, action, runId = null, reason = 'atomic_wake_unavailable',
    nextStep = 'Verify the issue, lease, and wake/run history before any manual action.') => {
    report.pendingReconciliation.push({ issueId: issue.id, identifier: issue.identifier || issue.id,
      action, sourceStatus: issue.status, runId, reason, nextStep });
  };

  const stateFile = options.stateFile ?? process.env.PAPERCLIP_SWEEPER_STATE ?? DEFAULT_STATE_FILE;
  const state = options.state ?? loadSweeperState(stateFile);
  state.reassignments = state.reassignments || {};
  let reassignStopped = false;
  const nightOn = nightShiftEnabled(options);
  const nightWin = nightWindow(options);
  if (nightOn) report.nightShift = { enabled: true, window: nightWin, held: [], selfAssignHeld: [] };
  const projectId = options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
  const briefIssueId = options.briefIssueId ?? process.env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID ??
    issues.find((issue) => issue.projectId === projectId && issue.title === 'Daily brief')?.id;
  const notify = options.notify ?? ((text) => sendTelegram(text));
  report.rewoken = [];
  report.notified = [];

  // Alert-bridge "Agent in error: X" issues close themselves, with a proof comment, once agent X has been seen
  // non-error for 30+ minutes across sweeps. The first non-error sighting is kept in sweeper state; any error
  // sighting resets it. Needs the writer credential; never touches tracking-only issues; dry runs write nothing.
  const alertClosed = new Set();
  // Issues the close-request pass closed this sweep are treated like auto-closed alerts: no later pass touches them
  // (a comment on a closed issue would reopen it).
  for (const c of report.closeRequests?.closed ?? []) alertClosed.add(c.issueId);
  for (const id of report.hubClearedAlerts?.closed ?? []) alertClosed.add(id);
  state.alertClear = state.alertClear || {};
  for (const issue of issues) {
    const named = AGENT_ERROR_TITLE.exec(issue.title || '');
    if (!named || trackingOnly(issue)) continue;
    const agent = [...agentsById.values()].find((a) => String(a.name || '').toLowerCase() === named[1].toLowerCase());
    if (!agent) continue;
    if (agent.status === 'error') { delete state.alertClear[issue.id]; continue; }
    const since = state.alertClear[issue.id] ?? nowMs;
    if (!dryRun) state.alertClear[issue.id] = since;
    if (nowMs - since < ALERT_CLEAR_MS) continue;
    // Never close an alert that a run still owns or a worker holds (reviewer request on PR 74).
    const alertHold = executionLocked(issue) ? 'execution_locked' : !leases ? 'lease_state_unavailable'
      : leasedIds.has(issue.id) ? 'lease_present' : null;
    if (alertHold) { report.alertAutoCloseFailures.push({ id: issue.id, reason: alertHold }); continue; }
    if (dryRun) { report.alertAutoClosed.push(issue.id); alertClosed.add(issue.id); continue; }
    try {
      if (!writerKey) throw new Error('writer credential required');
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const current = await call('GET', route);
      if (current.statusCode !== 200) throw new Error(`HTTP ${current.statusCode}`);
      if (current.json?.id !== issue.id || !OPEN_STATUSES.includes(current.json.status) || trackingOnly(current.json)) continue;
      const ownerHold = await ownerCloseHold(current.json, call, markedOrHeldByPerson, options);
      if (ownerHold) {
        report.alertAutoCloseFailures.push({ id: issue.id, reason: ownerHold });
        continue;
      }
      if (executionLocked(current.json)) throw new Error('execution_locked');
      const currentLeases = await readLeases();
      if (!currentLeases) throw new Error('lease_state_unavailable');
      if (currentLeases.some((lease) => lease.issueId === issue.id)) throw new Error('lease_present');
      const proof = `Closed by the sweeper: agent ${agent.name} has reported status "${agent.status}" (not error) ` +
        `since ${new Date(since).toISOString()} (30+ minutes, checked ${new Date(nowMs).toISOString()}). ` +
        'Reopen this issue if the alert fires again.\n\n' +
        `[PROOF] command=paperclip-sweeper-alert-auto-close agent=${agent.name} verified_at=${new Date(nowMs).toISOString()}`;
      const result = await call('PATCH', route, { status: 'done', comment: proof });
      if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`HTTP ${result.statusCode}`);
      report.alertAutoClosed.push(issue.id);
      alertClosed.add(issue.id);
      delete state.alertClear[issue.id];
    } catch (error) {
      report.alertAutoCloseFailures.push({ id: issue.id, reason: /^(?:HTTP \d+|execution_locked|lease_present|lease_state_unavailable)$/.test(error.message) ?
        error.message : writerKey ? 'request failed' : 'writer credential required' });
    }
  }
  for (const id of Object.keys(state.alertClear)) if (!issues.some((i) => i.id === id)) delete state.alertClear[id];

  // Same result three times running: block once (paperclip-repeat-block.mjs; report-only by default).
  await runRepeatBlockPass({ report, issues, runsByIssue: runHistoryByIssue, leases, readLeases, call, dryRun, writerKey, estopFile: options.estopFile,
    nowMs, state, skipIds: new Set([...held, ...alertClosed, ...(report.retryCap?.capped ?? []).map((c) => c.issueId)]),
    issueHold: issueReplayHold, waiting: (run) => queueUnclaimed(run) || USAGE_LIMIT_ERROR.test(runError(run)), options });
  for (const { issueId } of report.repeatBlock.blocked) held.add(issueId); // no later pass works from the older copy

  // JOSA-999 I88: done needs proof. Reopen recently-done agent tasks that have no [PROOF] comment (needs the writer credential).
  report.doneWithoutProof = [];
  report.doneWithoutProofFailures = [];
  state.noProofReopened = state.noProofReopened || {};
  state.noProofReopenedOnce = state.noProofReopenedOnce || {};
  for (const [id, at] of Object.entries(state.noProofReopenedOnce)) {
    if (nowMs - Number(at) > NO_PROOF_ONCE_KEEP_MS) delete state.noProofReopenedOnce[id];
  }
  const proofMode = proofReopenMode(process.env, options);
  report.doneWithoutProofSkipped = [];
  let proofReopens = 0;
  for (const [id, completedAt] of Object.entries(state.noProofReopened)) {
    if (nowMs - Date.parse(completedAt) > NO_PROOF_STATE_KEEP_MS) delete state.noProofReopened[id];
  }
  if (fastPasses) report.fastPasses = true;
  if (writerKey && proofMode !== 'off' && !fastPasses) {
    try {
      for (const issue of doneWithoutProofCandidates(await readIssues('done'), state, nowMs, options)) {
        if (trackingOnly(issue)) continue;
        const comments = await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`);
        // Fail closed: an unreadable comment list never reopens anything.
        if (comments.statusCode !== 200 || !Array.isArray(comments.json)) { report.doneWithoutProofFailures.push({ id: issue.id, reason: `HTTP ${comments.statusCode}` }); continue; }
        if (hasDoneProof(comments.json, issue, nowMs)) continue;
        // Fail closed: if the activity feed cannot be read whole, we cannot tell who closed it, so skip.
        const activity = completeProofList(await call('GET', `/api/issues/${encodeURIComponent(issue.id)}/activity`).catch(() => null), 'activity');
        if (!activity) { report.doneWithoutProofSkipped.push({ id: issue.id, reason: 'activity_unreadable' }); continue; }
        if (completedByPerson(activity)) { report.doneWithoutProofSkipped.push({ id: issue.id, reason: 'completed_by_person' }); continue; }
        // Each task is reopened at most once ever: state plus a marker comment from an earlier reopen.
        if (state.noProofReopenedOnce[issue.id] || hasPriorNoProofReopen(comments.json)) { report.doneWithoutProofSkipped.push({ id: issue.id, reason: 'already_reopened_once' }); continue; }
        if (proofReopens >= NO_PROOF_MAX_REOPENS_PER_SWEEP) { report.doneWithoutProofSkipped.push({ id: issue.id, reason: 'sweep_cap' }); continue; }
        report.doneWithoutProof.push(issue.id);
        proofReopens++;
        if (dryRun || proofMode === 'report') continue;
        if (readEstop(options.estopFile).active) { report.doneWithoutProofFailures.push({ id: issue.id, reason: 'estop_active' }); break; }
        const reopened = await call('PATCH', `/api/issues/${encodeURIComponent(issue.id)}`, { status: 'todo', comment: noProofComment(issue) });
        if (reopened.statusCode < 200 || reopened.statusCode >= 300) {
          report.doneWithoutProofFailures.push({ id: issue.id, reason: `HTTP ${reopened.statusCode}` });
          continue;
        }
        state.noProofReopened[issue.id] = issue.completedAt;
        reopenedThisSweep.add(issue.id);
        state.noProofReopenedOnce[issue.id] = nowMs;
      }
    } catch {
      report.doneWithoutProofFailures.push({ id: '*', reason: 'request failed' });
    }
  }

  const { dateStr: todayAwst, hour } = toAwstParts(nowMs);
  const openIds = new Set(issues.filter((i) => !alertClosed.has(i.id)).map((i) => i.id));
  const newEscalations = [];
  const availability = availabilityMode();
  if (availability !== 'off' && agentsById.size) {
    const feed = Array.isArray(companyRuns) ? companyRuns : [];
    const runs = [...feed];
    // List responses sometimes omit the typed error. Read back to each agent's newest refusal: Paperclip restarts
    // a refused job about six times, and those attempts end without the provider's message.
    const recent = new Map();
    for (const run of feed) {
      if (!run?.agentId || !agentsById.has(run.agentId) || !run.id || run.status !== 'failed' ||
          (run.errorCode && run.errorCode !== 'adapter_failed') || run.errorMessage) continue;
      const at = Date.parse(run.finishedAt);
      if (at <= nowMs && nowMs - at <= 24 * HOUR_MS) recent.set(run.agentId, [...(recent.get(run.agentId) ?? []), run]);
    }
    const issueComments = new Map(); // restarted attempts share one task, so read its comments once
    const commentsOf = (id) => {
      if (!issueComments.has(id)) issueComments.set(id, call('GET', '/api/issues/' + encodeURIComponent(id) + '/comments').catch(() => null));
      return issueComments.get(id);
    };
    await mapLimit([...recent.values()], READ_CONCURRENCY, async list => {
      list.sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
      for (const r of list.slice(0, USAGE_RUNS_READ)) {
        const issueId = r.issueId || r.contextSnapshot?.issueId;
        if (r.errorCode === 'adapter_failed' && issueId) {
          const response = await commentsOf(issueId);
          const event = response?.statusCode === 200
            ? adapterRefusal(r, agentsById.get(r.agentId), response.json?.comments ?? response.json) : null;
          if (event) { runs.push(event); return; }
          continue;
        }
        const res = await paperclip('GET', '/api/heartbeat-runs/' + encodeURIComponent(r.id), authHeaders).catch(() => null);
        if (res?.statusCode === 200 && res.json?.id === r.id && res.json.agentId === r.agentId && res.json.status === 'failed') {
          runs.push({ ...res.json, finishedAt: r.finishedAt });
          if (refusal(res.json, Date.parse(r.finishedAt))) return;
        }
      }
    });
    try {
      const rows = refreshAvailability({ agents: [...agentsById.values()], runs, nowMs, dryRun });
      report.availability = rows.map(({name, status, availability}) => ({ name:sanitizeAgentLabel(name, 'unknown'), status, ...availability }));
      if (availability === 'on') for (const row of rows)
        agentsById.get(row.id).availability = { ...row.availability, pool: row.key };
    } catch {
      report.availabilityError = 'snapshot_unavailable';
      // Keep unrelated monitoring running. Unknown state must never initiate a handover.
      if (availability === 'on') for (const agent of agentsById.values())
        agent.availability = { blocked:true, reason:'unknown' };
    }
  }
  const backlogDigest = [];

  const recordEscalation = (issue, reason) => {
    report.escalated.push({ issueId: issue.id, identifier: issue.identifier, reason });
    const prior = state.escalations[issue.id];
    // JOSA-871: with the freshness pass on, a still-blocked issue is raised again every 24 h.
    const repeatDue = Boolean(prior) && issue.status === 'blocked' && freshnessEnabled(process.env) &&
      nowMs - (prior.lastAt || prior.firstAt || 0) >= STALE_HOURS.reEscalateEvery * HOUR_MS;
    if (!prior || repeatDue) {
      const entry = { identifier: issue.identifier || issue.id, title: issue.title || '', reason,
        firstAt: prior?.firstAt || nowMs, lastAt: nowMs, repeat: Boolean(prior) };
      newEscalations.push(entry);
      if (!dryRun) {
        state.escalations[issue.id] = entry;
        // No board comment: the automation key may not comment (guard proxy scope). The escalation is
        // recorded in sweeper-state.json, sent to Josh once, and listed in the 08:30 digest.
      }
    }
  };

  // Blocked-issue proof reads (activity + comments) are read-only: fetch them in bounded parallel up front.
  // Lease reads that gate writes are not touched here.
  const blockedToRead = fastPasses ? [] : issues.filter((issue) => issue.status === 'blocked' && issue.assigneeAgentId &&
    !held.has(issue.id) && !alertClosed.has(issue.id) &&
    !(issue.id === briefIssueId || (staleCanaryIds.has(issue.id) && !isB10StuckCanary(issue))));
  const proofEndpoints = ['activity', 'comments'];
  const proofReadJobs = blockedToRead.flatMap((issue) => proofEndpoints.map((endpoint) => ({ issue, endpoint })));
  const proofReadResults = await mapLimit(proofReadJobs, READ_CONCURRENCY, async ({ issue, endpoint }) => {
    const issuePath = `/api/issues/${encodeURIComponent(issue.id)}`;
    const response = await httpJson(paperclipHost, paperclipPort, 'GET', `${issuePath}/${endpoint}`, authHeaders, null, timeoutMs).catch(() => null);
    return completeProofList(response, endpoint);
  });
  const blockedProofReads = new Map(blockedToRead.map((issue, i) =>
    [issue.id, proofEndpoints.map((_, j) => proofReadResults[i * proofEndpoints.length + j])]));

  // Kept whether or not the worker is a registered job, and for a worker of any name: a poll proves the PC is on.
  const pcLife = { lastSeenAt: state.pcLife?.lastSeenAt, workerId: state.pcLife?.workerId ?? state.automationDirect?.pc?.workerId };
  notePcLife(pcLife, workerStatus, nowMs);
  const pcRecord = Object.hasOwn(options, 'pcHealth') ? options.pcHealth : readPcHealth();
  let pcHealth = pcRecord;
  // The hub is asked only once the worker has gone quiet, so a normal sweep adds no request.
  if (!pcHealth && !(nowMs - pcLife.lastSeenAt <= FRESHNESS_LIMITS.pcHeartbeatFreshMs)) {
    pcHealth = await readHubPcOff({ tokenFile: options.edgeHubTokenFile, fetchImpl: options.hubFetch, now: options.hubClock });
  }
  // The hub's "off" is a pause, so it must not make the pass below move waiting PC tasks or tell josh about them.
  // With no health record, a recent poll from the PC worker proves the PC is on. Hermes Local alone doesn't: one failed job
  // puts it in error, and that called the whole PC off and left a task with an agent out of usage (JOSA-2512).
  const pcState = !pcRecord && nowMs - pcLife.lastSeenAt <= FRESHNESS_LIMITS.pcHeartbeatFreshMs ? 'healthy'
    : pcRouteState([...agentsById.values()], pcRecord, nowMs);
  const latestRunByAgent = new Map();
  for (const r of Array.isArray(companyRuns) ? companyRuns : []) if (r?.agentId && !latestRunByAgent.has(r.agentId)) latestRunByAgent.set(r.agentId, r);
  const outOfUsage = (agent) => reviewerOutOfUsage(agent, latestRunByAgent.get(agent.id), nowMs);

  for (const issue of issues) {
    if (held.has(issue.id)) continue;
    if (alertClosed.has(issue.id)) continue;
    if (heldByPaidPause(issue)) continue;
    if (issue.id === briefIssueId || (staleCanaryIds.has(issue.id) && !isB10StuckCanary(issue))) continue;
    if (maxContinuations > 0 && (issue.status === 'todo' || issue.status === 'in_progress')) {
      const history = runHistoryByIssue.get(issue.id) ?? [];
      const recentRuns = countRecentIssueRuns(history, issue.id, continuationWindowMs, nowMs);
      if (recentRuns >= maxContinuations) {
        const identifier = issue.identifier || issue.id;
        report.continuationCapHit.push({ id: issue.id, identifier, runs: recentRuns, cap: maxContinuations,
          ...(dryRun ? { dryRun: true } : {}) });
        if (!dryRun) {
          // Automation accepts status/assignment only; those fields cannot fence a concurrent checkout.
          // These reads are diagnostics for reconciliation, never permission to write.
          const currentLeases = await readLeases();
          const current = await readIssueEvidence(issuePath(issue.id));
          const row = current?.json;
          const reason = leasedIds.has(issue.id) || currentLeases?.some((lease) => lease.issueId === issue.id) ? 'lease_present'
            : !currentLeases ? 'lease_state_unavailable'
            : history.some((run) => !TERMINAL_RUN_STATUSES.has(run.status)) ? 'run_active_or_unknown'
            : issueReplayHold(issue) || issue.activeRecoveryAction || current?.statusCode !== 200 || row?.id !== issue.id ||
              row.status !== issue.status || !sameAssignment(issue, row) || !sameRevision(issue, row) || trackingOnly(row) ||
              issueReplayHold(row) || row.activeRecoveryAction ? 'ownership_or_revision_unverified' : 'atomic_block_unavailable';
          const windowHours = Math.max(1, Math.round(continuationWindowMs / HOUR_MS));
          reconcileWake(issue, 'continuation_cap', null, reason,
            `Hard continuation-loop cap hit (${recentRuns} runs in ${windowHours}h, cap ${maxContinuations}); verify ownership, leases, and recent runs before any manual action.`);
        }
        continue;
      }
    }

    if (!fastPasses && issue.status === 'blocked' && issue.assigneeAgentId) {
      const issuePath = `/api/issues/${encodeURIComponent(issue.id)}`;
      const [activity, comments] = blockedProofReads.get(issue.id) ?? [null, null];
      const identifier = issue.identifier || issue.id;
      if (!activity || !comments) {
        report.proofChecksUnavailable.push(identifier);
        continue;
      }

      // Unscoped or older proof is reported with its reason and left blocked for review.
      const currentComments = commentsSinceCheckout(issue, activity, comments);
      const stalledClosure = hasStalledClosure(issue, currentComments);
      const refusal = stalledClosure ? storedAssigneeProofRefusal(issue, currentComments, comments) : null;
      if (refusal === 'unscoped_assignee_proof' || refusal === 'stale_assignee_proof') {
        report.provenCloseIneligible.push({ identifier, reason: refusal });
      }
      const storedProof = stalledClosure && findStoredAssigneeProof(issue, currentComments);
      // JOSA-543: the close also needs the assignee's newest comments to carry complete assignment evidence
      // from the latest checkout's run, re-read against the issue's latest run and unchanged issue row.
      const unbound = () => {
        if (storedProof) report.provenCloseIneligible.push({ identifier, reason: 'proof_not_bound_to_latest_run' });
      };
      const proof = checkAssigneeProof(issue, activity, comments);
      if (proof === null) {
        unbound();
        report.proofChecksUnavailable.push(identifier);
        continue;
      }
      let bound = false;
      if (proof) {
        const read = readIssueEvidence;
        const runs = await read(`${issuePath}/runs`);
        const latest = runs?.statusCode === 200 && Array.isArray(runs.json) ? runs.json[0] : null;
        const detail = (latest?.runId ?? latest?.id) === proof ? await read(issuePath) : null;
        const row = detail?.statusCode === 200 ? detail.json : null;
        bound = Boolean(row && !trackingOnly(row) && Number.isSafeInteger(issue.statusVersion) && issue.statusVersion >= 0 &&
          ['id','companyId','status','statusVersion','assigneeAgentId','assigneeUserId','executionRunId',
           'checkoutRunId','executionLockedAt','title','description'].every(key => row[key] === issue[key]) &&
          assignmentEvidencePlan(row, proof).digest === assignmentEvidencePlan(issue, proof).digest);
        if (!bound) {
          unbound();
          report.proofChecksUnavailable.push(identifier);
          continue;
        }
      }
      if (storedProof && !bound) unbound();
      if (storedProof && bound) {
        report.provenCloseCandidates.push(identifier);
        if (applyProvenClose) {
          // Stored proof cannot fence a concurrent checkout. No atomic close API is available, and an unconditional
          // PATCH carries no row-version, lock or assignment precondition, so a checkout or reassignment that lands
          // after the row is read is closed over. This stays report-only until the server can conditionally close
          // the same unlocked assignment and reject a changed row.
          const reason = report.leaseCheckUnavailable ? 'lease_check_unavailable'
            : leasedIds.has(issue.id) ? 'lease_present'
            : issue.executionLockedAt || issue.executionRunId || issue.checkoutRunId ? 'execution_locked'
            : issue.activeRecoveryAction ? 'recovery_hold' : 'atomic_close_unavailable';
          reconcileWake(issue, 'proven_close', null, reason);
        }
      }
      if (bound || stalledClosure) {
        report.provenButBlocked.push(identifier);
        continue;
      }
    }

    if (options.closeOnly) continue;

    const priorRetry = state.usageRetries?.[issue.id];
    // Old versions persisted this marker before sending the PATCH. Neither the marker
    // nor a later todo proves a dispatch; keep the marker intact for reconciliation.
    const reconcileLegacyRetry = (run) => {
      if (priorRetry?.runId && (!run || run.id === priorRetry.runId)) {
        reconcileWake(issue, 'usage_retry', priorRetry.runId, 'legacy_retry_receipt_unverified');
      }
    };
    if (issue.status !== 'blocked' && priorRetry?.runId) {
      reconcileLegacyRetry((await readRun(issue)).run);
    }

    if (issue.status === 'blocked' && !(availability === 'on' && usageParked(issue))) { // parked tasks: step 2a-ii
      const { run, reason } = await readRun(issue);
      reconcileLegacyRetry(run);
      if (reason) {
        if (reason === 'run_history_unavailable') report.usageChecksUnavailable.push(issue.identifier || issue.id);
        hold(issue, reason);
      } else {
        const usage = decideUsageRetry(run, priorRetry, nowMs, agentsById.get(issue.assigneeAgentId)?.name);
        const identifier = issue.identifier || issue.id;
        if (usage === 'exhausted') report.usageRetryExhausted.push(identifier);
        if (usage === 'retry' && !limited(agentsById.get(issue.assigneeAgentId))) {
          const checked = await checkWake(issue, { run });
          if (!checked) {
            report.usageChecksUnavailable.push(identifier);
            continue;
          }
          if (decideUsageRetry(checked.run, priorRetry, nowMs, agentsById.get(issue.assigneeAgentId)?.name) !== 'retry') {
            hold(issue, 'quota_evidence_changed');
            continue;
          }
          const matchesHold = row => Number.isSafeInteger(issue.statusVersion) && issue.statusVersion >= 0 &&
            !trackingOnly(row) && row.statusVersion === issue.statusVersion && Boolean(row.assigneeAgentId) &&
            row.assigneeUserId === null && row.checkoutRunId === null && row.executionRunId === null && row.executionLockedAt === null &&
            row.metadata?.usageHold?.statusVersion === issue.statusVersion && row.metadata.usageHold.runId === run.id;
          if (matchesHold(issue) && matchesHold(checked.current)) {
            report.usageRetries.push({ identifier, attempt: (priorRetry?.count || 0) + 1 });
            if (options.applyUsageRetry) report.usageRetryReconciliation.push({ identifier, issueId: issue.id,
              runId: run.id, statusVersion: issue.statusVersion, reason: 'legacy_usage_retry_requires_atomic_hold' });
          } else if (issue.metadata?.usageHold) report.usageChecksUnavailable.push(identifier);
          reconcileWake(checked.current, 'usage_retry', checked.run.id);
        }
        if (usage) continue;
      }
    }

    if (fastPasses) continue;

    const labels = Array.isArray(issue.labels) ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];

    // 2a. deferred-until:YYYY-MM-DD unsnooze
    const deferLabel = labels.find((l) => /^deferred-until:\d{4}-\d{2}-\d{2}$/i.test(l));
    if (deferLabel) {
      const targetDate = deferLabel.split(':')[1];
      if (todayAwst >= targetDate) {
        const checked = await checkWake(issue);
        if (checked && issueLabels(checked.current).includes(deferLabel)) {
          reconcileWake(checked.current, 'unsnooze', checked.run?.id);
        }
        continue;
      }
    }

    // 2a-ii. A task parked for lack of usage goes back to its agent once that agent has usage again, or, when nobody else
    // can take it, as the one task that tests whether usage has returned.
    const parkedForUsage = usageParked(issue);
    if (parkedForUsage && availability === 'on' && !report.availabilityError) {
      const owner = agentsById.get(issue.assigneeAgentId);
      const pool = owner?.availability?.pool ?? issue.assigneeAgentId;
      if (owner && !['paused', 'terminated'].includes(owner.status) && !availabilityBlocked(owner, nowMs) && !usageReleased.has(pool)) {
        const identifier = issue.identifier || issue.id;
        const why = dryRun ? 'preview' : await releaseParked(issue);
        if (limited(owner) && !['held_for_another_reason', 'lease_present'].includes(why)) usageReleased.add(pool);
        report.usageReleased.push({ identifier, agent: sanitizeAgentLabel(owner.name, 'unknown'), ...(why && { held: why }) });
        continue;
      }
    }

    // 2b. Reassign stuck tasks whose owner cannot run (or stuck-canary) / report wake candidates / escalate.
    const decision = recoverDecision(
      classifyStaleIssue(issue, agentsById, nowMs, state, lastRunByIssue, { stuckReassignEnabled: reassignMode.enabled, planHoldEnabled: planHoldEnabled(options) }),
      { issue, owner: agentsById.get(issue.assigneeAgentId), lastRun: lastRunByIssue.get(issue.id), pcState, state, nowMs, enabled: reassignMode.enabled });
    if (decision.action === 'reassign') {
      const sr = report.stuckReassign;
      const identifier = issue.identifier || issue.id;
      const age = hoursSince(issue.updatedAt || issue.createdAt, nowMs);
      const currentOwner = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
      const quotaMove = limited(currentOwner);
      const applyMove = reassignMode.write && (!reassignMode.quotaOnly ||
        (availability === 'on' && quotaMove && decision.reason === 'allowance_unavailable'));
      if (quotaMove && (report.availabilityError || !availabilityBlocked(currentOwner, nowMs) || (!parkedForUsage && (issue.status !== 'todo' || issue.startedAt)) || currentOwner.status === 'paused' || workingAgentsMode() !== 'on')) {
        sr.held.push({ issueId: issue.id, identifier, reason: 'allowance_hold' });
        continue;
      }
      const ownerBlocked = Boolean(currentOwner && (currentOwner.status === 'paused' || currentOwner.status === 'error' ||
        NO_REWAKE_AGENT_NAMES.has(String(currentOwner.name || '').trim().toLowerCase())));
      const seatUnclaimed = decision.reason === 'queue_unclaimed';
      const maybeEscalateAt24h = () => {
        // An unclaimed job that does not move is raised at once, as it was before moves existed.
        if (seatUnclaimed || (age >= STALE_HOURS.ownerCannotRun && (ownerBlocked || decision.reason === 'pc_route_down'))) recordEscalation(issue, decision.reason);
      };
      if (typeof issue.projectId !== 'string' || !issue.projectId.trim()) {
        sr.refused.push({ issueId: issue.id, identifier, reason: 'missing_project' });
        maybeEscalateAt24h();
        continue;
      }
      const queuedClaim = onlyQueuedClaim(issue, runHistoryByIssue.get(issue.id) ?? []); // never started: may be cancelled
      // A task parked for lack of usage is judged as the untouched to-do task it will become.
      const asWaiting = (row) => parkedForUsage ? { ...row, status: 'todo', startedAt: null, unblockDescriptor: null } : row;
      const unlocked = asWaiting(queuedClaim ? withoutLock(issue) : issue);
      const snapshotHold = stayPut(issue, nowMs) ?? (quotaMove && onlyThisAgent(issue, currentOwner) ? 'limited_to_one_agent' : null) ?? (!leases ? 'lease_state_unavailable'
        : leasedIds.has(issue.id) ? 'lease_present'
        : executionLocked(unlocked) ? 'execution_locked'
        : (issueReplayHold(unlocked) || issue.executionBlocker || issue.activeRecoveryAction) ? 'execution_uncertain_or_held'
        : !queuedClaim && (runHistoryByIssue.get(issue.id) ?? []).some((r) => !TERMINAL_RUN_STATUSES.has(r.status)) ? 'run_active_or_unknown'
        : !agentsById.size ? 'agent_state_unavailable'
        : null);
      if (snapshotHold) {
        sr.held.push({ issueId: issue.id, identifier, reason: snapshotHold });
        maybeEscalateAt24h();
        continue;
      }
      const prevReassign = state.reassignments[issue.id] || { count: 0, priorOwners: [] };
      const select = (pool) => {
        // A move never starts spending.
        pool = new Map([...pool].filter(([id, a]) => id === currentOwner?.id || !isPaidTask(issue, a, paidAgentNames(options))));
        const eligible = (quotaMove || handoffBySkillEnabled(options)) ? [...pool.values()].filter((ag) => ag && ag.type !== 'user' && ag.kind !== 'user' && ag.isHuman !== true &&
          FALLBACK_LIVE_ROLE_SET.has(String(ag.name || '').trim().toLowerCase()) &&
          !NO_REWAKE_AGENT_NAMES.has(String(ag.name || '').trim().toLowerCase()) &&
          FALLBACK_ELIGIBLE_STATUSES.has(String(ag.status || '').trim().toLowerCase())) : [];
        const permitted = eligible.filter(a => !isPaidTask(issue, a, paidAgentNames(options)));
        const skillPick = pickAgentBySkill(issue, permitted, prevReassign.priorOwners || []);
        if (quotaMove && requiredSkills(issue).length) return skillPick;
        if (quotaMove) pool = new Map([currentOwner, ...permitted].map(a => [a.id, a]));
        return skillPick ?? { agent: selectFallbackAgent(issue, pool, prevReassign.priorOwners || []) };
      };
      const picked = chooseFallback({ issue, agentsById, pcState, seatUnclaimed, outOfUsage, nowMs, select });
      const skillPick = picked?.reason ? picked : null;
      const target = picked?.agent;
      if (!target || isPaidTask(issue, target, paidAgentNames(options)) ||
          (quotaMove && requiredSkills(issue).length && !pickAgentBySkill(issue, [target]))) {
        sr.refused.push({ issueId: issue.id, identifier, reason: 'no_eligible_fallback_agent' });
        maybeEscalateAt24h();
        continue;
      }
      const oldOwner = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
      const oldOwnerName = sanitizeAgentLabel(oldOwner?.name, issue.assigneeAgentId ? 'unknown' : 'unassigned');
      const newOwnerName = sanitizeAgentLabel(target.name, target.id);
      const attempt = Number(prevReassign.count || 0) + 1;
      const candidate = {
        issueId: issue.id,
        identifier,
        fromAgentId: issue.assigneeAgentId ?? null,
        fromAgentName: oldOwnerName,
        toAgentId: target.id,
        toAgentName: newOwnerName,
        reason: decision.reason,
        attempt,
        dryRun: !applyMove,
      };
      sr.candidates.push(candidate);
      const moveWhy = isB10StuckCanary(issue) ? null : moveHold(unlocked, { owner: currentOwner, nowMs, pcState, mode: workingAgentsMode(options) });
      if (moveWhy) {
        sr.held.push({ issueId: issue.id, identifier, reason: moveWhy });
        maybeEscalateAt24h();
        continue;
      }
      if (!applyMove) {
        maybeEscalateAt24h();
        continue;
      }
      if (reassignStopped) {
        maybeEscalateAt24h();
        continue;
      }
      if (!writerKey) {
        sr.failures.push({ issueId: issue.id, identifier, reason: 'writer credential required' });
        maybeEscalateAt24h();
        continue;
      }
      if (readEstop(options.estopFile).active) {
        sr.failures.push({ issueId: issue.id, identifier, reason: 'estop_active' });
        reassignStopped = true;
        maybeEscalateAt24h();
        continue;
      }
      const currentLeases = await readLeases();
      if (!currentLeases || currentLeases.some((lease) => lease.issueId === issue.id)) {
        sr.held.push({ issueId: issue.id, identifier, reason: currentLeases ? 'lease_present' : 'lease_state_unavailable' });
        maybeEscalateAt24h();
        continue;
      }
      const route = `/api/issues/${encodeURIComponent(issue.id)}`;
      const reread = await call('GET', route).catch(() => null);
      const fresh = reread?.json?.issue ?? reread?.json;
      if (reread?.statusCode !== 200 || fresh?.id !== issue.id) {
        sr.held.push({ issueId: issue.id, identifier, reason: 'issue_state_unavailable' });
        maybeEscalateAt24h();
        continue;
      }
      if (typeof fresh.projectId !== 'string' || !fresh.projectId.trim()) {
        sr.refused.push({ issueId: issue.id, identifier, reason: 'missing_project' });
        maybeEscalateAt24h();
        continue;
      }
      if (parkedForUsage && !usageParked(fresh)) {
        sr.held.push({ issueId: issue.id, identifier, reason: 'issue_changed' });
        continue;
      }
      const freshUnlocked = asWaiting(queuedClaim ? withoutLock(fresh) : fresh);
      const staysPut = stayPut(fresh, nowMs) ?? (isB10StuckCanary(fresh) ? null : moveHold(freshUnlocked, { owner: currentOwner, nowMs, pcState, mode: workingAgentsMode(options) }));
      if (staysPut || executionLocked(freshUnlocked) || issueReplayHold(freshUnlocked) || fresh.executionBlocker || fresh.activeRecoveryAction) {
        sr.held.push({ issueId: issue.id, identifier, reason: staysPut ?? (executionLocked(freshUnlocked) ? 'execution_locked' : 'execution_uncertain_or_held') });
        maybeEscalateAt24h();
        continue;
      }
      if (fresh.status !== issue.status || !sameAssignment(issue, fresh) || (fresh.updatedAt ?? null) !== (issue.updatedAt ?? null)) {
        sr.held.push({ issueId: issue.id, identifier, reason: 'issue_changed' });
        maybeEscalateAt24h();
        continue;
      }
      // F193: a hand-off note written by a human/agent (issue.metadata.handoffNote) counts as provided; the
      // sweeper's generated note does not. `require` refuses the move without a valid provided note.
      const noteMode = handoffNoteMode(options);
      const providedNote = typeof fresh.metadata?.handoffNote === 'string' ? fresh.metadata.handoffNote : '';
      const havePlain = noteMode !== 'off' && providedNote.trim() !== '';
      const extraNote = noteMode === 'off' ? ''
        : havePlain ? providedNote.trim()
          : autoHandoffNote({ identifier, reason: decision.reason, oldOwnerName, newOwnerName });
      const noteGate = checkHandoff(noteMode, extraNote, { provided: havePlain });
      if (!noteGate.allow) {
        sr.held.push({ issueId: issue.id, identifier, reason: 'handoff_note_required' });
        state.handoffRefusals = state.handoffRefusals || {};
        if (!state.handoffRefusals[issue.id]) {
          state.handoffRefusals[issue.id] = nowMs;
          await call('POST', `${route}/comments`, { body: `Hand-off held: PAPERCLIP_HANDOFF_NOTE=require and no valid hand-off note (${noteGate.reasons.join(', ')}). Add a Done / Left / Evidence note in metadata.handoffNote to allow the move.` }).catch(() => null);
        }
        maybeEscalateAt24h();
        continue;
      }
      // The old owner's claim ends first; nothing is handed on while any of it is left.
      const claimLeft = await cancelOldClaim({ issue: fresh, call, readLeases, estopFile: options.estopFile,
        neverStarted: quotaMove || (!readOnlyJob(fresh) && !isB10StuckCanary(fresh)), personOk: quotaMove, refusedOnly: parkedForUsage });
      if (claimLeft) {
        sr.held.push({ issueId: issue.id, identifier, reason: claimLeft });
        maybeEscalateAt24h();
        continue;
      }
      if (readEstop(options.estopFile).active) {
        sr.failures.push({ issueId: issue.id, identifier, reason: 'estop_active' });
        reassignStopped = true;
        maybeEscalateAt24h();
        continue;
      }
      const labels = movedLabels(fresh, state);
      if (quotaMove && currentOwner && String(labels.for || '').trim().toLowerCase() === String(currentOwner.name).trim().toLowerCase()) labels.for = target.name;
      const patched = await call('PATCH', route, { assigneeAgentId: target.id, assigneeUserId: null, kvLabels: labels,
        ...(parkedForUsage && { status: 'todo', unblockDescriptor: null }) }).catch(() => null);
      if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
        const failReason = patched ? `HTTP ${patched.statusCode}` : 'request failed';
        sr.failures.push({ issueId: issue.id, identifier, reason: failReason });
        if (patched?.statusCode === 401 || patched?.statusCode === 403) reassignStopped = true;
        maybeEscalateAt24h();
        continue;
      }
      const confirmRes = await call('GET', route).catch(() => null);
      const saved = confirmRes?.json?.issue ?? confirmRes?.json;
      if (confirmRes?.statusCode !== 200 || saved?.id !== issue.id || saved.assigneeAgentId !== target.id || (saved.assigneeUserId ?? null) !== null) {
        sr.failures.push({ issueId: issue.id, identifier, reason: 'reassignment_unconfirmed' });
        maybeEscalateAt24h();
        continue;
      }
      const priorOwners = [...new Set([...(prevReassign.priorOwners || []), ...(issue.assigneeAgentId ? [issue.assigneeAgentId] : [])])];
      state.reassignments[issue.id] = {
        count: attempt,
        lastAt: nowMs,
        lastFrom: issue.assigneeAgentId ?? null,
        lastTo: target.id,
        priorOwners,
      };
      sr.reassigned.push(candidate);
      const handoffNote = formatReassignHandoffComment({
        oldOwnerName,
        newOwnerName,
        reason: decision.reason,
        attempt,
        maxAttempts: STALE_HOURS.maxReassigns,
      });
      const commentBody = [handoffNote,
        skillPick ? `Hand-off reason: ${skillReasonLine(skillPick.reason)}` : '',
        quotaMove ? `${oldOwnerName} is out of usage. Check what is already done before changing anything.` : '',
        extraNote,
        noteGate.flag ? `Hand-off note flagged: ${noteGate.reasons.join(', ')}` : ''].filter(Boolean).join('\n');
      const posted = await call('POST', `${route}/comments`, { body: commentBody }).catch(() => null);
      if (!posted || posted.statusCode < 200 || posted.statusCode >= 300) {
        sr.failures.push({ issueId: issue.id, identifier, reason: posted ? `comment HTTP ${posted.statusCode}` : 'comment request failed' });
      }
    } else if (decision.action === 'rewake') {
      // F106 (PAPERCLIP_NIGHT_SHIFT=on): heavy / non-urgent / night work is not started outside the night window. It stays queued.
      if (nightOn && nightShiftGate(issue, nowMs, nightWin).hold) {
        report.nightShift.held.push(issue.identifier || issue.id);
        continue;
      }
      const checked = await checkWake(issue);
      if (checked) reconcileWake(checked.current, 'rewake', checked.run?.id);
    } else if (decision.action === 'backlog_digest') {
      backlogDigest.push(issue);
    } else if (decision.action === 'escalate') {
      recordEscalation(issue, decision.reason);
    }
  }

  if (!dryRun) {
    // In every sweep, fast ones too, so a spell with the PC off has no gaps, and the freshness pass below sees this sweep's poll.
    state.pcLife = { lastSeenAt: pcLife.lastSeenAt, lastPollAt: pcLife.lastPollAt, workerId: pcLife.workerId };
    notePcOff(state, pcIsOff([...agentsById.values()], pcHealth, nowMs, pcLife.lastSeenAt), nowMs);
  }

  if (fastPasses) {
    if (!dryRun) {
      state.lastFastSweepAt = new Date(nowMs).toISOString();
      try {
        saveSweeperState(stateFile, state);
      } catch (e) {
        console.error('[paperclip-sweeper] could not save state:', e.message);
      }
    }
    return report;
  }

  // 2c-quater. Review router: any agent but the author reviews; a silent reviewer is replaced after 30 minutes.
  // Runs before the freshness pass so its fixed-table review path only fills cases the router left empty.
  await runReviewRouterPass({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, state, agentsById,
    runHistoryByIssue, companyRuns, newEscalations, skipIds: new Set([...held, ...alertClosed]), options });
  await runReviewHandoverPass({ report, issues, call, readLeases, dryRun, writerKey, estopFile: options.estopFile, nowMs, state, agentsById,
    companyRuns, outOfUsage, newEscalations, options });
  if (!options.closeOnly) await runBoardCadence({ report, issues, call, dryRun, writerKey, estopFile: options.estopFile,
    nowMs, state, agentsById, companyRuns, skipIds: new Set([...held, ...alertClosed]), options });

  const passCtx = { report, issues, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, options: { ...options, briefIssueId }, state, agentsById,
    readIssues, readLeases, companyPath, lastRunByIssue, runHistoryByIssue, commentCache, pcState, outOfUsage, newEscalations,
    saveState: () => saveSweeperState(stateFile, state) };
  // Finished jobs: close on the assignee's own proof, and have a second agent check clinical, privacy and live-system ones.
  const runPasses = options.closeOnly !== true;
  if (runPasses) await runProofClosePass({ ...passCtx, hasProof: hasAssigneeProofSinceCheckout });
  if (runPasses) await runSecondCheckPass(passCtx);
  for (const done of report.secondCheck?.done ?? []) if (['send_back', 'block_for_josh'].includes(done.action)) reopenedThisSweep.add(done.issueId);

  // 2c-ter. Freshness pass (JOSA-871): review paths, PC/dependency resumes, silent blocks, handoff watch.
  if (freshnessEnabled(process.env) && options.freshness !== false && agentsById.size) {
    const live = issues.filter((i) => openIds.has(i.id) && !held.has(i.id));
    const reviewRouter = reviewRouterMode(options);
    const estopActive = Boolean(readEstop(options.estopFile).active);
    const actions = planFreshness({ issues: live, agents: [...agentsById.values()], nowMs, state, pcHealth, reviewRouter, estopActive });
    if (!dryRun && !writerKey) {
      report.freshness = { planned: actions.map((a) => `${a.identifier}:${a.kind}`), applied: [], skipped: [],
        failed: actions.length ? [{ id: '*', kind: '*', reason: 'writer credential required' }] : [] };
    } else {
      const agentList = [...agentsById.values()];
      const replan = (fresh) => planFreshness({ issues: live.map((i) => (i.id === fresh.id ? fresh : i)), agents: agentList,
        nowMs, state, pcHealth, reviewRouter, estopActive, limits: { ...FRESHNESS_LIMITS, maxWritesPerSweep: Infinity } }).find((a) => a.issueId === fresh.id) || null;
      report.freshness = await applyFreshness({ actions, call, nowMs, state, dryRun, replan,
        estopNow: () => Boolean(readEstop(options.estopFile).active) });
      for (const e of report.freshness.escalations || []) {
        newEscalations.push({ identifier: e.identifier, title: 'PC resume did not hold', reason: e.reason, firstAt: nowMs });
      }
    }
    if (!dryRun) pruneFreshnessState(state, openIds);
  }

  // F111 (PAPERCLIP_REPAIR_SELFCHECK=on; off by default): prove each earlier repair on a later sweep. A repair is proven
  // by a run started since, a held lease, or progress. Otherwise it is marked unproven and escalated once (one comment
  // plus the needs=josh flag), never repeated silently. Then this sweep's repairs are recorded for the next sweep.
  if (repairSelfcheckEnabled(options)) {
    const rs = report.repairSelfcheck = { enabled: true, recorded: [], checked: [], escalated: [], failures: [] };
    state.repairChecks = state.repairChecks || {};
    const graceMs = repairGraceMs(options);
    const issueById = new Map(issues.map((i) => [i.id, i]));
    const liveRunsByIssue = new Map();
    for (const [iid, history] of runHistoryByIssue) {
      const live = history.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status));
      if (live.length) liveRunsByIssue.set(iid, live);
    }
    for (const [key, entry] of Object.entries(state.repairChecks)) {
      if (entry.at >= nowMs) continue; // recorded this sweep or in the future: check on the next one
      const open = openIds.has(entry.issueId) ? issueById.get(entry.issueId) : null;
      const verdict = evaluateRepair(entry, { issue: open, nowMs, leasedIds, liveRunsByIssue, allRunsByIssue: runHistoryByIssue, graceMs });
      if (verdict.outcome === 'pending') continue;
      rs.checked.push({ issue: entry.identifier, kind: entry.kind, outcome: verdict.outcome, evidence: verdict.evidence });
      if (dryRun) continue;
      if (verdict.outcome === 'unproven') {
        if (!writerKey) { rs.failures.push({ issue: entry.identifier, reason: 'writer credential required' }); continue; }
        if (readEstop(options.estopFile).active) { rs.failures.push({ issue: entry.identifier, reason: 'estop_active' }); continue; }
        const route = `/api/issues/${encodeURIComponent(entry.issueId)}`;
        if (!entry.escalationCommented) {
          const posted = await call('POST', `${route}/comments`, { body: unprovenRepairComment(entry, verdict.evidence) }).catch(() => null);
          if (!posted || posted.statusCode < 200 || posted.statusCode >= 300) {
            rs.failures.push({ issue: entry.identifier, reason: posted ? `comment HTTP ${posted.statusCode}` : 'comment request failed' });
            continue; // keep the entry: retry the escalation next sweep rather than lose it
          }
          entry.escalationCommented = true; // the comment is posted once; a retry of the flag must not duplicate it
        }
        const kv = open?.kvLabels && typeof open.kvLabels === 'object' ? open.kvLabels : {};
        const flagged = await call('PATCH', route, { kvLabels: { ...kv, needs: 'josh' } }).catch(() => null);
        if (!flagged || flagged.statusCode < 200 || flagged.statusCode >= 300) {
          rs.failures.push({ issue: entry.identifier, reason: flagged ? `flag HTTP ${flagged.statusCode}` : 'flag request failed' });
          continue; // keep the entry until the needs=josh flag lands
        }
        rs.escalated.push(entry.identifier);
      }
      delete state.repairChecks[key]; // proven, or unproven and escalated once: do not check again
    }
    if (!dryRun) {
      const repaired = [
        ...(report.staleLocks?.released ?? []).map((c) => ({ kind: 'lock_release', issueId: c.issueId, identifier: c.identifier,
          status: issueById.get(c.issueId)?.status ?? null, lockRunId: (c.runs?.[0]?.runId) ?? null })),
        ...(report.stuckReassign?.reassigned ?? []).map((c) => ({ kind: 'reassign', issueId: c.issueId, identifier: c.identifier,
          status: issueById.get(c.issueId)?.status ?? null, assigneeAgentId: c.toAgentId })),
        ...(report.queuedHolds?.released ?? []).map((c) => ({ kind: 'queued_hold_release', issueId: c.issueId,
          identifier: issueById.get(c.issueId)?.identifier ?? c.issueId, status: issueById.get(c.issueId)?.status ?? null })),
      ];
      for (const r of repaired) {
        if (recordRepair(state, { ...r, nowMs })) rs.recorded.push(`${r.identifier}:${r.kind}`);
      }
    }
    if (!dryRun) for (const [key, entry] of Object.entries(state.repairChecks)) if (nowMs - entry.at > 7 * DAY_MS) delete state.repairChecks[key];
  }

  if (runPasses) await runPaidPausePass(passCtx);
  // F91 (PAPERCLIP_SELF_ASSIGN=on; off by default): idle agents pick up unowned, skill-matched tasks, at most N a sweep.
  // Held, waiting-on-owner, clinical-lane and project-less tasks are skipped. PC agents are skipped when the PC is at its
  // job cap or down, so cloud agents take the work. F106 holds night work outside the window and puts it first inside it.
  if (selfAssignEnabled(options)) {
    const sa = report.selfAssign = { enabled: true, planned: [], assigned: [], skipped: [], failures: [] };
    try {
      const paidWaits = report.paidPause?.mode === 'on' && report.paidPause.atCap;
      const paidNames = paidAgentNames(options);
      const seats = [...agentsById.values()].filter((ag) => ag && !(paidWaits && isPaidTask({}, ag, paidNames)) && ag.type !== 'user' && ag.kind !== 'user' && ag.isHuman !== true &&
        FALLBACK_LIVE_ROLE_SET.has(String(ag.name || '').trim().toLowerCase()) &&
        !NO_REWAKE_AGENT_NAMES.has(String(ag.name || '').trim().toLowerCase()) &&
        !SELF_POLLING_AGENT_NAMES.has(String(ag.name || '').trim().toLowerCase()));
      const activeByAgent = new Map();
      const bump = (id) => { if (id) activeByAgent.set(id, (activeByAgent.get(id) || 0) + 1); };
      for (const history of runHistoryByIssue.values()) for (const r of history) if (!TERMINAL_RUN_STATUSES.has(r.status)) bump(r.agentId);
      for (const issue of issues) if (leasedIds.has(issue.id) || executionLocked(issue)) bump(issue.executionAgentId ?? issue.assigneeAgentId);
      const pcUnavailable = pcRouteState([...agentsById.values()], pcHealth, nowMs) === 'down';
      const candidates = issues.filter((i) => openIds.has(i.id) && !held.has(i.id) && !issueReplayHold(i) && !leasedIds.has(i.id));
      const plan = planSelfAssign({ issues: candidates, agents: seats.filter(a => !limited(a)), activeByAgent, max: selfAssignMax(options), pcUnavailable,
        allAgents: [...agentsById.values()], nowMs, nightShift: nightOn ? { window: nightWin } : null,
        exclude: paidWaits ? (i) => (isPaidTask(i) ? 'paid_work_waiting' : null) : null });
      if (!plan.picks.length && availability === 'on' && !report.availabilityError && workingAgentsMode() === 'on') {
        const trials = trialAgents(seats, issues, nowMs, Array.isArray(companyRuns) ? companyRuns : []).filter(a => !isPaidTask({}, a, paidNames));
        const trial = planSelfAssign({ issues: candidates.filter(i => readOnlyJob(i) && !i.startedAt && !isPaidTask(i)),
          agents: trials, activeByAgent, max: 1, pcUnavailable, allAgents: [...agentsById.values()], nowMs,
          nightShift: nightOn ? { window: nightWin } : null });
        plan.picks.push(...trial.picks);
      }
      sa.skipped = plan.skipped.filter(s => !plan.picks.some(p => (p.issue.identifier || p.issue.id) === s.identifier));
      if (nightOn) report.nightShift.selfAssignHeld = plan.skipped.filter((x) => x.reason === 'night_shift_hold').map((x) => x.identifier);
      for (const pick of plan.picks) {
        const identifier = pick.issue.identifier || pick.issue.id;
        sa.planned.push({ identifier, agent: sanitizeAgentLabel(pick.agent.name, pick.agent.id), reason: pick.reason });
        if (dryRun) continue;
        const fail = (reason) => sa.failures.push({ issueId: pick.issue.id, identifier, reason });
        if (!writerKey) { fail('writer credential required'); continue; }
        if (!leases) { fail('lease_state_unavailable'); continue; }
        if (readEstop(options.estopFile).active) { fail('estop_active'); break; }
        const route = `/api/issues/${encodeURIComponent(pick.issue.id)}`;
        const reread = await call('GET', route).catch(() => null);
        const fresh = reread?.json?.issue ?? reread?.json;
        if (reread?.statusCode !== 200 || fresh?.id !== pick.issue.id) { fail('issue_state_unavailable'); continue; }
        if (fresh.assigneeAgentId || fresh.assigneeUserId || fresh.status !== pick.issue.status || executionLocked(fresh) ||
            issueReplayHold(fresh) || trackingOnly(fresh) || selfAssignExclusion(fresh)) { fail('issue_changed'); continue; }
        if (pick.agent.availability?.trial && (!readOnlyJob(fresh) || fresh.startedAt || isPaidTask(fresh) ||
            !sameRevision(pick.issue, fresh) || !pickAgentBySkill(fresh, [pick.agent]) || availabilityBlocked(pick.agent, nowMs))) {
          fail('trial_no_longer_eligible'); continue;
        }
        const patched = await call('PATCH', route, { assigneeAgentId: pick.agent.id, assigneeUserId: null }).catch(() => null);
        if (!patched || patched.statusCode < 200 || patched.statusCode >= 300) {
          fail(patched ? `HTTP ${patched.statusCode}` : 'request failed');
          if (patched?.statusCode === 401 || patched?.statusCode === 403) break;
          continue;
        }
        const confirm = await call('GET', route).catch(() => null);
        const saved = confirm?.json?.issue ?? confirm?.json;
        if (confirm?.statusCode !== 200 || saved?.id !== pick.issue.id || saved.assigneeAgentId !== pick.agent.id) { fail('assignment_unconfirmed'); continue; }
        sa.assigned.push({ identifier, agent: sanitizeAgentLabel(pick.agent.name, pick.agent.id) });
        const posted = await call('POST', `${route}/comments`, { body: `Self-assigned (sweeper): ${pick.reason}` }).catch(() => null);
        if (!posted || posted.statusCode < 200 || posted.statusCode >= 300) fail(posted ? `comment HTTP ${posted.statusCode}` : 'comment request failed');
      }
    } catch (error) {
      sa.failures.push({ reason: String(error?.message || error).slice(0, 120) });
    }
  }

  if (runPasses) await runNightSafePass(passCtx);
  if (runPasses) await runDailyCheckJobPass(passCtx);
  if (runPasses) {
    try {
      const projects = await call('GET', `${companyPath}/projects`);
      if (projects.statusCode !== 200 || !Array.isArray(projects.json)) throw new Error('projects unavailable');
      const deferredIds = new Set(projects.json.filter((p) => String(p?.name || '').trim().toLowerCase() === 'deferred')
        .map((p) => p.id));
      await runHygienePass({ ...passCtx, deferredIds });
    } catch (error) {
      report.hygiene = { skipped: 'projects_unavailable', error: String(error?.message || error).slice(0, 120) };
    }
    try {
      const terminal = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'done']);
      const needsClosed = Array.isArray(companyRuns) && companyRuns.some((r) => terminal.has(r?.status));
      const done = needsClosed ? await readIssues('done').catch(() => []) : [];
      const cancelled = needsClosed ? await readIssues('cancelled').catch(() => []) : [];
      await runCostLedgerPass({ report, issues: [...issues, ...done, ...cancelled], agentsById, companyRuns, dryRun, options, state, call });
    } catch (error) { report.costLedger = { error: String(error?.message || error).slice(0, 120) }; }
  }
  // F16: weekly agent lounge task (PAPERCLIP_AGENT_LOUNGE=on; off by default). Idempotent: creates this
  // week's task if absent and closes other open lounge tasks. Needs the writer credential; dry runs write nothing.
  const loungeOn = loungeEnabled(options);
  if (loungeOn) report.lounge = { enabled: true, created: null, closed: [], failures: [] };
  if (loungeOn && projectId) {
    try {
      const plan = planLounge({ issues, projectId, nowMs });
      // A truncated/paginated open-issue listing could hide this week's lounge: never create on an incomplete list.
      if (plan.create && completeProofList(issuesRes, 'issues') === null) {
        report.lounge.skipped = 'issue_list_incomplete';
        console.error('[lounge] open-issue listing may be truncated; skipping lounge create');
        plan.create = null;
      }
      report.lounge.planned = { create: plan.create, close: plan.close.map((i) => i.identifier || i.id) };
      if (!dryRun && writerKey) {
        if (plan.create && !readEstop(options.estopFile).active) {
          const made = await call('POST', `${companyPath}/issues`, { title: plan.create, description: LOUNGE_DESCRIPTION,
            status: 'todo', projectId, assigneeAgentId: null, assigneeUserId: null });
          if (made?.statusCode >= 200 && made.statusCode < 300) report.lounge.created = plan.create;
          else report.lounge.failures.push({ reason: `create HTTP ${made?.statusCode}` });
        }
        for (const old of plan.close) {
          if (readEstop(options.estopFile).active) { report.lounge.failures.push({ issueId: old.id, reason: 'estop_active' }); break; }
          const route = `/api/issues/${encodeURIComponent(old.id)}`;
          const fresh = await call('GET', route).catch(() => null);
          const ownerHold = fresh?.statusCode === 200 && fresh.json?.id === old.id ? await ownerCloseHold(fresh.json, call, markedOrHeldByPerson, options) : 'issue_state_unavailable';
          if (ownerHold) { report.lounge.failures.push({ issueId: old.id, reason: ownerHold }); continue; }
          const closed = await call('PATCH', route, { status: 'cancelled' }).catch(() => null);
          if (closed?.statusCode >= 200 && closed.statusCode < 300) report.lounge.closed.push(old.identifier || old.id);
          else report.lounge.failures.push({ issueId: old.id, reason: `close HTTP ${closed?.statusCode}` });
        }
      }
    } catch (error) {
      report.lounge.failures.push({ reason: String(error?.message || error).slice(0, 120) });
    }
  }

  if (runPasses) await runBlockedSortPass(passCtx);
  if (runPasses) await runSeenBeforePass(passCtx);
  // One fixed-field line per failed run, in a task document (no comment, so nobody is woken). Last, because it touches the task's updated time.
  await runFailedRunNotes({ report, issues, runsByIssue: runHistoryByIssue, agentsById, call, dryRun, writerKey, estopFile: options.estopFile, nowMs, state,
    skipIds: new Set([...issues.filter(trackingOnly).map((i) => i.id), ...alertClosed]), options });

  // Failed runs, newly blocked and overdue tasks, without needing the PC. Counts only.
  await runWorkAlertsPass({ report, issues, companyRuns, dryRun, nowMs, state, notify, options });

  // Forget state for issues that closed or moved (a status change resets the clock).
  if (!dryRun) {
    for (const map of [state.escalations, state.rewakes, state.timeoutRetries || {}, state.reassignments || {}, state.handoffRefusals || {}, state.reviewRouter || {}]) {
      for (const id of Object.keys(map)) if (!openIds.has(id)) delete map[id];
    }
  }

  // 2c-bis. Agent drift, checked hourly: one alert when an agent goes into error, one when it recovers.
  if (agentsById.size && nowMs - (state.lastAgentCheckAt || 0) >= HOUR_MS) {
    const get = async (p) => {
      const res = await paperclip('GET', p, authHeaders).catch(() => null);
      return res?.statusCode === 200 ? res.json : null;
    };
    const credits = await agentsOutOfCredits({ agents: [...agentsById.values()], issues, prior: state.agentCredits, get, companyId, nowMs })
      .catch(() => ({ out: new Set(), next: state.agentCredits }));
    if (availability === 'on' && !report.availabilityError) {
      for (const agent of agentsById.values()) if (limited(agent)) credits.out.add(agent.id);
    }
    const { changes, next } = agentDriftChanges([...agentsById.values()], state.agentDrift || {}, nowMs, credits.out);
    report.agentDrift = changes;
    report.outOfCredits = [...credits.out].map((id) => agentsById.get(id)?.name || id);
    newEscalations.push(...changes);
    if (!dryRun) { state.agentDrift = next; state.agentCredits = credits.next; state.lastAgentCheckAt = nowMs; }
  }

  if (runPasses) {
    try {
      await runAgentErrorRecoverPass({ report, issues, agentsById, companyRuns, call, dryRun, writerKey,
        estopFile: options.estopFile, nowMs, state, notify,
        options: { ...options, companyId, agentOpsProjectId: options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID } });
    } catch (error) {
      report.agentErrorRecover = { error: String(error?.message || error).slice(0, 120) };
    }
  }
  if (!dryRun) state.repairs = [...(state.repairs ?? []).filter((r) => nowMs - r.at < DAY_MS), ...repairsIn(report, nowMs)].slice(-500);

  if (availability === 'on') availabilityAlerts({ state, agents: [...agentsById.values()], nowMs,
    newEscalations: dryRun ? newEscalations : (state.pendingAllowanceNotices ??= []) });

  // 2d. Notify once per new escalation; hold during Perth quiet hours and send after 07:00.
  if (!dryRun) state.pendingNotify = [...(state.pendingNotify || []), ...newEscalations];
  if (!dryRun && availability === 'on' && !report.availabilityError && writerKey && process.env.PAPERCLIP_AVAILABILITY_ISSUE) {
    report.allowanceCard = await publishAllowanceStatus(call, process.env.PAPERCLIP_AVAILABILITY_ISSUE, report.availability,
      async route => completeProofList(await call('GET', route), 'comments'), () => readEstop(options.estopFile).active)
      .catch(() => 'unconfirmed');
    report.usageTitles = await markUsageTitles(call, [...agentsById.values()], () => readEstop(options.estopFile).active);
  }
  if (!dryRun && availability === 'on') {
    await deliverAllowanceNotices(state, notify, formatEscalationAlert, () => saveSweeperState(stateFile, state),
      () => !isQuietHoursAWST(options.nowMs ?? Date.now()) && !readEstop(options.estopFile).active);
    report.pendingAllowanceNotices = state.pendingAllowanceNotices?.length ?? 0;
  }
  const toSend = dryRun ? newEscalations : state.pendingNotify;
  if (toSend.length && !isQuietHoursAWST(nowMs)) {
    const today = toAwstParts(nowMs).dateStr;
    const routine = toSend.filter(isRoutineStale);
    const news = toSend.filter((it) => !isRoutineStale(it));
    // The daily line: waiting tasks that turn up later in the day are held for tomorrow's.
    const daily = routine.length > 0 && state.lastRoutineStaleDate !== today;
    report.routineStaleHeld = daily ? 0 : routine.length;
    if (news.length || daily) {
      const text = [news.length ? formatEscalationAlert(news) : '', daily ? routineStaleLine(routine) : ''].filter(Boolean).join('\n\n');
      report.notified.push({ kind: 'escalations', count: news.length + (daily ? routine.length : 0) });
      if (!dryRun) {
        const r = await notify(text);
        report.notified[report.notified.length - 1].result = r;
        if (r.sent) {
          state.pendingNotify = daily ? [] : routine;
          if (daily) state.lastRoutineStaleDate = today;
        }
      }
    }
  }

  // 2d-bis. Worker keys close to running out. Off with PAPERCLIP_KEY_WARNING=off. Never fails the sweep.
  if ((options.keyWarning ?? process.env.PAPERCLIP_KEY_WARNING) !== 'off') {
    try {
      const { lines, next } = keyExpiryWarnings(options.workerKeys ?? new WorkerKeyStore(), state.keyWarnings, nowMs);
      report.keyWarnings = { read: next.seen && !next.unreadable, lines };
      if (!dryRun && !lines.length) state.keyWarnings = next;
      else if (!dryRun && !isQuietHoursAWST(nowMs)) {
        const r = await notify(`🔑 Paperclip keys\n${lines.join('\n')}\nAsk Claude in the Paperclip thread to renew it.`);
        report.notified.push({ kind: 'key_warning', result: r });
        if (r.sent) state.keyWarnings = next; // not sent: the next sweep tries again
      }
    } catch {
      report.keyWarnings = { read: false, lines: [], error: true };
    }
  }

  // 2d-ter. OpenClaw safety guards, from the file its jobs save. Off with PAPERCLIP_OPENCLAW_GUARD_ALERT=off. Never fails the sweep.
  if ((options.openclawGuardAlert ?? process.env.PAPERCLIP_OPENCLAW_GUARD_ALERT) !== 'off') {
    try {
      const file = options.openclawGuardsFile ?? (process.env.PAPERCLIP_OPENCLAW_GUARDS_FILE || OPENCLAW_GUARDS_FILE);
      const { report: seen, text, next } = openclawGuardNotice(file, state.openclawGuards, nowMs);
      report.openclawGuards = seen;
      if (!dryRun && !text) state.openclawGuards = next;
      else if (!dryRun && !isQuietHoursAWST(nowMs)) {
        const r = await notify(`🛡️ ${text}`);
        report.notified.push({ kind: 'openclaw_guards', result: r });
        if (r.sent) state.openclawGuards = next; // not sent: the next sweep tries again
      }
    } catch {
      report.openclawGuards = { read: false, reason: 'error' };
    }
  }

  // 2d-quater. OpenClaw's version, from the same file. Off with PAPERCLIP_OPENCLAW_VERSION_NOTICE=off. Never fails the sweep.
  if ((options.openclawVersionNotice ?? process.env.PAPERCLIP_OPENCLAW_VERSION_NOTICE) !== 'off') {
    try {
      const file = options.openclawGuardsFile ?? (process.env.PAPERCLIP_OPENCLAW_GUARDS_FILE || OPENCLAW_GUARDS_FILE);
      const { text, next } = openclawVersionNotice(file, state.openclawVersion ?? null);
      report.openclawVersion = next;
      if (!dryRun && !text) state.openclawVersion = next;
      else if (!dryRun && !isQuietHoursAWST(nowMs)) {
        const r = await notify(`ℹ️ ${text}`);
        report.notified.push({ kind: 'openclaw_version', result: r });
        if (r.sent) state.openclawVersion = next; // not sent: the next sweep tries again
      }
    } catch {
      report.openclawVersion = null;
    }
  }

  // Same timer and quiet-hours boundary as the morning brief. Systemd serializes sweeps.
  const spendIssueId = options.spendIssueId ?? process.env.PAPERCLIP_SPEND_HUB_ISSUE_ID;
  const spendDue = hour >= 7 && state.lastSpendDate !== todayAwst;
  const missingProject = projectId ? [] : ['PAPERCLIP_AGENT_OPS_PROJECT_ID'];
  const missingWriter = writerKey || dryRun ? [] : ['PAPERCLIP_SWEEPER_WRITER_KEY'];
  const missingBriefIssue = briefIssueId ? [] : ['PAPERCLIP_DAILY_BRIEF_ISSUE_ID'];
  const spendMissing = [
    ...(spendIssueId ? [] : ['PAPERCLIP_SPEND_HUB_ISSUE_ID']),
    ...missingProject,
    ...missingWriter,
    ...missingBriefIssue,
  ];
  if (spendDue && spendMissing.length) {
    report.spendSkipped = spendMissing;
  } else if (spendDue) {
    try {
      // The hub is a standing record, but an agent can mark it done; look it up by id so a closed hub still publishes.
      const isHub = issue => issue?.id === spendIssueId && issue.identifier === 'JOSA-770' && issue.projectId === projectId;
      let hub = issues.find(isHub);
      if (!hub) {
        const fetched = await call('GET', `/api/issues/${encodeURIComponent(spendIssueId)}`).catch(() => null);
        const body = fetched?.statusCode === 200 ? fetched.json?.issue ?? fetched.json : null;
        if (isHub(body)) hub = body;
      }
      if (!hub) throw new Error('Spend meter requires the verified Automation Hub issue');
      const meter = await collectSpend(nowMs, options.spendReaders ?? spendReaders(), options.spendFetch);
      const summary = await publishSpend({ call, companyPath, issueId: hub.id, projectId, meter, dryRun });
      if (!issues.some(issue => issue.id === briefIssueId && issue.title === 'Daily brief' && issue.projectId === projectId)) {
        throw new Error('Spend meter requires the verified Daily brief issue');
      }
      await addSpendToExistingBrief({ call, issueId: briefIssueId, date: todayAwst, summary, dryRun });
      report.spendSummary = summary;
      if (!dryRun) {
        state.lastSpendDate = todayAwst;
        state.lastSpendAt = nowMs;
        state.lastSpendSummary = summary;
      }
    } catch (error) {
      report.spendError = error.message;
    }
  }

  // Run at 07:00 Perth, with same-day catch-up after downtime.
  const briefDue = hour >= 7 && state.lastMorningBriefDate !== todayAwst;
  if (briefDue) {
    const briefMissing = [
      ...missingBriefIssue,
      ...missingProject,
      ...(companyId ? [] : ['PAPERCLIP_COMPANY_ID']),
      ...missingWriter,
    ];
    if (briefMissing.length) report.morningBriefSkipped = briefMissing;
  }
  if ((options.forceDigest || briefDue) &&
      (briefIssueId || projectId || writerKey)) {
    try {
      if (!briefIssueId || !companyId || !writerKey && !dryRun) {
        throw new Error('Morning brief requires the standing issue and a writer credential');
      }
      let cost = options.vmCost;
      if (!cost && process.env.PAPERCLIP_VM_COST_FILE) {
        try {
          cost = JSON.parse(fs.readFileSync(process.env.PAPERCLIP_VM_COST_FILE, 'utf8'));
        } catch {
          // Missing or invalid billing data is displayed as not connected.
        }
      }
      await publishMorningBrief({ call, companyPath, readIssues, issues, state, report, agentsById,
        lastRunByIssue, briefing: { issueId: briefIssueId, projectId, cost,
          spendSummary: report.spendSummary ?? (state.lastSpendDate === todayAwst ? state.lastSpendSummary : undefined),
          joshUserId: options.joshUserId ?? process.env.PAPERCLIP_JOSH_USER_ID }, nowMs, dryRun });
      delete report.morningBriefSkipped;
    } catch (error) {
      report.morningBriefError = error.message.startsWith('Morning brief') || error.message.startsWith('Could not') ||
        error.message.startsWith('Issue lookup failed') ? error.message : 'Morning brief request failed';
    }
  }

  // 4. Weekly 10% Done spot-audit (Sundays 09:00 AWST): logged and sent to Josh; done work is not reopened.
  const spotDue = toAwstParts(nowMs).dayOfWeek === 0 && hour === 9 && state.lastSpotAuditDate !== todayAwst;
  if (options.forceSpotAudit || spotDue) {
    let doneRes = null;
    let doneList = null;
    if (companyId && companyId !== 'default') {
      try { doneList = await readIssues('done'); } catch { doneList = null; }
    }
    if (!doneList) {
      doneRes = await paperclip('GET', '/api/issues?status=done', authHeaders);
      doneList = asList(doneRes);
    }
    const picks = selectWeeklyDoneSpotAudit(doneList, nowMs);
    report.spotAuditIds = picks.map((i) => i.id);
    if (picks.length) {
      console.log(`[paperclip-sweeper] weekly spot-audit picks: ${picks.map((i) => i.identifier || i.id).join(', ')}`);
    }
    if (!dryRun && spotDue) {
      const text = picks.length
        ? `🔎 Paperclip weekly spot-check: please glance at ${picks.map((i) => `${i.identifier || i.id} (${redactForStoreSend(i.title || '').slice(0, 60)})`).join('; ')}. Nothing was reopened.`
        : '🔎 Paperclip weekly spot-check: no tasks were finished this week.';
      const r = await notify(text);
      report.notified.push({ kind: 'spot_audit', result: r });
      if (r.sent) state.lastSpotAuditDate = todayAwst;
    }
  }

  // 4b. JOSA-871: weekly unowned-backlog list (Mondays 09:00 AWST), one message instead of one per task.
  report.backlogDigest = backlogDigest.map((i) => i.identifier || i.id);
  const backlogDue = toAwstParts(nowMs).dayOfWeek === 1 && hour === 9 && state.lastBacklogDigestDate !== todayAwst;
  if (!dryRun && backlogDue && freshnessEnabled(process.env)) {
    const shown = backlogDigest.slice(0, 25).map((i) => i.identifier || i.id).join(', ');
    const text = backlogDigest.length
      ? `🗂️ Paperclip weekly backlog: ${backlogDigest.length} unowned backlog task(s) over 24 h need an owner, a revisit= date or closing: ${shown}${backlogDigest.length > 25 ? ', …' : ''}.`
      : '🗂️ Paperclip weekly backlog: no unowned backlog over 24 h.';
    const r = await notify(text);
    report.notified.push({ kind: 'backlog_digest', result: r });
    if (r.sent) state.lastBacklogDigestDate = todayAwst;
  }

  // Automation register check: read-only against the register and JOSA-770; throttled; never fails the sweep.
  const automationOff = options.automationCheck === false || process.env.PAPERCLIP_AUTOMATION_CHECK === 'off';
  const checkEvery = Number(options.automationCheckIntervalMs ?? process.env.PAPERCLIP_AUTOMATION_CHECK_INTERVAL_MS) || DEFAULT_CHECK_INTERVAL_MS;
  // Does nothing until the checker has started watching the PC worker.
  if (!dryRun) notePcLife(state.automationDirect?.pc, workerStatus, nowMs);
  if (!automationOff && (dryRun || nowMs - (state.lastAutomationCheckAt || 0) >= checkEvery)) {
    try {
      let register = options.automationRegister;
      let registerCheck = null;
      if (!register) {
        const installed = loadRegister(options.automationRegisterPath ?? process.env.PAPERCLIP_AUTOMATION_REGISTER ?? DEFAULT_REGISTER_PATH);
        // PAPERCLIP_AUTOMATION_REGISTER_SOURCE=installed pins the installed copy (the one-step undo).
        if (process.env.PAPERCLIP_AUTOMATION_REGISTER_SOURCE === 'installed') register = installed;
        else ({ register, check: registerCheck } = await resolveRegister(installed, { request: options.registerRequest }));
      }
      const hubKey = options.automationHubIssueId ?? process.env.PAPERCLIP_AUTOMATION_HUB_ISSUE_ID ?? register.hubIssue ?? 'JOSA-770';
      // At most one reopen a day, so this never fights someone who keeps closing it.
      const hubState = await ensureHubOpen({ call, hubKey, dryRun, writerKey: Boolean(writerKey),
        open: issues.find((i) => i.id === hubKey || i.identifier === hubKey),
        mayReopen: nowMs - (state.lastAutomationHubReopenAt || 0) >= DAY_MS });
      if (hubState.reopened) state.lastAutomationHubReopenAt = nowMs;
      const hubId = hubState.hub?.id;
      const dayEvidence = (d, clock) => (d ? Date.parse(`${d}T${clock}+08:00`) : undefined);
      // The normal open-only snapshot loses the identity of completed stale alerts.
      const alerts = new Map(issues.map(i => [i.id, i]));
      for (let offset = 0; ; offset += 100) {
        const page = await call('GET', `${companyPath}/issues?q=${encodeURIComponent(STALE_TITLE_PREFIX.trim())}&limit=100&offset=${offset}`);
        if (page.statusCode !== 200 || !Array.isArray(page.json) || offset >= 10000) throw new Error('Alert history unavailable');
        for (const row of page.json) if (row.title?.startsWith(STALE_TITLE_PREFIX)) alerts.set(row.id, row);
        if (page.json.length < 100) break;
      }
      const alertProject = projectId || (hubState.hub?.identifier === register.hubIssue ? hubState.hub?.projectId : undefined);
      report.automationCheck = await runAutomationCheck({
        pcOffMs: (from) => pcOffMsBetween(state.pcOffSpells, from, nowMs),
        call, companyPath, issues: [...alerts.values()], agentsById, register, hubIssueId: hubId, projectId: alertProject, nowMs, dryRun,
        writerKey: Boolean(writerKey), registerCheck, unreadableSince: (state.automationUnreadableSince ??= {}),
        reported: (state.automationReported ??= {}),
        directState: (state.automationDirect ??= {}), workerStatus,
        docKeys: options.automationDocKeys ?? parseDocKeys(process.env.PAPERCLIP_AUTOMATION_DOC_KEYS),
        selfEvidence: {
          'paperclip-sweeper': nowMs,
          'paperclip-automation-checker': nowMs,
          [SPEND_JOB_ID]: { lastRunAt: state.lastSpendAt, missingSettings: report.spendSkipped },
          'paperclip-morning-brief': {
            lastRunAt: dayEvidence(state.lastMorningBriefDate, '07:00:00'),
            missingSettings: report.morningBriefSkipped,
          },
          'paperclip-weekly-done-spot-audit': dayEvidence(state.lastSpotAuditDate, '09:00:00'),
        },
      });
      if (hubState.problem || hubState.reopened) report.automationCheck.hub = hubState.reopened ? 'reopened' : hubState.problem;
      if (!dryRun && !report.automationCheck.skipped) state.lastAutomationCheckAt = nowMs;
      if (!dryRun && report.automationCheck.complete) state.lastAutomationCompleteAt = nowMs;
    } catch (error) {
      report.automationCheckError = `Automation check failed: ${error.message}`.slice(0, 200);
    }
  }
  // Runs even when the check is switched off or broken: that is exactly what the outside watch must notice.
  if (!dryRun) state.automationWatchSince ??= nowMs;
  report.automationCheckOverdue = completeCheckOverdue(state, nowMs);

  // Report only. Use the original open snapshot so other sweep actions cannot hide a finding.
  if (options.taskHygieneCheck !== false && process.env.PAPERCLIP_TASK_HYGIENE_CHECK !== 'off') {
    const openIds = open.filter(issue => !issue.projectId || missingReportOwner(issue))
      .map(issue => issue.id);
    const hygiene = report.taskHygiene = {
      openMissingProjectOrOwner: { count: openIds.length, ids: openIds },
    };
    hygiene.agentsOverWipLimit = agentsOverWipLimit(open);
    const projectsRes = await call('GET', `${companyPath}/projects`).catch(() => null);
    if (projectsRes?.statusCode === 200 && Array.isArray(projectsRes.json)) {
      hygiene.duplicateFamilies = duplicateTaskFamilies(open, projectsRes.json);
    } else {
      hygiene.duplicateFamiliesUnavailable = true; // Deferred cannot be skipped reliably, so report nothing.
    }

    let done;
    try {
      done = await readIssues('done');
    } catch {
      hygiene.doneListUnavailable = true;
    }
    if (done) {
      const ids = [];
      const unavailable = [];
      const recentDone = done.filter((issue) => {
        const completedAt = Date.parse(issue.completedAt);
        return issue.status === 'done' && !reopenedThisSweep.has(issue.id) &&
          completedAt >= nowMs - 7 * DAY_MS && completedAt <= nowMs;
      });
      // Remember each verdict for the same completion. Reading every recent Done task's comments on every sweep cost
      // about 370 requests a pass on 20 Dec. Proof found stays found; proof missing is re-read hourly.
      const seen = state.hygieneProof ?? {};
      const kept = {};
      const verdict = new Map();
      const toRead = [];
      for (const issue of recentDone) {
        const prior = Object.hasOwn(seen, issue.id) ? seen[issue.id] : null;
        if (prior?.completedAt === issue.completedAt &&
            (prior.proof === true || (nowMs >= prior.at && nowMs - prior.at < HYGIENE_PROOF_RECHECK_MS))) {
          kept[issue.id] = prior;
          verdict.set(issue.id, prior.proof === true);
        } else {
          toRead.push(issue);
        }
      }
      // Of the tasks still to read, keep the most recent HYGIENE_MAX_DONE_COMMENT_CHECKS, but report in list order.
      const keep = new Set([...toRead].sort((x, y) => Date.parse(y.completedAt) - Date.parse(x.completedAt))
        .slice(0, HYGIENE_MAX_DONE_COMMENT_CHECKS));
      const checked = toRead.filter((issue) => keep.has(issue));
      if (toRead.length > checked.length) hygiene.commentChecksOverCap = toRead.length - checked.length;
      const commentResponses = await mapLimit(checked, READ_CONCURRENCY, (issue) =>
        call('GET', `/api/issues/${encodeURIComponent(issue.id)}/comments`).catch(() => null));
      for (const [index, issue] of checked.entries()) {
        const comments = completeProofList(commentResponses[index], 'comments');
        if (!comments) {
          unavailable.push(issue.id);
          continue;
        }
        const proof = comments.some(comment => !comment?.deletedAt && typeof comment?.body === 'string' &&
          comment.body.startsWith('[PROOF]'));
        kept[issue.id] = { completedAt: issue.completedAt, proof, at: nowMs };
        verdict.set(issue.id, proof);
      }
      for (const issue of recentDone) {
        if (verdict.get(issue.id) === false) ids.push(issue.id);
      }
      state.hygieneProof = kept;
      hygiene.recentDoneWithoutProof = { count: ids.length, ids };
      hygiene.commentChecksUnavailable = unavailable;
    }
  }

  // JOSA-1099 dry-run: suggested owners for unowned open tasks. GET only; never assigns, never prints titles.
  if (options.ownerSuggestions !== false && process.env.PAPERCLIP_OWNER_SUGGESTIONS !== 'off') {
    try {
      const projects = await call('GET', `${companyPath}/projects`);
      if (projects.statusCode !== 200 || !Array.isArray(projects.json)) throw new Error('projects unavailable');
      const deferredIds = new Set(projects.json.filter((p) => String(p?.name || '').trim().toLowerCase() === 'deferred')
        .map((p) => p.id));
      report.ownerSuggestions = { dryRun: true, items: suggestOwnersForUnownedTasks(open, agentsById, deferredIds) };
    } catch {
      report.ownerSuggestions = { dryRun: true, unavailable: true, items: [] };
    }
  }

  if (!dryRun) {
    state.lastSweepAt = new Date(nowMs).toISOString();
    try {
      saveSweeperState(stateFile, state);
    } catch (e) {
      console.error('[paperclip-sweeper] could not save state:', e.message);
    }
  }
  return report;
}

// Task-hygiene additions (JOSA-1094). Pure, ids only: never return titles. S2 build rule: at most 2 todo/in_progress per agent.
export const HYGIENE_WIP_LIMIT = 2;
export const HYGIENE_DEFERRED_PROJECT = 'Deferred';
// Same floor as the B10 gate's duplicate families, so very short titles ("Fix bug") are not reported as families.
export const HYGIENE_MIN_TITLE_KEY = 8;

/** Open tasks grouped by normalised title (titleKey); families of 2+ as id lists. Skips the Deferred project. */
export function duplicateTaskFamilies(open, projects = []) {
  const deferred = new Set((Array.isArray(projects) ? projects : [])
    .filter(project => project?.id && project.name === HYGIENE_DEFERRED_PROJECT).map(project => project.id));
  const families = new Map();
  for (const issue of open) {
    if (!OPEN_STATUSES.includes(issue?.status) || deferred.has(issue.projectId)) continue;
    const key = titleKey(issue.title);
    if (key.length < HYGIENE_MIN_TITLE_KEY) continue;
    families.set(key, [...(families.get(key) ?? []), issue.id]);
  }
  return [...families.values()].filter(ids => ids.length >= 2).map(ids => ids.sort());
}

/** Agents holding more than the limit of todo/in_progress tasks, with their task ids. */
export function agentsOverWipLimit(open, limit = HYGIENE_WIP_LIMIT) {
  const byAgent = new Map();
  for (const issue of open) {
    if (!issue?.assigneeAgentId || (issue.status !== 'todo' && issue.status !== 'in_progress')) continue;
    byAgent.set(issue.assigneeAgentId, [...(byAgent.get(issue.assigneeAgentId) ?? []), issue.id]);
  }
  return [...byAgent].filter(([, ids]) => ids.length > limit)
    .map(([agentId, taskIds]) => ({ agentId, count: taskIds.length, taskIds: taskIds.sort() }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/** Compact, ids-only view of the review router's report for the sweep log line (JOSA-1582 check). */
export function reviewRouterLog(rr) {
  if (!rr) return undefined;
  const ids = (list) => (Array.isArray(list) ? list : []).map((x) => (typeof x === 'string' ? x : x?.identifier || x?.issueId)).filter(Boolean);
  return {
    mode: rr.mode,
    rota: Array.isArray(rr.rota) ? rr.rota : [],
    pending: ids(rr.pending),
    accepted: ids(rr.accepted),
    asked: ids(rr.asked),
    reassigned: ids(rr.reassigned),
    noReviewer: ids(rr.noReviewer),
    skipped: (Array.isArray(rr.skipped) ? rr.skipped : []).map((x) => `${x?.issueId}:${x?.reason}`),
    failures: Array.isArray(rr.failures) ? rr.failures.length : 0,
  };
}

const ACTION_FLAG_HINT = 'Pass --daemon for normal sweep actions or --apply to report proven issues only. Closures, wakes and retries are report-only.';

export async function pingSweeperHealthcheck({
  pingUrl = process.env.HEALTHCHECKS_SWEEPER_PING_URL,
  failed = false,
  withheld = false,
  fetch = globalThis.fetch,
  warn = console.warn,
} = {}) {
  if (!pingUrl) return;

  const url = URL.parse(pingUrl);
  if (!url || url.protocol !== 'https:' || url.host !== 'hc-ping.com' || url.username || url.password) {
    warn('[paperclip-sweeper] ignoring invalid HEALTHCHECKS_SWEEPER_PING_URL');
    return;
  }
  // `/log` records an event without counting as a success, so a missing complete automation check
  // lets the outside timer run out and alert.
  const suffix = failed ? '/fail' : withheld ? '/log' : '';
  if (suffix) url.pathname = `${url.pathname.replace(/\/$/, '')}${suffix}`;

  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!response.ok) warn(`[paperclip-sweeper] Healthchecks ping returned HTTP ${response.status}`);
    await response.body?.cancel();
  } catch {
    // Fetch errors can contain the private ping URL.
    warn('[paperclip-sweeper] Healthchecks ping failed');
  }
}

/**
 * Command-line options. A one-shot run (no --daemon) with no action flag is a preview, so an
 * unflagged manual run never writes. --apply-usage-retry retains normal sweep actions
 * for existing callers, but cannot apply a retry.
 */
export function parseSweeperArgs(argv) {
  const daemon = argv.includes('--daemon');
  const apply = argv.includes('--apply');
  const applyUsageRetry = argv.includes('--apply-usage-retry');
  const explicitDry = argv.includes('--dry-run');
  const fastPasses = argv.includes('--fast-passes');
  const defaultedToPreview = !explicitDry && !daemon && !apply && !applyUsageRetry;
  const dryRun = explicitDry || defaultedToPreview;
  if (argv.includes('--retry-cap-undo')) {
    // Undo is its own one-shot: dry run unless --apply, and --apply never enables the normal proven-close writes.
    return { dryRun: true, defaultedToPreview: false, forceDigest: false, applyUsageRetry: false, applyProvenClose: false,
      closeOnly: false, retryCapUndo: true, retryCapUndoApply: apply && !explicitDry };
  }
  if (argv.includes('--repeat-block-undo')) {
    return { dryRun: true, defaultedToPreview: false, forceDigest: false, applyUsageRetry: false, applyProvenClose: false,
      closeOnly: false, repeatBlockUndo: true, repeatBlockUndoApply: apply && !explicitDry };
  }
  if (argv.includes('--blocked-sort-undo')) {
    return { dryRun: true, defaultedToPreview: false, forceDigest: false, applyUsageRetry: false, applyProvenClose: false,
      closeOnly: false, blockedSortUndo: true, blockedSortUndoApply: apply && !explicitDry };
  }
  return {
    dryRun,
    defaultedToPreview,
    forceDigest: argv.includes('--force-digest') && dryRun,
    applyUsageRetry,
    applyProvenClose: apply,
    closeOnly: apply && !daemon && !applyUsageRetry,
    ...(fastPasses ? { fastPasses: true } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const intervalMs = 5 * 60 * 1000;
  const daemon = process.argv.includes('--daemon');
  const configReport = loadPaperclipConfig(process.env, { service: 'sweeper' });
  for (const w of configReport.warnings) {
    console.warn(`[paperclip-sweeper] config warning: ${w.message}`);
  }
  const run = () => {
    const estop = readEstop();
    if (estop.active) {
      console.warn(`[paperclip-sweeper] ESTOP active (${estop.reason}); skipping sweep`);
      return Promise.resolve();
    }
    const { defaultedToPreview, ...sweepOptions } = parseSweeperArgs(process.argv);
    const dry = sweepOptions.dryRun;
    if (defaultedToPreview) {
      // A one-shot run with no action flag only previews. Say so, so a timer that drops its flag is noticed.
      console.warn(`[paperclip-sweeper] no action flag given; running a preview (dry run). ${ACTION_FLAG_HINT}`);
    }
    if (sweepOptions.retryCapUndo || sweepOptions.repeatBlockUndo || sweepOptions.blockedSortUndo) {
      // One-shot undo: print its own result and skip the healthcheck ping (this is a manual run).
      return sweepOnce(sweepOptions)
        .then((r) => console.log(`[paperclip-sweeper] ${JSON.stringify({ retryCapUndo: r.retryCapUndo, repeatBlockUndo: r.repeatBlockUndo, blockedSortUndo: r.blockedSortUndo })}`))
        .catch((err) => { console.error('[paperclip-sweeper] error:', err.message); process.exitCode = 1; });
    }
    let failed = false;
    let withheld = false;
    return sweepOnce(sweepOptions)
      .then((r) => { withheld = r.automationCheckOverdue === true; return r; })
      .then((r) => {
        logQueuedHolds(r.queuedHolds);
        console.log(`[paperclip-sweeper] ${JSON.stringify({ dryRun: dry, defaultedToPreview, ...(r.fastPasses ? { fastPasses: true } : {}), availability: r.availability, allowanceCard: r.allowanceCard, pendingAllowanceNotices: r.pendingAllowanceNotices, availabilityError: r.availabilityError, outOfCredits: r.outOfCredits, usageReleased: r.usageReleased, usageRetries: r.usageRetries, usageRetryReconciliation: r.usageRetryReconciliation, usageRetryExhausted: r.usageRetryExhausted, usageChecksUnavailable: r.usageChecksUnavailable, stale48h: r.stale48h, stale72h: r.stale72h, stale7d: r.stale7d, provenButBlocked: r.provenButBlocked, provenCloseCandidates: r.provenCloseCandidates, provenClosed: r.provenClosed, provenCloseRefused: r.provenCloseRefused, provenCloseIneligible: r.provenCloseIneligible, proofChecksUnavailable: r.proofChecksUnavailable, runsChecked: r.runsChecked, keyWarnings: r.keyWarnings, agentDrift: (r.agentDrift || []).map((c) => `${c.identifier}:${c.reason}`), rewoken: r.rewoken, escalated: r.escalated.length, newNotify: r.notified, released: r.forceReleased.length, expiredLeaseCandidates: r.expiredLeaseCandidates, leaseCheckUnavailable: r.leaseCheckUnavailable, replayHeld: r.replayHeld, unconfirmedWrites: r.unconfirmedWrites, pendingReconciliation: r.pendingReconciliation, morningBrief: Boolean(r.morningBrief), morningBriefError: r.morningBriefError, morningBriefSkipped: r.morningBriefSkipped, spendPublished: Boolean(r.spendSummary), spendError: r.spendError, spendSkipped: r.spendSkipped, staleCanaryCandidates: r.staleCanaryCandidates, expiredTests: r.expiredTests, testExpiryFailures: r.testExpiryFailures, testExpiryStoppedRuns: r.testExpiryStoppedRuns, alertAutoClosed: r.alertAutoClosed, alertAutoCloseFailures: r.alertAutoCloseFailures, workAlerts: r.workAlerts, hubClearedAlerts: r.hubClearedAlerts, staleLocks: r.staleLocks ? { enabled: r.staleLocks.enabled, candidates: r.staleLocks.candidates.map((c) => c.identifier), released: r.staleLocks.released.map((c) => c.identifier), held: r.staleLocks.held.length, failures: r.staleLocks.failures, error: r.staleLocks.error } : undefined, stuckReassign: r.stuckReassign ? { enabled: r.stuckReassign.enabled, write: r.stuckReassign.write, candidates: r.stuckReassign.candidates.map((c) => `${c.identifier}:${c.fromAgentName}->${c.toAgentName}`), reassigned: r.stuckReassign.reassigned.map((c) => `${c.identifier}:${c.fromAgentName}->${c.toAgentName}`), refused: r.stuckReassign.refused, held: r.stuckReassign.held.map((c) => `${c.identifier}:${c.reason}`), failures: r.stuckReassign.failures } : undefined, automation: r.automationCheck ? { stale: r.automationCheck.stale, created: r.automationCheck.created, closed: r.automationCheck.closed, skipped: r.automationCheck.skipped, failures: r.automationCheck.failures, failed: r.automationCheck.failed, unreadable: r.automationCheck.unreadable, paused: r.automationCheck.paused, complete: r.automationCheck.complete, hub: r.automationCheck.hub, registerCheck: r.automationCheck.registerCheck } : undefined, automationCheckError: r.automationCheckError, automationCheckOverdue: r.automationCheckOverdue, taskHygiene: r.taskHygiene, ownerSuggestions: r.ownerSuggestions, backlogDigest: r.backlogDigest, ...(r.selfAssign ? { selfAssign: { planned: r.selfAssign.planned.length, assigned: r.selfAssign.assigned.length, failures: r.selfAssign.failures.length } } : {}), ...(r.repairSelfcheck ? { repairSelfcheck: { recorded: r.repairSelfcheck.recorded.length, checked: r.repairSelfcheck.checked, escalated: r.repairSelfcheck.escalated } } : {}), ...(r.nightShift ? { nightShift: { held: r.nightShift.held.length } } : {}), repeatBlock: r.repeatBlock, failedRunNotes: r.failedRunNotes, retryCap: r.retryCap && { mode: r.retryCap.mode, count: r.retryCap.count, capped: r.retryCapped, candidates: (r.retryCap.candidates || []).map((c) => c.identifier), scanned: r.retryCap.scanned, commentReads: r.retryCap.commentReads, readLimitHit: r.retryCap.readLimitHit, timeBudgetHit: r.retryCap.timeBudgetHit, failures: r.retryCap.failures.length }, closeRequests: r.closeRequests && { enabled: r.closeRequests.enabled, requested: r.closeRequests.requested.length, closed: r.closeRequests.closed.map((c) => `${c.issueId}:${c.status}`), held: r.closeRequests.held, failures: r.closeRequests.failures, error: r.closeRequests.error }, freshness: r.freshness && { planned: r.freshness.planned, applied: r.freshness.applied, skipped: r.freshness.skipped, failed: r.freshness.failed, escalations: r.freshness.escalations }, reviewRouter: reviewRouterLog(r.reviewRouter), reviewHandover: r.reviewHandover, boardCadence: r.boardCadence, proofClose: r.proofClose, secondCheck: r.secondCheck, paidPause: r.paidPause, nightSafe: r.nightSafe, dailyCheckJob: r.dailyCheckJob, blockedSort: r.blockedSort, seenBefore: r.seenBefore, openclawGuards: r.openclawGuards, openclawVersion: r.openclawVersion })}`);
      })
      .catch((err) => {
        failed = true;
        console.error('[paperclip-sweeper] error:', err.message);
        if (!daemon) process.exitCode = 1;
      })
      .finally(() => { if (!sweepOptions.fastPasses) return pingSweeperHealthcheck({ failed, withheld }); });
  };
  await run();
  if (daemon) {
    const next = () => setTimeout(async () => {
      await run();
      next();
    }, intervalMs);
    next();
  }
}

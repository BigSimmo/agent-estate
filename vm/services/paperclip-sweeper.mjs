#!/usr/bin/env node
// Paperclip 5-Minute Sweeper
// - Expired lease -> report for ownership reconciliation, never force release
// - Faster escalation (urgent 1h/4h, normal 6/12/24/36h) paused during waiting-for-pc & 22:30-07:00 AWST
// - Deterministic cloud deputy (requeue/reassign/escalate only, max 3 retries / 2 handoffs)
// - deferred-until:YYYY-MM-DD unsnooze
// - store_send-redacted 08:30 AWST Needs-Josh digest formatter
// - >24h canary auto-cancel
// - Weekly 10% Done spot-audit
// Node 24 ESM, zero external deps.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEstop } from './paperclip-ops-common.mjs';
import { redactForStoreSend } from './paperclip-phi.mjs';
import { reconcileShadow } from './paperclip-shadow.mjs';
import { assignmentCompletionEvidence, assignmentEvidencePlan } from './paperclip-completion-evidence.mjs';

function trackingOnly(issue) {
  return String(issue?.kvLabels?.['tracking-only']) === 'true' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}


export { reconcileShadow };

const AWST_OFFSET_MS = 8 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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
 * Perth quiet hours: 22:30 - 07:00 AWST (UTC+8, no DST).
 */
export function isQuietHoursAWST(utcMs) {
  const { minutesOfDay } = toAwstParts(utcMs);
  return minutesOfDay >= 22 * 60 + 30 || minutesOfDay < 7 * 60;
}

/**
 * Compute active (non-paused) escalation milliseconds between startMs and endMs.
 * Excludes Perth quiet hours (22:30-07:00 AWST) and any explicit pauseWindows ([start, end]).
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
// Interactive seats, agents that must be re-paired first, and paused agents are never auto-woken.
export const NO_REWAKE_AGENT_NAMES = new Set(['claude-desktop', 'dot', 'grokbot']);
export const STALE_HOURS = {
  rewakeAfter: 1, // todo/in_progress owned by a runnable agent, untouched this long -> re-wake
  rewakeEvery: 3, // at most one re-wake per issue per 3h
  maxRewakes: 3, // then escalate
  ownerCannotRun: 24, // agent paused/error/interactive and task untouched this long -> escalate
  todoUnowned: 4,
  backlogUnowned: 24,
  inReview: 24,
  blocked: 48,
};
export const DEFAULT_STATE_FILE = '/var/lib/paperclip-control/sweeper-state.json';

export function loadSweeperState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { rewakes: {}, escalations: {}, pendingNotify: [], timeoutRetries: {}, ...s };
  } catch {
    return { rewakes: {}, escalations: {}, pendingNotify: [], timeoutRetries: {} };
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
/** Agents in error get one alert; recovery gets one alert. Paused agents are tracked silently. */
export function agentDriftChanges(agents, prev = {}, nowMs = Date.now()) {
  const next = {};
  const changes = [];
  for (const a of agents) {
    const name = String(a.name || a.id);
    if (a.status === 'error') {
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

const USAGE_LIMIT_ERROR = /\b(?:usage|rate|quota)[_\s-]+limit(?:s|ed)?(?=\W|_|$)|\b(?:insufficient|exceeded|exhausted)[_\s-]+quota\b|\bquota\b.{0,40}\b(?:exceeded|exhausted|reached)\b|\btoo many requests\b|\bhit your limit\b|\b(?:http|status(?: code)?)\s*[:=]?\s*429\b/i;

export function decideUsageRetry(run, prior, nowMs, agentName) {
  if (!run?.id || !['failed', 'timed_out'].includes(run.status)) return null;
  // The process adapter hands typed Claude quota failures to Paperclip's durable scheduler.
  if (agentName === 'claude-cli' && run.errorCode === 'provider_quota') return null;
  const error = [run.errorCode, run.error, run.errorMessage, run.stderrExcerpt, run.stdoutExcerpt]
    .filter(Boolean).map((part) => typeof part === 'string' ? part : JSON.stringify(part)).join(' ');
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

export function classifyStaleIssue(issue, agentsById, nowMs, state = { rewakes: {} }, lastRunByIssue = new Map()) {
  const age = hoursSince(issue.updatedAt || issue.createdAt, nowMs);
  const agent = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
  const owned = Boolean(issue.assigneeAgentId || issue.assigneeUserId);
  const s = issue.status;

  // A run that hit its time limit: one retry at most, then Josh decides (split it or raise the limit).
  // Paperclip parks a timed-out task behind an execution-recovery check that a status bounce cannot clear,
  // so a blocked one goes straight to Josh instead of waiting 48h or being re-woken over and over.
  const lastRun = lastRunByIssue.get(issue.id);
  if (lastRun?.status === 'timed_out' && ['todo', 'in_progress', 'blocked'].includes(s)) {
    const tr = state.timeoutRetries?.[issue.id];
    if (tr && tr.runId !== lastRun.id) return { action: 'escalate', reason: 'timed_out_after_retry' };
    if (s === 'blocked') return { action: 'escalate', reason: 'run_timed_out' };
    if (tr) return { action: null }; // its one retry is already in flight
    const canRun = agent && issue.visibility !== 'private' && ['idle', 'running', 'active', 'error'].includes(agent.status) && !NO_REWAKE_AGENT_NAMES.has(String(agent.name || '').toLowerCase());
    if (!canRun) return { action: 'escalate', reason: 'run_timed_out' };
    return { action: 'rewake', reason: 'retry_after_timeout', timeoutRunId: lastRun.id };
  }

  if (s === 'blocked') return age >= STALE_HOURS.blocked ? { action: 'escalate', reason: 'blocked_over_48h' } : { action: null };
  if (s === 'in_review') return age >= STALE_HOURS.inReview ? { action: 'escalate', reason: 'in_review_over_24h' } : { action: null };
  if (s === 'backlog') {
    // Owned backlog is parked by design (mirrors, Josh's list); only ownerless backlog goes stale.
    return !owned && age >= STALE_HOURS.backlogUnowned ? { action: 'escalate', reason: 'unowned_backlog_over_24h' } : { action: null };
  }
  if (s !== 'todo' && s !== 'in_progress') return { action: null };
  if (!owned) return age >= STALE_HOURS.todoUnowned ? { action: 'escalate', reason: 'unassigned_todo_over_4h' } : { action: null };
  if (!issue.assigneeAgentId) return { action: null }; // Josh's own task: listed in the digest, never nagged.

  const name = String(agent?.name || '').toLowerCase();
  // Agents are never woken on private tasks (Paperclip skips those wakes), so such a task needs Josh.
  const runnable = agent && issue.visibility !== 'private' && ['idle', 'running', 'active'].includes(agent.status) && !NO_REWAKE_AGENT_NAMES.has(name);
  if (!runnable) {
    return age >= STALE_HOURS.ownerCannotRun ? { action: 'escalate', reason: issue.visibility === 'private' ? `private_task_agent_cannot_run(${name})` : `owner_cannot_run(${name || 'unknown'}:${agent?.status || 'missing'})` } : { action: null };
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
  const newest = comments.filter(comment => {
    const authors = [comment?.authorAgentId, comment?.derivedAuthorAgentId].filter(id => id != null);
    const origins = [comment?.createdByRunId, comment?.derivedCreatedByRunId].filter(id => id != null);
    return !comment?.deletedAt && !comment?.authorUserId && authors.length && authors.every(id => id === issue.assigneeAgentId) &&
      origins.length && origins.every(id => id === runId) && Date.parse(comment.createdAt) >= lastCheckout;
  }).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return newest.length > 0 && newest.filter(comment => Date.parse(comment.createdAt) === Date.parse(newest[0].createdAt))
    .every(comment => assignmentCompletionEvidence(comment.body, issue, lastCheckout, runId)) ? runId : false;
}

function completeProofList(response, endpoint) {
  if (response?.statusCode !== 200) return null;
  const body = response.json;
  if (Array.isArray(body)) return body;
  if (!body || (Object.hasOwn(body, endpoint) && Object.hasOwn(body, 'items'))) return null;
  const rows = body[endpoint] ?? body.items;
  if (!Array.isArray(rows)) return null;
  for (const meta of [body, body.meta]) {
    if (!meta) continue;
    if (meta.ok === false || meta.complete === false || meta.incomplete || meta.partial || meta.truncated ||
        meta.pagination || meta.pageInfo || meta.hasMore || meta.hasNextPage || meta.hasPreviousPage || meta.has_more ||
        meta.next || meta.nextCursor || meta.next_cursor || meta.nextPage || meta.nextPageToken || meta.links?.next || meta.links?.prev ||
        [meta.cursor, meta.page, meta.offset, meta.limit, meta.totalPages].some(value => value != null) ||
        [meta.total, meta.totalCount].some(total => total != null && total !== rows.length)) return null;
  }
  return rows;
}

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

function httpJson(host, port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request({ hostname: host, port, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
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
  const dryRun = Boolean(options.dryRun);
  const applyUsageRetry = !dryRun && options.applyUsageRetry === true;

  const authHeaders = {
    authorization: `Bearer ${automationKey}`,
  };
  const sidecarHeaders = {
    authorization: `Bearer ${workerToken}`,
  };

  const report = {
    forceReleased: [],
    requeued: [],
    usageRetries: [],
    usageRetryReconciliation: [],
    usageRetryExhausted: [],
    usageChecksUnavailable: [],
    provenButBlocked: [],
    proofChecksUnavailable: [],
    unsnoozed: [],
    canaryCancelled: [],
    escalated: [],
    digest: null,
    spotAuditIds: [],
  };

  // Expiry is evidence for reconciliation, not authority to release a newer run.
  // Only a recovery transaction that locks and checks ownership can safely do that.
  const statusRes = await httpJson(sidecarHost, sidecarPort, 'GET', '/worker-leases/status', sidecarHeaders).catch(() => null);
  const rows = statusRes?.json?.activeLeases;
  report.leaseStatusUnknown = statusRes?.statusCode !== 200 || !Array.isArray(rows) ||
    rows.some(row => !row?.issueId || !Number.isFinite(row.expiresAt));
  const activeLeases = report.leaseStatusUnknown ? [] : rows;
  const leased = new Set(activeLeases.map(row => row.issueId));
  report.expiredLeaseIssues = [...new Set(activeLeases.filter(row => row.expiresAt <= nowMs).map(row => row.issueId))];
  // 2. Fetch OPEN issues only (done/cancelled are fetched separately, only for the Sunday spot-audit)
  const companyId = options.companyId ?? process.env.PAPERCLIP_COMPANY_ID ?? '';
  const openQuery = `?status=${OPEN_STATUSES.join(',')}`;
  let issuesRes =
    companyId && companyId !== 'default'
      ? await httpJson(paperclipHost, paperclipPort, 'GET', `/api/companies/${encodeURIComponent(companyId)}/issues${openQuery}`, authHeaders)
      : null;
  const hasValidIssuesShape = (res) =>
    Boolean(res && res.statusCode < 400 && (Array.isArray(res.json) || Array.isArray(res.json?.issues)));
  if (!hasValidIssuesShape(issuesRes)) {
    issuesRes = await httpJson(paperclipHost, paperclipPort, 'GET', `/api/issues${openQuery}`, authHeaders);
  }
  const asList = (res) => (Array.isArray(res?.json) ? res.json : Array.isArray(res?.json?.issues) ? res.json.issues : []);
  // Filter client-side too, in case a server ignores the status query.
  if (!hasValidIssuesShape(issuesRes)) throw new Error('Could not read open Paperclip issues');
  const issues = asList(issuesRes).filter((i) => OPEN_STATUSES.includes(i.status));

  const held = new Set(issues.filter(trackingOnly).map(i => i.id));

  Object.assign(report, staleDigestLists(issues, nowMs));

  const agentsRes = companyId
    ? await httpJson(paperclipHost, paperclipPort, 'GET', `/api/companies/${encodeURIComponent(companyId)}/agents`, authHeaders)
    : null;
  const agentsById = new Map((Array.isArray(agentsRes?.json) ? agentsRes.json : []).map((a) => [a.id, a]));

  // Latest run per issue (newest first from the API), to spot runs that hit their time limit.
  const runsRes = companyId
    ? await httpJson(paperclipHost, paperclipPort, 'GET', `/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?limit=200`, authHeaders).catch(() => null)
    : null;
  const lastRunByIssue = new Map();
  const runsJson = runsRes?.json;
  for (const r of (Array.isArray(runsJson) ? runsJson : runsJson?.runs || runsJson?.items || [])) {
    const iid = r?.issueId || r?.contextSnapshot?.issueId;
    if (iid && !lastRunByIssue.has(iid)) lastRunByIssue.set(iid, r);
  }
  report.runsChecked = runsRes ? runsRes.statusCode : null; // 200 = latest runs visible for the time-limit rule

  const stateFile = options.stateFile ?? process.env.PAPERCLIP_SWEEPER_STATE ?? DEFAULT_STATE_FILE;
  const state = options.state ?? loadSweeperState(stateFile);
  const notify = options.notify ?? ((text) => sendTelegram(text));
  report.rewoken = [];
  report.notified = [];

  const { dateStr: todayAwst, hour, minute } = toAwstParts(nowMs);
  const openIds = new Set(issues.map((i) => i.id));
  const newEscalations = [];

  for (const issue of issues) {
    if (held.has(issue.id)) continue;

    if (issue.status === 'blocked' && issue.assigneeAgentId) {
      const issuePath = `/api/issues/${encodeURIComponent(issue.id)}`;
      const [activity, comments] = await Promise.all(['activity', 'comments'].map(async (endpoint) => {
        const response = await httpJson(paperclipHost, paperclipPort, 'GET', `${issuePath}/${endpoint}`, authHeaders).catch(() => null);
        return completeProofList(response, endpoint);
      }));
      const identifier = issue.identifier || issue.id;
      const proof = activity && comments ? checkAssigneeProof(issue, activity, comments) : null;
      if (proof === null) {
        report.proofChecksUnavailable.push(identifier);
        continue;
      }
      if (proof) {
        const read = path => httpJson(paperclipHost, paperclipPort, 'GET', path, authHeaders).catch(() => null);
        const runs = await read(`${issuePath}/runs`);
        const latest = runs?.statusCode === 200 && Array.isArray(runs.json) ? runs.json[0] : null;
        const detail = (latest?.runId ?? latest?.id) === proof ? await read(issuePath) : null;
        const row = detail?.statusCode === 200 ? detail.json : null;
        const same = row && !trackingOnly(row) && Number.isSafeInteger(issue.statusVersion) && issue.statusVersion >= 0 &&
          ['id','companyId','status','statusVersion','assigneeAgentId','assigneeUserId','executionRunId',
           'checkoutRunId','executionLockedAt','title','description'].every(key => row[key] === issue[key]) &&
          assignmentEvidencePlan(row, proof).digest === assignmentEvidencePlan(issue, proof).digest;
        (same ? report.provenButBlocked : report.proofChecksUnavailable).push(identifier);
        continue;
      }
    }


    let latestRun = lastRunByIssue.get(issue.id);
    if (issue.status === 'blocked') {
      const runs = await httpJson(paperclipHost, paperclipPort, 'GET',
        `/api/issues/${encodeURIComponent(issue.id)}/runs`, authHeaders).catch(() => null);
      if (runs?.statusCode !== 200 || !Array.isArray(runs.json)) {
        report.usageChecksUnavailable.push(issue.identifier || issue.id);
        continue;
      }
      // The company feed is bounded. Confirm the latest issue run and enrich it only with matching excerpts.
      const current = runs.json[0];
      const id = current?.runId || current?.id;
      latestRun = id ? { ...(latestRun?.id === id ? latestRun : {}), ...current, id } : null;
    }
    if (report.leaseStatusUnknown || leased.has(issue.id) || issue.executionRunId ||
        issue.checkoutRunId || issue.executionLockedAt || issue.assigneeUserId) {
      if (issue.status === 'blocked') report.usageChecksUnavailable.push(issue.identifier || issue.id);
      continue;
    }
    const priorRetry = state.usageRetries?.[issue.id];
    const usage = issue.status === 'blocked'
      ? decideUsageRetry(latestRun, priorRetry, nowMs, agentsById.get(issue.assigneeAgentId)?.name)
      : null;
    if (usage) {
      const identifier = issue.identifier || issue.id;
      if (usage === 'exhausted') report.usageRetryExhausted.push(identifier);
      if (usage === 'retry') {
        // A past quota error cannot authorize a new wake. Legacy holds stay parked.
        const matchesHold = row => row?.id === issue.id && row.status === 'blocked' &&
          Number.isSafeInteger(issue.statusVersion) && issue.statusVersion >= 0 &&
          !trackingOnly(row) && row.statusVersion === issue.statusVersion && row.assigneeAgentId === issue.assigneeAgentId &&
          Boolean(row.assigneeAgentId) && row.assigneeUserId === null && row.executionRunId === null &&
          row.checkoutRunId === null && row.executionLockedAt === null &&
          row.metadata?.usageHold?.statusVersion === issue.statusVersion &&
          row.metadata.usageHold.runId === latestRun.id;
        if (!matchesHold(issue)) {
          report.usageChecksUnavailable.push(identifier);
          continue;
        }
        const entry = { identifier, attempt: (priorRetry?.count || 0) + 1 };
        report.usageRetries.push(entry);
        if (applyUsageRetry) {
          const fresh = await httpJson(paperclipHost, paperclipPort, 'GET',
            `/api/issues/${encodeURIComponent(issue.id)}`, authHeaders).catch(() => null);
          if (fresh?.statusCode !== 200 || !matchesHold(fresh.json)) {
            report.usageChecksUnavailable.push(identifier);
            continue;
          }
          // expectedStatusVersion only fences backlog -> todo, not this blocked hold.
          report.usageRetryReconciliation.push({
            identifier, issueId: issue.id, runId: latestRun.id, statusVersion: issue.statusVersion,
            reason: 'legacy_usage_retry_requires_atomic_hold',
          });
        }
      }
    }

    // A label alone cannot lift a block or authorize canary cancellation.
    if (issue.status === 'blocked') continue;

    const labels = Array.isArray(issue.labels) ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];

    // 2a. deferred-until:YYYY-MM-DD unsnooze
    const deferLabel = labels.find((l) => /^deferred-until:\d{4}-\d{2}-\d{2}$/i.test(l));
    if (deferLabel) {
      const targetDate = deferLabel.split(':')[1];
      if (todayAwst >= targetDate) {
        report.unsnoozed.push(issue.id);
        if (!dryRun) {
          await httpJson(paperclipHost, paperclipPort, 'PATCH', `/api/issues/${encodeURIComponent(issue.id)}`, authHeaders, { status: 'todo' });
        }
        continue;
      }
    }

    // 2b. >24h canary auto-cancel
    const isCanary = labels.includes('canary') || Boolean(issue.metadata?.isCanary);
    if (isCanary) {
      const createdMs = new Date(issue.createdAt || nowMs).getTime();
      if (nowMs - createdMs > DAY_MS) {
        report.canaryCancelled.push(issue.id);
        if (!dryRun) {
          await httpJson(paperclipHost, paperclipPort, 'PATCH', `/api/issues/${encodeURIComponent(issue.id)}`, authHeaders, { status: 'cancelled' });
        }
        continue;
      }
    }

    // 2c. Re-wake stale agent work / escalate everything else that is going stale.
    const decision = classifyStaleIssue(issue, agentsById, nowMs, state, lastRunByIssue);
    if (decision.action === 'rewake') {
      const rw = state.rewakes[issue.id] || { count: 0, lastAt: 0 };
      report.rewoken.push({ issueId: issue.id, identifier: issue.identifier, agentId: issue.assigneeAgentId, attempt: rw.count + 1 });
      if (!dryRun) {
        // The guard proxy limits the automation key to checkout/release/assign/status, so the wake is
        // done with a status write. Live check 12 Dec: in_progress -> todo does NOT wake the agent, but
        // backlog -> todo does, so the task is bounced through backlog (backlog itself does not wake).
        const patch = (status) => httpJson(paperclipHost, paperclipPort, 'PATCH', `/api/issues/${encodeURIComponent(issue.id)}`, authHeaders, { status });
        let r = await patch('backlog');
        if (r.statusCode < 400) r = await patch('todo');
        report.rewoken[report.rewoken.length - 1].httpStatus = r.statusCode;
        if (r.statusCode < 400) state.rewakes[issue.id] = { count: rw.count + 1, lastAt: nowMs };
        if (r.statusCode < 400 && decision.timeoutRunId) {
          state.timeoutRetries = state.timeoutRetries || {};
          state.timeoutRetries[issue.id] = { runId: decision.timeoutRunId, at: nowMs };
        }
      }
    } else if (decision.action === 'escalate') {
      report.escalated.push({ issueId: issue.id, identifier: issue.identifier, reason: decision.reason });
      if (!state.escalations[issue.id]) {
        const entry = { identifier: issue.identifier || issue.id, title: issue.title || '', reason: decision.reason, firstAt: nowMs };
        newEscalations.push(entry);
        if (!dryRun) {
          state.escalations[issue.id] = entry;
          // No board comment: the automation key may not comment (guard proxy scope). The escalation is
          // recorded in sweeper-state.json, sent to Josh once, and listed in the 08:30 digest.
        }
      }
    }
  }

  // Forget state for issues that closed or moved (a status change resets the clock).
  if (!dryRun) {
    for (const map of [state.escalations, state.rewakes, state.timeoutRetries || {}]) {
      for (const id of Object.keys(map)) if (!openIds.has(id)) delete map[id];
    }
  }

  // 2c-bis. Agent drift, checked hourly: one alert when an agent goes into error, one when it recovers.
  if (agentsById.size && nowMs - (state.lastAgentCheckAt || 0) >= HOUR_MS) {
    const { changes, next } = agentDriftChanges([...agentsById.values()], state.agentDrift || {}, nowMs);
    report.agentDrift = changes;
    newEscalations.push(...changes);
    if (!dryRun) { state.agentDrift = next; state.lastAgentCheckAt = nowMs; }
  }

  // 2d. Notify once per new escalation; hold during Perth quiet hours and send after 07:00.
  if (!dryRun) state.pendingNotify = [...(state.pendingNotify || []), ...newEscalations];
  const toSend = dryRun ? newEscalations : state.pendingNotify;
  if (toSend.length && !isQuietHoursAWST(nowMs)) {
    const text = formatEscalationAlert(toSend);
    report.notified.push({ kind: 'escalations', count: toSend.length });
    if (!dryRun) {
      const r = await notify(text);
      report.notified[report.notified.length - 1].result = r;
      if (r.sent) state.pendingNotify = [];
    }
  }

  // 3. 08:30 AWST Needs-Josh digest: once per day, sent from the VM (works with the PC asleep).
  const digestDue = hour === 8 && minute >= 30 && state.lastDigestDate !== todayAwst;
  if (options.forceDigest || digestDue) {
    const needs = Object.entries(state.escalations).map(([id, e]) => ({ id, identifier: e.identifier, title: e.title, needsJosh: true, summary: e.reason }));
    const joshOwned = issues.filter((i) => i.assigneeUserId && !i.assigneeAgentId && i.status !== 'backlog');
    report.digest = formatNeedsJoshDigest(needs, nowMs) + (joshOwned.length ? `\nAlso on your list: ${joshOwned.length} active task(s) assigned to you.` : '');
    if (report.usageRetryExhausted.length) {
      report.digest += `\nUsage-limit retry cap reached — ${report.usageRetryExhausted.join(', ')}`;
    }
    for (const [label, ids] of [
      ['Assignment evidence reported while blocked, needs review', report.provenButBlocked],
      ['Could not check proof', report.proofChecksUnavailable],
      ['Could not check usage limits', report.usageChecksUnavailable],
      ['Usage retry candidate (not retried)', applyUsageRetry ? [] : report.usageRetries.map(entry => entry.identifier)],
      ['Usage retry held for reconciliation', report.usageRetryReconciliation.map(entry => entry.identifier)],
      ['7 days stale — Josh’s list', report.stale7d],
      ['72 hours stale', report.stale72h],
      ['48 hours stale', report.stale48h],
    ]) {
      if (ids.length) report.digest += `\n${label} — ${ids.join(', ')}`;
    }
    if (!dryRun && digestDue) {
      const r = await notify(report.digest);
      report.notified.push({ kind: 'digest', result: r });
      if (r.sent) state.lastDigestDate = todayAwst;
    }
  }

  // 4. Weekly 10% Done spot-audit (Sundays 09:00 AWST): logged and sent to Josh; done work is not reopened.
  const spotDue = toAwstParts(nowMs).dayOfWeek === 0 && hour === 9 && state.lastSpotAuditDate !== todayAwst;
  if (options.forceSpotAudit || spotDue) {
    let doneRes = null;
    if (companyId && companyId !== 'default') {
      doneRes = await httpJson(paperclipHost, paperclipPort, 'GET', `/api/companies/${encodeURIComponent(companyId)}/issues?status=done`, authHeaders);
    }
    if (!hasValidIssuesShape(doneRes)) doneRes = await httpJson(paperclipHost, paperclipPort, 'GET', '/api/issues?status=done', authHeaders);
    const picks = selectWeeklyDoneSpotAudit(asList(doneRes), nowMs);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const intervalMs = 5 * 60 * 1000;
  const daemon = process.argv.includes('--daemon');
  const run = () => {
    const estop = readEstop();
    if (estop.active) {
      console.warn(`[paperclip-sweeper] ESTOP active (${estop.reason}); skipping sweep`);
      return Promise.resolve();
    }
    const dry = process.argv.includes('--dry-run');
    return sweepOnce({
      dryRun: dry,
      forceDigest: process.argv.includes('--force-digest') && dry,
      applyUsageRetry: process.argv.includes('--apply-usage-retry'),
    })
      .then((r) => console.log(`[paperclip-sweeper] ${JSON.stringify({ dryRun: dry, usageRetries: r.usageRetries, usageRetryReconciliation: r.usageRetryReconciliation, usageRetryExhausted: r.usageRetryExhausted, usageChecksUnavailable: r.usageChecksUnavailable, stale48h: r.stale48h, stale72h: r.stale72h, stale7d: r.stale7d, provenButBlocked: r.provenButBlocked, proofChecksUnavailable: r.proofChecksUnavailable, runsChecked: r.runsChecked, agentDrift: (r.agentDrift || []).map((c) => `${c.identifier}:${c.reason}`), rewoken: r.rewoken, escalated: r.escalated.length, newNotify: r.notified, released: r.forceReleased.length, digest: r.digest ? r.digest.slice(0, 600) : null })}`))
      .catch((err) => {
      console.error('[paperclip-sweeper] error:', err.message);
      if (!daemon) process.exitCode = 1;
    });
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

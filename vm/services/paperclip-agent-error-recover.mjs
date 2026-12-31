// Recover agents that Paperclip left in `error` after a failed run, and keep queued work moving.
//
// Paperclip sets an agent to `error` when its last heartbeat run fails (`settledStatus`). The agent then
// stays in error until a later successful run, but error agents are not woken, so one failed run takes
// the seat offline. This pass classifies the last run, clears transient and PC-offline errors with
// bounded retries, treats setup/environment failures as config faults, reroutes queued/review work to a
// healthy eligible agent, raises one alert per incident, and probes idle agents whose heartbeat is stale.
//
// PAPERCLIP_AGENT_ERROR_RECOVER: on (default) | report | off
// Never touches JOSA-1894 or JOSA-2092. Never resumes a pause or clears ESTOP.
// Never changes instance settings, including enableManagedSandboxOnly.

import { readEstop } from './paperclip-ops-common.mjs';
import { handsOff, isLocked, kvOf, lower } from './paperclip-recovery-guards.mjs';
import { agentRunnable, FRESHNESS_LIMITS, pcRouteState, pickReviewer, readPcHealth } from './paperclip-freshness.mjs';
import { CLOUD_SEATS, PC_SEATS, pcOnlyJob, workingAgents } from './paperclip-working-agents.mjs';
import { PROTECTED_IDENTIFIERS } from './paperclip-hygiene.mjs';
import { humanReviewOnly } from './paperclip-review-handover.mjs';

const HOUR_MS = 3600_000;
export const RECOVER_MAX = 3;
export const RECOVER_BACKOFF_MS = Object.freeze([5 * 60_000, 15 * 60_000, 45 * 60_000]);
// Just inside FRESHNESS_LIMITS.agentSilentMs (6 h): an idle agent stays eligible for work without a run every 2 h.
export const PROBE_STALE_MS = 5 * HOUR_MS;
export const PROBE_EVERY_MS = 5 * HOUR_MS;
export const REROUTE_MAX_PER_SWEEP = 6;
export const HOLD_READ_MAX_PER_SWEEP = 8;
const KNOWN_ISSUE_STATUS = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled', 'canceled']);
export const PROBE_TITLE = (name) => `[health-probe] ${name}`;
export const MANAGED_SANDBOX_SETTING = 'enableManagedSandboxOnly';

const TRANSIENT = /(?:time[_\s-]*out|timed[_\s-]*out|etimedout|deadline[_\s-]*exceeded|upstream[_\s-]*timeout|econnreset|econnrefused|enotfound|socket hang up|http\s*[:=]?\s*50[0234]|bad gateway|gateway timeout|temporar(?:y|ily)|try again|queue_unclaimed|lease[_\s-]+lost|board_not_ready|lock timeout|canceling statement due to lock timeout|worker[_\s-]+shutdown|workspace could not be used|workspace_validation_failed|not a git checkout|no exit code)/i;
const OVERLOAD = /(?:queue_unclaimed|lease[_\s-]+lost|board_not_ready|lock timeout|canceling statement due to lock timeout|http\s*[:=]?\s*500)/i;
const PC_OFFLINE = /(?:pc (?:is )?(?:offline|asleep|unreachable)|josh'?s pc|pc worker|pc route|waiting for josh'?s pc|host unreachable|ssh.*(?:timed? ?out|refused|unreachable))/i;
const PERMANENT = /(?:usage|rate|quota)[_\s-]+limit|insufficient[_\s-]+quota|quota.{0,40}(?:exceeded|exhausted|reached)|too many requests|http\s*[:=]?\s*429|unauthori[sz]ed|invalid[_\s-]+(?:api[_\s-]+)?key|expired[_\s-]+(?:token|credential)|401|403|adapter.+(?:missing|not found)|enoent/i;
const CONFIG_FAULT = /(?:setup_failed|managed sandbox|enableManagedSandboxOnly|ManagedSandboxUnavailable|Refusing to fall back to local execution|no active managed sandbox|environment.+(?:missing|unavailable|incompatible|not found))/i;
const SUCCEEDED = new Set(['succeeded', 'completed']);
const FAILED = new Set(['failed', 'timed_out', 'interrupted']);
const REROUTE_STATUSES = new Set(['todo', 'in_review']);
const SKIP_AGENTS = new Set(['switchboard', 'summarizer', 'claude-desktop', 'dot']);

export function errorRecoverMode(options = {}, env = process.env) {
  const raw = lower(options.agentErrorRecover ?? env.PAPERCLIP_AGENT_ERROR_RECOVER ?? 'on');
  if (/^(off|0|false|no)$/.test(raw)) return 'off';
  return raw === 'report' ? 'report' : 'on';
}

export function runErrorText(run) {
  return [run?.errorCode, run?.error, run?.errorMessage, run?.stderrExcerpt, run?.stdoutExcerpt, run?.status]
    .filter(Boolean).map((part) => typeof part === 'string' ? part : JSON.stringify(part)).join(' ');
}

export function parseExperimentalSettings(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (json.experimental && typeof json.experimental === 'object' && !Array.isArray(json.experimental)) return json.experimental;
  if (Object.prototype.hasOwnProperty.call(json, MANAGED_SANDBOX_SETTING)) return json;
  return null;
}

export function parseEnvironments(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.environments)) return json.environments;
  if (Array.isArray(json?.items)) return json.items;
  return null;
}

export function managedSandboxEnvironment(environments) {
  return (Array.isArray(environments) ? environments : []).find((row) =>
    row?.driver === 'sandbox' && row?.status === 'active' && row?.metadata?.managedByPaperclip === true) ?? null;
}

/** Compare instance experimental settings with available environments. Never writes. */
export function assessInstanceEnvironment({ experimental, environments } = {}) {
  const settings = parseExperimentalSettings(experimental);
  const envList = parseEnvironments(environments);
  // A successful read is healthy only when the sandbox flag itself is a boolean.
  // An empty or malformed settings object stays unknown and must not clear errors.
  if (!settings || typeof settings[MANAGED_SANDBOX_SETTING] !== 'boolean') {
    return { healthy: null, unread: true, setting: null, cause: null };
  }
  if (settings[MANAGED_SANDBOX_SETTING] === true && !managedSandboxEnvironment(envList ?? [])) {
    return {
      healthy: false,
      unread: false,
      setting: MANAGED_SANDBOX_SETTING,
      cause: 'Instance setting enableManagedSandboxOnly (Managed Environment Only) is on, but this server has no active managed sandbox environment. Runs refuse to fall back to Local.',
    };
  }
  return { healthy: true, unread: false, setting: null, cause: null };
}

export function experimentalFlagSnapshot(experimental) {
  const settings = parseExperimentalSettings(experimental);
  if (!settings) return null;
  const snap = {};
  for (const key of Object.keys(settings).sort()) {
    if (typeof settings[key] === 'boolean') snap[key] = settings[key];
  }
  return snap;
}

export function settingsDriftAlerts(previous, next) {
  if (!previous || !next) return [];
  const alerts = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (previous[key] === next[key]) continue;
    alerts.push({
      agentId: 'instance',
      name: 'instance',
      class: 'settings_drift',
      setting: key,
      cause: `Instance setting ${key} changed from ${String(previous[key])} to ${String(next[key])}.`,
      key: `instance:settings_drift:${key}:${String(next[key])}`,
    });
  }
  return alerts;
}

/** Classify the last failed run. PC seats on a down PC are offline, not error. */
export function classifyAgentError({ agent, run, pcDown = false, instanceFault = false } = {}) {
  const name = lower(agent?.name);
  const text = runErrorText(run);
  if (instanceFault || CONFIG_FAULT.test(text) || lower(run?.errorCode) === 'setup_failed') {
    return { class: 'config_fault', cause: instanceFault
      ? 'An instance setting does not match the environments this server can run.'
      : 'The last run failed during setup or because the chosen environment is not available.' };
  }
  if (PC_SEATS.has(name) && (pcDown || PC_OFFLINE.test(text))) {
    return { class: 'pc_offline', cause: 'Josh\'s PC is offline, so this PC agent cannot run.' };
  }
  if (PERMANENT.test(text)) {
    const quota = /quota|usage|rate|429|too many requests/i.test(text);
    return { class: 'permanent', cause: quota ? 'The model or provider quota is exhausted.' : 'Sign-in, token or adapter setup failed.' };
  }
  if (!run || TRANSIENT.test(text) || run?.status === 'timed_out' || String(run?.exitCode) === '124') {
    const timeout = /time[_\s-]*out|upstream/i.test(text) || run?.status === 'timed_out';
    const workspace = /workspace/i.test(text);
    const overload = OVERLOAD.test(text);
    return { class: 'transient', cause: workspace
      ? 'The task workspace could not be used, so the agent did not start.'
      : overload ? 'The Paperclip server was too busy to claim or finish the run.'
        : timeout ? 'The last run timed out or the gateway did not answer in time.'
          : 'The last run failed for a temporary reason.' };
  }
  if (FAILED.has(run?.status) || agent?.status === 'error') {
    return { class: 'transient', cause: 'The last run failed; Paperclip left the agent in error.' };
  }
  return { class: 'unknown', cause: 'The agent is in error and the last run is unclear.' };
}

export function lastRunForAgent(runs, agentId) {
  const rows = (Array.isArray(runs) ? runs : []).filter((r) => r?.agentId === agentId);
  rows.sort((a, b) => Date.parse(b.finishedAt || b.completedAt || b.updatedAt || b.startedAt || 0)
    - Date.parse(a.finishedAt || a.completedAt || a.updatedAt || a.startedAt || 0));
  return rows[0] ?? null;
}

export function lastRunForIssue(runs, issueId) {
  const rows = (Array.isArray(runs) ? runs : []).filter((r) => (r?.issueId || r?.contextSnapshot?.issueId) === issueId);
  rows.sort((a, b) => Date.parse(b.finishedAt || b.completedAt || b.updatedAt || b.startedAt || 0)
    - Date.parse(a.finishedAt || a.completedAt || a.updatedAt || a.startedAt || 0));
  return rows[0] ?? null;
}

export function heartbeatFresh(agent, nowMs, staleMs = PROBE_STALE_MS) {
  const beat = Date.parse(agent?.lastHeartbeatAt ?? '');
  return Number.isFinite(beat) && nowMs - beat <= staleMs;
}

export function recoverBackoffMs(count) {
  return RECOVER_BACKOFF_MS[Math.min(Math.max(count, 0), RECOVER_BACKOFF_MS.length - 1)];
}

/** Author names for review work. Same sources as the sweeper: labels, return assignee, AUTHOR-AGENT. */
export function reviewAuthorNames(issue, agentsById) {
  const names = new Set();
  const add = (ref) => {
    const text = lower(ref);
    if (!text) return;
    names.add(text);
    for (const agent of agentsById?.values?.() ?? []) {
      if (lower(agent?.id) === text && agent?.name) names.add(lower(agent.name));
    }
  };
  const kv = kvOf(issue);
  add(kv.author);
  add(kv.handoff_from);
  const back = issue?.executionState?.returnAssignee?.agentId;
  if (back) add(agentsById?.get?.(back)?.name || back);
  add(/^\s*AUTHOR-AGENT:\s*([A-Za-z0-9._-]+)/im.exec(String(issue?.description ?? ''))?.[1]);
  return names;
}

function reviewAuthorName(issue, agentsById) {
  return [...reviewAuthorNames(issue, agentsById)][0] || '';
}

function isReviewWork(issue) {
  const kv = kvOf(issue);
  return issue?.status === 'in_review' || lower(kv.kind) === 'review' || Boolean(kv.reviewer);
}

/** Healthy eligible agent for queued or review work. Author never reviews their own work. */
export function pickHealthyAgent(issue, agents, { nowMs, pcState, agentsById }) {
  const pool = workingAgents(agents, { nowMs, pcState, allAgents: agents });
  if (isReviewWork(issue)) {
    const authors = reviewAuthorNames(issue, agentsById);
    if (authors.size === 0) return null;
    const author = [...authors][0];
    const byName = new Map(pool.map((a) => [lower(a.name), a]));
    const reviewer = pickReviewer(author, byName, nowMs);
    if (reviewer && !authors.has(lower(reviewer.name))) return reviewer;
    return pool.find((a) => !authors.has(lower(a.name)) && !SKIP_AGENTS.has(lower(a.name))) ?? null;
  }
  const owner = issue?.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
  const ownerName = lower(owner?.name);
  const pcJob = pcOnlyJob(issue);
  const eligible = pool.filter((a) => a.id !== issue.assigneeAgentId && !SKIP_AGENTS.has(lower(a.name)) &&
    (pcJob ? PC_SEATS.has(lower(a.name)) : true));
  const sameSeat = eligible.filter((a) => PC_SEATS.has(ownerName) === PC_SEATS.has(lower(a.name)) ||
    CLOUD_SEATS.has(ownerName) === CLOUD_SEATS.has(lower(a.name)));
  return (sameSeat[0] ?? eligible[0]) ?? null;
}

function skipIssue(issue, nowMs) {
  if (!issue || PROTECTED_IDENTIFIERS.has(issue.identifier)) return 'protected';
  if (!REROUTE_STATUSES.has(issue.status)) return 'status';
  if (isLocked(issue)) return 'locked';
  if (handsOff(issue, nowMs)) return handsOff(issue, nowMs);
  if (lower(kvOf(issue).needs) === 'josh') return 'needs_josh';
  if (isReviewWork(issue) && humanReviewOnly(issue)) return 'human_review';
  return null;
}

function knownIssueStatus(issue) {
  return KNOWN_ISSUE_STATUS.has(issue?.status);
}

function skipRequeue(issue, nowMs) {
  if (!issue || PROTECTED_IDENTIFIERS.has(issue.identifier)) return 'protected';
  if (!knownIssueStatus(issue)) return 'unread';
  if (issue.status !== 'blocked') return 'status';
  if (isLocked(issue)) return 'locked';
  if (handsOff(issue, nowMs)) return handsOff(issue, nowMs);
  if (lower(kvOf(issue).needs) === 'josh') return 'needs_josh';
  return null;
}

// A checkout lock or a later revisit date can clear. Dropping the hold then would
// lose the task. A status change, a protected task, or a Josh/private hold means
// this pass must not re-queue it, so the hold can end.
const TEMPORARY_REQUEUE_HOLD = new Set(['locked', 'parked_until_later', 'unread']);

function requeueHoldEnds(reason) {
  return Boolean(reason) && !TEMPORARY_REQUEUE_HOLD.has(reason);
}

function incidentKey(agentId, klass) {
  return `${agentId}:${klass}`;
}

function issueHeldByConfigFault(issue, runs, recorded) {
  if (recorded?.has(issue.id)) return true;
  const run = lastRunForIssue(runs, issue.id);
  return classifyAgentError({ run }).class === 'config_fault';
}

/**
 * Plan recovery. Pure: no reads or writes.
 * Returns { recover, reroute, requeue, probes, alerts, offline, configFault }.
 */
export function planAgentErrorRecover({ agents, runs, issues, nowMs, state = {}, pcHealth = null,
  instanceExperimental = undefined, environments = undefined }) {
  const list = Array.isArray(agents) ? agents : [];
  const agentsById = new Map(list.map((a) => [a.id, a]));
  const pcState = pcRouteState(list, pcHealth, nowMs, FRESHNESS_LIMITS);
  const pcDown = pcState === 'down';
  const memory = state.agentErrorRecover || {};
  const assessment = assessInstanceEnvironment({ experimental: instanceExperimental, environments });
  const snapshot = experimentalFlagSnapshot(instanceExperimental);
  const recover = [];
  const reroute = [];
  const requeue = [];
  const probes = [];
  const alerts = [];
  const offline = [];
  const recorded = new Set(memory.configFaultIssues || []);

  const runFaultAgents = list.filter((agent) => {
    if (!agent?.id || SKIP_AGENTS.has(lower(agent.name)) || agent.status === 'paused') return false;
    return classifyAgentError({ agent, run: lastRunForAgent(runs, agent.id), pcDown }).class === 'config_fault';
  });
  // A confirmed healthy preflight wins over old setup_failed runs. An unread preflight
  // does not count as recovery, and two current setup failures still hold the gate.
  const instanceFault = assessment.healthy === false
    || (assessment.healthy == null && (Boolean(memory.configFault) || runFaultAgents.length >= 2));
  const configFault = instanceFault
    ? { active: true, setting: assessment.setting || (runFaultAgents.length ? 'setup_failed' : MANAGED_SANDBOX_SETTING),
      cause: assessment.cause || 'Several agents failed during setup or because the chosen environment is not available.' }
    : { active: false, setting: null, cause: null };
  const recovering = (Boolean(memory.configFault) || (memory.configFaultIssues || []).length > 0) && assessment.healthy === true;

  if (configFault.active) {
    const key = `instance:config_fault:${configFault.setting}`;
    if (memory.instanceIncident !== key) {
      alerts.push({ agentId: 'instance', name: 'instance', class: 'config_fault', setting: configFault.setting,
        cause: configFault.cause, key });
    }
  }
  for (const drift of settingsDriftAlerts(memory.settingsSnapshot, snapshot)) {
    if (configFault.active && drift.setting === configFault.setting) continue;
    if (memory.instanceIncident === drift.key) continue;
    alerts.push(drift);
  }
  const overloadAgents = list.filter((agent) => {
    if (!agent?.id || SKIP_AGENTS.has(lower(agent.name)) || agent.status !== 'error') return false;
    return OVERLOAD.test(runErrorText(lastRunForAgent(runs, agent.id)));
  });
  const overloadActive = !configFault.active && overloadAgents.length >= 2;
  if (overloadActive) {
    const key = 'instance:overload';
    if (memory.overloadIncident !== key) {
      alerts.push({ agentId: 'instance', name: 'instance', class: 'overload', key,
        cause: 'Several agents failed because the Paperclip server was too busy to claim or finish runs.' });
    }
  }

  for (const agent of list) {
    const name = lower(agent?.name);
    if (!agent?.id || SKIP_AGENTS.has(name) || agent.status === 'paused') continue;
    const run = lastRunForAgent(runs, agent.id);
    const entry = memory[agent.id] || { retries: 0, lastAt: 0, incident: null };
    const successAt = Date.parse(run?.finishedAt || run?.completedAt || run?.updatedAt || '');
    const lastOk = SUCCEEDED.has(run?.status) && (!entry.lastAt || (Number.isFinite(successAt) && successAt > entry.lastAt));

    if (agent.status !== 'error') {
      if ((entry.incident || entry.retries) && lastOk) recover.push({ agentId: agent.id, name: agent.name, action: 'cleared', class: 'healthy' });
      if (agent.status === 'idle' && agent.lastHeartbeatAt && !heartbeatFresh(agent, nowMs) && name !== 'claude-duet') {
        const lastProbe = memory[`probe:${agent.id}`] || 0;
        if (nowMs - lastProbe >= PROBE_EVERY_MS) probes.push({ agentId: agent.id, name: agent.name, reason: 'stale_heartbeat' });
      }
      continue;
    }

    const classified = classifyAgentError({ agent, run, pcDown, instanceFault: configFault.active });
    if (classified.class === 'config_fault') {
      if (recovering) recover.push({ agentId: agent.id, name: agent.name, action: 'clear_config', class: classified.class, cause: classified.cause });
      else if (!configFault.active) {
        const key = incidentKey(agent.id, classified.class);
        if (entry.incident !== key) alerts.push({ agentId: agent.id, name: agent.name, class: classified.class, cause: classified.cause, key });
      }
      continue;
    }
    if (classified.class === 'pc_offline') {
      offline.push({ agentId: agent.id, name: agent.name, cause: classified.cause });
      recover.push({ agentId: agent.id, name: agent.name, action: 'clear_offline', class: classified.class, cause: classified.cause });
    } else if (classified.class === 'permanent') {
      const key = incidentKey(agent.id, classified.class);
      if (entry.incident !== key) alerts.push({ agentId: agent.id, name: agent.name, class: classified.class, cause: classified.cause, key });
    } else {
      const due = entry.retries < RECOVER_MAX && nowMs - (entry.lastAt || 0) >= recoverBackoffMs(entry.retries);
      if (due) recover.push({ agentId: agent.id, name: agent.name, action: 'clear_retry', class: classified.class,
        cause: classified.cause, attempt: entry.retries + 1 });
      else if (entry.retries >= RECOVER_MAX) {
        const key = incidentKey(agent.id, 'exhausted');
        if (entry.incident !== key) alerts.push({ agentId: agent.id, name: agent.name, class: 'exhausted',
          cause: `${classified.cause} Automatic recovery tried ${RECOVER_MAX} times.`, key });
      }
    }
  }

  if (recovering) {
    const heldAgents = new Set(memory.configFaultAgents || []);
    for (const agent of list) {
      if (agent?.status !== 'error' || recover.some((item) => item.agentId === agent.id)) continue;
      if (!heldAgents.has(agent.id) && classifyAgentError({ agent, run: lastRunForAgent(runs, agent.id) }).class !== 'config_fault') continue;
      recover.push({ agentId: agent.id, name: agent.name, action: 'clear_config', class: 'config_fault',
        cause: 'The instance configuration is healthy again.' });
    }
  }

  const errored = new Set(list.filter((a) => a.status === 'error' || offline.some((o) => o.agentId === a.id)).map((a) => a.id));
  if (!configFault.active) {
    for (const issue of Array.isArray(issues) ? issues : []) {
      if (reroute.length >= REROUTE_MAX_PER_SWEEP) break;
      if (!errored.has(issue.assigneeAgentId)) continue;
      const hold = skipIssue(issue, nowMs);
      if (hold) continue;
      const owner = agentsById.get(issue.assigneeAgentId);
      if (pcOnlyJob(issue) && PC_SEATS.has(lower(owner?.name)) && pcDown) continue;
      const target = pickHealthyAgent(issue, list.filter((a) => a.status !== 'error'), { nowMs, pcState, agentsById });
      if (!target || target.id === issue.assigneeAgentId) continue;
      if (isReviewWork(issue) && (reviewAuthorNames(issue, agentsById).size === 0
        || reviewAuthorNames(issue, agentsById).has(lower(target.name)))) continue;
      reroute.push({ issueId: issue.id, identifier: issue.identifier || issue.id, from: owner?.name, fromId: issue.assigneeAgentId,
        to: target.name, toId: target.id, reason: `owner_${owner?.status || 'error'}` });
    }
  }

  if (recovering) {
    // Collect every eligible hold. The live pass rotates and caps the reads, so a
    // later blocked task is not left out of re-queue just because it was ninth.
    for (const issue of Array.isArray(issues) ? issues : []) {
      if (skipRequeue(issue, nowMs)) continue;
      if (!issueHeldByConfigFault(issue, runs, recorded)) continue;
      requeue.push({ issueId: issue.id, identifier: issue.identifier || issue.id, fromStatus: 'blocked' });
    }
  }

  const holdIssues = configFault.active
    ? (Array.isArray(issues) ? issues : []).filter((issue) => issue?.status === 'blocked' && !PROTECTED_IDENTIFIERS.has(issue.identifier)
      && (recorded.has(issue.id) || errored.has(issue.assigneeAgentId) || issueHeldByConfigFault(issue, runs, recorded))).map((issue) => issue.id)
    : [];
  const holdAgents = configFault.active
    ? list.filter((agent) => agent?.status === 'error' && !SKIP_AGENTS.has(lower(agent.name))).map((agent) => agent.id)
    : [];

  return { recover, reroute, requeue, probes, alerts, offline, pcState, configFault, snapshot, holdIssues, holdAgents, recovering, overloadActive };
}

async function clearError(call, agentId) {
  return call('POST', `/api/agents/${encodeURIComponent(agentId)}/clear-error`);
}

async function readJson(call, route) {
  try {
    const result = await call('GET', route);
    if (!(result?.statusCode >= 200 && result.statusCode < 300)) return null;
    return result.json ?? null;
  } catch {
    return null;
  }
}

export async function runAgentErrorRecoverPass({ report, issues, agentsById, companyRuns, call, dryRun, writerKey,
  estopFile, nowMs, state, notify, options = {} }) {
  const mode = errorRecoverMode(options);
  const out = report.agentErrorRecover = { mode, recover: [], rerouted: [], requeued: [], probes: [], alerts: [], offline: [],
    failures: [], configFault: null };
  if (mode === 'off') return out;
  const agents = [...(agentsById?.values?.() ?? [])];
  const pcHealth = options.pcHealth !== undefined ? options.pcHealth : readPcHealth();
  const companyId = options.companyId || '';
  let instanceExperimental = options.instanceExperimental;
  let environments = options.environments;
  if (instanceExperimental === undefined && typeof call === 'function') {
    instanceExperimental = await readJson(call, '/api/instance/settings/experimental');
  }
  if (environments === undefined && typeof call === 'function' && companyId) {
    environments = await readJson(call, `/api/companies/${encodeURIComponent(companyId)}/environments`);
  }
  const plan = planAgentErrorRecover({ agents, runs: companyRuns, issues, nowMs, state, pcHealth, instanceExperimental, environments });
  out.planned = { recover: plan.recover.length, reroute: plan.reroute.length, requeue: plan.requeue.length,
    probes: plan.probes.length, alerts: plan.alerts.length };
  out.offline = plan.offline;
  out.configFault = plan.configFault;
  if (mode === 'report' || dryRun) {
    out.recover = plan.recover;
    out.rerouted = plan.reroute;
    out.requeued = plan.requeue;
    out.probes = plan.probes;
    out.alerts = plan.alerts;
    return out;
  }
  if (!writerKey) { out.failures.push({ reason: 'writer credential required' }); return out; }
  if (readEstop(estopFile).active) { out.failures.push({ reason: 'estop_active' }); return out; }

  state.agentErrorRecover = state.agentErrorRecover || {};
  const memory = state.agentErrorRecover;
  if (plan.snapshot) memory.settingsSnapshot = plan.snapshot;
  memory.configFault = plan.configFault.active;
  if (plan.configFault.active) {
    memory.configFaultIssues = [...new Set([...(memory.configFaultIssues || []), ...plan.holdIssues])];
    memory.configFaultAgents = [...new Set([...(memory.configFaultAgents || []), ...plan.holdAgents])];
  }

  for (const item of plan.recover) {
    if (item.action === 'cleared') {
      delete memory[item.agentId];
      out.recover.push(item);
      continue;
    }
    try {
      const result = await clearError(call, item.agentId);
      if (!(result?.statusCode >= 200 && result.statusCode < 300)) throw new Error(`HTTP ${result?.statusCode || 0}`);
      const agent = agentsById.get(item.agentId);
      if (agent) agent.status = 'idle';
      const prev = memory[item.agentId] || { retries: 0 };
      memory[item.agentId] = { retries: item.action === 'clear_retry' ? (prev.retries || 0) + 1 : prev.retries || 0,
        lastAt: nowMs, incident: item.action === 'clear_offline' ? incidentKey(item.agentId, 'pc_offline') : prev.incident };
      out.recover.push(item);
    } catch (error) {
      const prev = memory[item.agentId] || { retries: 0 };
      memory[item.agentId] = { retries: item.action === 'clear_retry' ? (prev.retries || 0) + 1 : prev.retries || 0,
        lastAt: nowMs, incident: prev.incident };
      out.failures.push({ agentId: item.agentId, reason: String(error?.message || error).slice(0, 80) });
    }
  }

  // Paperclip 2026.1117.0 can precondition a backlog-to-todo status change only.
  // An assignee PATCH has no compare field, so a live move stays report-only.
  out.rerouteReportOnly = plan.reroute;

  const requeuedIds = new Set();
  const seen = new Map();
  let holdReads = 0;
  const readHold = async (issueId) => {
    if (seen.has(issueId)) return seen.get(issueId);
    if (holdReads >= HOLD_READ_MAX_PER_SWEEP) return undefined;
    holdReads += 1;
    try {
      const read = await call('GET', `/api/issues/${encodeURIComponent(issueId)}`);
      const issue = read?.statusCode === 200 && read.json?.id === issueId && knownIssueStatus(read.json) ? read.json : null;
      seen.set(issueId, issue);
      return issue;
    } catch {
      seen.set(issueId, null);
      return null;
    }
  };
  // Rotate the shared read budget before re-queue or reconciliation. Otherwise eight
  // failing re-queue reads can starve a later hold on every sweep.
  const recordedIds = memory.configFaultIssues || [];
  const readOrderIds = plan.recovering
    ? [...new Set([...plan.requeue.map((item) => item.issueId), ...recordedIds])]
    : [];
  const readStart = readOrderIds.length ? (Number(memory.configFaultReconcileAt) || 0) % readOrderIds.length : 0;
  const rotatedReads = readOrderIds.length ? readOrderIds.slice(readStart).concat(readOrderIds.slice(0, readStart)) : [];
  for (const id of rotatedReads) {
    if (holdReads >= HOLD_READ_MAX_PER_SWEEP) break;
    await readHold(id);
  }
  for (const item of plan.requeue) {
    try {
      const route = `/api/issues/${encodeURIComponent(item.issueId)}`;
      const current = await readHold(item.issueId);
      if (current === undefined) continue;
      if (!current) throw new Error('issue_state_unavailable');
      const hold = skipRequeue(current, nowMs);
      if (hold) {
        if (requeueHoldEnds(hold)) requeuedIds.add(item.issueId);
        continue;
      }
      const patched = await call('PATCH', route, { status: 'todo',
        comment: 'Sweeper: instance configuration is healthy again; re-queued this blocked task.' });
      if (!(patched?.statusCode >= 200 && patched.statusCode < 300)) throw new Error(`HTTP ${patched?.statusCode || 0}`);
      requeuedIds.add(item.issueId);
      out.requeued.push(item);
    } catch (error) {
      out.failures.push({ issueId: item.issueId, reason: String(error?.message || error).slice(0, 80) });
    }
  }
  if (plan.recovering) {
    // Reconcile recorded holds, including tasks that are no longer re-queue candidates.
    // Reuse this sweep's reads. A missing status, failed read, or unchecked id stays pending.
    const ids = memory.configFaultIssues || [];
    const ended = new Set();
    for (const id of ids) {
      if (requeuedIds.has(id)) { ended.add(id); continue; }
      const current = seen.has(id) ? seen.get(id) : undefined;
      if (!current) continue;
      const hold = skipRequeue(current, nowMs);
      if (hold && requeueHoldEnds(hold)) ended.add(id);
    }
    const pending = ids.filter((id) => !ended.has(id) && !requeuedIds.has(id));
    memory.configFaultIssues = pending;
    memory.configFaultReconcileAt = readOrderIds.length ? (readStart + holdReads) % readOrderIds.length : 0;
    // Confirmed config health comes from the preflight, not from leftover hold ids.
    memory.configFault = plan.configFault.active;
    if (pending.length === 0) memory.configFaultAgents = [];
  }

  const projectId = options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
  for (const item of plan.probes) {
    try {
      const existing = (issues || []).find((i) => i.title === PROBE_TITLE(item.name) && !['done', 'cancelled'].includes(i.status));
      if (existing) { memory[`probe:${item.agentId}`] = nowMs; out.probes.push({ ...item, issueId: existing.id, reused: true }); continue; }
      if (!projectId) { out.failures.push({ agentId: item.agentId, reason: 'probe_project_missing' }); continue; }
      const made = await call('POST', `/api/companies/${encodeURIComponent(options.companyId || '')}/issues`, {
        title: PROBE_TITLE(item.name),
        description: 'Functional health probe. Reply HEARTBEAT-OK with the UTC time, then mark this task done. Change nothing else.',
        status: 'todo', projectId, assigneeAgentId: item.agentId,
        kvLabels: { kind: 'health-probe', 'tracking-only': 'false' },
      });
      if (!(made?.statusCode >= 200 && made.statusCode < 300)) throw new Error(`HTTP ${made?.statusCode || 0}`);
      memory[`probe:${item.agentId}`] = nowMs;
      out.probes.push({ ...item, issueId: made.json?.id, reused: false });
    } catch (error) {
      out.failures.push({ agentId: item.agentId, reason: String(error?.message || error).slice(0, 80) });
    }
  }

  for (const alert of plan.alerts) {
    if (alert.agentId === 'instance') {
      if (memory.instanceIncident === alert.key && alert.class === 'config_fault') continue;
      if (memory.overloadIncident === alert.key && alert.class === 'overload') continue;
      if (alert.class === 'settings_drift' && (memory.driftIncidents || []).includes(alert.key)) continue;
      if (alert.class === 'config_fault') memory.instanceIncident = alert.key;
      if (alert.class === 'overload') memory.overloadIncident = alert.key;
      if (alert.class === 'settings_drift') memory.driftIncidents = [...(memory.driftIncidents || []), alert.key].slice(-20);
    } else {
      const prev = memory[alert.agentId] || {};
      if (prev.incident === alert.key) continue;
      memory[alert.agentId] = { ...prev, incident: alert.key, lastAt: prev.lastAt || nowMs };
    }
    out.alerts.push(alert);
    if (typeof notify === 'function') {
      try { await notify(`Paperclip: ${alert.name} is in error. ${alert.cause}`); } catch { /* one alert is enough */ }
    }
  }
  if (!plan.configFault.active && memory.instanceIncident?.startsWith('instance:config_fault:')) delete memory.instanceIncident;
  if (!plan.overloadActive && memory.overloadIncident) delete memory.overloadIncident;
  return out;
}

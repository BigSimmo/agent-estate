// B10 Paperclip discipline: hand-off notes (F193), hand-off by skill (F105), multi-day plans (F104),
// agent lounge (F16). Pure functions only. Every behaviour is off unless its env switch is set.
// Text that reaches Paperclip goes through redactForStoreSend (PHI check) by the caller or here.
import { redactForStoreSend } from './paperclip-phi.mjs';
import { CLOUD_SEATS, PC_SEATS, pcOnlyJob, workingAgents, workingAgentsMode } from './paperclip-working-agents.mjs';

const ON = new Set(['on', '1', 'true', 'yes']);
const isOn = (v) => ON.has(String(v ?? '').trim().toLowerCase());

export const HANDOFF_NOTE_MAX = 600;
export const HANDOFF_NOTE_TEMPLATE = [
  'Handoff note (max 600 characters):',
  'Done: <what was done>',
  'Left: <what is left>',
  'Evidence: <where the proof is: comment, PR, file or run id>',
].join('\n');

// PAPERCLIP_HANDOFF_NOTE: off (default) | flag (comment a warning, hand-off proceeds) | require (refuse hand-off without a note).
export function handoffNoteMode(options = {}, env = process.env) {
  const raw = String(options.handoffNote ?? env?.PAPERCLIP_HANDOFF_NOTE ?? 'off').trim().toLowerCase();
  return raw === 'flag' || raw === 'require' ? raw : 'off';
}

export function buildHandoffNote({ done, left, evidence } = {}) {
  const clean = (v, fallback) => String(v ?? '').replace(/\s+/g, ' ').trim() || fallback;
  const budget = HANDOFF_NOTE_MAX;
  const parts = { Done: clean(done, 'unknown'), Left: clean(left, 'unknown'), Evidence: clean(evidence, 'none recorded') };
  const fixed = Object.keys(parts).reduce((n, k) => n + k.length + 3, 0) + 2; // "K: v" lines and joins
  const each = Math.floor((budget - fixed) / 3);
  const lines = Object.entries(parts).map(([k, v]) => `${k}: ${v.length > each ? `${v.slice(0, each - 1)}…` : v}`);
  return redactForStoreSend(lines.join('\n')).slice(0, budget);
}

export function validateHandoffNote(text) {
  const note = String(text ?? '').trim();
  const reasons = [];
  if (!note) return { ok: false, reasons: ['missing'], note: '' };
  if (note.length > HANDOFF_NOTE_MAX) reasons.push('too_long');
  for (const k of ['Done', 'Left', 'Evidence']) {
    if (!new RegExp(`^\\s*${k}\\s*:\\s*\\S`, 'im').test(note)) reasons.push(`no_${k.toLowerCase()}`);
  }
  return { ok: reasons.length === 0, reasons, note };
}

// Sweeper reassignments have no human note, so one is generated from what the sweeper knows.
export function autoHandoffNote({ identifier, reason, oldOwnerName, newOwnerName }) {
  return buildHandoffNote({
    done: `Task sat with ${oldOwnerName || 'previous owner'} (${reason || 'stuck'}); sweeper moved it`,
    left: `${newOwnerName || 'New owner'} continues from the latest comment`,
    evidence: `comments and activity on ${identifier || 'this task'}`,
  });
}

// Decide whether a hand-off may proceed. note = text of the supplied/auto note.
// opts.provided=false means the note was auto-generated, not written by a human/agent: that is flagged (flag)
// or refused (require) even though the generated text is well formed.
export function checkHandoff(mode, note, { provided = true } = {}) {
  if (mode === 'off') return { allow: true, flag: false, reasons: [] };
  if (!provided) return { allow: mode !== 'require', flag: true, reasons: ['auto_generated'] };
  const v = validateHandoffNote(note);
  if (v.ok) return { allow: true, flag: false, reasons: [] };
  return { allow: mode !== 'require', flag: true, reasons: v.reasons };
}

// F105. Capability data: an agent's own `capabilities` array wins; otherwise this default map by agent name.
export const DEFAULT_AGENT_CAPABILITIES = {
  codex: ['repo-write', 'node-tests', 'code-review'],
  'claude-cli': ['repo-write', 'node-tests', 'code-review', 'research'],
  antigravity: ['repo-write', 'browser', 'node-tests'],
  'hermes-local': ['pc-ops', 'devops', 'scheduling'],
  'hermes-cloud': ['coordination', 'research', 'scheduling'],
};
export function handoffBySkillEnabled(options = {}, env = process.env) {
  return isOn(options.handoffBySkill ?? env?.PAPERCLIP_HANDOFF_BY_SKILL);
}
export function requiredSkills(issue) {
  const out = new Set();
  const add = (v) => { const s = String(v ?? '').trim().toLowerCase(); if (/^[a-z0-9-]{1,40}$/.test(s)) out.add(s); };
  for (const s of Array.isArray(issue?.metadata?.skills) ? issue.metadata.skills : []) add(s);
  // The Paperclip connector can set kvLabels but not labels, so `skill=code-review` (comma-separated for several) counts too.
  for (const s of String(kvOf(issue).skill ?? '').split(',')) add(s);
  for (const l of Array.isArray(issue?.labels) ? issue.labels : []) {
    const name = typeof l === 'string' ? l : l?.name;
    const m = /^skill:(.+)$/i.exec(String(name ?? '').trim());
    if (m) add(m[1]);
  }
  return [...out];
}
export function agentCapabilities(agent) {
  if (Array.isArray(agent?.capabilities) && agent.capabilities.length) return agent.capabilities.map((c) => String(c).toLowerCase());
  return DEFAULT_AGENT_CAPABILITIES[String(agent?.name ?? '').trim().toLowerCase()] ?? [];
}
// Returns { agent, reason } or null. `eligible` is the list the caller already vetted (live, idle/running, not NO_REWAKE).
export function pickAgentBySkill(issue, eligible, priorOwnerIds = []) {
  const need = requiredSkills(issue);
  if (!need.length) return null;
  const prior = new Set(priorOwnerIds);
  const scored = [];
  for (const agent of eligible || []) {
    if (!agent?.id || agent.availability?.blocked || agent.id === issue?.assigneeAgentId) continue;
    const have = new Set(agentCapabilities(agent));
    if (!need.every((s) => have.has(s))) continue;
    scored.push({ agent, prior: prior.has(agent.id) ? 1 : 0, idle: agent.status === 'idle' ? 0 : 1 });
  }
  scored.sort((a, b) => Number(a.agent.availability?.reason === 'low') - Number(b.agent.availability?.reason === 'low') || a.prior - b.prior || a.idle - b.idle || String(a.agent.name).localeCompare(String(b.agent.name)));
  const best = scored[0]?.agent;
  if (!best) return null;
  return { agent: best, reason: `chose ${best.name}: has ${need.join(' + ')}` };
}
export function skillReasonLine(reason) {
  return redactForStoreSend(String(reason ?? '').replace(/[\r\n]+/g, ' ').slice(0, 160));
}

// F104. A plan carries its next milestone as `Next milestone: YYYY-MM-DD` (task description or plan summary)
// or issue.metadata.plan.nextMilestoneAt. A future date means the task is on plan and is not nagged.
export function planHoldEnabled(options = {}, env = process.env) {
  return isOn(options.planHold ?? env?.PAPERCLIP_PLAN_HOLD);
}
export const PLAN_TEMPLATE = [
  'Plan: <outcome in one line>',
  'Milestones:',
  '- M1 <date YYYY-MM-DD>: <what will be true>',
  '- M2 <date YYYY-MM-DD>: <what will be true>',
  'Next milestone: <YYYY-MM-DD>',
  'Report at milestones only; link the plan from the task and finish with completion evidence.',
].join('\n');
export const PLAN_MAX_HORIZON_MS = 14 * 86400_000; // a plan can hold a task at most this long
export function nextMilestoneMs(issue, nowMs = Date.now()) {
  const raw = rawNextMilestoneMs(issue);
  return Number.isFinite(raw) ? Math.min(raw, nowMs + PLAN_MAX_HORIZON_MS) : NaN;
}
function rawNextMilestoneMs(issue) {
  const meta = issue?.metadata?.plan?.nextMilestoneAt;
  const fromMeta = meta ? Date.parse(meta) : NaN;
  if (Number.isFinite(fromMeta)) return fromMeta;
  const m = /^\s*Next milestone\s*:\s*(\d{4}-\d{2}-\d{2})(?:[T ]([0-9:]{4,8}))?/im.exec(String(issue?.description ?? ''));
  if (!m) return NaN;
  const ms = Date.parse(`${m[1]}T${m[2] ? m[2].padEnd(8, ':00').slice(0, 8) : '23:59:59'}+08:00`); // AWST
  return Number.isFinite(ms) ? ms : NaN;
}
export function onPlan(issue, nowMs) {
  const t = nextMilestoneMs(issue, nowMs);
  if (!Number.isFinite(t) || t <= nowMs) return false;
  const updated = Date.parse(issue?.updatedAt);
  if (Number.isFinite(updated) && nowMs - updated > PLAN_MAX_HORIZON_MS) return false; // plan not touched in 14 days: expired
  return Boolean(issue?.metadata?.plan) || /^\s*Milestones?\s*:/im.test(String(issue?.description ?? ''));
}

// F16. Weekly lounge task.
export function loungeEnabled(options = {}, env = process.env) {
  return isOn(options.agentLounge ?? env?.PAPERCLIP_AGENT_LOUNGE);
}
const AWST_OFFSET_MS = 8 * 3600_000;
export function isoWeekLabel(utcMs) {
  const d = new Date(utcMs + AWST_OFFSET_MS);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
export const LOUNGE_PREFIX = 'Agent lounge ';
export function loungeTitle(utcMs) { return `${LOUNGE_PREFIX}${isoWeekLabel(utcMs)}`; }
export const LOUNGE_MARKER = '<!-- agent-lounge -->';
export const LOUNGE_DESCRIPTION = `${LOUNGE_MARKER}\nSmall talk and FYIs go here, not on work tasks. No work requests, no patient details. Closed automatically when the week ends.`;
// Returns { create: title|null, close: [issue] } given the open issues in the project. Idempotent.
export function planLounge({ issues, projectId, nowMs }) {
  const title = loungeTitle(nowMs);
  const lounges = (issues || []).filter((i) => i?.projectId === projectId && typeof i.title === 'string' && i.title.startsWith(LOUNGE_PREFIX)
    && typeof i.description === 'string' && i.description.includes(LOUNGE_MARKER));
  return {
    create: lounges.some((i) => i.title === title) ? null : title,
    close: lounges.filter((i) => i.title !== title && ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'].includes(i.status)),
  };
}

// ---------------------------------------------------------------------------------------------------------
// B10 sweeper autonomy: F106 night shift, F91 self-assigning work, F111 self-check after repair.
// Pure functions. Every behaviour is off unless its env switch is set; with the switches unset the sweeper
// adds no report keys and makes no extra API calls.
// ---------------------------------------------------------------------------------------------------------
const labelNamesOf = (issue) => (Array.isArray(issue?.labels) ? issue.labels : [])
  .map((l) => String(typeof l === 'string' ? l : l?.name ?? '').trim().toLowerCase()).filter(Boolean);
const kvOf = (issue) => (issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {});

// F106 night shift. Perth is UTC+8 all year (no daylight saving), so a fixed offset is exact.
export const PERTH_OFFSET_MS = 8 * 3600_000;
export const DEFAULT_NIGHT_WINDOW = { startMin: 22 * 60, endMin: 6 * 60 };
export function nightShiftEnabled(options = {}, env = process.env) {
  return isOn(options.nightShift ?? env?.PAPERCLIP_NIGHT_SHIFT);
}
function parseClock(v) {
  const m = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(String(v ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// PAPERCLIP_NIGHT_START / PAPERCLIP_NIGHT_END as HH:MM Perth time. An unparsable or empty window falls back to 22:00-06:00.
export function nightWindow(options = {}, env = process.env) {
  const start = parseClock(options.nightStart ?? env?.PAPERCLIP_NIGHT_START);
  const end = parseClock(options.nightEnd ?? env?.PAPERCLIP_NIGHT_END);
  if (start === null || end === null || start === end) return { ...DEFAULT_NIGHT_WINDOW };
  return { startMin: start, endMin: end };
}
export function inNightWindow(utcMs, window = DEFAULT_NIGHT_WINDOW) {
  if (!Number.isFinite(utcMs)) return false;
  const d = new Date(utcMs + PERTH_OFFSET_MS);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  const { startMin, endMin } = window;
  return startMin < endMin ? m >= startMin && m < endMin : m >= startMin || m < endMin; // start > end wraps midnight
}
const NIGHT_LABELS = new Set(['heavy', 'non-urgent', 'nonurgent', 'night']);
export function isNightTask(issue) {
  if (String(issue?.priority ?? '').toLowerCase() === 'urgent') return false; // urgent work is never made to wait
  if (['ok', 'yes', 'true', 'on', 'only'].includes(String(kvOf(issue).night ?? '').trim().toLowerCase())) return true;
  return labelNamesOf(issue).some((l) => NIGHT_LABELS.has(l));
}
// hold: queue it (do not start) because it is night work and the window is closed. priority: night work inside the window.
export function nightShiftGate(issue, utcMs, window = DEFAULT_NIGHT_WINDOW) {
  if (!isNightTask(issue)) return { night: false, hold: false, priority: false };
  const open = inNightWindow(utcMs, window);
  return { night: true, hold: !open, priority: open };
}

// F91 self-assigning work.
export const SELF_ASSIGN_DEFAULT_MAX = 3;
export const PC_AGENT_NAMES = new Set(['hermes-local', 'openclaw-local']);
export const PC_JOB_CAP = 4;
export function selfAssignEnabled(options = {}, env = process.env) {
  return isOn(options.selfAssign ?? env?.PAPERCLIP_SELF_ASSIGN);
}
export function selfAssignMax(options = {}, env = process.env) {
  const n = Number(options.selfAssignMax ?? env?.PAPERCLIP_SELF_ASSIGN_MAX);
  return Number.isInteger(n) && n >= 0 && n <= 20 ? n : SELF_ASSIGN_DEFAULT_MAX;
}
// Work that costs money: labelled paid=true (or paid), or given to an agent named in PAPERCLIP_PAID_AGENTS (default none).
export function paidAgentNames(options = {}, env = process.env) {
  const raw = options.paidAgents ?? env?.PAPERCLIP_PAID_AGENTS ?? '';
  return new Set((Array.isArray(raw) ? raw : String(raw).split(',')).map((n) => String(n).trim().toLowerCase()).filter(Boolean));
}
export function isPaidTask(issue, agent = null, paidNames = new Set()) {
  return ['true', 'yes', '1', 'on'].includes(String(kvOf(issue).paid ?? '').trim().toLowerCase()) ||
    labelNamesOf(issue).some((l) => /^paid(\s*[:=]\s*(true|yes|1))?$/.test(l)) ||
    Boolean(agent && (paidNames.has(String(agent.name ?? '').trim().toLowerCase()) || paidNames.has(String(agent.id ?? '').toLowerCase())));
}
// Why a task may NOT be self-assigned, or null. Order is the report order.
export function selfAssignExclusion(issue) {
  if (typeof issue?.projectId !== 'string' || !issue.projectId.trim()) return 'no_project';
  const labels = labelNamesOf(issue);
  const kv = kvOf(issue);
  if (labels.some((l) => ['hold', 'held', 'on-hold'].includes(l)) || issue?.hold === true || String(kv.hold) === 'true') return 'held';
  if (labels.some((l) => ['waiting-on-owner', 'waiting-for-owner', 'waiting_on_owner', 'needs-josh', 'needs-owner'].includes(l)) ||
      kv.needs === 'josh' || kv.needs === 'owner' || issue?.needsJosh === true) return 'waiting_on_owner';
  if (labels.some((l) => l === 'clinical' || l === 'lane:clinical' || l === 'clinical-lane') ||
      String(kv.lane ?? issue?.metadata?.lane ?? '').toLowerCase() === 'clinical') return 'clinical_lane';
  if (['hold', 'waiting-for-owner'].includes(String(issue?.status ?? '').toLowerCase())) return 'held';
  return null;
}
export function agentMaxConcurrent(agent) {
  const n = Number(agent?.maxConcurrentRuns ?? agent?.runtimeConfig?.heartbeat?.maxConcurrentRuns);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}
// agents: already vetted by the caller (live role, not NO_REWAKE). activeByAgent: Map agentId -> active run/lease count.
// pcUnavailable: true when the PC route is down (the caller's own pcRouteState). PC agents are skipped when the
// PC is at its job cap or unavailable, so work goes to cloud agents. Returns { picks, skipped }.
// workingMode (PAPERCLIP_WORKING_AGENTS): on = only agents that can work now, cloud seats first; report = picks as before,
// plus `notWorking`, the picks that would have been refused. exclude(issue) returns a reason to leave a task out, or null.
export function planSelfAssign({ issues, agents, activeByAgent = new Map(), max = SELF_ASSIGN_DEFAULT_MAX, pcUnavailable = false,
  pcCap = PC_JOB_CAP, nowMs = Date.now(), nightShift = null, allAgents = null,
  workingMode = workingAgentsMode(), pcState = pcUnavailable ? 'down' : 'unknown', exclude = null } = {}) {
  const picks = [];
  const skipped = [];
  const used = new Set();
  // PC occupancy comes from every PC agent (incl. ones never assigned to, e.g. openclaw-local), not only the assignment pool.
  const pcActive = [...(allAgents || agents || [])].filter((a) => PC_AGENT_NAMES.has(String(a?.name ?? '').toLowerCase()))
    .reduce((n, a) => n + (activeByAgent.get(a.id) || 0), 0);
  const pcOverloaded = pcUnavailable || pcActive >= pcCap;
  const candidates = [];
  for (const issue of issues || []) {
    if (!issue?.id || issue.assigneeAgentId || issue.assigneeUserId) continue;
    // backlog is parked on purpose: self-assign only picks up ready (todo) work.
    if (!['todo'].includes(String(issue.status ?? '').toLowerCase())) continue;
    const ident = issue.identifier || issue.id;
    const why = selfAssignExclusion(issue) ?? exclude?.(issue) ?? null;
    if (why) { skipped.push({ identifier: ident, reason: why }); continue; }
    if (!requiredSkills(issue).length) continue; // nothing to match on: not self-assignable, not worth reporting
    const gate = nightShift ? nightShiftGate(issue, nowMs, nightShift.window) : { night: false, hold: false, priority: false };
    if (gate.hold) { skipped.push({ identifier: ident, reason: 'night_shift_hold' }); continue; }
    candidates.push({ issue, gate });
  }
  const urgent = (i) => (String(i.priority ?? '').toLowerCase() === 'urgent' ? 0 : 1);
  candidates.sort((a, b) => Number(b.gate.priority) - Number(a.gate.priority) || urgent(a.issue) - urgent(b.issue)
    || (Date.parse(a.issue.createdAt) || 0) - (Date.parse(b.issue.createdAt) || 0) || String(a.issue.id).localeCompare(String(b.issue.id)));
  const seat = (a) => String(a.name ?? '').toLowerCase();
  const working = workingMode === 'off' ? [] : workingAgents(agents || [], { nowMs, pcState, allAgents: allAgents || agents || [] });
  const notWorking = [];
  for (const { issue } of candidates) {
    if (picks.length >= max) { skipped.push({ identifier: issue.identifier || issue.id, reason: 'sweep_cap_reached' }); continue; }
    const pool = (workingMode === 'on' ? working : agents || []).filter((a) => a?.id && !used.has(a.id) && String(a.status ?? '').toLowerCase() === 'idle'
      && (activeByAgent.get(a.id) || 0) === 0 && (activeByAgent.get(a.id) || 0) < agentMaxConcurrent(a)
      && !(pcOverloaded && PC_AGENT_NAMES.has(String(a.name ?? '').toLowerCase())));
    let pick;
    if (workingMode === 'on') {
      // Work that needs the PC never goes to a cloud seat, and OpenClaw Cloud only gets short jobs (its long answers can be lost).
      const cloud = pcOnlyJob(issue) ? [] : pool.filter((a) => CLOUD_SEATS.has(seat(a)) &&
        (seat(a) !== 'openclaw-cloud' || String(kvOf(issue).size ?? '').toLowerCase() === 'small'));
      const rest = pool.filter((a) => !CLOUD_SEATS.has(seat(a)) && !(PC_SEATS.has(seat(a)) && pcOverloaded));
      pick = pickAgentBySkill(issue, cloud) ?? pickAgentBySkill(issue, rest);
    } else pick = pickAgentBySkill(issue, pool);
    if (!pick) { skipped.push({ identifier: issue.identifier || issue.id, reason: 'no_idle_agent_with_skills' }); continue; }
    used.add(pick.agent.id);
    picks.push({ issue, agent: pick.agent, reason: skillReasonLine(`self-assign ${pick.reason}`) });
    if (workingMode === 'report' && !working.includes(pick.agent)) notWorking.push({ identifier: issue.identifier || issue.id, agentId: pick.agent.id });
  }
  return { picks, skipped, pcOverloaded, ...(workingMode === 'report' ? { notWorking } : {}) };
}

// F111 self-check after repair. A repair is recorded when made; on a later sweep it is proven or marked unproven.
export const REPAIR_GRACE_MS = 30 * 60_000;
export function repairSelfcheckEnabled(options = {}, env = process.env) {
  return isOn(options.repairSelfcheck ?? env?.PAPERCLIP_REPAIR_SELFCHECK);
}
export function repairGraceMs(options = {}, env = process.env) {
  const n = Number(options.repairGraceMs ?? (env?.PAPERCLIP_REPAIR_SELFCHECK_GRACE_MIN ? Number(env.PAPERCLIP_REPAIR_SELFCHECK_GRACE_MIN) * 60_000 : NaN));
  return Number.isFinite(n) && n >= 0 ? n : REPAIR_GRACE_MS;
}
// kind: reassign | lock_release | queued_hold_release | requeue. status/lockRunId describe the issue at repair time.
export function recordRepair(state, { kind, issueId, identifier, status = null, assigneeAgentId = null, lockRunId = null, nowMs }) {
  if (!state || !kind || !issueId) return null;
  state.repairChecks = state.repairChecks || {};
  const key = `${issueId}:${kind}`;
  state.repairChecks[key] = { kind, issueId, identifier: identifier || issueId, at: nowMs, status, assigneeAgentId, lockRunId };
  return key;
}
// ctx: { issue (open issue or null), nowMs, leasedIds:Set, liveRunsByIssue:Map issueId -> [run], graceMs }
// Returns { outcome: 'proven'|'pending'|'unproven', evidence }.
export function evaluateRepair(entry, ctx) {
  const { issue, nowMs, leasedIds = new Set(), liveRunsByIssue = new Map(), allRunsByIssue = new Map(), graceMs = REPAIR_GRACE_MS } = ctx;
  if (!issue) return { outcome: 'proven', evidence: 'no_longer_open' };
  const lockNow = issue.executionRunId ?? issue.checkoutRunId ?? null;
  if (entry.lockRunId && lockNow && lockNow === entry.lockRunId) {
    return nowMs - entry.at >= graceMs ? { outcome: 'unproven', evidence: 'same_lock_back' } : { outcome: 'pending', evidence: 'same_lock_back' };
  }
  // Terminal (completed/failed) runs that started after the repair count too: the run happened, even if it already ended.
  const startedAfter = [...(liveRunsByIssue.get(issue.id) || []), ...(allRunsByIssue.get(issue.id) || [])].some((r) => {
    const t = Date.parse(r?.startedAt ?? r?.createdAt);
    return Number.isFinite(t) && t > entry.at;
  });
  if (startedAfter) return { outcome: 'proven', evidence: 'run_started' };
  if (leasedIds.has(issue.id)) return { outcome: 'proven', evidence: 'lease_held' };
  if (entry.status && issue.status && issue.status !== entry.status) return { outcome: 'proven', evidence: 'status_progressed' };
  if (entry.kind === 'reassign' && entry.assigneeAgentId && issue.assigneeAgentId && issue.assigneeAgentId !== entry.assigneeAgentId) {
    return { outcome: 'proven', evidence: 'owner_changed_again' }; // someone else took it on: the stuck state is gone
  }
  return nowMs - entry.at >= graceMs ? { outcome: 'unproven', evidence: 'no_progress' } : { outcome: 'pending', evidence: 'waiting' };
}
export function unprovenRepairComment(entry, evidence) {
  return redactForStoreSend(`Self-check (sweeper): the ${String(entry.kind).replace(/_/g, ' ')} repair on this task is unproven. ` +
    `Checked ${evidence.replace(/_/g, ' ')}: no run started, no lease held and no progress since the repair. ` +
    'It will not be retried silently. Flagged for the owner; one comment only.').slice(0, 400);
}

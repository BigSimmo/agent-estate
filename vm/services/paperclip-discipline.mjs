// B10 Paperclip discipline: hand-off notes (F193), hand-off by skill (F105), multi-day plans (F104),
// agent lounge (F16). Pure functions only. Every behaviour is off unless its env switch is set.
// Text that reaches Paperclip goes through redactForStoreSend (PHI check) by the caller or here.
import { redactForStoreSend } from './paperclip-phi.mjs';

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
    if (!agent?.id || agent.id === issue?.assigneeAgentId) continue;
    const have = new Set(agentCapabilities(agent));
    if (!need.every((s) => have.has(s))) continue;
    scored.push({ agent, prior: prior.has(agent.id) ? 1 : 0, idle: agent.status === 'idle' ? 0 : 1 });
  }
  scored.sort((a, b) => a.prior - b.prior || a.idle - b.idle || String(a.agent.name).localeCompare(String(b.agent.name)));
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

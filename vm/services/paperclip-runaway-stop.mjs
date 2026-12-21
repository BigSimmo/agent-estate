#!/usr/bin/env node
// F128 runaway token stop (master plan, approved 19 Dec 2026; built 21 Dec 2026).
// Every few minutes, compares each agent's token use in the last hour with its own baseline from the
// last seven days (Paperclip costs/by-agent, fed by the B12 run-usage adapters). An agent that is
// burning tokens far faster than usual, and above an absolute floor, is reported and, in pause mode,
// paused in Paperclip. Each trip raises one unassigned needs=josh task with the numbers and the undo.
//
// Modes (PAPERCLIP_RUNAWAY_STOP): off | report (default: alert task only) | pause (pause + alert task).
// Never resumes an agent: resuming is Josh's step (Paperclip agent page, Resume). ESTOP freezes all writes.
// Token counts only: no prompts, responses, issue text or patient details are read or written.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEstop } from './paperclip-ops-common.mjs';

const HOUR = 3_600_000;
export const DEFAULTS = Object.freeze({
  windowMinutes: 60,
  baselineDays: 7,
  minBaselineHours: 24,
  // Above every observed real run so far: a long Codex job with cached context is a few million tokens.
  floorTokens: 20_000_000,
  floorUsd: 5,
  multiple: 4,
  cooldownHours: 6,
  maxPausesPerPass: 2,
});
// Codex events before the attribution fix (agent-estate 29beda0, installed 20 Dec ~09:55 AWST) were inflated.
export const DEFAULT_BASELINE_SINCE = '2026-12-20T02:00:00Z';
export const DEFAULT_STATE_FILE = '/var/lib/paperclip-spend/runaway-state.json';
export const MARKER = '[runaway-stop F128]';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const posNum = (raw, fallback) => {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function runawayConfig(env = process.env) {
  const raw = String(env.PAPERCLIP_RUNAWAY_STOP ?? 'report').trim().toLowerCase();
  const mode = ['off', 'report', 'pause'].includes(raw) ? raw : 'report';
  const since = Date.parse(env.PAPERCLIP_RUNAWAY_BASELINE_SINCE ?? DEFAULT_BASELINE_SINCE);
  const exempt = new Set(String(env.PAPERCLIP_RUNAWAY_EXEMPT ?? '').split(',')
    .map((v) => v.trim().toLowerCase()).filter(Boolean));
  return {
    mode,
    windowMinutes: posNum(env.PAPERCLIP_RUNAWAY_WINDOW_MINUTES, DEFAULTS.windowMinutes),
    baselineDays: posNum(env.PAPERCLIP_RUNAWAY_BASELINE_DAYS, DEFAULTS.baselineDays),
    minBaselineHours: DEFAULTS.minBaselineHours,
    floorTokens: posNum(env.PAPERCLIP_RUNAWAY_FLOOR_TOKENS, DEFAULTS.floorTokens),
    floorUsd: posNum(env.PAPERCLIP_RUNAWAY_FLOOR_USD, DEFAULTS.floorUsd),
    multiple: posNum(env.PAPERCLIP_RUNAWAY_MULTIPLE, DEFAULTS.multiple),
    cooldownHours: posNum(env.PAPERCLIP_RUNAWAY_COOLDOWN_HOURS, DEFAULTS.cooldownHours),
    maxPausesPerPass: Math.floor(posNum(env.PAPERCLIP_RUNAWAY_MAX_PAUSES, DEFAULTS.maxPausesPerPass)),
    baselineSinceMs: Number.isFinite(since) ? since : Date.parse(DEFAULT_BASELINE_SINCE),
    exempt,
  };
}

function rowsFrom(raw) {
  if (Array.isArray(raw)) return raw;
  for (const key of ['rows', 'items', 'data', 'agents', 'costs']) {
    if (Array.isArray(raw?.[key])) return raw[key];
  }
  return null;
}

// A count is a finite non-negative number or a plain numeric string; missing/null reads as 0 here, and
// usageByAgent marks a row with a missing count unreadable. Anything else is unreadable.
export function readCount(v) {
  if (v === undefined || v === null) return 0;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Paperclip costs/by-agent rows -> Map(agentId -> { tokens, usd, unreadable }). Rows without an agent id are ignored.
// An agent with any unreadable count is marked, so it is never paused on a number we could not read.
export function usageByAgent(raw) {
  const rows = rowsFrom(raw);
  if (!rows) throw new Error('costs response was not a list of agent rows');
  const out = new Map();
  // Usage on a row with no agent id cannot be attributed, so every agent's numbers may be short:
  // the map is marked and no agent is paused on this read.
  out.unattributed = false;
  for (const r of rows) {
    const id = typeof r?.agentId === 'string' ? r.agentId : typeof r?.agent_id === 'string' ? r.agent_id : null;
    if (!id) {
      const any = [r?.inputTokens, r?.cachedInputTokens, r?.outputTokens, r?.costCents].some((v) => v !== undefined && v !== null && readCount(v) !== 0);
      if (any) out.unattributed = true;
      continue;
    }
    const raw = [r.inputTokens, r.cachedInputTokens, r.outputTokens, r.costCents ?? r.spendCents ?? r.cost_cents ?? r.spend_cents];
    const counts = raw.map(readCount);
    // Paperclip returns all four counts on every row, so a missing one means a changed or broken response:
    // never read it as zero (that could shrink the usual rate and pause an agent wrongly). No row at all is still 0 use.
    const unreadable = counts.some((c) => c === null) || raw.some((v) => v === undefined || v === null);
    const [input, cached, output, cents] = counts.map((c) => c ?? 0);
    const prev = out.get(id) ?? { tokens: 0, usd: 0, unreadable: false };
    out.set(id, { tokens: prev.tokens + input + cached + output, usd: prev.usd + cents / 100,
      unreadable: prev.unreadable || unreadable });
  }
  return out;
}

export function windows(nowMs, cfg) {
  const shortStart = nowMs - cfg.windowMinutes * 60_000;
  const baseStart = Math.max(nowMs - cfg.baselineDays * 24 * HOUR, cfg.baselineSinceMs);
  return {
    short: { from: new Date(shortStart).toISOString(), to: new Date(nowMs).toISOString() },
    base: { from: new Date(baseStart).toISOString(), to: new Date(shortStart).toISOString() },
    baseHours: Math.max(0, (shortStart - baseStart) / HOUR),
  };
}

// Pure decision. An agent trips only when the last window is above BOTH its absolute floor and
// `multiple` times its usual rate. With under minBaselineHours of history only the floor applies,
// scaled up by `multiple`, so a new agent is not paused on its first busy hour.
// History is measured per agent: an agent created inside the baseline window only counts the hours since it existed.
// In pause mode, an agent whose last trip was capped or failed is retried every pass (without a new alert).
// pause_failed (no clear reply) is listed for older state files, but a fresh one starts the cooldown below.
export const RETRY_ACTIONS = new Set(['pause_capped', 'pause_failed', 'pause_rejected', 'pause_unknown_agent']);
export function decide({ short, base, baseHours, agents, state, nowMs, cfg }) {
  const scale = cfg.windowMinutes / 60;
  const shortStart = nowMs - cfg.windowMinutes * 60_000;
  const trips = [];
  for (const [id, use] of short) {
    const agent = agents.get(id) ?? { id, name: `agent ${id.slice(0, 8)}`, status: 'unknown' };
    const fullName = String(agent.name ?? '');
    const name = fullName.slice(0, 60);
    if (cfg.exempt.has(id.toLowerCase()) || cfg.exempt.has(fullName.trim().toLowerCase())) continue;
    const prior = base.get(id) ?? { tokens: 0, usd: 0, unreadable: false };
    const created = Date.parse(agent.createdAt ?? '');
    const hours = Number.isFinite(created) ? Math.max(0, Math.min(baseHours, (shortStart - created) / HOUR)) : baseHours;
    const enough = hours >= cfg.minBaselineHours;
    const usualTokens = enough ? (prior.tokens / hours) * scale : 0;
    const usualUsd = enough ? (prior.usd / hours) * scale : 0;
    const floorTokens = cfg.floorTokens * scale * (enough ? 1 : cfg.multiple);
    const floorUsd = cfg.floorUsd * scale * (enough ? 1 : cfg.multiple);
    const tokenTrip = use.tokens >= floorTokens && use.tokens >= cfg.multiple * usualTokens;
    const usdTrip = use.usd >= floorUsd && use.usd >= cfg.multiple * usualUsd;
    if (!tokenTrip && !usdTrip) continue;
    const prev = state.trips?.[id];
    // Cooldown runs from the last delivered alert, so a failed alert is retried on the next pass.
    const last = Date.parse(prev?.alertedAt ?? '');
    // A pause also starts the cooldown, so a failed alert can never lead to a second pause after Josh resumes the agent.
    const pausedAt = Date.parse(prev?.pausedAt ?? '');
    const recentPause = Number.isFinite(pausedAt) && nowMs - pausedAt < cfg.cooldownHours * HOUR;
    if (recentPause) continue;
    const cooling = Number.isFinite(last) && nowMs - last < cfg.cooldownHours * HOUR;
    // In pause mode, a trip that was only flagged (report mode, a capped, failed or withheld pause) gets
    // a pause attempt inside the cooldown, with an update on the same alert instead of a new one.
    const retry = cooling && cfg.mode === 'pause' && (RETRY_ACTIONS.has(prev?.action) || prev?.action === 'flagged');
    if (cooling && !retry) continue;
    // Only an agent the roster describes in full (name and creation time) may be paused.
    const known = agents.has(id) && Number.isFinite(created) && typeof agent.name === 'string' && agent.name !== '' &&
      !use.unreadable && !prior.unreadable && !short.unattributed && !base.unattributed;
    trips.push({ id, name, status: agent.status, tokens: use.tokens, usd: use.usd, retry, known,
      alertIssueId: retry ? prev?.alertIssueId ?? null : null,
      usualTokens: Math.round(usualTokens), usualUsd, enoughHistory: enough, by: tokenTrip ? 'tokens' : 'spend' });
  }
  return trips.sort((a, b) => b.tokens - a.tokens || b.usd - a.usd);
}

const fmt = (n) => Math.round(n).toLocaleString('en-AU');

// The fields alertText needs, kept with a pending alert so its text can be rebuilt if the outcome changes.
const alertTrip = (t) => ({ name: t.name, tokens: t.tokens, usd: t.usd, usualTokens: t.usualTokens,
  enoughHistory: t.enoughHistory, by: t.by });

export function alertText(trip, action, cfg) {
  const isPaused = action === 'paused' || action === 'paused_observed';
  const title = `Runaway token stop: ${trip.name} ${isPaused ? 'paused' : 'flagged'} (${fmt(trip.tokens)} tokens in ${cfg.windowMinutes} min)`;
  const usual = trip.enoughHistory
    ? `Its usual rate is about ${fmt(trip.usualTokens)} tokens per ${cfg.windowMinutes} min (last ${cfg.baselineDays} days).`
    : `It has under ${cfg.minBaselineHours} hours of history, so only the raised floor applied.`;
  const did = action === 'paused'
    ? 'Paperclip paused this agent: its running jobs were cancelled and it takes no new runs.'
    : action === 'paused_observed'
      ? 'Paperclip shows this agent as paused. This job cannot confirm who paused it or whether any running jobs were cancelled.'
    : action === 'pause_failed'
      ? 'Pause mode is on but the pause call got no clear reply, so the agent may still be running. Check it in Paperclip and pause it by hand if this looks wrong.'
    : action === 'pause_rejected'
      ? 'Pause mode is on but Paperclip refused the pause call, so the agent is still running. Pause it by hand if this looks wrong.'
      : action === 'pause_capped'
        ? `Pause mode is on but ${cfg.maxPausesPerPass} agents were already paused this pass, so this one was only flagged.`
        : action === 'pause_unknown_agent'
          ? 'Pause mode is on but Paperclip did not return this agent\'s details or readable usage, so it was only flagged.'
          : 'Report mode: nothing was paused.';
  const description = [
    `${MARKER} ${trip.name} used ${fmt(trip.tokens)} tokens${trip.usd > 0 ? ` (USD ${trip.usd.toFixed(2)})` : ''} in the last ${cfg.windowMinutes} minutes.`,
    usual,
    `Trip rule: above ${fmt(cfg.floorTokens)} tokens or USD ${cfg.floorUsd} per hour, and ${cfg.multiple}x its usual rate (tripped on ${trip.by}).`,
    '',
    did,
    '',
    'Undo: open the agent in Paperclip and press Resume. Agents never resume themselves.',
    'Switch off: set PAPERCLIP_RUNAWAY_STOP=off in /etc/paperclip/paperclip.env, or disable paperclip-runaway-stop.timer.',
  ].join('\n');
  return { title, description };
}

export function loadState(file) {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? { trips: s.trips && typeof s.trips === 'object' ? s.trips : {} } : { trips: {} };
  } catch {
    return { trips: {} };
  }
}

export function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw error;
  }
}

function makeCall(key, fetcher) {
  // Loopback only: the writer key never leaves the VM.
  return async (method, path, body) => {
    const response = await fetcher(`http://127.0.0.1:3101${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    let json = null;
    try { json = await response.json(); } catch { /* empty body */ }
    return { status: response.status, json };
  };
}

export async function runOnce({ env = process.env, fetcher = fetch, nowMs = Date.now(),
  estop = () => readEstop(), stateFile = env.PAPERCLIP_RUNAWAY_STATE ?? DEFAULT_STATE_FILE } = {}) {
  const cfg = runawayConfig(env);
  if (cfg.mode === 'off') return { ran: false, reason: 'off' };
  const key = env.PAPERCLIP_SWEEPER_WRITER_KEY;
  const company = env.PAPERCLIP_COMPANY_ID;
  const projectId = env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
  const missing = [['PAPERCLIP_SWEEPER_WRITER_KEY', key], ['PAPERCLIP_COMPANY_ID', company],
    ['PAPERCLIP_AGENT_OPS_PROJECT_ID', projectId]].filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) return { ran: false, reason: 'missing setting', missing };
  const call = makeCall(key, fetcher);
  const companyPath = `/api/companies/${encodeURIComponent(company)}`;
  const w = windows(nowMs, cfg);
  const read = async (win) => {
    const r = await call('GET', `${companyPath}/costs/by-agent?from=${encodeURIComponent(win.from)}&to=${encodeURIComponent(win.to)}`);
    if (r.status !== 200) throw new Error(`costs read failed (HTTP ${r.status})`);
    return usageByAgent(r.json);
  };
  const [short, base, agentsRes] = await Promise.all([read(w.short), read(w.base), call('GET', `${companyPath}/agents`)]);
  const roster = agentsRes.status === 200 ? rowsFrom(agentsRes.json) : null;
  // No roster means no names, creation times or exemptions: never act on guesses.
  if (!roster) throw new Error(`agents read failed (HTTP ${agentsRes.status})`);
  const agents = new Map();
  for (const a of roster) {
    if (typeof a?.id === 'string') agents.set(a.id, { id: a.id, name: a.name, status: a.status, createdAt: a.createdAt });
  }
  const state = loadState(stateFile);
  let changed = false;
  // An alert that failed to file is retried on its own, every pass, even after the burst has left the window,
  // so a paused agent always gets its explanation and undo. This runs before decide() so a delivered retry
  // starts the cooldown and is not filed twice.
  for (const [id, rec] of Object.entries(state.trips)) {
    if (!rec?.pendingAlert?.title) continue;
    if (estop().active) break;
    // Re-check the outcome against the fresh roster: a pause whose reply was lost shows up here as paused.
    // Only a pause with no clear reply (pause_failed) is upgraded: a refused, report-only or withheld trip keeps its
    // outcome even if someone paused the agent by hand. The text states only what the roster shows.
    let pending = rec.pendingAlert;
    let action = rec.action;
    if (action === 'pause_failed' && agents.get(id)?.status === 'paused' && pending.trip) {
      action = 'paused';
      const fresh = alertText(pending.trip, 'paused_observed', cfg);
      pending = { ...pending, title: fresh.title, description: fresh.description };
      state.trips[id] = { ...rec, action, pausedAt: rec.pausedAt ?? new Date(nowMs).toISOString(), pendingAlert: pending };
      changed = true;
    }
    const current = state.trips[id];
    const r = await call('POST', `${companyPath}/issues`, {
      title: pending.title, description: pending.description, status: 'todo', priority: 'high', projectId,
      assigneeAgentId: null, assigneeUserId: null, kvLabels: { needs: 'josh', alert: 'runaway-stop' },
    }).catch(() => ({ status: 0 }));
    if (r.status >= 200 && r.status < 300) {
      state.trips[id] = { ...current, action, pendingAlert: undefined, alertedAt: new Date(nowMs).toISOString(),
        alertIssueId: typeof r.json?.id === 'string' ? r.json.id : null };
      changed = true;
    }
  }
  const trips = decide({ short, base, baseHours: w.baseHours, agents, state, nowMs, cfg });
  const result = { ran: true, mode: cfg.mode, baseHours: Number(w.baseHours.toFixed(1)), checked: short.size, trips: [] };
  // A pause outcome that could not be added to its alert last time is retried on its own, every pass, until it lands.
  for (const [id, rec] of Object.entries(state.trips)) {
    // The pending comment carries its own issue id, so it lands on the alert it belongs to even after a newer alert.
    if (!rec?.pendingComment || !rec.pendingCommentIssueId) continue;
    if (estop().active) break;
    const r = await call('POST', `/api/issues/${encodeURIComponent(rec.pendingCommentIssueId)}/comments`, { body: rec.pendingComment })
      .catch(() => ({ status: 0 }));
    if (r.status >= 200 && r.status < 300) {
      state.trips[id] = { ...rec, pendingComment: undefined, pendingCommentIssueId: undefined };
      changed = true;
    }
  }
  let attempts = 0;
  for (const trip of trips) {
    // ESTOP is checked before every write, so a stop that lands mid-pass halts the rest of the pass.
    if (estop().active) {
      result.trips.push({ agent: trip.name, tokens: trip.tokens, action: 'estop_hold' });
      break;
    }
    const prev = state.trips[trip.id] ?? {};
    let action = 'flagged';
    let observed = false;
    if (cfg.mode === 'pause') {
      // The roster is re-read every pass, so an earlier pause whose reply was lost shows up here as paused.
      if (trip.status === 'paused') { action = 'paused'; observed = true; }
      else if (!trip.known) action = 'pause_unknown_agent';
      else if (attempts >= cfg.maxPausesPerPass) action = 'pause_capped';
      else {
        attempts += 1; // every attempt counts: a timeout may still have paused the agent.
        // Saved before the call: if the process dies after the pause lands, the next pass still holds the cooldown
        // and files the alert (as an unclear pause, upgraded if the roster shows paused).
        const pre = alertText(trip, 'pause_failed', cfg);
        const before = { ...prev, at: new Date(nowMs).toISOString(), action: 'pause_failed', tokens: trip.tokens,
          pausedAt: new Date(nowMs).toISOString() };
        // An alert already out this cooldown gets the outcome as a comment; otherwise the alert itself is queued.
        if (trip.retry && trip.alertIssueId) {
          before.pendingComment = pre.description; before.pendingCommentIssueId = trip.alertIssueId;
        } else {
          before.pendingAlert = prev.pendingAlert ?? { title: pre.title, description: pre.description, trip: alertTrip(trip) };
        }
        state.trips[trip.id] = before;
        saveState(stateFile, state);
        changed = true;
        const r = await call('POST', `/api/agents/${encodeURIComponent(trip.id)}/pause`).catch(() => ({ status: 0 }));
        // A 4xx is a definite refusal (nothing changed); no reply or a 5xx may still have paused the agent.
        action = r.status >= 200 && r.status < 300 ? 'paused'
          : r.status >= 400 && r.status < 500 ? 'pause_rejected' : 'pause_failed';
      }
    }
    // The alert text says only what this job knows: an agent already paused is reported as seen, not as paused by us.
    const textAction = observed ? 'paused_observed' : action;
    const record = { ...prev, at: new Date(nowMs).toISOString(), action, tokens: trip.tokens };
    // A pause, or an attempt with no clear reply, starts the cooldown, so a resume by Josh is never undone
    // by a second pause on the same burst, whatever happens to the alert.
    if (action === 'paused' || action === 'pause_failed') record.pausedAt = record.at;
    if (trip.retry && trip.alertIssueId) {
      // An alert already went out this cooldown: add the outcome to it instead of filing a second one.
      let alert = 'already sent';
      // A pause, or one with no clear reply (which may have landed and now holds the cooldown), is added to the alert.
      if (action === 'paused' || action === 'pause_failed') {
        const { description } = alertText(trip, textAction, cfg);
        const r = estop().active ? { status: 0 } : await call('POST',
          `/api/issues/${encodeURIComponent(trip.alertIssueId)}/comments`, { body: description }).catch(() => ({ status: 0 }));
        if (r.status >= 200 && r.status < 300) {
          alert = 'updated'; record.pendingComment = undefined; record.pendingCommentIssueId = undefined;
        } else { alert = 'update pending'; record.pendingComment = description; record.pendingCommentIssueId = trip.alertIssueId; }
      }
      state.trips[trip.id] = record;
      changed = true;
      result.trips.push({ agent: trip.name, tokens: trip.tokens, usualTokens: trip.usualTokens, action, alert });
      continue;
    }
    if (estop().active) {
      // Keep the alert so it is filed once ESTOP clears, even if the burst has left the window by then.
      const held = alertText(trip, textAction, cfg);
      record.pendingAlert = { title: held.title, description: held.description, trip: alertTrip(trip) };
      state.trips[trip.id] = record;
      changed = true;
      result.trips.push({ agent: trip.name, tokens: trip.tokens, action, alert: 'estop_hold' });
      break;
    }
    const { title, description } = alertText(trip, textAction, cfg);
    const alert = await call('POST', `${companyPath}/issues`, {
      title, description, status: 'todo', priority: 'high', projectId,
      assigneeAgentId: null, assigneeUserId: null, kvLabels: { needs: 'josh', alert: 'runaway-stop' },
    }).catch(() => ({ status: 0 }));
    const delivered = alert.status >= 200 && alert.status < 300;
    if (delivered) {
      record.alertedAt = record.at;
      record.alertIssueId = typeof alert.json?.id === 'string' ? alert.json.id : null;
      record.pendingAlert = undefined;
    } else {
      record.pendingAlert = { title, description, trip: alertTrip(trip) };
    }
    state.trips[trip.id] = record;
    changed = true;
    result.trips.push({ agent: trip.name, tokens: trip.tokens, usualTokens: trip.usualTokens, action,
      alert: delivered ? alert.json?.identifier ?? 'created' : `failed ${alert.status}` });
  }
  // Nothing done (for example ESTOP before the first write): leave the state file untouched.
  if (changed) saveState(stateFile, state);
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runOnce().then((result) => {
    console.log(JSON.stringify(result));
  }).catch((error) => {
    console.error(JSON.stringify({ ran: false, error: error.message }));
    process.exitCode = 1;
  });
}

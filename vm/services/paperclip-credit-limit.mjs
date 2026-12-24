#!/usr/bin/env node
// ChatGPT credit limit (josh, 25 Dec 2026 00:12 AWST: "Agents may use up to 1,500 of my existing ChatGPT credits a day. Buy nothing.").
//
// Every few minutes this reads the account's credit balance and adds up how far it has fallen since midnight in Perth. The fall covers
// everything on the account, not only Paperclip. At PAPERCLIP_CREDIT_PAUSE_AT the named agents are paused in Paperclip, each only when it has
// nothing running or queued, because a pause cancels runs. They are resumed when the next day starts. If the account reaches the full limit
// anyway, one task is raised for Josh. It never buys credits, and it only ever resumes an agent that it paused itself.
//
// PAPERCLIP_CREDIT_LIMIT: off | report (default: says what it would do) | on | release (resumes every agent it paused, pauses none).
// Undo: set it to release until nothing is listed under `paused`, then disable paperclip-credit-limit.timer.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { readEstop } from './paperclip-ops-common.mjs';
import { saveState } from './paperclip-runaway-stop.mjs';

export const DEFAULT_STATE_FILE = '/var/lib/paperclip-credit/state.json';
const READER = '/opt/paperclip/worker/adapters/openclaw-credit-balance.py';
const MODES = ['off', 'report', 'on', 'release'];
const LIVE = new Set(['queued', 'running', 'claimed', 'scheduled_retry']);
const positive = (raw, fallback) => (Number(raw) > 0 && Number.isFinite(Number(raw)) ? Number(raw) : fallback);
const round = (n) => Math.round(n * 100) / 100;

export function creditConfig(env = process.env) {
  const raw = String(env.PAPERCLIP_CREDIT_LIMIT ?? '').trim().toLowerCase();
  const limit = positive(env.PAPERCLIP_CREDIT_DAILY, 1500);
  return {
    mode: MODES.includes(raw) ? raw : 'report',
    limit,
    pauseAt: Math.min(positive(env.PAPERCLIP_CREDIT_PAUSE_AT, 1100), limit),
    agents: new Set(String(env.PAPERCLIP_CREDIT_AGENTS ?? 'openclaw-cloud,codex,hermes-local').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)),
  };
}

export const perthDay = (nowMs) => new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);

/** Fold a balance into the day's use. A rise (a refund or a purchase) never cancels out credits already used. */
export function takeBalance(state, balance, nowMs) {
  const day = perthDay(nowMs);
  // A fall across midnight counts towards the new day, so a gap in the readings can only make the limit act sooner.
  const used = Number.isFinite(state.balance) ? Math.max(0, state.balance - balance) : 0;
  const rose = Number.isFinite(state.balance) && balance > state.balance;
  Object.assign(state, { day, used: round((state.day === day ? state.used ?? 0 : 0) + used), balance, readAt: new Date(nowMs).toISOString() });
  if (rose) state.roseAt = state.readAt;
}

/** A state file that exists but can't be read stops the job: starting again from nothing would forget the day's use and our own pauses. */
export function loadState(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return { paused: {} };
    throw error;
  }
  const state = JSON.parse(raw);
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('state file is not an object');
  return { ...state, paused: { ...state.paused } };
}

const readBalance = () => new Promise((resolve, reject) => {
  execFile('/usr/bin/python3', ['-B', READER], { timeout: 90_000, maxBuffer: 65_536 }, (error, stdout) => {
    let out = null;
    try { out = JSON.parse(stdout); } catch { /* reported below */ }
    if (typeof out?.credits === 'number' && Number.isFinite(out.credits) && out.credits >= 0) resolve(out.credits);
    else reject(new Error(String(out?.error ?? error?.code ?? 'balance unreadable').slice(0, 80)));
  });
});

export async function runOnce({ env = process.env, fetcher = fetch, nowMs = Date.now(), estop = () => readEstop(), balance = readBalance,
  stateFile = env.PAPERCLIP_CREDIT_STATE ?? DEFAULT_STATE_FILE } = {}) {
  const cfg = creditConfig(env);
  if (cfg.mode === 'off') return { ran: false, reason: 'off' };
  const { PAPERCLIP_SWEEPER_WRITER_KEY: key, PAPERCLIP_COMPANY_ID: company, PAPERCLIP_AGENT_OPS_PROJECT_ID: projectId } = env;
  if (!key || !company || !projectId) throw new Error('missing setting');
  const call = async (method, path, body) => {
    const response = await fetcher(`http://127.0.0.1:3101${path}`, { // loopback only: the key never leaves the server
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
    return response.json().catch(() => null);
  };
  const companyPath = `/api/companies/${encodeURIComponent(company)}`;
  const state = loadState(stateFile);
  const out = { ran: true, mode: cfg.mode, limit: cfg.limit, pauseAt: cfg.pauseAt, actions: [] };
  try { takeBalance(state, await balance(), nowMs); } catch (error) { out.problem = error.message; }
  // Saved before anything is changed, so a crash later in the pass never loses the day's use.
  saveState(stateFile, state);
  const known = state.day !== undefined;
  // With no reading today, yesterday's total can't be used: nothing is paused on it, and nothing is resumed either.
  const today = known && state.day === perthDay(nowMs);
  Object.assign(out, { day: state.day, used: state.used, balance: state.balance });

  const wantPause = cfg.mode !== 'release' && today && state.used >= cfg.pauseAt;
  const wantResume = cfg.mode === 'release' || (today && state.used < cfg.pauseAt);
  const write = cfg.mode === 'on' || cfg.mode === 'release';
  const stopped = () => estop().active !== false;

  if (wantPause || (wantResume && Object.keys(state.paused).length)) {
    const agents = await call('GET', `${companyPath}/agents`);
    if (!Array.isArray(agents)) throw new Error('agents list unreadable');
    for (const agent of agents) {
      const name = String(agent.name ?? '').trim().toLowerCase();
      const ours = state.paused[agent.id];
      const path = `/api/agents/${encodeURIComponent(agent.id)}`;
      const note = (action) => out.actions.push({ agent: name, action });
      try {
        // Ours only while the pause on the agent is the very one this job made; anything else is someone's own decision.
        if (ours && (agent.status !== 'paused' || (ours.pausedAt && ours.pausedAt !== agent.pausedAt))) {
          note(ours.pausedAt ? 'changed_by_someone' : 'pause_did_not_land');
          delete state.paused[agent.id];
          if (ours.pausedAt) state.leftAlone = { ...(state.leftAlone?.day === state.day ? state.leftAlone : {}), day: state.day, [agent.id]: true };
          saveState(stateFile, state);
          continue;
        }
        if (wantResume && ours) {
          if (!write) { note('would_resume'); continue; }
          if (stopped()) { note('estop_hold'); continue; }
          await call('POST', `${path}/resume`);
          delete state.paused[agent.id];
          saveState(stateFile, state);
          note('resumed');
        } else if (wantPause && !ours && cfg.agents.has(name) && agent.status !== 'paused') {
          // Resumed by hand after we paused it today: their call for the rest of the day.
          if (state.leftAlone?.day === state.day && state.leftAlone[agent.id]) { note('left_alone_today'); continue; }
          if (!write) { note('would_pause'); continue; }
          if (stopped()) { note('estop_hold'); continue; }
          const runs = await call('GET', `${companyPath}/live-runs?limit=200`);
          if (!Array.isArray(runs)) { note('runs_unreadable'); continue; }
          if (runs.length >= 200 || runs.some((r) => r.agentId === agent.id && LIVE.has(r.status))) { note('waiting_for_its_job'); continue; }
          // Recorded first: if the reply is lost, the next pass still knows this pause is ours.
          state.paused[agent.id] = { at: new Date(nowMs).toISOString() };
          saveState(stateFile, state);
          const after = await call('POST', `${path}/pause`);
          state.paused[agent.id].pausedAt = after?.pausedAt ?? null;
          saveState(stateFile, state);
          note('paused');
        }
      } catch (error) { note(`failed: ${String(error.message).slice(0, 60)}`); out.failed = true; }
    }
  }

  if (today && state.used >= cfg.limit && state.alertedDay !== state.day) {
    if (!write || stopped()) out.alert = write ? 'estop_hold' : 'would_alert';
    else {
      await call('POST', `${companyPath}/issues`, { title: `ChatGPT credits: over the daily limit of ${cfg.limit} on ${state.day}`, status: 'todo', projectId,
        assigneeAgentId: null, assigneeUserId: null, kvLabels: { needs: 'josh', alert: 'credit-limit' },
        description: `The account has used about ${Math.round(state.used)} credits today and has about ${Math.round(state.balance)} left. Paperclip's ChatGPT agents are paused until midnight, so the rest is being used outside Paperclip. Nothing was bought by this job.` });
      state.alertedDay = state.day;
      saveState(stateFile, state);
      out.alert = 'sent';
    }
  }
  out.paused = Object.keys(state.paused).length;
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runOnce().then((out) => { console.log(JSON.stringify(out)); if (out.problem || out.failed) process.exitCode = 1; })
    .catch((error) => { console.error(JSON.stringify({ ran: false, error: error.message })); process.exitCode = 1; });
}

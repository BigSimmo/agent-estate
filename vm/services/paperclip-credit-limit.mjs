#!/usr/bin/env node
// ChatGPT credit limit (josh, 25 Dec 2026 00:12 AWST: "Agents may use up to 1,500 of my existing ChatGPT credits a day. Buy nothing.").
//
// Every few minutes this reads the account's credit balance and adds up how far it has fallen since midnight in Perth. The fall covers
// everything on the account, not only Paperclip. At PAPERCLIP_CREDIT_PAUSE_AT the named agents are paused in Paperclip, each only when it has
// nothing running or queued, because a pause cancels runs. They are resumed when the next day starts. If the account reaches the full limit
// anyway, or the balance can't be read for an hour, one task is raised for Josh. It never buys credits, and it only ever resumes an agent that it paused itself.
//
// PAPERCLIP_CREDIT_LIMIT: off | report (default: says what it would do) | on | release (resumes every agent it paused, pauses none).
// Undo: set it to release until nothing is listed under `paused`, then disable paperclip-credit-limit.timer.
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { readEstop } from './paperclip-ops-common.mjs';
import { saveState } from './paperclip-runaway-stop.mjs'; // paperclip-runaway-stop.mjs:211 writes 0o644 via PID-temp atomic rename; single-process timer assumption

export const DEFAULT_STATE_FILE = '/var/lib/paperclip-credit-limit/state.json';
const BALANCE_FILE = '/var/lib/paperclip-credit/balance.json'; // written by paperclip-credit-balance.service just before each pass
const MINUTE = 60_000;
const MODES = ['off', 'report', 'on', 'release'];
const LIVE = new Set(['queued', 'running', 'claimed', 'scheduled_retry']);
const positive = (raw, fallback) => (Number(raw) > 0 && Number.isFinite(Number(raw)) ? Number(raw) : fallback);
const rows = (v) => (Array.isArray(v) ? v : v?.runs);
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

/** The balance the reader has just written. An old one is refused, so a broken reader is noticed rather than read as a quiet day. */
export function readBalance(nowMs, file = BALANCE_FILE) {
  const out = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof out.credits !== 'number' || !Number.isFinite(out.credits) || out.credits < 0) throw new Error(String(out.error ?? 'balance unreadable').slice(0, 80));
  if (!(Math.abs(nowMs - Date.parse(out.at)) <= 5 * MINUTE)) throw new Error('balance too old');
  return out.credits;
}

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
    if (!response.ok) throw Object.assign(new Error(`${method} HTTP ${response.status}`), { refused: response.status < 500 });
    return response.json().catch(() => null);
  };
  const companyPath = `/api/companies/${encodeURIComponent(company)}`;
  const state = loadState(stateFile);
  const out = { ran: true, mode: cfg.mode, limit: cfg.limit, pauseAt: cfg.pauseAt, actions: [] };
  try {
    takeBalance(state, balance(nowMs), nowMs);
    delete state.unreadSince;
  } catch (error) {
    out.problem = String(error.message).slice(0, 80);
    state.unreadSince ??= nowMs;
  }
  // Saved before anything is changed, so a crash later in the pass never loses the day's use.
  saveState(stateFile, state);
  // Keep the last sample for accounting only. Even a same-day sample cannot drive a failed pass.
  const today = state.unreadSince == null && state.day === perthDay(nowMs);
  if (today) Object.assign(out, { day: state.day, used: state.used, balance: state.balance });

  const depleted = today && Number.isFinite(state.balance) && state.balance <= 0;
  const wantPause = cfg.mode !== 'release' && today && (state.used >= cfg.pauseAt || depleted);
  const wantResume = cfg.mode === 'release' || (today && state.used < cfg.pauseAt && !depleted);
  const write = cfg.mode === 'on' || cfg.mode === 'release';
  const stopped = () => estop().active !== false;

  const hasLiveRecentRun = async (agentId) => {
    const pageLimit = 200;
    const maxPages = 5;
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const qs = new URLSearchParams({ agentId, limit: String(pageLimit) });
      if (cursor) qs.set('cursor', cursor);
      else if (page > 0) qs.set('offset', String(page * pageLimit));
      let payload;
      try {
        payload = await call('GET', `${companyPath}/heartbeat-runs?${qs}`);
      } catch (err) {
        // Page 0 errors still surface; ignore optional pagination parameter rejections on later pages.
        if (page === 0) throw err;
        break;
      }
      const list = rows(payload);
      if (!Array.isArray(list)) return page === 0 ? null : false;
      if (list.some((r) => r.agentId === agentId && LIVE.has(r.status))) return true;
      if (list.length < pageLimit) break;
      let added = 0;
      for (const r of list) {
        if (r?.id != null && !seenIds.has(r.id)) { seenIds.add(r.id); added++; }
      }
      const nextCursor = typeof payload?.nextCursor === 'string' && payload.nextCursor ? payload.nextCursor : null;
      // Stop cleanly if the server ignored offset/cursor (repeated cursor/page or no IDs); never fail closed on history length.
      if (nextCursor) {
        if (seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        continue;
      }
      if (added === 0) break;
    }
    return false;
  };

  const confirmed = () => Object.values(state.paused).filter((p) => p.pausedAt).length;
  const raise = async (title, description) => {
    if (!write || stopped()) return write ? 'estop_hold' : 'would_alert';
    await call('POST', `${companyPath}/issues`, { title, description, status: 'todo', projectId, assigneeAgentId: null, assigneeUserId: null,
      kvLabels: { needs: 'josh', alert: 'credit-limit' } });
    return 'sent';
  };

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
        // A pause or resume whose reply was lost is settled here from what Paperclip shows.
        if (ours && !ours.pausedAt && agent.status === 'paused' && Math.abs(Date.parse(agent.pausedAt) - Date.parse(ours.at)) < 5 * MINUTE) {
          ours.pausedAt = agent.pausedAt;
          saveState(stateFile, state);
        }
        if (ours && (agent.status !== 'paused' || ours.pausedAt !== agent.pausedAt)) {
          const theirs = ours.pausedAt && !ours.resuming;
          note(theirs ? 'changed_by_someone' : 'settled');
          delete state.paused[agent.id];
          if (theirs) state.leftAlone = { ...(state.leftAlone?.day === perthDay(nowMs) ? state.leftAlone : {}), day: perthDay(nowMs), [agent.id]: true };
          saveState(stateFile, state);
          continue;
        }
        if (wantResume && ours) {
          if (!write) { note('would_resume'); continue; }
          if (stopped()) { note('estop_hold'); continue; }
          ours.resuming = true;
          saveState(stateFile, state);
          await call('POST', `${path}/resume`);
          delete state.paused[agent.id];
          saveState(stateFile, state);
          note('resumed');
        } else if (wantPause && !ours && cfg.agents.has(name) && agent.status !== 'paused') {
          // Resumed by hand after we paused it today: their call for the rest of the day.
          if (state.leftAlone?.day === state.day && state.leftAlone[agent.id]) { note('left_alone_today'); continue; }
          if (!write) { note('would_pause'); continue; }
          if (stopped()) { note('estop_hold'); continue; }
          // Two lists: the first has every live run, the second also shows a failed run waiting to be tried again, which a pause would cancel.
          const live = rows(await call('GET', `${companyPath}/live-runs?limit=200`));
          if (!Array.isArray(live) || live.length >= 200) { note('runs_unreadable'); continue; }
          if (live.some((r) => r.agentId === agent.id && LIVE.has(r.status))) { note('waiting_for_its_job'); continue; }
          const recentLive = await hasLiveRecentRun(agent.id);
          if (recentLive === null) { note('runs_unreadable'); continue; }
          if (recentLive) { note('waiting_for_its_job'); continue; }
          // Recorded first: if the reply is lost, the next pass still knows this pause is ours.
          state.paused[agent.id] = { at: new Date(nowMs).toISOString() };
          saveState(stateFile, state);
          const after = await call('POST', `${path}/pause`).catch((error) => {
            // A plain refusal changed nothing, so a pause seen later is someone else's.
            if (error.refused) { delete state.paused[agent.id]; saveState(stateFile, state); }
            throw error;
          });
          state.paused[agent.id].pausedAt = after?.pausedAt;
          saveState(stateFile, state);
          note('paused');
        }
      } catch (error) { note(`failed: ${String(error.message).slice(0, 60)}`); out.failed = true; }
    }
  }

  if (today && (state.used >= cfg.limit || depleted) && state.alertedDay !== state.day) {
    const title = depleted && state.used < cfg.limit
      ? `ChatGPT credits: balance reached ${Math.round(state.balance)} on ${state.day}`
      : `ChatGPT credits: over the daily limit of ${cfg.limit} on ${state.day}`;
    out.alert = await raise(title,
      `The account has used about ${Math.round(state.used)} credits today and has about ${Math.round(state.balance)} left. ${confirmed()} Paperclip agents are paused until midnight. The rest is being used by jobs still finishing or by work outside Paperclip. This job never buys credits.`);
    if (out.alert === 'sent') state.alertedDay = state.day;
  }
  if (nowMs - (state.unreadSince ?? nowMs) >= 60 * MINUTE && state.unreadAlertDay !== perthDay(nowMs)) {
    out.unreadAlert = await raise('ChatGPT credits: the balance can\'t be read, so the daily limit isn\'t working',
      `No reading for an hour or more (${out.problem}). ${confirmed()} Paperclip agents are paused by the limit and stay paused until it can be read. To give them back, set PAPERCLIP_CREDIT_LIMIT=release. An agent can fix this: start with paperclip-credit-balance.service.`);
    if (out.unreadAlert === 'sent') state.unreadAlertDay = perthDay(nowMs);
  }
  saveState(stateFile, state);
  out.paused = Object.keys(state.paused).length;
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runOnce().then((out) => { console.log(JSON.stringify(out)); if (out.problem || out.failed) process.exitCode = 1; })
    .catch((error) => { console.error(JSON.stringify({ ran: false, error: error.message })); process.exitCode = 1; });
}

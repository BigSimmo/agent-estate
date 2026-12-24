#!/usr/bin/env node
// Pull relay: mirrors the global emergency stop and, with EDGE_HUB_TOKEN_FILE, pauses named Paperclip agents.
// Run by paperclip-hub-estop-relay.timer every 60 s. The hub endpoint (GET /api/estop/state) is public and read-only; no credentials are sent. Body: {stopped, corrupt, effective_expiry, server_time}; the stop reason is never read.
//  - Hub stopped (or its state is corrupt): write the local marker with by="hub-relay" (writeEstop never weakens a stop).
//  - Hub clear: remove ONLY a marker whose `by` is exactly "hub-relay" (renamed aside, evidence kept), and only after
//    every individually stopped agent reads back as paused and the hub still says clear (see release()).
//  - An unavailable read never authorises a clear. A corrupt authenticated listing stops everyone.
//  - A stop that could not be written or checked (permissions, full disk) logs an ERROR line and exits 1, so systemd shows a failure.
//  - After N consecutive failed polls (default 5) log one WARNING HUB_UNREACHABLE line; later failed polls stay quiet until a good answer.
//  - After 10 minutes of consecutive hub unreachability, write ESTOP (fail closed). A count that can't be saved: ERROR line, exit 1.
//  - Every finished run leaves a health note, which paperclip-alert-routes.mjs reads. It sends nothing itself.
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { estopFile, markerPresent, markerRefused, parseStrictIsoTimestampMs, readEstop, releasingFile, writeEstop } from './paperclip-ops-common.mjs';

export const DEFAULT_HUB_ESTOP_URL = 'https://edge.joshsimpson.me/api/estop/state';
const AGENT_STOP_URL = 'https://edge.joshsimpson.me/api/estop';
export const RELAY_BY = 'hub-relay';
// The public state endpoint carries no reason (only stopped, corrupt, effective_expiry, server_time), and any extra field is ignored.
export const HUB_STOP_REASON = 'hub-estop';
export const HUB_UNREACHABLE_REASON = 'hub-unreachable';
export const DEFAULT_MAX_SKEW_MS = 120_000;
export const DEFAULT_FAIL_ALERT_AFTER = 5;
export const DEFAULT_FAIL_CLOSED_AFTER_MIN = 10;
const ALLOWED_HOSTS = new Set(['edge.joshsimpson.me', 'hub.joshsimpson.me']);
const FETCH_TIMEOUT_MS = 10_000;
// systemd kills the run at 30 s. The answers a release relies on are never older than this.
const RELEASE_DEADLINE_MS = 15_000;
const CLEAR_AFTER_STOP_MS = 90_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_AGENT_BODY_BYTES = 256 * 1024; // The authenticated list can contain 100 multi-byte reasons.

/** Returns the URL when it is https and on an allowed host; otherwise null. Env PAPERCLIP_HUB_ESTOP_ALLOW_HOST adds one host. */
export function checkHubUrl(raw, env = process.env) {
  let url;
  try { url = new URL(String(raw)); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const extra = String(env?.PAPERCLIP_HUB_ESTOP_ALLOW_HOST || '').trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase()) && !(extra && url.hostname.toLowerCase() === extra)) return null;
  return url;
}

export function sanitiseReason(value, max = 150) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function parsePositiveInt(raw, fallback, { min = 1, max = 1_000_000 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Relay settings from env. An explicit zero disables the outage timer. */
export function relaySettings(env = process.env) {
  return {
    maxSkewMs: parsePositiveInt(env?.PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC, DEFAULT_MAX_SKEW_MS / 1000, { min: 1, max: 86_400 }) * 1000,
    failAlertAfter: parsePositiveInt(env?.PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER, DEFAULT_FAIL_ALERT_AFTER, { min: 1, max: 10_000 }),
    failClosedAfterMin: parsePositiveInt(env?.PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN, DEFAULT_FAIL_CLOSED_AFTER_MIN, { min: 0, max: 10_080 }),
  };
}

export function relayStateFile(file = estopFile(), env = process.env) {
  const override = String(env?.PAPERCLIP_HUB_ESTOP_STATE_FILE || '').trim();
  if (override) return override;
  return path.join(path.dirname(file), 'hub-estop-relay.state');
}

/**
 * Accepts hub.server_time only when it is a parseable timestamp within maxSkewMs of the VM clock.
 * Missing, invalid, or stale/future values are treated as unavailable so a replayed answer cannot clear or apply a stop.
 */
export function checkServerTime(serverTime, nowMs = Date.now(), maxSkewMs = DEFAULT_MAX_SKEW_MS) {
  if (serverTime === undefined || serverTime === null || serverTime === '') return { ok: false, reason: 'server_time_missing' };
  const parsed = String(serverTime).endsWith('Z') ? parseStrictIsoTimestampMs(serverTime) : NaN; // as the PC and cloud readers
  if (!Number.isFinite(parsed)) return { ok: false, reason: 'server_time_invalid' };
  if (Math.abs(nowMs - parsed) > maxSkewMs) return { ok: false, reason: 'server_time_stale' };
  return { ok: true, reason: null, serverTimeMs: parsed };
}

/**
 * Reads the local marker. { exists, by, active, expiresMs } where by is null when absent, unreadable or unparsable,
 * and expiresMs is null for a permanent stop. An expired marker has active=false but still exists on disk.
 * refused: this user can't look at it, so it proves nothing about what the other services see.
 */
export function readMarker(file = estopFile()) {
  if (!markerPresent(file)) return { exists: false, by: null, active: false, expiresMs: null };
  let by = null;
  let expiresMs = null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8').trim());
    if (j && typeof j === 'object' && typeof j.by === 'string') by = j.by;
    const e = parseStrictIsoTimestampMs(j?.expires_at); // as readEstop: a malformed date means no end
    if (Number.isFinite(e)) expiresMs = e;
  } catch { /* unreadable or unparsable: by stays null, so it is never cleared */ }
  return { exists: true, by, active: readEstop(file).active, expiresMs, ...(markerRefused(file) ? { refused: true } : {}) };
}

export const relayHealthFile = (file = estopFile()) => path.join(path.dirname(file), 'hub-estop-relay.health');

/**
 * { at, missed_since, unknown_agent?, settled? }: when a run last finished, since when a stop the hub asked for has not landed here, and
 * whether the hub stops an agent that Paperclip has no entry for. A run that can't write this (dead timer, crash, no
 * permission) lets the note go stale, which the reader treats as a fault too. A run that couldn't check the names
 * (`unknownAgent` undefined) keeps the last answer.
 * settled: the hub's names with nothing left to pause at the last good look at Paperclip. While Paperclip can't be asked
 * (`unread`: the names it couldn't check), those are not a missed stop: Paperclip being down has not undone their pause.
 */
function noteHealth(file, { missed, missedAgent, unread, settled, unknownAgent }, nowMs) {
  const target = relayHealthFile(file);
  const at = new Date(nowMs).toISOString();
  let last = null;
  try { last = JSON.parse(readFileSync(target, 'utf8')); } catch { /* first note */ }
  const known = settled ?? (Array.isArray(last?.settled) ? last.settled : []);
  let since = null;
  if (missed || (missedAgent && !unread?.every(name => known.includes(name)))) {
    since = last?.missed_since;
    if (!Number.isFinite(parseStrictIsoTimestampMs(since))) since = at;
  }
  try {
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ at, missed_since: since, ...(unknownAgent ?? last?.unknown_agent === true ? { unknown_agent: true } : {}), ...(known.length ? { settled: known } : {}) })}\n`, { mode: 0o664 });
    renameSync(tmp, target);
  } catch { /* never holds up a stop */ }
}

const EMPTY_STATE = { consecutiveFailures: 0, unreachableSinceMs: null, alerted: false };

export function readRelayState(stateFile) {
  try {
    if (!stateFile || !existsSync(stateFile)) return { ...EMPTY_STATE };
    const j = JSON.parse(readFileSync(stateFile, 'utf8'));
    const consecutiveFailures = Number.isInteger(j?.consecutive_failures) && j.consecutive_failures >= 0 ? j.consecutive_failures : 0;
    const since = j?.unreachable_since ? Date.parse(String(j.unreachable_since)) : NaN;
    return {
      consecutiveFailures,
      unreachableSinceMs: Number.isFinite(since) ? since : null,
      alerted: j?.alerted === true,
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export function writeRelayState(stateFile, state) {
  mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  const payload = {
    consecutive_failures: state.consecutiveFailures,
    unreachable_since: state.unreachableSinceMs ? new Date(state.unreachableSinceMs).toISOString() : null,
    alerted: state.alerted === true,
  };
  writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o664 });
  renameSync(tmp, stateFile);
}

export function clearRelayState(stateFile) {
  try { if (stateFile && existsSync(stateFile)) unlinkSync(stateFile); } catch { /* best-effort; a leftover counter is safer than crashing the relay */ }
}

/**
 * Pure decision. hub = parsed JSON body (or null when the fetch failed); marker = readMarker() result.
 * Returns { action: 'stop'|'clear'|'none', reason, ... }.
 */
export function decideRelay({ hub, marker, nowMs = Date.now(), maxSkewMs = DEFAULT_MAX_SKEW_MS }) {
  if (!hub || typeof hub !== 'object') return { action: 'none', reason: 'hub_state_unavailable' };
  const time = checkServerTime(hub.server_time, nowMs, maxSkewMs);
  if (!time.ok) return { action: 'none', reason: time.reason };
  const stopped = hub.stopped === true || hub.corrupt === true;
  const clear = hub.stopped === false && hub.corrupt === false;
  if (!stopped && !clear) return { action: 'none', reason: 'hub_fields_missing' };
  if (stopped) {
    // Never overwrite an ACTIVE stop set by anyone else (writeEstop would relabel its `by`). An expired marker is inert
    // (readEstop treats it as inactive), so it must not block a new hub stop.
    // One this user can't look at is nobody's stop: carry on, so that applyStop reports the failure.
    if (marker?.exists && marker.active && marker.by !== RELAY_BY && !marker.refused) return { action: 'none', reason: 'local_stop_present' };
    const expMs = stopUntil(hub, nowMs);
    const expiresAt = Number.isFinite(expMs) ? new Date(expMs).toISOString() : null;
    if (marker?.exists && marker.active && marker.by === RELAY_BY) {
      // Already mirrored. Strengthen it only when the hub now stops for longer (extended or permanent).
      const current = marker.expiresMs;
      const stronger = current !== null && current !== undefined && (expiresAt === null || Date.parse(expiresAt) > current);
      if (!stronger) return { action: 'none', reason: 'already_mirrored' };
    }
    return { action: 'stop', reason: HUB_STOP_REASON, expiresAt };
  }
  if (!marker?.exists) return { action: 'none', reason: 'no_local_marker' };
  if (marker.by !== RELAY_BY) return { action: 'none', reason: marker.by === null ? 'marker_unreadable' : 'local_stop_not_ours' };
  return { action: 'clear', reason: 'hub_clear' };
}

function stopUntil(hub, nowMs) {
  const expires = parseStrictIsoTimestampMs(hub.effective_expiry); // a malformed date means no end
  return expires > nowMs ? expires : Infinity;
}

export async function fetchHub(url, fetchImpl = globalThis.fetch, token = '') {
  try {
    const headers = { accept: 'application/json' };
    const agentRead = Boolean(token && url === AGENT_STOP_URL);
    const maxBodyBytes = agentRead ? MAX_AGENT_BODY_BYTES : MAX_BODY_BYTES;
    if (agentRead) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit',
      headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status !== 200) return { hub: null, error: `http_${res.status}` };
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBodyBytes) return { hub: null, error: 'body_too_large' };
    let text;
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBodyBytes) { await reader.cancel().catch(() => {}); return { hub: null, error: 'body_too_large' }; }
        chunks.push(value);
      }
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      text = await res.text();
    }
    if (Buffer.byteLength(text) > maxBodyBytes) return { hub: null, error: 'body_too_large' };
    try { return { hub: JSON.parse(text), error: null }; } catch { return { hub: null, error: 'bad_json' }; }
  } catch (error) {
    return { hub: null, error: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

// Never send the hub bearer to a configurable URL or to Paperclip. A corrupt listing
// stops everyone, as on the hub. An unavailable listing cannot authorise a clear.
async function pollAgents(env, fetchImpl, clock, maxSkewMs) {
  if (env.EDGE_HUB_TOKEN_FILE === undefined) return {};
  let token;
  try { token = readFileSync(env.EDGE_HUB_TOKEN_FILE, 'utf8').trim(); } catch { /* unavailable */ }
  if (!token) return { error: 'agent_token_unavailable' };
  const { hub, error } = await fetchHub(AGENT_STOP_URL, fetchImpl, token);
  if (!hub) return { error: `agent_${error || 'bad_json'}` };
  const time = checkServerTime(hub.server_time, clock(), maxSkewMs);
  if (!time.ok) return { error: `agent_${time.reason}` };
  const list = hub.agent_stops;
  if (hub.ok !== true || hub.corrupt !== false || typeof hub.stopped !== 'boolean' ||
      list?.ok !== true || list.corrupt !== false || !Array.isArray(list.agents) ||
      !list.agents.every(a => typeof a?.agent === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(a.agent))) {
    return { stop: { stopped: true, corrupt: true, server_time: hub.server_time } };
  }
  if (hub.stopped) return { stop: hub };
  return { agents: new Set(list.agents.map(a => a.agent)), serverTimeMs: time.serverTimeMs };
}

// Hub slugs include "codex-cloud" for "Codex Cloud" and "claude-ai" for "Claude.ai".
// Refuse collisions, including a name that shadows another agent's exact ID.
const rosterSlug = name => typeof name === 'string' ? name.toLowerCase().replace(/[ ._-]+/g, '-') : '';

// No credentials, redirects or TCP fallback on the private guard socket.
function callGuardSocket(socketPath, method, route) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path: `/api/${route}`, agent: false, signal: AbortSignal.timeout(5_000) }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Resolve only unique roster identities. A fresh roster also reconciles lost
// POST replies without a pause cache. Never resume, even when a name disappears.
async function pauseAgents(agents, env, file, dryRun, fetchImpl = globalThis.fetch) {
  const key = env.PAPERCLIP_API_KEY;
  const socket = env.PAPERCLIP_HUB_ESTOP_SOCKET;
  const company = env.PAPERCLIP_COMPANY_ID;
  if ((!socket && !key) || !company || !/^[A-Za-z0-9_-]{1,128}$/.test(company)) return { error: 'agent_config_missing', missed: true };
  const call = (method, route) => socket ? callGuardSocket(socket, method, route) : fetchImpl(`http://127.0.0.1:3101/api/${route}`, {
    method, redirect: 'error', headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  let roster;
  try {
    const res = await call('GET', `companies/${company}/agents`);
    if (res.status === 200) {
      const body = await res.json();
      roster = Array.isArray(body) ? body : body?.agents;
    }
  } catch { /* don't log error text, headers or bodies */ }
  if (!Array.isArray(roster)) return { error: 'agent_roster_unavailable', missed: true, unread: [...agents] };
  const targets = new Set();
  let error;
  let missed = false; // an agent that is here may still be working
  let unknown = false; // the hub names an agent that has no entry here, so there is nothing to pause
  const settled = [];
  for (const agent of agents) {
    const slug = rosterSlug(agent);
    const matches = roster.filter(a => a?.id === agent || rosterSlug(a?.name) === slug);
    const row = matches[0];
    if (matches.length !== 1 || typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id)) {
      error = 'agent_unresolved';
      if (matches.length) missed = true;
      else { unknown = true; settled.push(agent); }
    } else if (row.status !== 'paused') targets.add(row.id);
    else settled.push(agent);
  }
  if (dryRun) return { planned: targets.size, error, missed, unknown, settled };
  let paused = 0;
  await Promise.all([...targets].map(async id => {
    // The private guard socket accepts a pause during a stop. The HTTP guard does not (423).
    let status;
    try {
      const res = await call('POST', `agents/${id}/pause`);
      status = res.status;
      if (status >= 200 && status < 300) { paused++; return; }
    } catch { /* reconcile against the next roster */ }
    missed = true;
    error = status === 423 ? 'agent_pause_held_by_estop' : 'agent_pause_failed';
  }));
  return { paused, error, missed, unknown, settled };
}

async function readHub(url, env, fetchImpl, clock, maxSkewMs) {
  const [global, agent] = await Promise.all([fetchHub(url, fetchImpl), pollAgents(env, fetchImpl, clock, maxSkewMs)]);
  const nowMs = clock();
  let { hub, error } = global;
  // Either endpoint can impose a stop. Require both configured reads for a clear.
  const publicStop = checkServerTime(hub?.server_time, nowMs, maxSkewMs).ok &&
    (hub?.stopped === true || hub?.corrupt === true);
  if (agent.stop && (!publicStop || stopUntil(agent.stop, nowMs) > stopUntil(hub, nowMs))) hub = agent.stop;
  if (agent.error && !publicStop) { hub = null; error = agent.error; }
  return { hub, error, agent, publicStop };
}

function markerText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

// Which marker this is: its text plus the file itself, so a new marker with the same words is still a different one.
function markerId(file) {
  try {
    const { ino, mtimeNs } = statSync(file, { bigint: true });
    return `${ino} ${mtimeNs} ${readFileSync(file, 'utf8')}`;
  } catch { return null; }
}

// The marker's file time is the last moment the hub said "stopped". Renewed on every such answer, so it outlives a restart.
function noteStopSeen(file, hub, nowMs) {
  if (readMarker(file).by !== RELAY_BY) return;
  const seen = Math.max(nowMs, parseStrictIsoTimestampMs(hub.server_time)) / 1000;
  utimesSync(file, seen, seen);
}

// The hub's agent list when every configured read is fresh, clear and made at or after `notBefore`; otherwise null.
function clearList({ hub, agent }, nowMs, maxSkewMs, notBefore) {
  if (agent.stop || agent.error) return null;
  if (decideRelay({ hub, marker: { exists: true, by: RELAY_BY }, nowMs, maxSkewMs }).action !== 'clear') return null;
  if (Math.min(parseStrictIsoTimestampMs(hub.server_time), agent.serverTimeMs ?? Infinity) < notBefore) return null;
  return [...(agent.agents ?? [])].sort().join('\n');
}

// One release or put-back at a time, also when someone runs the relay by hand next to the timer. The work inside is a few
// file calls, so a lock older than 30 s, when systemd kills a run, was left by a run that died.
function withReleaseLock(file, work) {
  const lock = `${file}.release-lock`;
  try {
    if (Math.abs(Date.now() - statSync(lock).mtimeMs) > 30_000) unlinkSync(lock); // also one dated in the future
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch (error) {
    if (error?.code === 'EEXIST') return { action: 'none', reason: 'release_busy', applied: false };
    throw error;
  }
  try { return work(); } finally { unlinkSync(lock); }
}

// Puts a moved marker back without ever overwriting a newer one. The moved copy is dropped only once a marker is in place.
function putBack(moved, file) {
  try {
    linkSync(moved, file);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try { writeFileSync(file, readFileSync(moved), { flag: 'wx', mode: 0o664 }); } catch (again) { if (again?.code !== 'EEXIST') throw again; }
    }
  }
  if (markerText(moved) === markerText(file)) unlinkSync(moved);
  else renameSync(moved, `${moved}-superseded-${Date.now()}`); // a newer marker stays; keep the older one as evidence
}

// Lift the relay's own stop. Every check comes before the marker moves, so nothing is admitted while a check is pending.
async function release({ first, read, confirm, file, startMarker, elapsed, clock, maxSkewMs, rename, clearAfterStopMs, env }) {
  const keep = reason => ({ action: 'none', reason, applied: false });
  // A host set up to pause agents must also be reading the agent list; otherwise "no list" would look like "no agents".
  if (env.PAPERCLIP_HUB_ESTOP_SOCKET && !first.agent.agents) return keep('agent_poll_not_configured');
  // The hub's own store can give an old answer for about a minute after a change, so a clear counts only when it was made
  // well after the last stop answer. A file time in the future means the clock was corrected: count from now instead.
  const lastStopMs = statSync(file).mtimeMs;
  if (lastStopMs > Date.now() + maxSkewMs) utimesSync(file, new Date(), new Date());
  if (Date.now() - lastStopMs < clearAfterStopMs) return keep('stop_too_recent');
  const notBefore = lastStopMs + clearAfterStopMs;
  if (clearList(first, clock(), maxSkewMs, notBefore) === null) return keep('clear_too_early');
  // 1. Every listed agent reads back as paused.
  if (!await confirm(first.agent.agents)) return keep('agent_pause_unconfirmed');
  // 2. The hub is still clear with the same list, and those agents are still paused.
  const second = await read();
  const list = clearList(first, clock(), maxSkewMs, notBefore);
  if (list === null || clearList(second, clock(), maxSkewMs, notBefore) !== list) return keep('hub_changed');
  if (!await confirm(second.agent.agents)) return keep('agent_pause_unconfirmed');
  // 3. Still in time, still fresh, and still exactly the marker read at the start.
  if (elapsed() > RELEASE_DEADLINE_MS) return keep('release_too_slow');
  if (clearList(second, clock(), maxSkewMs, notBefore) !== list) return keep('hub_changed');
  return withReleaseLock(file, () => finishRelease({ file, startMarker, clock, rename, keep }));
}

function finishRelease({ file, startMarker, clock, rename, keep }) {
  if (startMarker === null || readMarker(file).by !== RELAY_BY || markerId(file) !== startMarker) return keep('marker_changed');
  // 4. Move it, and check what moved. readEstop() treats the .releasing file as a stop, so nothing is admitted yet. A marker
  //    written in that instant is put back at once. If the run dies here, the next run puts it back before anything else.
  const moved = releasingFile(file);
  rename(file, moved);
  if (markerId(moved) !== startMarker) {
    try { putBack(moved, file); } catch { return { action: 'stop', reason: 'write_failed', applied: false, failed: true }; }
    return keep('marker_changed');
  }
  // 5. This rename is the moment the stop ends.
  renameSync(moved, `${file}.cleared-${new Date(clock()).toISOString().replace(/[:.]/g, '-')}`);
  return { action: 'clear', reason: 'hub_clear', applied: true };
}

// Never renames over ESTOP: a stop someone else writes at this very moment must keep its own name, or a later resume
// would lift it. An older marker is moved to the .releasing name first, which every reader treats as a stop.
function applyStop(file, reason, expiresAt) {
  if (markerRefused(file)) throw new Error('not allowed to look at the stop file');
  // Nothing to replace, so no lock: a new stop never waits. A half-finished release counts as a stop and is put back first.
  if (!readMarker(file).exists && !existsSync(releasingFile(file))) {
    const draft = `${file}.new-${process.pid}`;
    writeEstop(reason, RELAY_BY, draft, expiresAt);
    putBack(draft, file); // creates only
    const now = readMarker(file);
    if (now.active) return now.by === RELAY_BY ? { action: 'stop', reason, expiresAt, applied: true } : { action: 'none', reason: 'local_stop_present', applied: false };
  }
  return withReleaseLock(file, () => {
    const before = markerId(file);
    const again = readMarker(file);
    if (again.exists && again.active && again.by !== RELAY_BY) return { action: 'none', reason: 'local_stop_present', applied: false };
    // Never weaken: a permanent stop stays permanent and the later end wins.
    const active = again.exists && again.active;
    const until = active && (again.expiresMs === null || (expiresAt && again.expiresMs > Date.parse(expiresAt)))
      ? (again.expiresMs === null ? null : new Date(again.expiresMs).toISOString())
      : expiresAt;
    const draft = `${file}.new-${process.pid}`;
    writeEstop(reason, RELAY_BY, draft, until);
    const moved = releasingFile(file);
    if (again.exists) {
      try { renameSync(file, moved); } catch (error) { if (error?.code !== 'ENOENT') { unlinkSync(draft); throw error; } }
      if (existsSync(moved) && markerId(moved) !== before) {
        putBack(moved, file);
        unlinkSync(draft);
        return { action: 'none', reason: 'local_stop_present', applied: false };
      }
    }
    putBack(draft, file); // creates only
    if (existsSync(moved)) unlinkSync(moved);
    const now = readMarker(file);
    if (now.active && now.by !== RELAY_BY) return { action: 'none', reason: 'local_stop_present', applied: false };
    return { action: 'stop', reason, expiresAt: until, applied: now.active };
  });
}

function failClosedDecision(marker) {
  if (marker?.exists && marker.active && marker.by !== RELAY_BY && !marker.refused) return { action: 'none', reason: 'local_stop_present' };
  // Only a permanent relay stop is already fail-closed. A temporary hub-mirrored stop would expire during the
  // outage and let VM work resume, so upgrade it to a permanent stop (applyStop handles relay-owned markers).
  if (marker?.exists && marker.active && marker.by === RELAY_BY && marker.expiresMs == null) return { action: 'none', reason: 'already_mirrored' };
  return { action: 'stop', reason: HUB_UNREACHABLE_REASON, expiresAt: null };
}

function persistFailure(stateFile, prev, nowMs, failAlertAfter) {
  const consecutiveFailures = prev.consecutiveFailures + 1;
  const unreachableSinceMs = prev.unreachableSinceMs ?? nowMs;
  const shouldAlert = consecutiveFailures >= failAlertAfter && !prev.alerted;
  const next = { consecutiveFailures, unreachableSinceMs, alerted: prev.alerted || shouldAlert };
  let uncounted = false;
  try { writeRelayState(stateFile, next); } catch { uncounted = true; }
  return { ...next, alert: shouldAlert, uncounted };
}

/** One relay run. Never throws for network or marker problems. */
export async function relayOnce({ file = estopFile(), dryRun = false, nowMs = Date.now(), ...rest } = {}) {
  const result = await relayRun({ ...rest, file, dryRun, nowMs });
  // An unreachable hub is not a missed stop: applyGlobal stops the server for that after ten minutes.
  if (!dryRun && result.reason !== 'hub_url_not_allowed') {
    noteHealth(file, { ...result.names, missed: result.failed === true && result.reason === 'write_failed' }, nowMs);
  }
  return result;
}

async function relayRun({ env = process.env, file, dryRun, nowMs, fetchImpl, stateFile, rename = renameSync, clearAfterStopMs = CLEAR_AFTER_STOP_MS, monotonic = () => performance.now() }) {
  const settings = relaySettings(env);
  const statePath = stateFile || relayStateFile(file, env);
  const url = checkHubUrl(env.PAPERCLIP_HUB_ESTOP_URL || DEFAULT_HUB_ESTOP_URL, env);
  if (!url) return { action: 'none', reason: 'hub_url_not_allowed', applied: false };

  const startedMs = monotonic();
  const elapsed = () => monotonic() - startedMs; // a change of the wall clock can't stretch it
  const clock = () => nowMs + elapsed(); // each answer is checked against the time it arrived
  if (!dryRun && existsSync(releasingFile(file))) {
    try {
      const busy = withReleaseLock(file, () => { if (existsSync(releasingFile(file))) putBack(releasingFile(file), file); });
      if (busy) return busy;
    } catch { return { action: 'stop', reason: 'write_failed', applied: false, failed: true }; }
  }
  const startMarker = markerId(file); // before the first hub read: anything written later counts as newer
  const read = () => readHub(url, env, fetchImpl, clock, settings.maxSkewMs);
  const first = await read();
  const { hub, error, agent, publicStop } = first;
  const pauses = agent.agents?.size && !publicStop ? await pauseAgents(agent.agents, env, file, dryRun, fetchImpl) : {};
  const confirm = async names => {
    if (!names?.size) return true;
    const check = await pauseAgents(names, env, file, true, fetchImpl); // read only
    return !check.error && check.planned === 0;
  };
  const clear = () => release({ first, read, confirm, file, startMarker, elapsed, clock, maxSkewMs: settings.maxSkewMs, rename, clearAfterStopMs, env });
  const result = await applyGlobal({ settings, statePath, file, dryRun, nowMs, hub, error, hold: pauses.error, clear });
  const { missed, unknown, settled, unread, ...counts } = pauses;
  if (agent.agents || agent.error) result.agents = { ...counts, error: pauses.error || agent.error };
  if (pauses.error || agent.error) result.failed = true;
  // An agent josh stopped by name may still be working here. Not while the whole server is stopped: the guard refuses the
  // pause then, and it lands once that stop is lifted.
  const missedAgent = missed && !(readEstop(file).active && !markerRefused(file));
  // For the health note only.
  if (agent.agents && !publicStop) result.names = agent.agents.size ? { missedAgent, unread, settled, unknownAgent: unknown } : { settled: [], unknownAgent: false };
  return result;
}

async function applyGlobal({ settings, statePath, file, dryRun, nowMs, hub, error, hold, clear }) {
  const decision = hub
    ? decideRelay({ hub, marker: readMarker(file), nowMs, maxSkewMs: settings.maxSkewMs })
    : { action: 'none', reason: error };

  const usable = Boolean(hub) && decision.reason !== 'server_time_missing' && decision.reason !== 'server_time_invalid'
    && decision.reason !== 'server_time_stale' && decision.reason !== 'hub_fields_missing' && decision.reason !== 'hub_state_unavailable';

  if (usable) {
    if (!dryRun) clearRelayState(statePath);
    // The guard deliberately blocks pause writes under ESTOP. Never clear a
    // relay-owned stop while an individual pause is still outstanding.
    if (!dryRun && decision.reason === 'already_mirrored') {
      // If this fails, report it: the last-stop time is then too old to judge the next clear by.
      try { noteStopSeen(file, hub, nowMs); } catch { return { action: 'stop', reason: 'write_failed', applied: false, failed: true }; }
    }
    if (hold && decision.action === 'clear') return { action: 'none', reason: hold, applied: false };
    if (dryRun || decision.action === 'none') return { ...decision, applied: false };
    try {
      if (decision.action === 'stop') {
        const written = applyStop(file, decision.reason, decision.expiresAt);
        if (written.action === 'none') return written;
        if (!written.applied) throw new Error('not written');
        noteStopSeen(file, hub, nowMs);
        return { ...decision, applied: true };
      }
      return await clear();
    } catch {
      // A failed stop write means the VM is NOT stopped although the hub says it should be: flag it so the run exits non-zero.
      return decision.action === 'stop'
        ? { action: 'stop', reason: 'write_failed', applied: false, failed: true }
        : { action: 'none', reason: 'write_failed', applied: false };
    }
  }

  const prev = readRelayState(statePath);
  const tracked = dryRun
    ? { consecutiveFailures: prev.consecutiveFailures + 1, unreachableSinceMs: prev.unreachableSinceMs ?? nowMs, alerted: prev.alerted, alert: false }
    : persistFailure(statePath, prev, nowMs, settings.failAlertAfter);

  const result = applyOutage({ settings, tracked, file, dryRun, nowMs, decision });
  // Without a saved count the ten-minute rule never comes due, so the run has to fail where systemd can see it.
  return tracked.uncounted ? { ...result, failed: true, uncounted: true } : result;
}

function applyOutage({ settings, tracked, file, dryRun, nowMs, decision }) {
  const unreachableForMs = nowMs - (tracked.unreachableSinceMs ?? nowMs);
  const failClosedDue = settings.failClosedAfterMin > 0 && unreachableForMs >= settings.failClosedAfterMin * 60_000;
  if (failClosedDue) {
    const closed = failClosedDecision(readMarker(file));
    if (closed.action === 'stop') {
      if (dryRun) return { ...closed, applied: false, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures, pollReason: decision.reason };
      try {
        const written = applyStop(file, HUB_UNREACHABLE_REASON, null);
        if (written.action === 'none') return { ...written, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures, pollReason: decision.reason };
        return { action: 'stop', reason: HUB_UNREACHABLE_REASON, applied: true, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures, pollReason: decision.reason };
      } catch {
        return { action: 'stop', reason: 'write_failed', applied: false, failed: true, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures, pollReason: decision.reason };
      }
    }
    return { ...closed, applied: false, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures, pollReason: decision.reason };
  }

  return { action: 'none', reason: decision.reason, applied: false, alert: tracked.alert, consecutiveFailures: tracked.consecutiveFailures };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = process.argv.includes('--dry-run');
  const r = await relayOnce({ dryRun }).catch(() => ({ action: 'none', reason: 'unexpected_error', applied: false, failed: true }));
  console.log(`hub-estop-relay ${dryRun ? 'dry-run ' : ''}action=${r.action} applied=${r.applied} reason=${sanitiseReason(r.reason, 200)}`);
  if (r.agents) console.log(`hub-estop-relay agents ${dryRun ? 'planned' : 'paused'}=${r.agents.planned ?? r.agents.paused ?? 0} result=${r.agents.error || 'ok'}`);
  if (r.alert) {
    console.error(`hub-estop-relay WARNING HUB_UNREACHABLE consecutive=${r.consecutiveFailures ?? '?'} reason=${sanitiseReason(r.pollReason || r.reason, 200)}`);
  }
  if (r.failed) {
    if (r.reason === 'write_failed') console.error('hub-estop-relay ERROR hub says stopped, or was lost for too long, but the local ESTOP marker could not be written or checked');
    if (r.uncounted) console.error('hub-estop-relay ERROR the count of failed polls could not be saved, so a lost hub may never stop this server');
    if (r.agents?.error) console.error(`hub-estop-relay ERROR ${r.agents.error}`);
    process.exit(1);
  }
  process.exit(0);
}

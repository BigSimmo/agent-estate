#!/usr/bin/env node
// Alert routes watch: stage 1 of the alert plan (Josh, 22 Dec 2026).
//
// Every 5 minutes: check the disks, the emergency stop and worker key expiry, test both routes to Josh's phone without
// sending anything, look at the hub and the tool gateway from outside Cloudflare, send fixed messages when something
// changes, then ping an outside watcher.
//
// Read-only by design. It reads no tasks, starts nothing and repairs nothing. It keeps running while
// the emergency stop is on, because the sweeper and its outside ping do not.
//
// Only the fixed wording below is ever sent. Never add task titles, error text or stop reasons.
import { execFile } from 'node:child_process';
import https from 'node:https';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEstop, WorkerKeyStore } from './paperclip-ops-common.mjs';
import { awstMinutesOfDay, shouldHold } from './quiet-hours.mjs';

const GB = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;
const KEY_WARNING_MS = 14 * 24 * HOUR_MS;
const DAILY_TEST_MINUTE = 6 * 60 + 30; // 06:30 AWST
const FAILS_BEFORE_ALERT = 2;
const SERVER_FAILS_BEFORE_ALERT = 3; // some server jobs run every 5 to 10 minutes, so one failed run can be seen twice
const PASSES_BEFORE_CLEAR = 2;
const MAX_UNCONFIRMED_SENDS = 2; // a message whose result was never saved is repeated at most once
const HUB = 'https://edge.joshsimpson.me';
const STATUS_FILE = '/var/lib/paperclip-control/status.json'; // written every 5 minutes by the server's watchdog
const STATUS_STALE_MS = 30 * 60 * 1000;
const MAX_SILENCE_MS = 90 * 24 * HOUR_MS;
export const SAVED_CHOICES_MAX_AGE_MS = 2 * HOUR_MS; // the sweeper saves them every 30 minutes

export const DEFAULT_STATE_FILE = '/var/lib/paperclip-alert-routes/state.json';
// `any` levels: 1 = low, 2 = nearly full (daytime), 3 = any hour. clearGb stops a reading that hovers from flapping.
export const DISKS = [
  { id: 'data-disk', path: '/var/lib/paperclip-data', limitsGb: [2, 1, 0.5], clearGb: 2.3 },
  { id: 'main-disk', path: '/', limitsGb: [2, 1], clearGb: 2.3 },
];

// Public pages that need no key. The hub's page is the one the emergency stop is read from, so a hub that is up but
// can't read its own stop counts as a fault too.
export const SITES = [
  { id: 'hub', host: 'edge.joshsimpson.me', reqPath: '/api/estop/state', good: (json) => typeof json?.stopped === 'boolean' && json.corrupt === false },
  { id: 'tool-gateway', host: 'mcp.joshsimpson.me', reqPath: '/health', good: (json) => json?.ok === true },
];

// Private pages that must always meet Cloudflare's sign-in page first.
export const LOCKED = ['hub.joshsimpson.me', 'browser.joshsimpson.me'];

/** true = sign-in is asked for, false = the page opened or went somewhere else without it, null = can't tell. */
export function asksForSignIn({ status, location }) {
  if (status >= 300 && status < 400) return Boolean(URL.parse(String(location ?? ''))?.hostname.endsWith('.cloudflareaccess.com'));
  return status >= 200 && status < 300 ? false : null; // an error page or no answer proves nothing about the sign-in
}

const SAFETY_PART = /paperclip-(guard-proxy|hub-estop-relay|estop-relay|runaway-stop|loopback-fw)\b/;
const BACKUP_PART = /r2[ -]backup|paperclip-(drive-copy|cloudflare-export|railway-snapshot-pull)\b/i;
const MAIN_PART = /^(service |guard\/api health|lease sidecar)/;
export const SERVER_PARTS = ['server-safety', 'server-part', 'server-backup', 'server-job'];

/**
 * How is the rest of the server? For each kind: 1 = at fault, 0 = fine, null = can't tell.
 * Disks and the stop have their own alerts, so they are left out. Names never leave here: only the fixed wording is sent.
 */
export function serverFaults({ status, failedUnits } = {}, nowMs) {
  const age = nowMs - Date.parse(status?.generatedAt ?? '');
  const known = Array.isArray(status?.problems) && age < STATUS_STALE_MS && age > -STATUS_STALE_MS;
  const faults = [...(known ? status.problems.map(String) : []), ...(failedUnits ?? [])].filter((name) => !name.startsWith('disk '));
  const kind = (name) => (SAFETY_PART.test(name) ? 'server-safety' : BACKUP_PART.test(name) ? 'server-backup' : MAIN_PART.test(name) ? 'server-part' : 'server-job');
  const found = new Set(faults.map(kind));
  const clear = known && Array.isArray(failedUnits) ? 0 : null;
  return Object.fromEntries(SERVER_PARTS.map((id) => [id, found.has(id) ? 1 : clear]));
}

async function readServerParts() {
  let status = null;
  try { status = JSON.parse(readFileSync(STATUS_FILE, 'utf8')); } catch { /* null: can't tell */ }
  const failedUnits = await new Promise((resolve) => {
    execFile('/usr/bin/systemctl', ['list-units', '--failed', '--plain', '--no-legend', '--full', 'paperclip*'], { timeout: 10_000 },
      (error, stdout) => resolve(error ? null : stdout.split('\n').filter((line) => line.trim())));
  });
  return { status, failedUnits };
}

/** level: amber = Telegram in the daytime; red = both routes in the daytime; urgent = both routes at any hour; now = the same, and Pushover repeats until tapped. */
export const MESSAGES = {
  'data-disk:1': ['amber', 'AMBER: The server data disk is getting low, under 2 GB free.',
    'Paperclip and its backups stop if it fills.', 'Nothing yet. Agents should make room today.'],
  'data-disk:2': ['red', 'RED: The server data disk is nearly full, under 1 GB free.',
    'Paperclip and its backups could stop within a day.', 'Ask Claude in the main chat to make room now.'],
  'data-disk:3': ['now', 'RED: The server data disk is almost out of space, under 0.5 GB free.',
    'Paperclip and its backups could stop within hours.', 'Ask Claude in the main chat to make room now.'],
  'main-disk:1': ['amber', 'AMBER: The server main disk is getting low, under 2 GB free.',
    'Services on the server stop working properly if it fills.', 'Nothing yet. Agents should make room today.'],
  'main-disk:2': ['red', 'RED: The server main disk is nearly full, under 1 GB free.',
    'Services on the server could stop within a day.', 'Ask Claude in the main chat to make room now.'],
  'disk-check:1': ['red', 'RED: The server cannot read its own disk space.',
    'A disk could fill without a warning.', 'Ask Claude in the main chat to check the server.'],
  'stop:1': ['now', 'RED: The emergency stop is on. Agents on the server have stopped.',
    'No agent work or repairs will run on the server. The stop also turns on by itself if the server loses the hub.',
    `Open the hub and decide whether to clear it: ${HUB}`],
  'hub:1': ['red', 'RED: The hub is not answering, so its emergency stop button may not work.',
    'Agents on the server stop by themselves if this lasts more than 10 minutes. Other agents may keep going.', 'Ask Claude in the main chat to check the hub now.'],
  'tool-gateway:1': ['amber', 'AMBER: The tool gateway is not answering.',
    'Agents may not be able to use your mail, library or other tools.', 'Nothing yet. Ask Claude in the main chat to check it.'],
  'sign-in:1': ['now', 'RED: A private page opened without asking for sign-in.',
    'Someone else may be able to open the hub or your PC browser page.', 'Ask Claude in the main chat to check the sign-in now.'],
  'server-safety:1': ['urgent', 'RED: A safety service on the server is not working.',
    'It is one that guards the server or passes on the emergency stop.', 'Ask Claude in the main chat to check the server safety services now.'],
  'server-part:1': ['urgent', 'RED: A main part of the Paperclip server is not working.',
    'Agents on the server may not be able to take or finish jobs.', 'Ask Claude in the main chat to check the server now.'],
  'server-backup:1': ['urgent', 'RED: A backup on the server failed.',
    'The newest copy may be missing. Older copies are not changed.', 'Ask Claude in the main chat to run the server backup again.'],
  'server-job:1': ['amber', 'AMBER: A background job on the server failed.',
    'It is not a backup or a safety service. Other work carries on.', 'Nothing yet. Ask Claude in the main chat to check the server jobs.'],
  'server-part-check:1': ['amber', 'AMBER: The server cannot check its own services.',
    'A failed job could go unnoticed.', 'Nothing yet. Ask Claude in the main chat to check the server.'],
  'worker-key:1': ['amber', 'AMBER: A worker key runs out within 14 days, or has already run out.',
    'The PC or server worker can no longer take jobs once its key runs out.', 'Ask Claude in the main chat to renew the worker key, or retire it if it has been replaced.'],
  'worker-key-check:1': ['amber', 'AMBER: The server cannot read when its worker keys run out.',
    'A worker key could run out without a warning.', 'Ask Claude in the main chat to check the server.'],
  'telegram:1': ['red', 'RED: Telegram is not taking alerts from the server.',
    'Alerts sent only by Telegram may not reach you.', 'Ask Claude in the main chat to check the Telegram route.'],
  'pushover:1': ['amber', 'AMBER: Pushover, your second alert route, is not working.',
    'If Telegram also fails, you may hear nothing.', 'Check that the Pushover app is on your phone and signed in.'],
  'watcher:1': ['amber', 'AMBER: The outside watcher is not getting signals from the server.',
    'If the server dies, nothing outside may notice.', 'Nothing yet. Ask Claude in the main chat to check it.'],
};
export const FIXED = {
  'data-disk': 'FIXED: The server data disk has enough space again.',
  'main-disk': 'FIXED: The server main disk has enough space again.',
  'disk-check': 'FIXED: The server can read its disk space again.',
  stop: 'FIXED: The emergency stop is off.',
  hub: 'FIXED: The hub is answering again.',
  'tool-gateway': 'FIXED: The tool gateway is answering again.',
  'sign-in': 'FIXED: The private pages ask for sign-in again.',
  'server-safety': 'FIXED: The safety services on the server are working again.',
  'server-part': 'FIXED: The main parts of the Paperclip server are working again.',
  'server-backup': 'FIXED: The server backups are working again.',
  'server-job': 'FIXED: The background jobs on the server are working again.',
  'server-part-check': 'FIXED: The server can check its own services again.',
  'worker-key': 'FIXED: No worker key is close to running out.',
  'worker-key-check': 'FIXED: The server can read when its worker keys run out.',
  telegram: 'FIXED: Telegram is taking alerts from the server again.',
  pushover: 'FIXED: Pushover is working again.',
  watcher: 'FIXED: The outside watcher is getting signals again.',
};
export const TEST_TEXT = 'Daily alert test. You can ignore this.';
export const LOUD_TEST_TEXT = 'AMBER: Alert test. Tap to confirm that you heard it.';

export function renderMessage(key) {
  const [, headline, means, need] = MESSAGES[key];
  return `${headline}\nWhat it means: ${means}\nYou need to: ${need}\nNext: you will get one message when this is fixed.`;
}

/** One HTTPS call. Resolves { ok, status, location, json }; never throws and never exposes the address, which can hold a key. */
export function httpsCall({ host, method = 'GET', reqPath, json, timeoutMs = 15_000, headers = {} }) {
  return new Promise((resolve) => {
    const body = json === undefined ? null : JSON.stringify(json);
    // family 4: the server has no IPv6 route. The signal limits the whole call; `timeout` alone lets a slow trickle run on.
    const req = https.request({ hostname: host, family: 4, method, path: reqPath, timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs),
      headers: body === null ? headers : { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) } },
    (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < 100_000) text += chunk; });
      res.on('error', () => resolve({ ok: false, status: 0, json: null }));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, location: res.headers.location, json: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ ok: false, status: 0, json: null }));
    if (body !== null) req.write(body);
    req.end();
  });
}

export function telegramRoute(env, call = httpsCall) {
  const token = env.PAPERCLIP_NOTIFY_TELEGRAM_TOKEN;
  const chat = env.PAPERCLIP_NOTIFY_TELEGRAM_CHAT;
  const ready = Boolean(token && chat);
  const api = (method, json) => call({ host: 'api.telegram.org', method: 'POST', reqPath: `/bot${token}/${method}`, json });
  const good = (r) => r.ok && r.json?.ok === true;
  return {
    probe: async () => ready && good(await api('getChat', { chat_id: chat })),
    send: async (text) => ready && good(await api('sendMessage', { chat_id: chat, text, disable_web_page_preview: true })),
    silentTest: async () => {
      if (!ready) return false;
      const sent = await api('sendMessage', { chat_id: chat, text: TEST_TEXT, disable_notification: true });
      if (!good(sent)) return false;
      // Tidying up only. The test is about whether Telegram took the message.
      await api('deleteMessage', { chat_id: chat, message_id: sent.json.result?.message_id });
      return true;
    },
  };
}

export function pushoverRoute(env, call = httpsCall) {
  const token = env.PUSHOVER_APP_TOKEN;
  const user = env.PUSHOVER_USER_KEY;
  const ready = Boolean(token && user);
  const api = (reqPath, json) => call({ host: 'api.pushover.net', method: 'POST', reqPath, json: { token, user, ...json } });
  const good = (r) => r.ok && r.json?.status === 1;
  const PRIORITY = {
    now: { priority: 2, retry: 60, expire: 3600 }, // repeats each minute until tapped, for up to 50 minutes
    urgent: { priority: 1 },
    red: { priority: 1 },
    amber: { priority: 0 },
    fixed: { priority: -1 },
  };
  return {
    probe: async () => {
      if (!ready) return false;
      const r = await api('/1/users/validate.json', {});
      return good(r) && Array.isArray(r.json.devices) && r.json.devices.length > 0;
    },
    send: async (text, level) => ready && good(await api('/1/messages.json', { message: text, ...PRIORITY[level] })),
    silentTest: async () => ready && good(await api('/1/messages.json', { message: TEST_TEXT, priority: -2, ttl: 60 })),
  };
}

/** Pushover and the outside watcher are optional. Half a Pushover pair counts as set up, and so as broken. */
export const optionalSetUp = (env) => ({
  pushover: Boolean(env.PUSHOVER_APP_TOKEN || env.PUSHOVER_USER_KEY),
  watcher: Boolean(env.HEALTHCHECKS_ALERT_ROUTES_PING_URL),
});

export function watcherAddress(value) {
  const url = URL.parse(String(value ?? ''));
  if (!url || url.protocol !== 'https:' || url.host !== 'hc-ping.com' || url.username || url.password) return null;
  return { host: url.host, reqPath: url.pathname.replace(/\/$/, '') };
}

const ADJUSTABLE = ['data-disk', 'main-disk', 'disk-check', 'telegram', 'pushover', 'watcher']; // never the stop

/** Josh's choices from the hub page, checked again here. Null means the answer can't be used. */
export function readChoices(json, nowMs) {
  if (json?.version !== 1 || !json.alerts || typeof json.alerts !== 'object') return null;
  const choices = {};
  for (const id of ADJUSTABLE) {
    const raw = Object.hasOwn(json.alerts, id) ? json.alerts[id] : null;
    if (!raw || typeof raw !== 'object') continue;
    const until = raw.silencedUntil;
    choices[id] = {
      route: ['both', 'telegram', 'pushover'].includes(raw.route) ? raw.route : null,
      hours: ['any', 'day'].includes(raw.hours) ? raw.hours : null,
      silencedUntil: Number.isFinite(until) && until > nowMs && until <= nowMs + MAX_SILENCE_MS ? until : null,
    };
  }
  return choices;
}

/**
 * His choices as the sweeper last saved them (PAPERCLIP_ALERT_CHOICES_FILE), so this job needs no hub key.
 * Missing, old, damaged, or not written by this job's own account: no choices, so every alert follows the standard rules.
 */
export function savedChoices(file, nowMs) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.size > 64 * 1024) return {};
    const saved = JSON.parse(readFileSync(fd, 'utf8'));
    const age = nowMs - saved.savedAt;
    if (!Number.isFinite(saved.savedAt) || age < -2 * 60_000 || age > SAVED_CHOICES_MAX_AGE_MS) return {};
    return readChoices(saved, nowMs) ?? {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Asks the hub for his choices. A failure gives null, and the last good copy stays in use. With no token file
 * set the link is turned off, so old choices are dropped and the standard behaviour applies.
 */
export async function fetchChoices(env, nowMs, call = httpsCall) {
  if (env.PAPERCLIP_ALERT_CHOICES_FILE) return savedChoices(env.PAPERCLIP_ALERT_CHOICES_FILE, nowMs);
  if (!env.EDGE_HUB_TOKEN_FILE) return {};
  let token = '';
  try { token = readFileSync(env.EDGE_HUB_TOKEN_FILE, 'utf8').trim(); } catch { return null; }
  if (!/^[\x21-\x7e]+$/.test(token)) return null;
  const r = await call({ host: new URL(HUB).host, reqPath: '/api/alert-settings', timeoutMs: 10_000, headers: { authorization: `Bearer ${token}` } });
  return r.ok ? readChoices(r.json, nowMs) : null;
}

/** How one message goes out: the routes in order, how many must take it, and whether it waits. */
export function plan(id, fault, choice, nowMs, hold) {
  const level = fault.fixed ? 'fixed' : MESSAGES[`${id}:${fault.level}`][0];
  const standard = { level, order: ['telegram', 'pushover'], needed: level === 'amber' || level === 'fixed' ? 1 : 2, wait: !['now', 'urgent'].includes(level) && hold('amber', nowMs) };
  if (!choice || level === 'now' || !ADJUSTABLE.includes(id)) return standard;
  // The chosen route goes first. The other is used only if it refuses, so a choice can't lose an alert.
  const route = level === 'fixed' && choice.route === 'both' ? null : choice.route;
  return {
    level,
    order: route === 'pushover' ? ['pushover', 'telegram'] : standard.order,
    needed: route === 'both' ? 2 : route ? 1 : standard.needed,
    wait: (choice.silencedUntil !== null && choice.silencedUntil > nowMs) || (choice.hours === 'any' ? false : standard.wait),
  };
}

function diskLevel(disk, freeGb, previousLevel) {
  const level = disk.limitsGb.filter((limit) => freeGb < limit).length;
  // Between the first limit and clearGb, an open warning stays open at its lowest level.
  return level === 0 && previousLevel > 0 && freeGb < disk.clearGb ? 1 : level;
}

/**
 * Which worker credentials are within 14 days of running out? Reads expiry dates only: no key, hash or id leaves here.
 * `due` holds their expiry times. `unsure` means something could not be read, so silence would not mean "fine".
 */
export function workerKeyDates(env, store, nowMs) {
  const due = new Set();
  let unsure = false;
  try {
    const isDue = (exp) => exp - nowMs < KEY_WARNING_MS;
    // The shared token, where the sidecar still accepts it.
    const sharedInUse = env.PAPERCLIP_WORKER_TOKEN_DISABLED !== '1' &&
      Boolean(env.PAPERCLIP_WORKER_TOKEN || env.PAPERCLIP_WORKER_TOKEN_EXPIRES_AT);
    if (sharedInUse && env.PAPERCLIP_WORKER_TOKEN_EXPIRES_AT) { // with no date set, the sidecar never expires it
      const exp = Date.parse(env.PAPERCLIP_WORKER_TOKEN_EXPIRES_AT);
      if (!Number.isFinite(exp)) unsure = true;
      else if (isDue(exp)) due.add(exp);
    }
    // A wrong or hidden path looks the same as an empty file, so no keys is only fine if none are expected.
    const hasKeys = store.hasKeys();
    if (store.loadError || (!hasKeys && (env.PAPERCLIP_WORKER_KEYS_FILE || !sharedInUse))) unsure = true;
    const seat = (k) => `${k.agent || '*'} ${k.profile === 'cloud' || k.profile === 'coder' ? k.profile : 'pc'}`;
    const live = store.keys.filter((k) => !k.revoked).map((k) => ({ seat: seat(k), exp: Date.parse(k.expiresAt || '') }));
    for (const k of live) {
      if (!Number.isFinite(k.exp)) unsure = true; // the sidecar refuses a key without a date
      // An old key that has run out needs nothing once the same seat has a longer-lived one. Before then it may be in use.
      else if (isDue(k.exp) && !(k.exp <= nowMs && live.some((o) => o.seat === k.seat && Number.isFinite(o.exp) && !isDue(o.exp)))) due.add(k.exp);
    }
  } catch {
    unsure = true; // key trouble must never stop the other alerts
  }
  return { due: [...due], unsure };
}

const emptyState = () => ({ faults: {}, fails: {}, sendFailed: {}, lastDailyTest: { telegram: null, pushover: null }, bothDown: 0 });

export function loadState(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return emptyState();
    const base = emptyState();
    return { ...base, ...saved, faults: { ...saved.faults, ...saved.keyFaults, ...saved.siteFaults, ...saved.serverFaults }, lastDailyTest: { ...base.lastDailyTest, ...saved.lastDailyTest } };
  } catch {
    return emptyState();
  }
}

/** Key, site and server faults are kept apart, so putting back a version of this job that has no wording for them can't stop its alerts. */
export function saveState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const isKey = ([id]) => id.startsWith('worker-key');
  const isSite = ([id]) => id === 'sign-in' || SITES.some((site) => site.id === id);
  const isServer = ([id]) => id.startsWith('server-');
  const all = Object.entries(state.faults);
  const saved = { ...state, faults: Object.fromEntries(all.filter((f) => !isKey(f) && !isSite(f) && !isServer(f))), keyFaults: Object.fromEntries(all.filter(isKey)),
    siteFaults: Object.fromEntries(all.filter(isSite)), serverFaults: Object.fromEntries(all.filter(isServer)) };
  writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
  renameSync(tmp, file);
}

/** Date in Perth, so the daily test runs once per local day. */
const perthDate = (nowMs) => new Date(nowMs + 8 * HOUR_MS).toISOString().slice(0, 10);

function dailyTestDue(last, nowMs) {
  if (last === null) return true; // first run, or state lost
  if (perthDate(nowMs) === perthDate(last)) return false;
  return awstMinutesOfDay(nowMs) >= DAILY_TEST_MINUTE || nowMs - last > 26 * HOUR_MS;
}

export async function runPass({
  env = process.env,
  nowMs = Date.now(),
  stateFile = env.PAPERCLIP_ALERT_ROUTES_STATE_FILE || DEFAULT_STATE_FILE,
  disks = DISKS,
  freeGb = async (dir) => { const s = await statfs(dir); return (Number(s.bavail) * Number(s.bsize)) / GB; },
  estop = () => readEstop(),
  siteUp = async (site) => { const r = await httpsCall({ ...site, timeoutMs: 10_000, headers: { 'user-agent': 'paperclip-alert-routes' } }); return r.ok && site.good(r.json); },
  workerKeys = new WorkerKeyStore(env.PAPERCLIP_WORKER_KEYS_FILE || undefined),
  locked = async (host) => asksForSignIn(await httpsCall({ host, reqPath: '/', timeoutMs: 10_000, headers: { 'user-agent': 'paperclip-alert-routes' } })),
  serverParts = readServerParts,
  telegram = telegramRoute(env),
  pushover,
  ping = async (address, suffix) => (await httpsCall({ host: address.host, reqPath: `${address.reqPath}${suffix}`, timeoutMs: 10_000 })).ok,
  hold = (category, at) => shouldHold(category, at),
  choices = () => fetchChoices(env, nowMs),
  save = saveState,
  dryRun = false,
  log = console.log,
} = {}) {
  const state = loadState(stateFile);
  const address = watcherAddress(env.HEALTHCHECKS_ALERT_ROUTES_PING_URL);
  // One that was set up before and is now missing is a fault, not a choice, so remember which were seen.
  const found = optionalSetUp(env);
  state.setUp = { pushover: Boolean(pushover) || found.pushover || state.setUp?.pushover === true, watcher: found.watcher || state.setUp?.watcher === true };
  const routes = { telegram, ...(state.setUp.pushover ? { pushover: pushover ?? pushoverRoute(env) } : {}) };
  if (!state.setUp.pushover) log('Not set up: Pushover. Alerts go by Telegram only, so nothing arrives if Telegram fails.');
  if (!state.setUp.watcher) log('Not set up: the outside watcher (Healthchecks). Nobody is told if this server dies.');

  // Without a saved memory every pass would send the same message again. Send nothing and let the outside
  // watcher raise it once.
  if (!dryRun) {
    try {
      save(stateFile, state);
    } catch {
      log(JSON.stringify({ event: 'alert_routes', error: 'state_not_saved' }));
      if (address) await ping(address, '/fail');
      return { ok: false, stateSaved: false, sent: [] };
    }
  }

  // His choices never hold anything up: with no answer, the last good copy or the standard behaviour applies.
  state.choices = (await choices().catch(() => null)) ?? state.choices ?? {};

  // 1. Test both routes.
  const up = { telegram: false, pushover: null }; // null = not set up
  for (const [name, route] of Object.entries(routes)) {
    let good = await route.probe();
    // A route that refused a real message has to pass a real (silent) test before it counts as working again.
    if (good && !dryRun && (state.sendFailed[name] || dailyTestDue(state.lastDailyTest[name], nowMs))) {
      good = await route.silentTest();
      if (good) {
        state.lastDailyTest[name] = nowMs;
        state.sendFailed[name] = false;
      }
    }
    up[name] = good;
    state.fails[name] = good ? 0 : (state.fails[name] ?? 0) + 1;
  }

  // 2. What is wrong right now? 0 = fine.
  const levels = {};
  // Two good checks in a row close a fault, so any failed or missing check starts the count again.
  // It also withdraws a "fixed" message that is still waiting to go out, such as one held overnight.
  const notClear = (id) => {
    const fault = state.faults[id];
    if (!fault) return;
    fault.clear = 0;
    if (!fault.fixed) return;
    const level = fault.sentLevel || fault.level; // he already knows about this much, so don't say it again
    Object.assign(fault, { fixed: false, level, sentLevel: level, routes: {}, tries: {} });
  };
  let diskReadFailed = false;
  for (const disk of disks) {
    let free = NaN;
    try { free = await freeGb(disk.path); } catch { /* reported below */ }
    if (Number.isFinite(free)) levels[disk.id] = diskLevel(disk, free, state.faults[disk.id]?.level ?? 0);
    else { // the disk's own warning keeps its last known state: unknown is never "fixed"
      diskReadFailed = true;
      notClear(disk.id);
    }
  }
  state.fails['disk-check'] = diskReadFailed ? (state.fails['disk-check'] ?? 0) + 1 : 0;
  const { due, unsure } = workerKeyDates(env, workerKeys, nowMs);
  state.fails['worker-key-check'] = unsure ? (state.fails['worker-key-check'] ?? 0) + 1 : 0;
  if (due.length) levels['worker-key'] = 1;
  else if (unsure) notClear('worker-key'); // unknown is never "fixed"
  else levels['worker-key'] = 0;
  // Another key has come due since he was told: tell him again.
  const keyFault = state.faults['worker-key'];
  if (keyFault && !keyFault.fixed && due.some((exp) => !(state.keysDue ?? []).includes(exp))) {
    Object.assign(keyFault, { sentLevel: 0, routes: {}, tries: {} });
  }
  // While the warning is open, remember every date he was told, so one that drops out and returns isn't sent twice.
  // The second clean pass forgets them, as the warning is then over.
  if (due.length || !unsure) state.keysDue = keyFault && (due.length || keyFault.clear + 1 < PASSES_BEFORE_CLEAR) ? [...new Set([...(state.keysDue ?? []), ...due])] : due;
  await Promise.all(SITES.map(async (site) => {
    state.fails[site.id] = await siteUp(site).catch(() => false) ? 0 : (state.fails[site.id] ?? 0) + 1;
  }));
  const signIn = await Promise.all(LOCKED.map((host) => locked(host).catch(() => null)));
  // Counted for each page, so single odd answers from two pages, or far apart, can't add up to a night alarm.
  const opened = LOCKED.map((host, i) => {
    const key = `open:${host}`;
    if (signIn[i] !== null) state.fails[key] = signIn[i] ? 0 : (state.fails[key] ?? 0) + 1;
    return signIn[i] === false && state.fails[key] >= FAILS_BEFORE_ALERT;
  });
  if (opened.includes(true)) levels['sign-in'] = 1;
  else if (signIn.every(Boolean)) levels['sign-in'] = 0;
  else notClear('sign-in'); // unknown is not an alarm, and never "fixed"
  // Several passes in a row, so a planned restart or one odd run says nothing.
  const parts = serverFaults(await serverParts().catch(() => ({})), nowMs);
  for (const id of SERVER_PARTS) {
    if (parts[id] === null) notClear(id); // unknown is never "fixed"
    else state.fails[id] = parts[id] ? (state.fails[id] ?? 0) + 1 : 0;
  }
  state.fails['server-part-check'] = Object.values(parts).includes(null) ? (state.fails['server-part-check'] ?? 0) + 1 : 0;
  for (const name of [...Object.keys(routes), 'disk-check', 'worker-key-check', ...SERVER_PARTS.filter((id) => parts[id] !== null), 'server-part-check', ...SITES.map((site) => site.id)]) {
    if (state.fails[name] >= (SERVER_PARTS.includes(name) ? SERVER_FAILS_BEFORE_ALERT : FAILS_BEFORE_ALERT)) levels[name] = 1;
    else if (state.fails[name] === 0) levels[name] = 0;
    else notClear(name); // one failure is not yet an alert, and it is not proof of a fix either
  }
  levels.stop = estop().active ? 1 : 0;
  levels.watcher = (!address && state.setUp.watcher) || (state.fails.watcher ?? 0) >= FAILS_BEFORE_ALERT ? 1 : 0;
  if (state.fails.watcher) notClear('watcher');

  // 3. Update open faults.
  for (const [id, level] of Object.entries(levels)) {
    const fault = state.faults[id];
    if (level > 0) {
      if (!fault || fault.fixed) state.faults[id] = { level, sentLevel: 0, routes: {}, tries: {}, clear: 0, since: nowMs, told: fault?.told ?? false };
      else {
        fault.clear = 0;
        if (level > fault.level) Object.assign(fault, { routes: {}, tries: {} }); // worse: tell again
        fault.level = level;
      }
    } else if (fault && !fault.fixed && ++fault.clear >= PASSES_BEFORE_CLEAR) {
      if (fault.told) Object.assign(fault, { fixed: true, routes: {}, tries: {} });
      else delete state.faults[id]; // never told, so nothing to correct
    }
  }

  // 4. Send what is owed. Each route is remembered separately and retried until it takes the message.
  const sent = [];
  let stateSaved = !dryRun;
  const trySend = async (fault, name, text, level) => {
    if (!up[name]) return false;
    if ((fault.tries[name] ?? 0) >= MAX_UNCONFIRMED_SENDS) return true;
    // Save the attempt first. If the result can't be saved later, the next pass still knows about it.
    fault.tries[name] = (fault.tries[name] ?? 0) + 1;
    try { save(stateFile, state); } catch { stateSaved = false; return false; }
    if (await routes[name].send(text, level)) return true;
    fault.tries[name] = 0; // a known failure can be retried for as long as it takes
    up[name] = false;
    state.sendFailed[name] = true;
    state.fails[name] = Math.max(1, state.fails[name]);
    notClear(name); // a route that just refused a message is not "working again"
    return false;
  };
  for (const [id, fault] of Object.entries(state.faults)) {
    const key = `${id}:${fault.level}`;
    if (!fault.fixed && (fault.level <= fault.sentLevel || fault.clear > 0)) continue; // improved or clearing: stay quiet
    const planned = plan(id, fault, state.choices[id], nowMs, hold);
    if (planned.wait) continue;
    const { level } = planned;
    const order = planned.order.filter((name) => routes[name]);
    const needed = Math.min(planned.needed, order.length);
    const text = fault.fixed ? FIXED[id] : renderMessage(key);
    const oneIsEnough = needed === 1;
    for (const name of order) {
      if (fault.routes[name]) continue;
      if (dryRun) {
        if (oneIsEnough && !up[name] && name === order[0]) continue;
      } else {
        if (!stateSaved || !(await trySend(fault, name, text, level))) {
          if (level === 'fixed' && !fault.fixed) break; // the refusal itself withdrew this message
          continue;
        }
        fault.routes[name] = nowMs;
        if (!fault.fixed) fault.told = true;
      }
      sent.push({ id, level, route: name });
      if (oneIsEnough) break;
    }
    if (dryRun) continue;
    const delivered = Object.keys(routes).filter((name) => fault.routes[name]).length;
    if (delivered >= needed) {
      if (fault.fixed) delete state.faults[id];
      else fault.sentLevel = fault.level;
    }
  }

  // 5. Tell the outside watcher. Failing means this job cannot reach Josh by either route.
  state.bothDown = up.telegram || up.pushover ? 0 : state.bothDown + 1;
  const ok = state.bothDown < FAILS_BEFORE_ALERT;
  let pinged = null;
  if (!dryRun) {
    try { save(stateFile, state); } catch { stateSaved = false; }
    if (address) {
      pinged = await ping(address, ok && stateSaved ? '' : '/fail');
      state.fails.watcher = pinged ? 0 : (state.fails.watcher ?? 0) + 1;
      try { save(stateFile, state); } catch { stateSaved = false; } // only the ping count is new here
    }
  }
  const report = { ok: ok && (dryRun || stateSaved), stateSaved, up, levels, sent, pinged };
  log(JSON.stringify({ event: 'alert_routes', dryRun, ...report }));
  return report;
}

/** One loud test on each route that is set up, only at a time Josh chose. */
export async function loudTest({ env = process.env, telegram = telegramRoute(env), pushover = optionalSetUp(env).pushover ? pushoverRoute(env) : null } = {}) {
  return { telegram: await telegram.send(LOUD_TEST_TEXT, 'now'), pushover: pushover && await pushover.send(LOUD_TEST_TEXT, 'now') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const known = new Set(['--dry-run', '--loud-test']);
  if (args.length > 1 || args.some((arg) => !known.has(arg))) {
    console.error('Usage: paperclip-alert-routes.mjs [--dry-run | --loud-test]');
    process.exitCode = 2;
  } else if (args[0] === '--loud-test') {
    const result = await loudTest();
    console.log(JSON.stringify({ event: 'alert_routes_loud_test', ...result }));
    if (!result.telegram || result.pushover === false) process.exitCode = 1;
  } else {
    await runPass({ dryRun: args[0] === '--dry-run' });
  }
}

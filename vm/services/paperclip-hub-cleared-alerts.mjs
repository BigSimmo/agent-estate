// Closes alert tasks the hub opened once the hub says the alert has cleared.
// The hub's own Paperclip key may open a task but not close one or comment on it (403: no run), so the hub
// publishes a read-only list and the sweeper, which may close tasks, does the closing.
// Off unless the hub token file is set (EDGE_HUB_TOKEN_FILE). PAPERCLIP_HUB_CLEARED_ALERTS=off|report|on
// (default report: lists what it would close). Any doubt leaves the task open. At most 10 closes a pass.
import { readFileSync } from 'node:fs';

export const CLEARED_ALERTS_URL = 'https://edge.joshsimpson.me/api/alerts/cleared';
export const MAX_LIST_AGE_MS = 15 * 60_000;
export const MIN_CLEAR_MS = 20 * 60_000;
export const MAX_CLOSES = 10;
const MAX_ENTRIES = 50;
const MAX_BYTES = 64 * 1024;
const MAX_SKEW_MS = 2 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_KEY = /^[\w:.@/-]{1,160}$/;
const BUSY_RUN = new Set(['queued', 'claimed', 'running', 'scheduled_retry']);

export function clearedAlertsMode(options = {}, env = process.env) {
  const raw = String(options.hubClearedAlerts ?? env.PAPERCLIP_HUB_CLEARED_ALERTS ?? 'report').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(raw)) return 'off';
  return raw === 'on' ? 'on' : 'report';
}

export async function fetchClearedAlerts(token, fetchImpl = globalThis.fetch) {
  try {
    // Fixed address and no redirects: the hub's key goes nowhere else.
    const res = await fetchImpl(CLEARED_ALERTS_URL, { method: 'GET', redirect: 'manual', credentials: 'omit',
      headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) return { error: `http_${res.status}` };
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_BYTES) return { error: 'body_too_large' };
    try { return { list: JSON.parse(text) }; } catch { return { error: 'bad_json' }; }
  } catch (error) {
    return { error: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

// The entries that may be acted on, or an error when the list as a whole can't be trusted.
export function readList(list, nowMs) {
  if (list?.version !== 1 || !Array.isArray(list.alerts)) return { error: 'bad_shape' };
  const age = nowMs - Date.parse(list.generatedAt);
  if (!(age >= -MAX_SKEW_MS && age <= MAX_LIST_AGE_MS)) return { error: 'stale_list' };
  if (list.alerts.length > MAX_ENTRIES) return { error: 'too_many_entries' };
  const seen = new Set();
  const alerts = [];
  for (const a of list.alerts) {
    const clearFor = nowMs - Date.parse(a?.clearedAt);
    if (!UUID.test(a?.issueId ?? '') || !SOURCE_KEY.test(a?.sourceKey ?? '') || !(clearFor >= MIN_CLEAR_MS)) continue;
    const id = a.issueId.toLowerCase();
    if (seen.has(id)) return { error: 'duplicate_entry' };
    seen.add(id);
    alerts.push({ issueId: id, sourceKey: a.sourceKey, clearedAt: new Date(Date.parse(a.clearedAt)).toISOString() });
  }
  return { alerts };
}

// The hub writes `alert=<name>` as the first line and `alertbridge-intent: ab_...` as the last.
export function hubOpened(issue, sourceKey) {
  const lines = String(issue?.description ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines[0] === `alert=${sourceKey}` && /^alertbridge-intent: ab_[0-9a-f-]{36}$/i.test(lines.at(-1) ?? '');
}

export async function runHubClearedAlertsPass({ report, issues, call, dryRun, writerKey, estopActive, nowMs, options = {},
  openStatuses, executionLocked, trackingOnly, ownerCloseHold, readLeases, env = process.env }) {
  const mode = clearedAlertsMode(options, env);
  const out = report.hubClearedAlerts = { mode, listed: 0, candidates: [], closed: [], held: [], error: null };
  const tokenFile = options.edgeHubTokenFile ?? env.EDGE_HUB_TOKEN_FILE;
  if (mode === 'off' || !tokenFile) { out.mode = 'off'; return; }
  let token = '';
  try { token = readFileSync(tokenFile, 'utf8').trim(); } catch { /* reported below */ }
  if (!token) { out.error = 'token_unavailable'; return; }
  const got = await fetchClearedAlerts(token, options.hubFetch);
  const read = got.error ? got : readList(got.list, nowMs);
  if (read.error) { out.error = read.error; return; }
  out.listed = read.alerts.length;

  const open = new Map(issues.map((i) => [String(i.id).toLowerCase(), i]));
  let attempted = 0;
  for (const alert of read.alerts) {
    const known = open.get(alert.issueId);
    if (!known || !openStatuses.includes(known.status)) continue;
    const hold = (reason) => out.held.push({ issueId: known.id, reason });
    const route = `/api/issues/${encodeURIComponent(known.id)}`;
    try {
      if (attempted >= MAX_CLOSES) { hold('close_cap_reached'); continue; }
      const reread = await call('GET', route);
      const fresh = reread?.json?.issue ?? reread?.json;
      if (reread?.statusCode !== 200 || fresh?.id !== known.id) { hold('issue_state_unavailable'); continue; }
      if (!openStatuses.includes(fresh.status)) continue;
      if (!hubOpened(fresh, alert.sourceKey)) { hold('not_this_hub_alert'); continue; }
      if (trackingOnly(fresh)) { hold('tracking_only'); continue; }
      if (fresh.status === 'in_review') { hold('in_review'); continue; }
      const ownerHold = await ownerCloseHold(fresh, call);
      if (ownerHold) { hold(ownerHold); continue; }
      if (executionLocked(fresh)) { hold('execution_locked'); continue; }
      const runs = await call('GET', `${route}/runs`);
      const rows = Array.isArray(runs?.json) ? runs.json : runs?.json?.runs;
      if (runs?.statusCode !== 200 || !Array.isArray(rows)) { hold('runs_unavailable'); continue; }
      if (rows.some((r) => BUSY_RUN.has(r?.status))) { hold('run_active'); continue; }
      const leases = await readLeases();
      if (!leases) { hold('lease_state_unavailable'); continue; }
      if (leases.some((l) => l.issueId === known.id)) { hold('lease_present'); continue; }
      out.candidates.push(known.id);
      if (mode !== 'on' || dryRun) continue;
      if (!writerKey) { hold('writer_credential_required'); continue; }
      if (estopActive()) { out.error = 'estop_active'; return; }
      attempted += 1;
      const at = new Date(nowMs).toISOString();
      const res = await call('PATCH', route, { status: 'done', comment:
        `Closed by the sweeper: the hub reports that the alert ${alert.sourceKey} cleared at ${alert.clearedAt} and has not come back. ` +
        'The hub opens a new task if it returns.\n\n' +
        `[PROOF] command=paperclip-sweeper-hub-cleared-alert alert=${alert.sourceKey} verified_at=${at}` });
      if (res?.statusCode >= 200 && res.statusCode < 300) out.closed.push(known.id);
      else hold(`HTTP ${res?.statusCode ?? 'none'}`);
    } catch { hold('request_failed'); }
  }
}

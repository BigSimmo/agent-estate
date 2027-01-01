// Closes alert tasks the hub opened once the hub says the alert has cleared.
// The hub's own Paperclip key may open a task but not close one or comment on it (403: no run), so the hub
// publishes a read-only list and the sweeper, which may close tasks, does the closing.
// Off unless the hub token file is set (EDGE_HUB_TOKEN_FILE). PAPERCLIP_HUB_CLEARED_ALERTS=off|report|on
// (default report: lists what it would close). Any doubt leaves the task open. At most 10 closes a pass.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readChoices } from './paperclip-alert-routes.mjs';
import { latestHumanStatusChange } from './paperclip-ops-common.mjs';

export const CLEARED_ALERTS_URL = 'https://edge.joshsimpson.me/api/alerts/cleared';
export const ALERT_SETTINGS_URL = 'https://edge.joshsimpson.me/api/alert-settings';
export const MAX_LIST_AGE_MS = 15 * 60_000;
export const MIN_CLEAR_MS = 20 * 60_000;
export const MAX_CLOSES = 10;
const MAX_ENTRIES = 50;
const MAX_BYTES = 64 * 1024;
const MAX_SKEW_MS = 2 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Only alerts whose clearing is a plain fact: an agent working again, or a watched service back up.
const SOURCE_KEY = /^(?:health:(?:agent|silent)|monitor):[\w.@/-]{1,120}$/;
const INTENT = /^ab_[0-9a-f-]{36}$/i;
const text = (value) => (typeof value === 'string' ? value : '');

export function clearedAlertsMode(options = {}, env = process.env) {
  const raw = String(options.hubClearedAlerts ?? env.PAPERCLIP_HUB_CLEARED_ALERTS ?? 'report').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(raw)) return 'off';
  return raw === 'on' ? 'on' : 'report';
}

export async function fetchClearedAlerts(token, fetchImpl = globalThis.fetch, url = CLEARED_ALERTS_URL) {
  try {
    // Fixed address and no redirects: the hub's key goes nowhere else.
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit',
      headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) return { error: `http_${res.status}` };
    const body = await res.text();
    if (Buffer.byteLength(body) > MAX_BYTES) return { error: 'body_too_large' };
    try { return { list: JSON.parse(body) }; } catch { return { error: 'bad_json' }; }
  } catch (error) {
    return { error: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

// Saves Josh's alert choices for the alert routes job, which has no hub key. Only the checked choices are written,
// never the key. On any failure the old file stays, and that job stops using it after two hours.
export async function saveAlertChoices(token, file, nowMs, fetchImpl) {
  const got = await fetchClearedAlerts(token, fetchImpl, ALERT_SETTINGS_URL);
  if (got.error) return got.error;
  const alerts = readChoices(got.list, nowMs);
  if (!alerts) return 'bad_shape';
  try {
    const next = `${file}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify({ version: 1, savedAt: nowMs, alerts }), { mode: 0o600 });
    renameSync(next, file);
    return 'saved';
  } catch { return 'not_written'; }
}

// The entries that may be acted on, or an error when the list as a whole can't be trusted.
export function readList(list, nowMs) {
  if (list?.version !== 1 || !Array.isArray(list.alerts)) return { error: 'bad_shape' };
  const age = nowMs - Date.parse(text(list.generatedAt));
  if (!(age >= -MAX_SKEW_MS && age <= MAX_LIST_AGE_MS)) return { error: 'stale_list' };
  if (list.alerts.length > MAX_ENTRIES) return { error: 'too_many_entries' };
  const seen = new Set();
  const alerts = [];
  for (const a of list.alerts) {
    const clearFor = nowMs - Date.parse(text(a?.clearedAt));
    if (!UUID.test(text(a?.issueId)) || !SOURCE_KEY.test(text(a?.sourceKey)) || !INTENT.test(text(a?.intentId)) || !(clearFor >= MIN_CLEAR_MS)) continue;
    const id = a.issueId.toLowerCase();
    if (seen.has(id)) return { error: 'duplicate_entry' };
    seen.add(id);
    alerts.push({ issueId: id, sourceKey: a.sourceKey, intentId: a.intentId, clearedAt: new Date(Date.parse(a.clearedAt)).toISOString() });
  }
  return { alerts };
}

// The hub ends each task it opens with its own `alertbridge-intent: <id>` line. Health alerts also name the
// alert on the first line; outage tasks may not.
export function hubOpened(issue, { sourceKey, intentId }) {
  const lines = text(issue?.description).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const named = lines.filter((l) => l.startsWith('alert='));
  return lines.at(-1) === `alertbridge-intent: ${intentId}` && named.every((l) => l === `alert=${sourceKey}`);
}

// "Waiting on this agent" is how a finished cloud run leaves a task. Waiting on a person or the board is a hold.
const waitsOnAgent = (d) => typeof d?.owner?.agentId === 'string' && !d.owner.userId;

export async function runHubClearedAlertsPass({ report, issues, call, dryRun, writerKey, estopActive, nowMs, options = {},
  openStatuses, replayHold, trackingOnly, ownerCloseHold, readLeases, completeList, terminalRuns, env = process.env }) {
  const mode = clearedAlertsMode(options, env);
  const out = report.hubClearedAlerts = { mode, listed: 0, candidates: [], closed: [], held: [], error: null };
  const tokenFile = options.edgeHubTokenFile ?? env.EDGE_HUB_TOKEN_FILE;
  const choicesFile = dryRun ? '' : env.PAPERCLIP_ALERT_CHOICES_FILE;
  if (!tokenFile || (mode === 'off' && !choicesFile)) { out.mode = 'off'; return; }
  let token = '';
  try { token = readFileSync(tokenFile, 'utf8').trim(); } catch { /* reported below */ }
  if (!token) { out.error = 'token_unavailable'; return; }
  const clock = options.hubClock ?? Date.now; // not the sweep's start: a long sweep would call a fresh list stale
  if (choicesFile) out.alertChoices = await saveAlertChoices(token, choicesFile, clock(), options.hubFetch);
  if (mode === 'off') return;
  const readHub = async () => {
    const got = await fetchClearedAlerts(token, options.hubFetch);
    try { return got.error ? got : readList(got.list, clock()); } catch { return { error: 'bad_shape' }; }
  };
  const read = await readHub();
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
      if (!hubOpened(fresh, alert)) { hold('not_this_hub_alert'); continue; }
      if (trackingOnly(fresh)) { hold('tracking_only'); continue; }
      if (fresh.status === 'in_review') { hold('in_review'); continue; }
      const ownerHold = await ownerCloseHold(fresh, call);
      if (ownerHold) { hold(ownerHold); continue; }
      const locked = fresh.activeRecoveryAction ? 'execution_uncertain_or_held'
        : replayHold(waitsOnAgent(fresh.unblockDescriptor) ? { ...fresh, unblockDescriptor: null } : fresh);
      if (locked) { hold(locked); continue; }
      const activity = completeList(await call('GET', `${route}/activity`), 'activity');
      if (!activity) { hold('activity_unavailable'); continue; }
      // Someone set its status by hand after the alert cleared: they want it open.
      const human = latestHumanStatusChange(activity);
      if (human && human.at > Date.parse(alert.clearedAt)) { hold('status_set_by_a_person'); continue; }
      const runs = completeList(await call('GET', `${route}/runs`), 'runs');
      if (!runs) { hold('runs_unavailable'); continue; }
      if (!runs.every((r) => terminalRuns.has(r?.status))) { hold('run_active'); continue; }
      const leases = await readLeases();
      if (!leases) { hold('lease_state_unavailable'); continue; }
      if (leases.some((l) => l.issueId === known.id)) { hold('lease_present'); continue; }
      out.candidates.push(known.id);
      if (mode !== 'on' || dryRun) continue;
      if (!writerKey) { hold('writer_credential_required'); continue; }
      // The fault may have come back while this pass was reading: ask the hub once more.
      const again = await readHub();
      if (!again.alerts?.some((a) => a.issueId === alert.issueId && a.intentId === alert.intentId && a.clearedAt === alert.clearedAt)) {
        hold('no_longer_listed'); continue;
      }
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

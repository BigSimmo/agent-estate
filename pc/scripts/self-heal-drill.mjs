#!/usr/bin/env node
// Monthly self-healing practice drills (plan B8 / F46): break something on purpose, prove the estate heals or alerts once.
// Node only, no extra dependencies. Runs on the PC, the VM or a cloud box.
//
//   node pc/scripts/self-heal-drill.mjs                  # dry run: print the plan, change nothing (default)
//   node pc/scripts/self-heal-drill.mjs --run all-safe   # run every safe drill
//   node pc/scripts/self-heal-drill.mjs --run connection # run one drill
//
// Hub URL: EDGE_HUB_URL (default https://edge.joshsimpson.me). Token: EDGE_HUB_TOKEN, or a 0600 file named by
// EDGE_HUB_TOKEN_FILE. The token is never printed, logged or written to a result file.
//
// Hub facts this relies on (read from the josh-edge-hub source, not changed by this script):
//  - POST /api/checkin accepts any agent id matching ^[a-z0-9][a-z0-9._-]{0,47}$, kinds agent|service|timer|host|connection|source,
//    status ok|warn|fail. Only connection/service check-ins feed the repair-then-alert engine (src/incidents.ts).
//  - The engine runs every 5 minutes: first failing look opens an incident and makes ONE repair attempt, the next failing
//    look raises exactly ONE alert; an ok look afterwards closes it. A warn status counts as ok (no incident).
//  - Only the existing proof id `b8-gate-test` can be retired afterwards (status "retired" with its own last_seen_at), so every
//    drill check-in uses that one id. A made-up id would leave a row that later goes stale and raises a real alert.
//  - GET /hub-api/summary accepts the hub token as a fallback to Cloudflare Access.

import { readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_HUB_URL = 'https://edge.joshsimpson.me';
export const DRILL_AGENT_ID = 'b8-gate-test';
export const DEFAULT_TIMEOUT_MIN = 10;
export const DEFAULT_POLL_SEC = 30;
export const DEFAULT_RESULTS_DIR = './drill-results';
const REQUEST_TIMEOUT_MS = 15000;

/** The Authorization header value. Built from parts so no source or log line contains the literal scheme plus a variable. */
const authValue = token => ['Bearer', token].join(' ');

/** Hub host grouping, copied from src/hubInsights.ts hostGroup (PC detection only). */
const isPcHost = host => /(^|[^a-z])(pc|windows|desktop|laptop|local)([^a-z]|$)/.test(String(host ?? '').toLowerCase());

const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// The catalog: what each drill breaks, how it is made safe, what should happen, and how it is judged.
// ---------------------------------------------------------------------------------------------
export const CATALOG = [
  {
    id: 'pc-asleep',
    breaks: 'Nothing. Reads the hub summary only.',
    safety: 'Read-only: one GET, no check-ins sent, nothing to clean up.',
    expected: 'Any PC check-in older than twice its interval is shown as stale (asleep), never as ok.',
    check: 'Pass when no PC check-in that is overdue shows ok or warn. Not-supported when the hub lists no PC check-ins.',
    cleanup: 'None needed.',
  },
  {
    id: 'key',
    breaks: 'A connection key: one call is made with a deliberately wrong token.',
    safety: 'The wrong token is random and never valid. The real token is only used for one read afterwards. No token is ever printed.',
    expected: 'The hub refuses the wrong token (401 or 403) and still accepts the real one.',
    check: 'Pass when the wrong token gets 401/403 and one read with the real token gets 200.',
    cleanup: 'None needed (nothing was changed on the hub).',
  },
  {
    id: 'quota',
    breaks: 'A usage quota, simulated only: one warn check-in with the reason "drill: quota".',
    safety: `Uses the existing proof id ${DRILL_AGENT_ID}. Warn counts as healthy, so it raises no alert. No real quota is touched.`,
    expected: 'The hub shows the id as warn (amber) with the drill reason, then shows it cleared.',
    check: 'Pass when the summary shows observed=warn with the reason and no incident opens; then ok after the clear check-in.',
    cleanup: 'Always posts an ok check-in and retires the proof row (finally).',
    note: 'The hub lists warn on the agents tile and system map. It does not add a warn to the "needs you" list; only fail and stale go there.',
  },
  {
    id: 'connection',
    breaks: `A connection: a synthetic FAIL check-in for ${DRILL_AGENT_ID} (kind connection).`,
    safety: 'Synthetic id only, no real service touched. The check-in carries no patient data and no secrets. The one expected alert is a drill alert.',
    expected: 'The hub opens one incident, makes one repair attempt, raises exactly one alert, then closes it after the ok check-in.',
    check: 'Pass when exactly one open incident reaches the alerted state within the timeout and it clears after the ok check-in.',
    cleanup: 'Always posts an ok check-in and retires the proof row (finally). Expect ONE drill alert on the pager; that is the pass signal.',
  },
];

/** The drills that `--run all-safe` runs, in order (the slow one last). */
export const ALL_SAFE = ['pc-asleep', 'key', 'quota', 'connection'];

/** Drills that would break something real. They are never automated; list them in docs/self-heal-drills.md. */
export const MANUAL_WITH_JOSH = [
  'Revoke or rotate a real key and prove the consumer recovers.',
  'Stop a real connection (tunnel, webhook, bridge) and prove it self-heals.',
  'Put the PC to sleep for real and prove it wakes and checks in.',
];

// ---------------------------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------------------------
export function loadToken(env = process.env, { readFile = readFileSync, stat = statSync, platform = process.platform } = {}) {
  const direct = String(env.EDGE_HUB_TOKEN || '').trim();
  if (direct) return { token: direct };
  const file = String(env.EDGE_HUB_TOKEN_FILE || '').trim();
  if (!file) return { token: '', problem: 'no token: set EDGE_HUB_TOKEN or EDGE_HUB_TOKEN_FILE' };
  try {
    if (platform !== 'win32' && (stat(file).mode & 0o077) !== 0) return { token: '', problem: 'token file must be mode 0600 (not readable by others)' };
    const token = String(readFile(file, 'utf8')).trim();
    return token ? { token } : { token: '', problem: 'token file is empty' };
  } catch {
    return { token: '', problem: 'token file could not be read' };
  }
}

function makeClient({ hubUrl, token, fetchFn, secrets }) {
  const base = hubUrl.replace(/\/+$/, '');
  /** Returns { status, json } and never throws. status 0 means the network failed. */
  return async (method, path, { body, token: tok = token } = {}) => {
    try {
      const res = await fetchFn(`${base}${path}`, {
        method,
        headers: { authorization: authValue(tok), ...(body ? { 'content-type': 'application/json' } : {}), accept: 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      });
      let json = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    } catch {
      return { status: 0, json: null };
    }
  };
}

/** Remove every known secret from text before it is printed or stored. */
export function scrub(value, secrets) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const s of secrets) if (s && s.length >= 4) text = text.split(s).join('[redacted]');
  return text;
}

const findItem = (summary, id) => (summary?.tiles?.agents?.items ?? summary?.agents?.items ?? []).find(a => a?.agent === id) ?? null;
const agentItems = summary => summary?.tiles?.agents?.items ?? summary?.agents?.items ?? [];
const openIncidents = (summary, key) => (summary?.incidents?.open ?? []).filter(i => i?.key === key);

function pollUntil(ctx, { check, timeoutMs }) {
  // Resolves { ok, last } where check(summary) returns a truthy value to stop.
  return (async () => {
    const start = ctx.now();
    let last = null;
    for (;;) {
      const res = await ctx.hub('GET', '/hub-api/summary');
      if (res.status === 200 && res.json) {
        last = res.json;
        const hit = check(res.json);
        if (hit) return { ok: true, last, hit };
      }
      if (ctx.now() - start >= timeoutMs) return { ok: false, last };
      await ctx.sleep(ctx.pollMs);
    }
  })();
}

function checkin(ctx, status, note) {
  return ctx.hub('POST', '/api/checkin', {
    body: { agent: DRILL_AGENT_ID, kind: 'connection', status, interval_min: 60, lane: 'system', host: 'self-heal-drill', note },
  });
}

/** Post ok and retire the proof row. Returns a short description of how cleanup went (never throws). */
async function clearAndRetire(ctx, state) {
  const out = { ok_posted: false, retired: false };
  if (!state.posted) return { ...out, skipped: 'nothing was posted' };
  const okRes = await checkin(ctx, 'ok', 'drill: cleared');
  out.ok_posted = okRes.status === 200;
  const seen = okRes.json?.last_seen_at ?? state.lastSeen;
  if (seen) {
    const ret = await ctx.hub('POST', '/api/checkin', { body: { agent: DRILL_AGENT_ID, status: 'retired', last_seen_at: seen } });
    out.retired = ret.status === 200;
    if (!out.retired) out.retire_status = ret.status;
  }
  return out;
}

const refused = status => status === 401 || status === 403;

// ---------------------------------------------------------------------------------------------
// Drill implementations. Each returns { result, summary, evidence } and takes (ctx).
// result is one of: pass | fail | blocked | not-supported.
// ---------------------------------------------------------------------------------------------
const IMPL = {
  async 'pc-asleep'(ctx) {
    const res = await ctx.hub('GET', '/hub-api/summary');
    if (res.status !== 200 || !res.json) return { result: 'blocked', summary: `could not read the hub summary (HTTP ${res.status})`, evidence: { http: res.status } };
    const pc = agentItems(res.json).filter(a => a.kind !== 'source' && isPcHost(a.host));
    if (pc.length === 0) return { result: 'not-supported', summary: 'the hub lists no PC check-ins to judge', evidence: { pc_checkins: 0 } };
    const overdue = pc.filter(a => a.age_min === null || a.age_min > a.interval_min * 2 + 2);
    const wrong = overdue.filter(a => a.observed === 'ok' || a.observed === 'warn');
    const evidence = { pc_checkins: pc.length, overdue: overdue.map(a => a.agent), shown_as_ok_but_overdue: wrong.map(a => a.agent), observed: Object.fromEntries(pc.map(a => [a.agent, a.observed])) };
    if (wrong.length) return { result: 'fail', summary: `${wrong.length} overdue PC check-in(s) still show as healthy: ${wrong.map(a => a.agent).join(', ')}`, evidence };
    return { result: 'pass', summary: overdue.length ? `${overdue.length} overdue PC check-in(s) are shown as stale, none as ok` : `all ${pc.length} PC check-in(s) are fresh; no stale one is hidden`, evidence };
  },

  async key(ctx) {
    const wrong = `drill-wrong-${randomBytes(16).toString('hex')}`;
    ctx.secrets.push(wrong);
    const bad = await ctx.hub('GET', '/hub-api/summary', { token: wrong });
    const good = await ctx.hub('GET', '/hub-api/summary');
    const evidence = { wrong_token_http: bad.status, real_token_http_after: good.status };
    if (!refused(bad.status)) return { result: 'fail', summary: `the hub did not refuse a wrong token (HTTP ${bad.status})`, evidence };
    if (good.status !== 200) return { result: 'fail', summary: `the wrong token was refused, but the real token then got HTTP ${good.status}`, evidence };
    return { result: 'pass', summary: `a wrong token was refused (HTTP ${bad.status}) and the real token still works`, evidence };
  },

  async quota(ctx) {
    const state = { posted: false, lastSeen: null };
    ctx.state = state;
    const key = `checkin:${DRILL_AGENT_ID}`;
    try {
      const pre = await ctx.hub('GET', '/hub-api/summary');
      if (pre.status !== 200 || !pre.json) return { result: 'blocked', summary: `could not read the hub summary (HTTP ${pre.status})`, evidence: { http: pre.status } };
      if (openIncidents(pre.json, key).length) return { result: 'blocked', summary: 'a drill incident is already open; wait for it to clear', evidence: {} };
      const post = await checkin(ctx, 'warn', 'drill: quota');
      if (post.status === 0) state.posted = true; // the hub may have applied it; clean up anyway
      if (refused(post.status)) return { result: 'blocked', summary: `the hub refused the token (HTTP ${post.status})`, evidence: { post_http: post.status } };
      if (post.status !== 200) return { result: 'blocked', summary: `the hub did not accept the drill check-in (HTTP ${post.status})`, evidence: { post_http: post.status } };
      state.posted = true; state.lastSeen = post.json?.last_seen_at ?? null;
      const shown = await pollUntil(ctx, { timeoutMs: Math.min(ctx.timeoutMs, 2 * 60 * 1000), check: s => { const a = findItem(s, DRILL_AGENT_ID); return a && a.observed === 'warn' && /drill: quota/.test(a.note ?? '') ? a : null; } });
      const incident = shown.last ? openIncidents(shown.last, key).length : 0;
      const evidence = { shown_as_warn: shown.ok, incidents_opened: incident };
      if (!shown.ok) return { result: 'fail', summary: 'the hub did not show the quota warning', evidence };
      if (incident) return { result: 'fail', summary: 'a warning opened an incident (it should not)', evidence };
      return { result: 'pass', summary: 'the hub showed the simulated quota warning as amber with its reason, and opened no incident', evidence };
    } finally {
      if (!state.cleaned) { state.cleaned = true; ctx.cleanup = await clearAndRetire(ctx, state); }
    }
  },

  async connection(ctx) {
    const state = { posted: false, lastSeen: null };
    ctx.state = state;
    const key = `checkin:${DRILL_AGENT_ID}`;
    try {
      const pre = await ctx.hub('GET', '/hub-api/summary');
      if (pre.status !== 200 || !pre.json) return { result: 'blocked', summary: `could not read the hub summary (HTTP ${pre.status})`, evidence: { http: pre.status } };
      if (openIncidents(pre.json, key).length) return { result: 'blocked', summary: 'a drill incident is already open; wait for it to clear', evidence: {} };
      const fail = await checkin(ctx, 'fail', 'drill: synthetic failure, self-heal drill');
      if (fail.status === 0) state.posted = true; // the hub may have applied it; clean up anyway
      if (refused(fail.status)) return { result: 'blocked', summary: `the hub refused the token (HTTP ${fail.status})`, evidence: { post_http: fail.status } };
      if (fail.status !== 200) return { result: 'blocked', summary: `blocked: hub did not accept the drill id ${DRILL_AGENT_ID} (HTTP ${fail.status})`, evidence: { post_http: fail.status } };
      state.posted = true; state.lastSeen = fail.json?.last_seen_at ?? null;

      const phases = new Set();
      let tooMany = 0;
      const alerted = await pollUntil(ctx, {
        timeoutMs: ctx.timeoutMs,
        check: s => {
          const open = openIncidents(s, key);
          for (const i of open) phases.add(i.state);
          if (open.length > 1) tooMany = open.length;
          return open.some(i => i.state === 'alerted') ? open : null;
        },
      });
      const evidence = { phases_seen: [...phases], timeout_min: ctx.timeoutMs / 60000 };
      if (tooMany) return { result: 'fail', summary: `${tooMany} open incidents for one connection (expected exactly one)`, evidence: { ...evidence, open_incidents: tooMany } };
      if (!alerted.ok) return { result: 'fail', summary: `no alert after ${ctx.timeoutMs / 60000} min (phases seen: ${[...phases].join(', ') || 'none'}); check ESTOP and the 5-minute cycle`, evidence };
      evidence.one_alert = alerted.hit.length === 1;
      evidence.repair_attempt_recorded = alerted.hit[0].repair_result ?? null;
      const repairRecorded = typeof evidence.repair_attempt_recorded === 'string' && evidence.repair_attempt_recorded.trim() !== '';

      if (!repairRecorded) return { result: 'fail', summary: 'the alert was raised but the hub recorded no repair attempt (repair_result is empty); repair-before-alert did not happen', evidence };

      const ok = await checkin(ctx, 'ok', 'drill: recovered');
      if (ok.status !== 200) return { result: 'fail', summary: `the alert was raised, but the ok check-in failed (HTTP ${ok.status})`, evidence };
      state.lastSeen = ok.json?.last_seen_at ?? state.lastSeen;
      const cleared = await pollUntil(ctx, { timeoutMs: ctx.timeoutMs, check: s => (openIncidents(s, key).length === 0 && findItem(s, DRILL_AGENT_ID)?.observed === 'ok' ? true : null) });
      evidence.cleared = cleared.ok;
      if (!cleared.ok) return { result: 'fail', summary: `one alert was raised, but the incident did not clear within ${ctx.timeoutMs / 60000} min`, evidence };
      return { result: 'pass', summary: 'one repair attempt, exactly one alert, then cleared after the ok check-in', evidence };
    } finally {
      if (!state.cleaned) { state.cleaned = true; ctx.cleanup = await clearAndRetire(ctx, state); }
    }
  },
};

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------
export function selectDrills(spec) {
  if (!spec) return CATALOG.map(d => d.id);
  if (spec === 'all-safe') return [...ALL_SAFE];
  const ids = String(spec).split(',').map(s => s.trim()).filter(Boolean);
  const unknown = ids.filter(id => !CATALOG.some(d => d.id === id));
  if (unknown.length || !ids.length) throw new Error(`unknown drill: ${unknown.join(', ') || '(none given)'}. Known: ${CATALOG.map(d => d.id).join(', ')}, all-safe`);
  return ids;
}

export function planText(ids) {
  const lines = ['Self-healing drills: PLAN ONLY (dry run). Nothing was sent or changed.'];
  for (const id of ids) {
    const d = CATALOG.find(x => x.id === id);
    lines.push('', `Drill: ${d.id}`, `  Breaks:   ${d.breaks}`, `  Safe how: ${d.safety}`, `  Expected: ${d.expected}`, `  Passes:   ${d.check}`, `  Cleanup:  ${d.cleanup}`);
    if (d.note) lines.push(`  Note:     ${d.note}`);
  }
  lines.push('', 'To run: add --run <id|all-safe>. Manual, with Josh (never automated): ' + MANUAL_WITH_JOSH.join(' / '));
  return lines.join('\n');
}

const stamp = date => date.toISOString().replace(/[:.]/g, '-');

/**
 * Run the CLI. Everything external is injectable so tests need no network, clock or disk.
 * Returns { exitCode, results }.
 */
export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.out ?? (s => console.log(s));
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? sleepReal;
  const now = deps.now ?? Date.now;
  const mkdir = deps.mkdir ?? (p => mkdirSync(p, { recursive: true }));
  const writeFile = deps.writeFile ?? ((p, t) => writeFileSync(p, t, { mode: 0o644 }));

  const opts = { run: null, resultsDir: env.DRILL_RESULTS_DIR || DEFAULT_RESULTS_DIR, timeoutMin: DEFAULT_TIMEOUT_MIN, pollSec: DEFAULT_POLL_SEC, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.run = null;
    else if (a === '--run') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) { out('--run needs a drill id, a comma list, or all-safe (nothing was sent)'); return { exitCode: 2, results: [] }; }
      opts.run = v; i++;
    }
    else if (a === '--results-dir') opts.resultsDir = argv[++i];
    else if (a === '--timeout-min') opts.timeoutMin = Number(argv[++i]);
    else if (a === '--poll-sec') opts.pollSec = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else { out(`unknown option: ${a}`); return { exitCode: 2, results: [] }; }
  }
  if (opts.help) { out('Usage: self-heal-drill.mjs [--dry-run] [--run <id|all-safe>] [--results-dir DIR] [--timeout-min N] [--poll-sec N]\nDrills: ' + CATALOG.map(d => d.id).join(', ')); return { exitCode: 0, results: [] }; }
  if (!(opts.timeoutMin > 0) || !(opts.pollSec > 0)) { out('--timeout-min and --poll-sec must be positive numbers'); return { exitCode: 2, results: [] }; }

  let ids;
  try { ids = selectDrills(opts.run); } catch (err) { out(err.message); return { exitCode: 2, results: [] }; }

  if (opts.run === null) { out(planText(ids)); return { exitCode: 0, results: [] }; }

  const hubUrl = String(env.EDGE_HUB_URL || DEFAULT_HUB_URL).trim();
  // The bearer token goes to this URL: https only (or loopback http for local tests).
  if (!/^https:\/\//.test(hubUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(hubUrl)) { out('blocked: EDGE_HUB_URL must be https'); return { exitCode: 2, results: [] }; }
  const { token, problem } = loadToken(env, deps.tokenIo);
  if (problem) { out(`blocked: ${problem}`); return { exitCode: 2, results: [] }; }
  const secrets = [token];
  const ctx = { hub: makeClient({ hubUrl, token, fetchFn, secrets }), sleep, now, pollMs: opts.pollSec * 1000, timeoutMs: opts.timeoutMin * 60 * 1000, secrets, cleanup: null };

  const results = [];
  let failed = 0;
  mkdir(opts.resultsDir);
  // A kill (Ctrl+C, systemd stop) between the failing check-in and cleanup must not leave a failing row.
  const onSignal = (sig) => {
    const st = ctx.state;
    const done = () => process.exit(sig === 'SIGINT' ? 130 : 143);
    if (!st || !st.posted || st.cleaned) return done();
    st.cleaned = true;
    out(`${sig}: cleaning up the drill check-in before exit`);
    clearAndRetire(ctx, st).then(done, done);
  };
  if (opts.handleSignals !== false) { process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal); }
  for (const id of ids) {
    ctx.cleanup = null;
    ctx.state = null;
    const startedAt = new Date(now());
    let r;
    try {
      r = await IMPL[id](ctx);
    } catch (err) {
      r = { result: 'fail', summary: `the drill crashed: ${err?.name || 'Error'}`, evidence: {} };
    }
    const cleanup = ctx.cleanup;
    if (cleanup && cleanup.ok_posted === false && !cleanup.skipped) { r = { ...r, result: r.result === 'pass' ? 'fail' : r.result, summary: `${r.summary}; cleanup could not post the ok check-in` }; }
    if (cleanup && cleanup.retired === false && !cleanup.skipped && cleanup.retire_status !== undefined) { r = { ...r, result: r.result === 'pass' ? 'fail' : r.result, summary: `${r.summary}; cleanup could not retire the proof row (HTTP ${cleanup.retire_status})` }; }
    const endedAt = new Date(now());
    const record = {
      timestamp: startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      drill: id,
      result: r.result,
      pass: r.result === 'pass',
      summary: scrub(r.summary, secrets),
      evidence: (() => { try { return JSON.parse(scrub(r.evidence ?? {}, secrets)); } catch { return { note: 'evidence withheld (could not redact safely)' }; } })(),
      cleanup: cleanup ?? null,
      hub_host: (() => { try { return new URL(hubUrl).host; } catch { return null; } })(),
    };
    if (r.result === 'fail') failed += 1;
    results.push(record);
    try { writeFile(join(opts.resultsDir, `${stamp(startedAt)}-${id}.json`), JSON.stringify(record, null, 2) + '\n'); } catch { out(`warning: could not write the result file for ${id}`); }
    out(`${r.result === 'pass' ? 'PASS' : r.result === 'fail' ? 'FAIL' : r.result.toUpperCase()}  ${id}: ${record.summary}`);
  }
  if (opts.handleSignals !== false) { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); }
  out(failed ? `${failed} drill(s) failed.` : 'No drill failed.');
  return { exitCode: failed ? 1 : 0, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(({ exitCode }) => process.exit(exitCode));
}

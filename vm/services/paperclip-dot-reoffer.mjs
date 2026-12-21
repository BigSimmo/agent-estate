#!/usr/bin/env node
// Dot re-offer service. Run by paperclip-dot-reoffer.timer every 3 minutes with --apply (default is a dry run).
//  A) Dot run failed with error code dot_offer_unaccepted (finished within LOOKBACK minutes): Paperclip never retries it, so comment on the issue to wake Dot with a fresh offer.
//  B) Dot run still `running` after STALL_MIN minutes: cancel it, then treat like A.
// At most MAX re-offers per issue (marker `[dot-reoffer N/MAX]`), then one `[dot-reoffer exhausted]` note.
// Skips: ESTOP active, issue done/cancelled/blocked/in_review, issue no longer assigned to Dot, Dot already queued/running on it.
// Logs ids, counts and decisions only (never comment bodies or task text). Unreadable run feed: change nothing, exit 0.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { readEstop, TERMINAL_ISSUE_STATUSES } from './paperclip-ops-common.mjs';

export const DEFAULT_DOT_AGENT_ID = '9237e699-fa45-4fe1-97db-5ca0d5aec812';
export const DEFAULT_LOOKBACK_MIN = 60;
export const DEFAULT_STALL_MIN = 45;
export const DEFAULT_MAX = 3;
export const RUN_FEED_LIMIT = 200;
export const MISSED_CODE = 'dot_offer_unaccepted';
export const EXHAUSTED_MARKER = '[dot-reoffer exhausted]';
const SKIP_STATUSES = new Set([...TERMINAL_ISSUE_STATUSES, 'blocked', 'in_review']);
const MARKER_RE = /\[dot-reoffer (\d+)\/\d+\]/g;
const REQUEST_TIMEOUT_MS = 15_000;

function parseInt0(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function settings(env = process.env) {
  const agent = String(env?.PAPERCLIP_DOT_AGENT_ID || '').trim();
  return {
    dotAgentId: /^[0-9a-fA-F-]{8,64}$/.test(agent) ? agent : DEFAULT_DOT_AGENT_ID,
    lookbackMin: parseInt0(env?.PAPERCLIP_DOT_REOFFER_LOOKBACK_MIN, DEFAULT_LOOKBACK_MIN, 1, 10_080),
    stallMin: parseInt0(env?.PAPERCLIP_DOT_STALL_MIN, DEFAULT_STALL_MIN, 1, 10_080),
    max: parseInt0(env?.PAPERCLIP_DOT_REOFFER_MAX, DEFAULT_MAX, 1, 20),
  };
}

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };

export function normaliseRun(run) {
  const snap = pick(run, 'contextSnapshot', 'context_snapshot');
  return {
    id: pick(run, 'id'),
    agentId: pick(run, 'agentId', 'agent_id'),
    status: String(pick(run, 'status') ?? '').toLowerCase(),
    errorCode: pick(run, 'errorCode', 'error_code'),
    issueId: pick(run, 'issueId', 'issue_id') ?? pick(snap, 'issueId', 'issue_id'),
    createdMs: ms(pick(run, 'createdAt', 'created_at')),
    startedMs: ms(pick(run, 'startedAt', 'started_at')),
    finishedMs: ms(pick(run, 'finishedAt', 'finished_at')),
    updatedMs: ms(pick(run, 'updatedAt', 'updated_at')),
  };
}

const asArray = (json, key) => (Array.isArray(json) ? json : Array.isArray(json?.[key]) ? json[key] : null);

/** Pure: classify Dot's runs into missed offers and stalled runs. */
export function classifyRuns(rawRuns, cfg, nowMs) {
  const runs = rawRuns.map(normaliseRun).filter((r) => r.id && r.agentId === cfg.dotAgentId);
  const missed = [];
  const stalled = [];
  for (const r of runs) {
    if (!r.issueId) continue;
    if (r.status === 'failed' && r.errorCode === MISSED_CODE) {
      const end = r.finishedMs ?? r.updatedMs ?? r.createdMs;
      if (end !== null && nowMs - end <= cfg.lookbackMin * 60_000 && end <= nowMs + 60_000) missed.push(r);
    } else if (r.status === 'running') {
      const start = r.startedMs ?? r.createdMs;
      if (start !== null && nowMs - start > cfg.stallMin * 60_000) stalled.push(r);
    }
  }
  return { runs, missed, stalled };
}

export function countMarkers(comments) {
  let count = 0;
  let exhausted = false;
  let latestMarkerMs = null;
  for (const c of comments) {
    const body = String(pick(c, 'body', 'content') ?? '');
    const hits = [...body.matchAll(MARKER_RE)].length;
    const isEx = body.includes(EXHAUSTED_MARKER);
    if (hits) {
      count += hits;
      const t = ms(pick(c, 'createdAt', 'created_at'));
      if (t !== null && (latestMarkerMs === null || t > latestMarkerMs)) latestMarkerMs = t;
    }
    if (isEx) exhausted = true;
  }
  return { count, exhausted, latestMarkerMs };
}

export function reofferText(n, max, stalled) {
  const why = stalled ? 'stalled' : 'missed the pickup window';
  return `Written by the Dot re-offer service (automation), not josh's own words. Dot ${why}, so this task is being offered to Dot again. [dot-reoffer ${n}/${max}]`;
}

export function exhaustedText(max) {
  return `Written by the Dot re-offer service (automation), not josh's own words. Dot has been offered this task ${max} times without picking it up, so it needs a person or another agent. ${EXHAUSTED_MARKER}`;
}

/**
 * One pass. `api(method, path, body)` resolves { statusCode, json }.
 * Returns a report; never throws for per-issue API errors.
 */
export async function reofferOnce({ api, env = process.env, apply = false, nowMs = Date.now(), log = () => {}, estop = readEstop, companyId } = {}) {
  const report = { estop: false, feed: false, commented: [], exhausted: [], cancelled: [], skipped: [], errors: 0 };
  const cfg = settings(env);
  const stop = estop();
  if (stop?.active) { report.estop = true; log('ESTOP active; nothing changed'); return report; }
  const company = companyId ?? env?.PAPERCLIP_COMPANY_ID ?? '';
  if (!company) { log('PAPERCLIP_COMPANY_ID not set; nothing changed'); return report; }

  let feed;
  try {
    const res = await api('GET', `/api/companies/${encodeURIComponent(company)}/heartbeat-runs?agentId=${encodeURIComponent(cfg.dotAgentId)}&limit=${RUN_FEED_LIMIT}`);
    feed = res?.statusCode === 200 ? asArray(res.json, 'runs') : null;
  } catch { feed = null; }
  if (!feed) { log('run feed unreadable; nothing changed'); return report; }
  report.feed = true;

  const { runs, missed, stalled } = classifyRuns(feed, cfg, nowMs);
  const byIssue = new Map();
  const entry = (id) => { if (!byIssue.has(id)) byIssue.set(id, { missed: [], stalled: [] }); return byIssue.get(id); };
  for (const r of missed) entry(r.issueId).missed.push(r);
  for (const r of stalled) entry(r.issueId).stalled.push(r);
  log(`candidates: ${missed.length} missed, ${stalled.length} stalled, ${byIssue.size} issues, apply=${apply}`);

  for (const [issueId, { missed: m, stalled: s }] of byIssue) {
    const skip = (reason) => { report.skipped.push({ issueId, reason }); log(`issue ${issueId}: skip ${reason}`); };
    try {
      const ir = await api('GET', `/api/issues/${encodeURIComponent(issueId)}`);
      const issue = ir?.statusCode === 200 ? ir.json : null;
      if (!issue) { report.errors++; skip('issue_unreadable'); continue; }
      const status = String(pick(issue, 'status') ?? '').toLowerCase();
      if (SKIP_STATUSES.has(status)) { skip(`status_${status}`); continue; }
      if (pick(issue, 'assigneeAgentId', 'assignee_agent_id') !== cfg.dotAgentId) { skip('not_assigned_to_dot'); continue; }
      const stalledIds = new Set(s.map((r) => r.id));
      const active = runs.filter((r) => r.issueId === issueId && (r.status === 'queued' || r.status === 'running') && !stalledIds.has(r.id));
      if (active.length) { skip('dot_already_active'); continue; }
      const triggerMs = Math.max(0, ...m.map((r) => r.finishedMs ?? r.updatedMs ?? r.createdMs ?? 0));
      // A newer Dot run on this issue means a fresh offer already exists (covers our own earlier re-offer).
      const newer = runs.some((r) => r.issueId === issueId && !stalledIds.has(r.id) && !m.includes(r) &&
        (r.createdMs ?? r.startedMs ?? 0) > triggerMs && m.length > 0);
      if (newer) { skip('newer_run_exists'); continue; }

      const cr = await api('GET', `/api/issues/${encodeURIComponent(issueId)}/comments`);
      const comments = cr?.statusCode === 200 ? asArray(cr.json, 'comments') : null;
      if (!comments) { report.errors++; skip('comments_unreadable'); continue; }
      const { count, exhausted, latestMarkerMs } = countMarkers(comments);
      if (exhausted) { skip('already_exhausted'); continue; }
      if (m.length && latestMarkerMs !== null && latestMarkerMs >= triggerMs) { skip('recently_reoffered'); continue; }

      if (s.length) {
        for (const run of s) {
          if (!apply) { log(`issue ${issueId}: would cancel stalled run ${run.id}`); continue; }
          const c = await api('POST', `/api/heartbeat-runs/${encodeURIComponent(run.id)}/cancel`, {});
          if (c?.statusCode >= 200 && c.statusCode < 300) { report.cancelled.push(run.id); log(`issue ${issueId}: cancelled stalled run ${run.id}`); }
          else { report.errors++; log(`issue ${issueId}: cancel failed for run ${run.id} (${c?.statusCode})`); throw Object.assign(new Error('cancel_failed'), { handled: true }); }
        }
      }

      if (count >= cfg.max) {
        if (!apply) { log(`issue ${issueId}: would post exhausted note (${count}/${cfg.max})`); continue; }
        const p = await api('POST', `/api/issues/${encodeURIComponent(issueId)}/comments`, { body: exhaustedText(cfg.max) });
        if (p?.statusCode >= 200 && p.statusCode < 300) { report.exhausted.push(issueId); log(`issue ${issueId}: posted exhausted note`); }
        else { report.errors++; log(`issue ${issueId}: exhausted note failed (${p?.statusCode})`); }
        continue;
      }
      const n = count + 1;
      if (!apply) { log(`issue ${issueId}: would re-offer ${n}/${cfg.max}${s.length ? ' (stalled)' : ''}`); continue; }
      const p = await api('POST', `/api/issues/${encodeURIComponent(issueId)}/comments`, { body: reofferText(n, cfg.max, s.length > 0 && m.length === 0) });
      if (p?.statusCode >= 200 && p.statusCode < 300) { report.commented.push({ issueId, n }); log(`issue ${issueId}: re-offered ${n}/${cfg.max}`); }
      else { report.errors++; log(`issue ${issueId}: re-offer failed (${p?.statusCode})`); }
    } catch (e) {
      if (!e?.handled) report.errors++;
      log(`issue ${issueId}: error ${e?.handled ? 'handled' : String(e?.message ?? 'unknown').slice(0, 80)}; continuing`);
    }
  }
  return report;
}

function httpJson(host, port, method, reqPath, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const h = { ...headers };
    if (payload !== null) { h['content-type'] = 'application/json; charset=utf-8'; h['content-length'] = String(Buffer.byteLength(payload)); }
    const req = http.request({ hostname: host, port, method, path: reqPath, headers: h, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }, (res) => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ statusCode: res.statusCode || 500, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export function makeApi(env = process.env) {
  const host = '127.0.0.1';
  const port = Number(env?.PAPERCLIP_PORT) || 3101;
  const writerKey = env?.PAPERCLIP_SWEEPER_WRITER_KEY;
  const readKey = env?.PAPERCLIP_AUTOMATION_KEY ?? 'automation-key';
  return (method, route, body = null) => {
    const key = method === 'GET' ? (writerKey || readKey) : writerKey;
    if (!key) return Promise.resolve({ statusCode: 401, json: null });
    return httpJson(host, port, method, route, { authorization: `Bearer ${key}` }, body);
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes('--apply');
  const log = (m) => console.log(`[dot-reoffer] ${m}`);
  log(apply ? 'mode=apply' : 'mode=dry-run');
  try {
    await reofferOnce({ api: makeApi(env), env, apply, log });
  } catch (e) {
    log(`unexpected error: ${String(e?.message ?? 'unknown').slice(0, 80)}; nothing more done`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}

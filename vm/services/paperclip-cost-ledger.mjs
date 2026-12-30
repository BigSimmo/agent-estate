// Cost-per-task ledger. Records model tier, token spend, duration and outcome (done/cancelled)
// per Paperclip run so routine triage can route to cheaper models. Tokens and timings only:
// no prompt, reply, title or patient text is stored.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_LEDGER_PATH = '/var/lib/paperclip-cost/ledger.jsonl';
export const TRIAGE_WORDS = ['triage', 'review', 'status', 'hygiene', 'digest', 'brief'];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'done']);

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const count = (v) => {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

export function modelTier(model) {
  const m = String(model ?? '').toLowerCase();
  if (!m) return 'unknown';
  if (/(haiku|luna|mini|flash|light|fast|small)/.test(m)) return 'light';
  if (/(opus|sol|ultra|max|heavy)/.test(m)) return 'heavy';
  return 'default';
}

export function taskKind(issue) {
  const tokens = new Set(`${issue?.title ?? ''} ${issue?.kvLabels?.kind ?? ''}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return TRIAGE_WORDS.some((w) => tokens.has(w)) ? 'triage' : 'work';
}

export function runRecord(run, { issue, agent } = {}) {
  if (!run?.id) return null;
  const started = Date.parse(run.startedAt || run.createdAt || '');
  const finished = Date.parse(run.finishedAt || run.endedAt || run.updatedAt || '');
  const usage = run.usageJson || run.usage || {};
  const model = usage.model || run.model || run.adapterConfig?.model || agent?.adapterConfig?.model || null;
  const input = count(usage.inputTokens ?? usage.input_tokens ?? run.inputTokens);
  const cached = count(usage.cachedInputTokens ?? usage.cached_input_tokens ?? run.cachedInputTokens);
  const output = count(usage.outputTokens ?? usage.output_tokens ?? run.outputTokens);
  const outcome = issue?.status === 'done' || issue?.status === 'cancelled' ? issue.status
    : TERMINAL.has(run.status) ? (run.status === 'succeeded' ? 'done' : run.status) : run.status;
  return {
    v: 1,
    runId: run.id,
    issueId: run.issueId || run.contextSnapshot?.issueId || issue?.id || null,
    identifier: issue?.identifier || null,
    agentId: run.agentId || agent?.id || null,
    agent: agent?.name || null,
    model,
    tier: modelTier(model),
    kind: taskKind(issue),
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    tokens: input + cached + output,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : null,
    outcome: outcome || null,
    finishedAt: Number.isFinite(finished) ? new Date(finished).toISOString() : null,
  };
}

export function readLedger(path = DEFAULT_LEDGER_PATH) {
  if (!path || !existsSync(path) || !statSync(path).isFile()) return [];
  const rows = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a corrupt line */ }
  }
  return rows;
}

export function appendRecords(path, records) {
  if (!path || !records.length) return 0;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  return records.length;
}

export function summarizeLedger(rows) {
  const by = new Map();
  for (const row of rows) {
    const key = `${row.kind || 'work'}|${row.tier || 'unknown'}`;
    const cur = by.get(key) ?? { kind: row.kind || 'work', tier: row.tier || 'unknown', runs: 0, tokens: 0, done: 0, cancelled: 0, durationMs: 0, timed: 0 };
    cur.runs += 1;
    cur.tokens += count(row.tokens);
    if (row.outcome === 'done') cur.done += 1;
    if (row.outcome === 'cancelled') cur.cancelled += 1;
    if (finite(row.durationMs)) { cur.durationMs += row.durationMs; cur.timed += 1; }
    by.set(key, cur);
  }
  return [...by.values()].map((r) => ({ ...r, doneRate: r.runs ? r.done / r.runs : 0, meanDurationMs: r.timed ? Math.round(r.durationMs / r.timed) : null }));
}

/** Prefer the light tier for triage when it finishes at least as often as the default tier. */
export function preferLightForTriage(summary, { minRuns = 5 } = {}) {
  const light = summary.find((r) => r.kind === 'triage' && r.tier === 'light');
  const base = summary.find((r) => r.kind === 'triage' && r.tier === 'default');
  if (!light || light.runs < minRuns) return false;
  if (!base || base.runs < minRuns) return light.doneRate >= 0.6;
  return light.doneRate + 0.05 >= base.doneRate;
}

export function chooseModelRole({ kind, summary } = {}) {
  return kind === 'triage' && preferLightForTriage(summary || []) ? 'light' : 'default';
}

export async function runCostLedgerPass({ report, issues, agentsById, companyRuns, dryRun, options = {}, state, call }) {
  const path = options.costLedgerPath ?? process.env.PAPERCLIP_COST_LEDGER ?? DEFAULT_LEDGER_PATH;
  const out = report.costLedger = { path, recorded: 0, skipped: 0, preferLightTriage: false };
  const seen = new Set(state.costLedgerSeen ?? []);
  const issueById = new Map((issues || []).map((i) => [i.id, i]));
  const fresh = [];
  for (const run of Array.isArray(companyRuns) ? companyRuns : []) {
    if (!run?.id || seen.has(run.id) || !TERMINAL.has(run.status)) { out.skipped += 1; continue; }
    const issueId = run.issueId || run.contextSnapshot?.issueId;
    let issue = issueById.get(issueId);
    if (!issue && issueId && typeof call === 'function') {
      const res = await call('GET', `/api/issues/${encodeURIComponent(issueId)}`).catch(() => null);
      const body = res?.json?.issue ?? res?.json;
      if (res?.statusCode === 200 && body?.id === issueId) {
        issue = body;
        issueById.set(issueId, issue);
      }
    }
    const agent = agentsById?.get?.(run.agentId);
    const rec = runRecord(run, { issue, agent });
    if (!rec) { out.skipped += 1; continue; }
    fresh.push(rec);
  }
  if (!dryRun && fresh.length) {
    try {
      out.recorded = appendRecords(path, fresh);
      for (const rec of fresh) seen.add(rec.runId);
    } catch (err) {
      out.error = String(err?.message ?? err).slice(0, 80);
    }
  } else {
    out.recorded = 0;
    out.preview = fresh.length;
  }
  if (!dryRun) state.costLedgerSeen = [...seen].slice(-2000);
  const summary = summarizeLedger([...readLedger(path), ...(dryRun ? fresh : [])]);
  out.summary = summary;
  out.preferLightTriage = preferLightForTriage(summary);
  return out;
}

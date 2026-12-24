// One line on the task for each failed run: run id, exit code, times and machine. Fixed fields only, never log text.
//
// A comment can wake the assigned agent (and on some Paperclip builds reopen the task), so the lines go in the task
// document `sweeper-failed-runs`, as the 24-hour state line does. PAPERCLIP_FAILED_RUN_NOTES: on (default), report, off.
import { readEstop } from './paperclip-ops-common.mjs';
import { CLOUD_SEATS, PC_SEATS } from './paperclip-fallback-chooser.mjs';
import { handsOff, lower, runIdOf } from './paperclip-recovery-guards.mjs';

export const FAILED_RUNS_DOC = 'sweeper-failed-runs';
const HEADING = 'Failed runs, newest first (recorded by the sweeper):';
const LINE = /^- run=[\w-]+ exit=\S+ started=\S+ ended=\S+ machine=\S+$/;
const DAY_MS = 86400_000;
const MAX_TASKS = 10;
const MAX_LINES = 20;

export function failedRunNotesMode(options = {}, env = process.env) {
  const raw = lower(options.failedRunNotes ?? env.PAPERCLIP_FAILED_RUN_NOTES ?? 'on');
  if (/^(off|0|false|no)$/.test(raw)) return 'off';
  return raw === 'on' ? 'on' : 'report';
}

const when = (value) => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? new Date(at).toISOString() : 'unknown'; };
const endOf = (run) => run.finishedAt ?? run.completedAt ?? run.endedAt ?? run.updatedAt;

export function failedRunLine(run, agentName) {
  // Run rows rarely name the worker, so fall back to where that agent's seat normally runs.
  const worker = String(run.workerId ?? run.metadata?.workerId ?? '').replace(/[^\w.-]/g, '').slice(0, 40);
  const seat = PC_SEATS.has(lower(agentName)) ? 'pc-seat' : CLOUD_SEATS.has(lower(agentName)) ? 'cloud-seat' : 'unknown';
  const exit = /^-?\d{1,5}$/.test(String(run.exitCode ?? '')) ? run.exitCode : 'none';
  return `- run=${runIdOf(run)} exit=${exit} started=${when(run.startedAt)} ended=${when(endOf(run))} machine=${worker || seat}`;
}

export async function runFailedRunNotes({ report, issues, runsByIssue, agentsById, call, dryRun, writerKey, estopFile, nowMs, state, skipIds = new Set(), options = {} }) {
  const mode = failedRunNotesMode(options);
  if (mode === 'off') return;
  const out = report.failedRunNotes = { mode, due: [], recorded: [], failures: [] };
  const write = mode === 'on' && !dryRun;
  const seen = write ? (state.failedRunNotes ??= {}) : { ...(state.failedRunNotes ?? {}) };
  for (const [id, at] of Object.entries(seen)) if (nowMs - at > 2 * DAY_MS) delete seen[id];
  for (const issue of issues) {
    const runs = (runsByIssue.get(issue.id) ?? []).filter((r) => ['failed', 'timed_out'].includes(r.status) && /^[\w-]+$/.test(runIdOf(r) ?? '') &&
      !seen[runIdOf(r)] && nowMs - Date.parse(endOf(r) ?? r.startedAt ?? r.createdAt) < DAY_MS);
    if (!runs.length || skipIds.has(issue.id) || handsOff(issue, nowMs)) continue;
    if (out.due.length >= MAX_TASKS) break;
    out.due.push({ issueId: issue.id, runs: runs.map(runIdOf) });
    if (!write || !writerKey) continue;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    try {
      const read = await call('GET', route);
      const fresh = read.json?.issue ?? read.json;
      if (read.statusCode !== 200 || fresh?.id !== issue.id) throw new Error('issue_state_unavailable');
      if (['done', 'cancelled'].includes(fresh.status) || handsOff(fresh, nowMs)) continue;
      const found = await call('GET', `${route}/documents/${FAILED_RUNS_DOC}`);
      const doc = found.statusCode === 200 ? found.json : null;
      if (found.statusCode !== 404 && !doc?.latestRevisionId) throw new Error('document_unavailable');
      if (doc && (doc.lockedAt || !doc.body?.startsWith(HEADING))) throw new Error('document_not_ours');
      const kept = (doc?.body ?? '').split('\n').filter((line) => LINE.test(line));
      const added = runs.filter((r) => !kept.some((line) => line.startsWith(`- run=${runIdOf(r)} `)));
      if (added.length) {
        if (readEstop(estopFile).active) throw new Error('estop_active');
        const lines = [...added.map((r) => failedRunLine(r, agentsById.get(r.agentId)?.name)), ...kept].slice(0, MAX_LINES);
        // The revision makes this safe against another writer: a changed document is refused, not overwritten.
        const saved = await call('PUT', `${route}/documents/${FAILED_RUNS_DOC}`, { title: 'Failed runs', format: 'markdown',
          body: `${HEADING}\n${lines.join('\n')}`, baseRevisionId: doc?.latestRevisionId ?? null });
        if (!(saved.statusCode >= 200 && saved.statusCode < 300)) throw new Error(`HTTP ${saved.statusCode}`);
        out.recorded.push({ issueId: issue.id, runs: added.map(runIdOf) });
      }
      for (const r of runs) seen[runIdOf(r)] = nowMs;
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ issueId: issue.id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) break;
    }
  }
}

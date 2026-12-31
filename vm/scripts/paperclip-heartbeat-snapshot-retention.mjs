#!/usr/bin/env node
// Shrink old heartbeat_runs.context_snapshot values. Dry-run is the default.
// Keeps the lookup keys later reads use (issueId, taskId, taskKey, paperclipIssue id)
// and marks the row retained. Does not delete runs. Never prints secrets or snapshot bodies.
//
//   node paperclip-heartbeat-snapshot-retention.mjs
//   node paperclip-heartbeat-snapshot-retention.mjs --apply
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_KEEP_DAYS = 14;
export const FINISHED = Object.freeze(['succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted']);

export function keepDays(raw = process.env.PAPERCLIP_SNAPSHOT_KEEP_DAYS) {
  const n = Number(raw ?? DEFAULT_KEEP_DAYS);
  if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error('keep_days_out_of_range');
  return n;
}

export function candidateWhere(days) {
  const list = FINISHED.map((status) => `'${status}'`).join(', ');
  return `status IN (${list})
    AND finished_at IS NOT NULL
    AND finished_at < now() - interval '${days} days'
    AND context_snapshot IS NOT NULL
    AND coalesce(context_snapshot ->> 'estateRetained', '') <> 'true'`;
}

export function dryRunSql(days) {
  return `SELECT count(*)::text || ' ' || coalesce(sum(pg_column_size(context_snapshot)), 0)::text
    FROM heartbeat_runs WHERE ${candidateWhere(days)}`;
}

export function applySql(days) {
  return `UPDATE heartbeat_runs SET context_snapshot = jsonb_strip_nulls(jsonb_build_object(
      'issueId', context_snapshot ->> 'issueId',
      'taskId', context_snapshot ->> 'taskId',
      'taskKey', context_snapshot ->> 'taskKey',
      'paperclipIssue', CASE WHEN context_snapshot -> 'paperclipIssue' ->> 'id' IS NULL THEN NULL
        ELSE jsonb_build_object('id', context_snapshot -> 'paperclipIssue' ->> 'id') END,
      'estateRetained', 'true'
    )), updated_at = updated_at
    WHERE ${candidateWhere(days)}`;
}

export function redactDbText(text) {
  return String(text ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-db-url>')
    .replace(/password=\S+/gi, 'password=<redacted>')
    .slice(0, 500);
}

function psql(sql, env = process.env) {
  const bin = env.PAPERCLIP_PSQL || 'psql';
  const result = spawnSync(bin, ['-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
    encoding: 'utf8', timeout: 120_000, env,
  });
  if (result.status !== 0) throw new Error(redactDbText(result.stderr || result.stdout || 'psql_failed'));
  return result.stdout.trim();
}

export function runSnapshotRetention({ apply = false, days = keepDays(), query = psql } = {}) {
  const preview = query(dryRunSql(days));
  const [countText, bytesText] = preview.split(/\s+/);
  const report = {
    ok: true, apply, days,
    candidates: Number(countText) || 0,
    snapshotBytes: Number(bytesText) || 0,
  };
  if (!apply) return report;
  query(applySql(days));
  report.applied = true;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(runSnapshotRetention({ apply: process.argv.includes('--apply') })));
  } catch (error) {
    console.error(redactDbText(error?.message || error));
    process.exitCode = 1;
  }
}

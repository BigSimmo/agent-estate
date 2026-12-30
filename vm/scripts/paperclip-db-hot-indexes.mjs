#!/usr/bin/env node
// Report and, with --apply, create clash-safe indexes for Paperclip hot reads.
// Dry-run is the default. Never prints DATABASE_URL or passwords.
//
// Paperclip 2026.1117.0 already defines the hot indexes on issues, activity_log
// and heartbeat_runs. Many of those migrations use CREATE INDEX without
// IF NOT EXISTS, so this tool never creates an official Paperclip index name.
// If an official index is missing, it creates an estate_* copy of the same
// columns. It also adds one coalesce index that 2026.1117.0 does not have.
// Rollback drops only estate_* indexes.
//
//   node paperclip-db-hot-indexes.mjs
//   node paperclip-db-hot-indexes.mjs --apply
//   node paperclip-db-hot-indexes.mjs --rollback
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PAPERCLIP_SCHEMA = '2026.1117.0';

// Official names from @paperclipai/db 2026.1117.0. Report only.
export const OFFICIAL_HOT_INDEXES = Object.freeze([
  { name: 'issues_company_status_idx', table: 'issues', columns: 'company_id, status' },
  { name: 'issues_company_assignee_status_idx', table: 'issues', columns: 'company_id, assignee_agent_id, status' },
  { name: 'issues_company_updated_idx', table: 'issues', columns: 'company_id, updated_at' },
  { name: 'activity_log_company_created_idx', table: 'activity_log', columns: 'company_id, created_at' },
  { name: 'activity_log_entity_type_id_idx', table: 'activity_log', columns: 'entity_type, entity_id' },
  { name: 'activity_log_company_entity_created_idx', table: 'activity_log', columns: 'company_id, entity_type, entity_id, created_at' },
  { name: 'heartbeat_runs_company_agent_started_idx', table: 'heartbeat_runs', columns: 'company_id, agent_id, started_at' },
  { name: 'heartbeat_runs_company_issue_created_idx', table: 'heartbeat_runs', columns: 'company_id, issue_id, created_at' },
  { name: 'heartbeat_runs_company_status_last_output_idx', table: 'heartbeat_runs', columns: 'company_id, status, last_output_at' },
  { name: 'heartbeat_runs_company_ctx_issue_created_idx', table: 'heartbeat_runs', columns: "company_id, (context_snapshot ->> 'issueId'), created_at DESC" },
  { name: 'heartbeat_runs_company_ctx_task_created_idx', table: 'heartbeat_runs', columns: "company_id, (context_snapshot ->> 'taskId'), created_at DESC" },
]);

// Names Paperclip itself may create later. Never use these.
export const RESERVED_PAPERCLIP_INDEXES = Object.freeze([
  'heartbeat_runs_company_context_issue_created_idx',
]);

export const COALESCE_INDEX = Object.freeze({
  name: 'estate_heartbeat_runs_ctx_issue_or_task_created_idx',
  table: 'heartbeat_runs',
  columns: "company_id, (coalesce(context_snapshot ->> 'issueId', context_snapshot ->> 'taskId')), created_at DESC",
  reason: '2026.1117.0 indexes issueId and taskId separately, so a coalesce() lookup cannot use either index.',
});

export function estateMirrorName(officialName) {
  return `estate_${officialName}`;
}

export function createIndexSql(name, table, columns) {
  if (!/^estate_[a-z0-9_]+$/.test(name)) throw new Error('estate_index_name_required');
  if (RESERVED_PAPERCLIP_INDEXES.includes(name) || OFFICIAL_HOT_INDEXES.some((row) => row.name === name)) {
    throw new Error('official_index_name_refused');
  }
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON ${table} (${columns})`;
}

export function dropIndexSql(name) {
  if (!/^estate_[a-z0-9_]+$/.test(name)) throw new Error('estate_index_name_required');
  return `DROP INDEX CONCURRENTLY IF EXISTS ${name}`;
}

export function planHotIndexes(presentNames = []) {
  const present = new Set(presentNames);
  const missingOfficial = OFFICIAL_HOT_INDEXES.filter((row) => !present.has(row.name));
  const create = [];
  if (!present.has(COALESCE_INDEX.name)) {
    create.push({
      name: COALESCE_INDEX.name,
      sql: createIndexSql(COALESCE_INDEX.name, COALESCE_INDEX.table, COALESCE_INDEX.columns),
      reason: COALESCE_INDEX.reason,
    });
  }
  for (const row of missingOfficial) {
    const name = estateMirrorName(row.name);
    if (present.has(name)) continue;
    create.push({
      name,
      sql: createIndexSql(name, row.table, row.columns),
      reason: `Official index ${row.name} is missing. An estate copy avoids blocking a later Paperclip migration that recreates ${row.name} without IF NOT EXISTS.`,
    });
  }
  const rollback = [COALESCE_INDEX.name, ...OFFICIAL_HOT_INDEXES.map((row) => estateMirrorName(row.name))]
    .filter((name, i, all) => all.indexOf(name) === i)
    .map((name) => ({ name, sql: dropIndexSql(name) }));
  return { schema: PAPERCLIP_SCHEMA, missingOfficial: missingOfficial.map((row) => row.name), create, rollback };
}

export function redactDbText(text) {
  return String(text ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-db-url>')
    .replace(/password=\S+/gi, 'password=<redacted>')
    .slice(0, 500);
}

function psql(args, env = process.env) {
  const bin = env.PAPERCLIP_PSQL || 'psql';
  const result = spawnSync(bin, ['-v', 'ON_ERROR_STOP=1', '-At', ...args], {
    encoding: 'utf8', timeout: 120_000, env,
  });
  if (result.status !== 0) throw new Error(redactDbText(result.stderr || result.stdout || 'psql_failed'));
  return result.stdout;
}

export function readPresentIndexes(query = psql) {
  const out = query(['-c', "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'"]);
  return out.split('\n').map((line) => line.trim()).filter(Boolean);
}

export function runHotIndexes({ apply = false, rollback = false, query = psql, present } = {}) {
  const names = present ?? readPresentIndexes(query);
  const plan = planHotIndexes(names);
  const report = { ok: true, apply, rollback, schema: plan.schema, missingOfficial: plan.missingOfficial, planned: [], done: [] };
  const steps = rollback ? plan.rollback : plan.create;
  report.planned = steps.map((step) => step.sql);
  if (!apply && !rollback) return report;
  if (rollback && !apply) {
    report.note = 'rollback SQL listed only; pass --apply --rollback to drop estate indexes';
    return report;
  }
  for (const step of steps) {
    query(['-c', step.sql]);
    report.done.push(step.name);
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = runHotIndexes({
      apply: process.argv.includes('--apply'),
      rollback: process.argv.includes('--rollback'),
    });
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(redactDbText(error?.message || error));
    process.exitCode = 1;
  }
}

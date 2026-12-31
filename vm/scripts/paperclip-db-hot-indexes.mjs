#!/usr/bin/env node
// Report and, with --apply, create clash-safe indexes for Paperclip hot reads.
// Dry-run is the default. Never prints DATABASE_URL or passwords.
//
// Paperclip 2026.1117.0 already defines the hot indexes on issues, activity_log
// and heartbeat_runs. Many of those migrations use CREATE INDEX without
// IF NOT EXISTS, so this tool never creates an official Paperclip index name.
// If an official index is missing, it creates an estate_* copy of the same
// columns. It also adds two lookup indexes that Paperclip does not have.
// Rollback requires the selected name and the OID returned by apply.
//
//   node paperclip-db-hot-indexes.mjs
//   node paperclip-db-hot-indexes.mjs --apply --index=NAME
//   node paperclip-db-hot-indexes.mjs --rollback --index=NAME --oid=OID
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

// Paperclip's recovery check reads the newest run for a recovery action. With no matching run it walks
// every run and unpacks each stored snapshot. Still not in Paperclip's own schema as of 2026.1221.0.
export const RECOVERY_ACTION_INDEX = Object.freeze({
  name: 'estate_heartbeat_runs_ctx_recovery_action_created_idx',
  table: 'heartbeat_runs',
  columns: "company_id, (context_snapshot ->> 'recoveryActionId'), created_at DESC, id DESC",
  reason: 'Paperclip looks up the latest run by recoveryActionId and has no index for it, so a lookup with no match reads every run.',
});

export const EXTRA_INDEXES = Object.freeze([COALESCE_INDEX, RECOVERY_ACTION_INDEX]);

export function estateMirrorName(officialName) {
  return `estate_${officialName}`;
}

export function createIndexSql(name, table, columns) {
  if (!/^estate_[a-z0-9_]+$/.test(name)) throw new Error('estate_index_name_required');
  if (RESERVED_PAPERCLIP_INDEXES.includes(name) || OFFICIAL_HOT_INDEXES.some((row) => row.name === name)) {
    throw new Error('official_index_name_refused');
  }
  return `CREATE INDEX CONCURRENTLY ${name} ON public.${table} (${columns})`;
}

export function dropIndexSql(name) {
  if (!/^estate_[a-z0-9_]+$/.test(name)) throw new Error('estate_index_name_required');
  return `DROP INDEX CONCURRENTLY public.${name}`;
}

export function planHotIndexes(presentNames = []) {
  const present = new Set(presentNames);
  const missingOfficial = OFFICIAL_HOT_INDEXES.filter((row) => !present.has(row.name));
  const create = [];
  for (const { name, table, columns, reason } of EXTRA_INDEXES) {
    if (!present.has(name)) create.push({ name, table, sql: createIndexSql(name, table, columns), reason });
  }
  for (const row of missingOfficial) {
    const name = estateMirrorName(row.name);
    if (present.has(name)) continue;
    create.push({
      name, table: row.table,
      sql: createIndexSql(name, row.table, row.columns),
      reason: `Official index ${row.name} is missing. An estate copy avoids blocking a later Paperclip migration that recreates ${row.name} without IF NOT EXISTS.`,
    });
  }
  const rollback = [...EXTRA_INDEXES, ...OFFICIAL_HOT_INDEXES.map(row => ({ ...row, name: estateMirrorName(row.name) }))]
    .filter(row => present.has(row.name))
    .map(({ name, table }) => ({ name, table, sql: dropIndexSql(name) }));
  return { schema: PAPERCLIP_SCHEMA, missingOfficial: missingOfficial.map((row) => row.name), create, rollback };
}

export function redactDbText(text) {
  return String(text ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-db-url>')
    .replace(/password=\S+/gi, 'password=<redacted>')
    .slice(0, 500);
}

// A concurrent build or drop waits for transactions already open on the table, and Paperclip has reads of
// 14 s or more. It holds only a lock that lets normal reads and writes carry on, so it may wait longer.
// The process limit outlasts the statement limit, so Postgres always ends the statement itself.
export function limitsFor(sql) {
  return /^(CREATE|DROP) INDEX CONCURRENTLY /.test(sql)
    ? { lock: 120, statement: 300, processMs: 330_000 }
    : { lock: 3, statement: 90, processMs: 120_000 };
}

function psql(args, env = process.env) {
  const limits = limitsFor(args.at(-1));
  const bin = env.PAPERCLIP_PSQL || 'psql';
  if (!env.PGDATABASE || !/^[a-zA-Z0-9_-]+$/.test(env.PGDATABASE)) throw new Error('explicit_PGDATABASE_required');
  const result = spawnSync(bin, ['-X', '-w', '-d', env.PGDATABASE, '-v', 'ON_ERROR_STOP=1', '-At', ...args], {
    encoding: 'utf8', timeout: limits.processMs,
    env: { ...env, PGOPTIONS: `-c search_path=pg_catalog -c lock_timeout=${limits.lock}s -c statement_timeout=${limits.statement}s` },
  });
  if (result.status !== 0) throw new Error(redactDbText(result.stderr || result.stdout || 'psql_failed'));
  return result.stdout;
}

export function readIndexCatalog(query = psql) {
  const sql = `SELECT coalesce(json_agg(json_build_object(
    'name', c.relname, 'table', t.relname, 'oid', c.oid::text,
    'valid', i.indisvalid AND i.indisready AND i.indislive)), '[]')
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    WHERE c.relnamespace = 'public'::regnamespace`;
  return JSON.parse(query(['-c', sql]));
}

export function runHotIndexes({ apply = false, rollback = false, query = psql, index, oid } = {}) {
  if (apply && !index) throw new Error('select_one_index');
  if (rollback && (!index || !/^[1-9][0-9]*$/.test(oid ?? ''))) throw new Error('rollback_receipt_required');
  if (!rollback && oid != null) throw new Error('unexpected_oid');
  const catalog = readIndexCatalog(query);
  const plan = planHotIndexes(catalog.map(row => row.name));
  const steps = rollback ? plan.rollback : plan.create;
  const selected = steps.filter(step => !index || step.name === index);
  if (index && selected.length !== 1) throw new Error('index_not_in_plan');
  const tracked = new Map([...OFFICIAL_HOT_INDEXES, ...plan.rollback].map(row => [row.name, row.table]));
  if (!rollback && catalog.some(row => tracked.has(row.name) && (row.valid !== true || tracked.get(row.name) !== row.table))) throw new Error('invalid_index_reconcile_first');
  if (rollback && !catalog.some(row => row.name === index && row.table === selected[0].table && row.oid === oid)) {
    throw new Error('rollback_identity_changed');
  }
  const report = { ok: true, apply, rollback, schema: plan.schema, missingOfficial: plan.missingOfficial,
    planned: selected.map(step => step.sql), done: [] };
  if (!apply) return report;
  query(['-c', selected[0].sql]);
  const after = readIndexCatalog(query).find(row => row.name === index);
  const target = selected[0];
  if (rollback ? after : !after?.valid || after.table !== target.table || !after.oid) {
    throw new Error('index_state_unconfirmed_do_not_retry');
  }
  if (!rollback) report.oid = after.oid;
  report.done.push(index);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = runHotIndexes({
      index: process.argv.find(arg => arg.startsWith('--index='))?.slice(8),
      oid: process.argv.find(arg => arg.startsWith('--oid='))?.slice(6),
      apply: process.argv.includes('--apply'),
      rollback: process.argv.includes('--rollback'),
    });
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(redactDbText(error?.message || error));
    process.exitCode = 1;
  }
}

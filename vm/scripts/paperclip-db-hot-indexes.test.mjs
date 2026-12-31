import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COALESCE_INDEX, RECOVERY_ACTION_INDEX, OFFICIAL_HOT_INDEXES, createIndexSql, dropIndexSql, estateMirrorName, limitsFor,
  planHotIndexes, redactDbText, runHotIndexes,
} from './paperclip-db-hot-indexes.mjs';

const official = OFFICIAL_HOT_INDEXES.map((row) => row.name);

test('a complete 2026.1117.0 index set only adds the two lookup indexes', () => {
  const plan = planHotIndexes([...official, 'issues_pkey']);
  assert.deepEqual(plan.missingOfficial, []);
  assert.deepEqual(plan.create.map((step) => step.name), [COALESCE_INDEX.name, RECOVERY_ACTION_INDEX.name]);
  assert.match(plan.create[0].sql, /^CREATE INDEX CONCURRENTLY estate_/);
  assert.match(plan.create[0].sql, /coalesce\(context_snapshot ->> 'issueId'/);
  assert.equal(plan.create[1].sql, 'CREATE INDEX CONCURRENTLY estate_heartbeat_runs_ctx_recovery_action_created_idx ' +
    "ON public.heartbeat_runs (company_id, (context_snapshot ->> 'recoveryActionId'), created_at DESC, id DESC)");
});

test('a missing official index gets an estate copy, never the Paperclip name', () => {
  const present = official.filter((name) => name !== 'issues_company_status_idx');
  const plan = planHotIndexes(present);
  assert.deepEqual(plan.missingOfficial, ['issues_company_status_idx']);
  assert.ok(plan.create.some((step) => step.name === estateMirrorName('issues_company_status_idx')));
  assert.equal(plan.create.some((step) => step.sql.includes(' issues_company_status_idx ')), false);
  assert.throws(() => createIndexSql('issues_company_status_idx', 'issues', 'company_id, status'), /official_index_name_refused|estate_index_name_required/);
});

const index = COALESCE_INDEX.name;
const existing = { name: index, table: 'heartbeat_runs', oid: '123', valid: true };
const catalog = OFFICIAL_HOT_INDEXES.map(({ name, table }) => ({ name, table, valid: true }));

test('dry run is read only and writes require one specific candidate', () => {
  const query = args => {
    assert.match(args.at(-1), /^SELECT/);
    return JSON.stringify(catalog);
  };
  assert.equal(runHotIndexes({ query }).planned.length, 2);
  assert.throws(() => runHotIndexes({ query, apply: true }), /select_one/);
  assert.throws(() => runHotIndexes({ query, apply: true, index: 'issues_pkey' }), /not_in_plan/);
  assert.throws(() => runHotIndexes({ query, apply: true, rollback: true }), /select_one/);
  assert.throws(() => dropIndexSql('issues_company_status_idx'), /estate_index_name_required/);
});

test('create and rollback check identity and preserve unrelated estate indexes', () => {
  const other = { name: estateMirrorName(official[0]), table: 'issues', valid: true, oid: '1' };
  const rows = [...catalog, other];
  const query = args => {
    const sql = args.at(-1);
    if (sql.startsWith('SELECT')) return JSON.stringify(rows);
    if (sql.startsWith('CREATE')) {
      assert.equal(sql, createIndexSql(index, existing.table, COALESCE_INDEX.columns));
      assert.ok(sql.includes(' ON public.heartbeat_runs '));
      rows.push(existing);
    } else {
      assert.equal(sql, 'DROP INDEX CONCURRENTLY public.' + index);
      assert.deepEqual(rows.pop(), { ...existing, valid: false });
    }
  };
  const opts = { query, apply: true, index };
  const result = runHotIndexes(opts);
  assert.equal(result.oid, '123');
  assert.throws(() => runHotIndexes(opts), /not_in_plan/);
  assert.throws(() => runHotIndexes({ ...opts, rollback: true }), /receipt_required/);
  assert.throws(() => runHotIndexes({ ...opts, rollback: true, oid: '999' }), /identity_changed/);
  rows[0] = { ...rows[0], valid: false };
  rows[rows.length - 1] = { ...existing, valid: false };
  assert.throws(() => runHotIndexes({ ...opts, rollback: true, oid: '999' }), /identity_changed/);
  runHotIndexes({ ...opts, rollback: true, oid: result.oid });
  assert.equal(rows[0].valid, false);
  rows[0] = catalog[0];
  assert.deepEqual(rows, [...catalog, other]);
});

test('refuse invalid, misdirected and unconfirmed builds without retry', () => {
  for (const bad of [{ valid: false }, { table: 'issues' }]) {
    const query = () => JSON.stringify([...catalog, { ...existing, ...bad }]);
    assert.throws(() => runHotIndexes({ query }), /invalid_index/);
  }
  let writes = 0;
  const query = args => args.at(-1).startsWith('SELECT') ? JSON.stringify(catalog) : ++writes;
  assert.throws(() => runHotIndexes({ query, index, apply: true }), /unconfirmed/);
  assert.equal(writes, 1);
});

test('only a concurrent build or drop waits longer, and Postgres always gives up before the process does', () => {
  for (const sql of [createIndexSql(index, 'heartbeat_runs', COALESCE_INDEX.columns), dropIndexSql(index)]) {
    assert.deepEqual(limitsFor(sql), { lock: 120, statement: 300, processMs: 330_000 });
  }
  assert.deepEqual(limitsFor('SELECT 1'), { lock: 3, statement: 90, processMs: 120_000 });
});

test('database URLs are redacted', () => {
  assert.equal(redactDbText('failed postgres://paperclip:secret@127.0.0.1/paperclip'), 'failed <redacted-db-url>');
});

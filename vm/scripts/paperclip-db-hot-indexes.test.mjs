import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COALESCE_INDEX, OFFICIAL_HOT_INDEXES, createIndexSql, dropIndexSql, estateMirrorName,
  planHotIndexes, redactDbText, runHotIndexes,
} from './paperclip-db-hot-indexes.mjs';

const official = OFFICIAL_HOT_INDEXES.map((row) => row.name);

test('a complete 2026.1117.0 index set only adds the coalesce lookup', () => {
  const plan = planHotIndexes([...official, 'issues_pkey']);
  assert.deepEqual(plan.missingOfficial, []);
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0].name, COALESCE_INDEX.name);
  assert.match(plan.create[0].sql, /^CREATE INDEX CONCURRENTLY IF NOT EXISTS estate_/);
  assert.match(plan.create[0].sql, /coalesce\(context_snapshot ->> 'issueId'/);
});

test('a missing official index gets an estate copy, never the Paperclip name', () => {
  const present = official.filter((name) => name !== 'issues_company_status_idx');
  const plan = planHotIndexes(present);
  assert.deepEqual(plan.missingOfficial, ['issues_company_status_idx']);
  assert.ok(plan.create.some((step) => step.name === estateMirrorName('issues_company_status_idx')));
  assert.equal(plan.create.some((step) => step.sql.includes(' issues_company_status_idx ')), false);
  assert.throws(() => createIndexSql('issues_company_status_idx', 'issues', 'company_id, status'), /official_index_name_refused|estate_index_name_required/);
});

test('rollback drops only estate indexes', () => {
  const plan = planHotIndexes(official);
  assert.ok(plan.rollback.every((step) => step.name.startsWith('estate_')));
  assert.equal(dropIndexSql(COALESCE_INDEX.name), `DROP INDEX CONCURRENTLY IF EXISTS ${COALESCE_INDEX.name}`);
  assert.throws(() => dropIndexSql('issues_company_status_idx'), /estate_index_name_required/);
});

test('dry-run does not execute CREATE, and apply runs only planned estate SQL', () => {
  const calls = [];
  const query = (args) => { calls.push(args.at(-1)); return official.join('\n'); };
  const dry = runHotIndexes({ query });
  assert.equal(dry.apply, false);
  assert.equal(calls.some((sql) => sql.startsWith('CREATE')), false);
  const applied = runHotIndexes({ apply: true, query, present: official });
  assert.deepEqual(applied.done, [COALESCE_INDEX.name]);
  assert.equal(calls.filter((sql) => sql.startsWith('CREATE')).length, 1);
});

test('database URLs are redacted', () => {
  assert.equal(redactDbText('failed postgres://paperclip:secret@127.0.0.1/paperclip'), 'failed <redacted-db-url>');
});

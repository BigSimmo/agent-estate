import test from 'node:test';
import assert from 'node:assert/strict';
import { applySql, dryRunSql, keepDays, runSnapshotRetention } from './paperclip-heartbeat-snapshot-retention.mjs';

test('dry-run counts old finished snapshots and writes nothing', () => {
  const calls = [];
  const report = runSnapshotRetention({
    days: 14,
    query: (sql) => { calls.push(sql); return '12 4096'; },
  });
  assert.equal(report.apply, false);
  assert.equal(report.candidates, 12);
  assert.equal(report.snapshotBytes, 4096);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^SELECT/);
  assert.equal(calls[0].includes('UPDATE'), false);
});

test('apply keeps lookup keys and skips unfinished or already retained rows', () => {
  const sql = applySql(14);
  assert.match(sql, /^UPDATE heartbeat_runs/);
  assert.match(sql, /'issueId'/);
  assert.match(sql, /'taskId'/);
  assert.match(sql, /estateRetained/);
  assert.match(sql, /status IN \('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted'\)/);
  assert.match(sql, /interval '14 days'/);
  assert.equal(sql.includes('DELETE'), false);
  assert.match(dryRunSql(14), /pg_column_size\(context_snapshot\)/);
});

test('keep days stay inside 1 to 365', () => {
  assert.equal(keepDays('14'), 14);
  assert.throws(() => keepDays('0'), /keep_days_out_of_range/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planStatStatements, preloadHasStatStatements, runStatStatements } from './paperclip-pg-stat-statements.mjs';

test('a restart is required when the library is not preloaded, and apply does not create the extension', () => {
  assert.equal(preloadHasStatStatements('pg_stat_statements, auto_explain'), true);
  assert.equal(planStatStatements({ preload: '', installed: false }).restartRequired, true);
  const calls = [];
  const report = runStatStatements({
    apply: true,
    query: (sql) => {
      calls.push(sql);
      if (sql.startsWith('SHOW')) return '';
      if (sql.startsWith('SELECT')) return '0';
      throw new Error('unexpected write');
    },
  });
  assert.equal(report.action, 'restart_required');
  assert.equal(report.created, undefined);
  assert.equal(calls.some((sql) => sql.startsWith('CREATE')), false);
});

test('apply creates the extension only when it is already preloaded', () => {
  const calls = [];
  const report = runStatStatements({
    apply: true,
    query: (sql) => {
      calls.push(sql);
      if (sql.startsWith('SHOW')) return 'pg_stat_statements';
      if (sql.startsWith('SELECT')) return '0';
      return '';
    },
  });
  assert.equal(report.created, true);
  assert.ok(calls.includes('CREATE EXTENSION IF NOT EXISTS pg_stat_statements'));
});

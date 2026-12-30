import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseModelRole, modelTier, preferLightForTriage, readLedger, runCostLedgerPass, runRecord, summarizeLedger, taskKind } from './paperclip-cost-ledger.mjs';

test('model tier and triage kind', () => {
  assert.equal(modelTier('haiku'), 'light');
  assert.equal(modelTier('gpt-6-luna'), 'light');
  assert.equal(modelTier('sonnet'), 'default');
  assert.equal(modelTier('opus'), 'heavy');
  assert.equal(taskKind({ title: 'Daily triage of stale tasks' }), 'triage');
  assert.equal(taskKind({ title: 'Build the ledger' }), 'work');
});

test('run record keeps tokens, duration and outcome, never titles', () => {
  const rec = runRecord({
    id: 'run-1', issueId: 'i1', agentId: 'a1', status: 'succeeded',
    startedAt: '2026-12-30T00:00:00Z', finishedAt: '2026-12-30T00:02:00Z',
    usageJson: { model: 'haiku', inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 },
  }, { issue: { id: 'i1', identifier: 'JOSA-1', status: 'done', title: 'SECRET TITLE' }, agent: { id: 'a1', name: 'codex' } });
  assert.equal(rec.tokens, 15);
  assert.equal(rec.durationMs, 120000);
  assert.equal(rec.outcome, 'done');
  assert.equal(rec.tier, 'light');
  assert.equal(JSON.stringify(rec).includes('SECRET'), false);
});

test('ledger records finished runs once and can prefer light triage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cost-ledger-'));
  const path = join(dir, 'ledger.jsonl');
  const runs = Array.from({ length: 6 }, (_, i) => ({
    id: `r${i}`, issueId: 'i1', agentId: 'a1', status: 'succeeded',
    startedAt: '2026-12-30T00:00:00Z', finishedAt: '2026-12-30T00:01:00Z',
    usageJson: { model: 'haiku', inputTokens: 5, outputTokens: 1 },
  }));
  const issues = [{ id: 'i1', identifier: 'JOSA-1', status: 'done', title: 'triage queue' }];
  const agentsById = new Map([['a1', { id: 'a1', name: 'codex' }]]);
  const state = {};
  const report = {};
  await runCostLedgerPass({ report, issues, agentsById, companyRuns: runs, dryRun: false, options: { costLedgerPath: path }, state });
  assert.equal(report.costLedger.recorded, 6);
  assert.equal(readLedger(path).length, 6);
  const again = {};
  await runCostLedgerPass({ report: again, issues, agentsById, companyRuns: runs, dryRun: false, options: { costLedgerPath: path }, state });
  assert.equal(again.costLedger.recorded, 0);
  const summary = summarizeLedger(readLedger(path));
  assert.equal(preferLightForTriage(summary), true);
  assert.equal(chooseModelRole({ kind: 'triage', summary }), 'light');
  assert.equal(chooseModelRole({ kind: 'work', summary }), 'default');
});

test('completed triage issues are classified from a fetched issue, and a failed append stays retryable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cost-ledger-miss-'));
  const path = join(dir, 'ledger.jsonl');
  const run = {
    id: 'r-done', issueId: 'i-done', agentId: 'a1', status: 'succeeded',
    startedAt: '2026-12-30T00:00:00Z', finishedAt: '2026-12-30T00:01:00Z',
    usageJson: { model: 'haiku', inputTokens: 5, outputTokens: 1 },
  };
  const call = async (method, url) => {
    if (method === 'GET' && url === '/api/issues/i-done') {
      return { statusCode: 200, json: { id: 'i-done', identifier: 'JOSA-77', status: 'done', title: 'Daily triage' } };
    }
    return { statusCode: 404, json: {} };
  };
  const state = {};
  const report = {};
  await runCostLedgerPass({
    report, issues: [], agentsById: new Map([['a1', { id: 'a1', name: 'codex' }]]),
    companyRuns: [run], dryRun: false, options: { costLedgerPath: path }, state, call,
  });
  assert.equal(readLedger(path)[0].kind, 'triage');
  assert.equal(readLedger(path)[0].identifier, 'JOSA-77');

  const blockedParent = join(dir, 'not-a-dir');
  writeFileSync(blockedParent, 'x');
  const blocked = join(blockedParent, 'ledger.jsonl');
  const failState = {};
  const failReport = {};
  await runCostLedgerPass({
    report: failReport, issues: [], agentsById: new Map(), companyRuns: [run], dryRun: false,
    options: { costLedgerPath: blocked }, state: failState, call,
  });
  assert.ok(failReport.costLedger.error);
  assert.equal((failState.costLedgerSeen ?? []).includes('r-done'), false);
});

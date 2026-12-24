import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { failedRunLine, failedRunNotesMode, runFailedRunNotes } from './paperclip-failed-run-notes.mjs';

// Synthetic data only.
const NOW = Date.parse('2026-12-22T02:00:00Z');
const iso = (min) => new Date(NOW + min * 60_000).toISOString();
const run = (id, extra = {}) => ({ id, issueId: 'i1', agentId: 'a1', status: 'failed', exitCode: 124, startedAt: iso(-30), finishedAt: iso(-20),
  error: 'secret log text', stderrExcerpt: 'more log text', ...extra });

function board(t, { issue = {}, runs = [run('r1')], refuse } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const b = { runs, doc: null, sent: [], state: {}, estop: path.join(dir, 'ESTOP'),
    issue: { id: 'i1', title: 'Tidy the logs', status: 'todo', assigneeAgentId: 'a1', kvLabels: {}, ...issue } };
  const call = async (method, route, body) => {
    if (method !== 'GET') {
      b.sent.push([method, route]);
      if (refuse) return { statusCode: refuse };
      b.doc = { body: body.body, latestRevisionId: `v${b.sent.length}` };
    }
    if (route.includes('/documents/')) return b.doc ? { statusCode: 200, json: b.doc } : { statusCode: 404 };
    return { statusCode: 200, json: b.issue };
  };
  b.sweep = async (options = {}, extra = {}) => {
    const report = {};
    await runFailedRunNotes({ report, issues: [b.issue], runsByIssue: new Map([['i1', b.runs]]), agentsById: new Map([['a1', { name: 'codex' }]]), call,
      dryRun: false, writerKey: 'k', estopFile: b.estop, nowMs: NOW, state: b.state, options, ...extra });
    return report.failedRunNotes;
  };
  return b;
}

test('each failed run gets one line with fixed fields and no log text, and never a comment', async (t) => {
  const b = board(t);
  await b.sweep();
  assert.deepEqual(b.sent, [['PUT', '/api/issues/i1/documents/sweeper-failed-runs']]);
  assert.equal(b.doc.body.split('\n')[1], `- run=r1 exit=124 started=${iso(-30)} ended=${iso(-20)} machine=pc-seat`);
  assert.doesNotMatch(b.doc.body, /log text/);
  await b.sweep();
  b.state = {}; // lost state: the document itself stops a second line
  await b.sweep();
  assert.equal(b.sent.length, 1);
  b.runs = [run('r2', { exitCode: null }), ...b.runs, run('ok', { status: 'succeeded' }), run('old', { finishedAt: iso(-60 * 25) })];
  await b.sweep();
  assert.deepEqual(b.doc.body.match(/run=\w+ exit=\w+/g), ['run=r2 exit=none', 'run=r1 exit=124']);
});

test('odd values cannot put text on the task', () => {
  assert.equal(failedRunLine({ id: 'r1', exitCode: 'boom', startedAt: 'x', workerId: 'pc 1\nhello!' }, 'who'), '- run=r1 exit=none started=unknown ended=unknown machine=pc1hello');
});

test('modes, dry run, ESTOP and tasks that are not ours write nothing', async (t) => {
  assert.equal(failedRunNotesMode({}, {}), 'on');
  assert.equal(failedRunNotesMode({}, { PAPERCLIP_FAILED_RUN_NOTES: 'typo' }), 'report');
  for (const [input, options, extra] of [[{}, { failedRunNotes: 'report' }], [{}, { failedRunNotes: 'off' }], [{}, {}, { dryRun: true }], [{}, {}, { writerKey: undefined }],
    [{ issue: { visibility: 'private' } }], [{ issue: { kvLabels: { 'tracking-only': 'true' } } }], [{ issue: { kvLabels: { needs: 'josh' } } }], [{ issue: { kvLabels: { revisit: '2099-01-01' } } }]]) {
    const b = board(t, input);
    await b.sweep(options, extra);
    assert.deepEqual(b.sent, []);
  }
  const b = board(t);
  fs.writeFileSync(b.estop, '{}');
  assert.equal((await b.sweep()).failures[0].reason, 'estop_active');
  assert.deepEqual(b.sent, []);
});

test("someone else's document is left alone, and a refused write is tried again", async (t) => {
  const other = board(t);
  other.doc = { body: 'My notes', latestRevisionId: 'v0' };
  assert.equal((await other.sweep()).failures[0].reason, 'document_not_ours');
  assert.deepEqual(other.sent, []);
  const b = board(t, { refuse: 409 });
  assert.equal((await b.sweep()).failures[0].reason, 'HTTP 409');
  await b.sweep();
  assert.equal(b.sent.length, 2);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { repeatBlockConfig, runRepeatBlockPass, runRepeatBlockUndo } from './paperclip-repeat-block.mjs';
import { handsOff } from './paperclip-recovery-guards.mjs';
import { parseSweeperArgs } from './paperclip-sweeper.mjs';

// Synthetic data only.
const NOW = Date.parse('2026-12-22T02:00:00Z');
const MIN = 60_000;
const iso = (min) => new Date(NOW + min * MIN).toISOString();
const run = (n, min, extra = {}) => ({ id: `r${n}`, issueId: 'i1', agentId: 'a1', status: 'failed', exitCode: 1,
  error: `Build failed at ${iso(min)} after 12s: tool not found (run r${n})`, createdAt: iso(min), ...extra });
const three = (extra = {}) => [run(3, -10, extra), run(2, -40, extra), run(1, -70, extra)];
const task = (extra = {}) => ({ id: 'i1', identifier: 'JOSA-1', title: 'Tidy the logs', status: 'todo', assigneeAgentId: 'a1',
  updatedAt: iso(-9), kvLabels: {}, ...extra });

function board(t, { issue = task(), runs = three(), comments = [], leases = [], onCall } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const b = { issue, runs, comments, leases, writes: [], state: {}, estop: path.join(dir, 'ESTOP') };
  const ok = (json) => ({ statusCode: 200, json: structuredClone(json) });
  const call = async (method, route, body) => {
    const early = onCall?.(method, route, body, b);
    if (early) return early;
    if (method !== 'GET') { b.writes.push(body); b.issue = { ...b.issue, ...body }; }
    return ok(route.endsWith('/runs') ? b.runs.map(({ id, ...r }) => ({ runId: id, status: r.status })) : route.endsWith('/comments') ? b.comments : b.issue);
  };
  b.sweep = async (options = { repeatBlock: 'apply' }, extra = {}) => {
    const report = {};
    await runRepeatBlockPass({ report, issues: [structuredClone(b.issue)], runsByIssue: new Map([['i1', b.runs]]), leases: b.leases,
      readLeases: async () => b.leases, call, dryRun: false, writerKey: 'k', estopFile: b.estop, nowMs: NOW, state: b.state, options, ...extra });
    return report.repeatBlock;
  };
  b.undo = async (apply) => {
    const report = {};
    await runRepeatBlockUndo({ report, issues: [structuredClone(b.issue)], call, apply, writerKey: 'k', estopFile: b.estop, nowMs: NOW });
    return report.repeatBlockUndo;
  };
  return b;
}

test('report is the default, and it writes nothing', async (t) => {
  assert.deepEqual(repeatBlockConfig({}, {}), { mode: 'report', max: 2 });
  assert.equal(repeatBlockConfig({}, { PAPERCLIP_REPEAT_BLOCK: 'on' }).mode, 'report');
  for (const [options, extra] of [[{}, {}], [{ repeatBlock: 'apply' }, { dryRun: true }]]) {
    const b = board(t);
    const out = await b.sweep(options, extra);
    assert.equal(out.candidates.length, 1);
    assert.deepEqual(b.writes, []);
    assert.deepEqual(b.state, {});
  }
});

test('three identical results block once, in one write, with one short note', async (t) => {
  const b = board(t);
  assert.deepEqual((await b.sweep()).blocked.map((x) => x.identifier), ['JOSA-1']);
  assert.equal(b.writes.length, 1);
  assert.deepEqual(Object.keys(b.writes[0]).sort(), ['status', 'unblockDescriptor']);
  assert.match(b.issue.unblockDescriptor.action, /^\[repeat-block\] prior_status=todo .*Needs: the missing file, tool or input\./);
  assert.ok(b.issue.unblockDescriptor.action.length < 260);
  // Set back to todo with nothing new: the same three results never block it a second time, nor do three more the same.
  b.issue = task();
  assert.equal((await b.sweep()).held[0].reason, 'already_blocked_once');
  b.runs = [run(6, 30), run(5, 20), run(4, 10), ...b.runs];
  assert.equal((await b.sweep()).held[0].reason, 'already_blocked_once');
  assert.equal(b.writes.length, 1);
  // A different result resets it: three of the old kind after that count again.
  b.runs = [run(10, 70), run(9, 60), run(8, 50), run(7, 40, { error: 'Something else' }), ...b.runs];
  assert.equal((await b.sweep()).blocked.length, 1);
});

test('two results, a changed result, silence or different agents are not a repeat', async (t) => {
  for (const runs of [
    three().slice(0, 2),
    [run(3, -10, { error: '3 tests fail' }), run(2, -40, { error: '5 tests fail' }), run(1, -70, { error: '5 tests fail' })],
    three({ status: 'succeeded', exitCode: 0, error: null }),
    three({ status: 'cancelled' }),
    [run(3, -10, { agentId: 'a2' }), run(2, -40), run(1, -70)],
    [run(3, -10), run(2, -10), run(1, -70)],
  ]) assert.deepEqual((await board(t, { runs }).sweep()).candidates, []);
  // Same summary, but the runs' own comments show different work.
  const done = three({ status: 'succeeded', exitCode: 0, error: null, resultJson: { summary: 'Done for now' } });
  const said = (body, extra) => ({ id: body, body, authorAgentId: 'a1', ...extra });
  assert.equal((await board(t, { runs: done }).sweep()).candidates.length, 1);
  assert.equal((await board(t, { runs: done, comments: [said('Part 1', { createdByRunId: 'r1' }), said('Part 2', { createdByRunId: 'r2' })] }).sweep()).candidates.length, 0);
  assert.equal((await board(t, { runs: done, comments: [said('Part 2', { createdAt: iso(-35) })] }).sweep()).candidates.length, 0);
});

test('new input from someone else is given a try first', async (t) => {
  const b = board(t, { comments: [{ id: 'c', authorUserId: 'someone', body: 'Try the other path', createdAt: iso(-5) }] });
  assert.equal((await b.sweep()).held[0].reason, 'new_input');
});

test('live work, leases, missing reads, ESTOP and changes stop the write', async (t) => {
  const cases = [
    [{ leases: [{ issueId: 'i1' }] }, 'lease_present'], [{ leases: null }, 'lease_state_unavailable'],
    [{ issue: task({ executionRunId: 'r9' }) }, 'issue_locked'],
    [{ onCall: (m, r) => (r.endsWith('/runs') ? { statusCode: 200, json: [{ runId: 'r9', status: 'running' }] } : null) }, 'run_active_or_unknown'],
    [{ onCall: (m, r) => (r.endsWith('/comments') ? { statusCode: 503 } : null) }, 'comments_unavailable'],
    [{ onCall: (m, r, body, b) => (m === 'GET' && r.endsWith('/i1') ? { statusCode: 200, json: { ...b.issue, updatedAt: iso(0) } } : null) }, 'issue_changed'],
  ];
  for (const [input, reason] of cases) {
    const b = board(t, input);
    assert.equal((await b.sweep()).held.at(-1).reason, reason);
    assert.deepEqual(b.writes, []);
  }
  const b = board(t);
  fs.writeFileSync(b.estop, '{}');
  assert.equal((await b.sweep()).failures[0].reason, 'estop_active');
  assert.deepEqual(b.writes, []);
  const capped = board(t);
  assert.equal((await capped.sweep({ repeatBlock: 'apply', repeatBlockMaxPerRun: 0 })).held[0].reason, 'per_run_cap');
  assert.equal((await board(t).sweep({ repeatBlock: 'apply' }, { waiting: () => true })).held[0].reason, 'waiting_for_usage_or_worker');
});

test('a run that starts as the block lands gets the task back', async (t) => {
  const b = board(t, { onCall: (method, route, body, x) => {
    if (body?.status === 'blocked') { x.issue = { ...x.issue, executionRunId: 'r4' }; x.runs = [run(4, 0, { status: 'running' }), ...x.runs]; }
  } });
  const out = await b.sweep();
  assert.deepEqual(out.blocked, []);
  assert.equal(out.failures[0].reason, 'run_started_block_undone');
  assert.equal(b.issue.status, 'in_progress');
  assert.equal(b.issue.unblockDescriptor, null);
});

test("Josh's, clinical, private, held, parked and tracking-only tasks are left alone, on the list or the fresh read", async (t) => {
  const marks = [{ kvLabels: { needs: 'josh' } }, { title: 'Clinical review of wording' }, { project: { name: 'Clinical library' } }, { visibility: 'private' },
    { kvLabels: { private: 'true' } }, { labels: ['hold'] }, { kvLabels: { revisit: '2026-12-30' } }, { kvLabels: { revisit: 'later' } },
    { labels: [{ name: 'deferred-until:2027-01-01' }] }, { kvLabels: { 'tracking-only': 'true' } }, { assigneeUserId: 'u' }, { kvLabels: { owner_only: 'true' } }];
  for (const mark of marks) {
    assert.ok(handsOff(task(mark), NOW), JSON.stringify(mark));
    const listed = board(t, { issue: task(mark) });
    assert.deepEqual((await listed.sweep()).candidates, []);
    const late = board(t, { onCall: (m, r, body, b) => (m === 'GET' && r.endsWith('/i1') ? { statusCode: 200, json: { ...b.issue, ...mark } } : null) });
    await late.sweep();
    assert.deepEqual([...listed.writes, ...late.writes], []);
  }
  assert.equal(handsOff(task({ kvLabels: { revisit: '2026-12-22' }, labels: ['deferred-until:2026-12-01'] }), NOW), null);
});

test('undo previews, then restores only a block that is still ours', async (t) => {
  const b = board(t);
  await b.sweep();
  assert.equal((await b.undo(false)).candidates[0].restoreTo, 'todo');
  assert.equal(b.writes.length, 1);
  assert.equal((await b.undo(true)).restored.length, 1);
  assert.equal(b.issue.status, 'todo');
  assert.equal(b.issue.unblockDescriptor, null);
  b.issue = task({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Something else' } });
  assert.deepEqual((await b.undo(true)).candidates, []);
  assert.equal(parseSweeperArgs(['--repeat-block-undo']).repeatBlockUndoApply, false);
  const args = parseSweeperArgs(['--repeat-block-undo', '--apply']);
  assert.deepEqual([args.dryRun, args.repeatBlockUndoApply, args.applyProvenClose], [true, true, false]);
});

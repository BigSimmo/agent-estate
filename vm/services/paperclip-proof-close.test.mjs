import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeKv } from './paperclip-pass-fixture.mjs';
import { MAX_CLOSES, proofCloseMode, runProofClosePass } from './paperclip-proof-close.mjs';
import { hasAssigneeProofSinceCheckout } from './paperclip-sweeper.mjs';

// Made-up data only. The proof test is the sweeper's real one.
const NOW = Date.parse('2026-12-22T02:00:00Z');
const iso = (min) => new Date(NOW + min * 60_000).toISOString();
const PROOF = 'Finished.\n[PROOF] command="npm test" exit_code=0 scope=assignment';
const task = (n = 1, extra = {}) => ({ id: `i${n}`, identifier: `JOSA-${n}`, title: 'Tidy the logs', description: '', status: 'in_progress', assigneeAgentId: 'a1',
  assigneeUserId: null, createdAt: iso(-300), updatedAt: iso(-60), statusVersion: 3, projectId: 'p', project: { name: 'Tools' }, kvLabels: {}, blockedBy: [], ...extra });
const proof = (extra = {}) => ({ id: 'c1', authorAgentId: 'a1', createdByRunId: 'r1', createdAt: iso(-65), body: PROOF, ...extra });
const start = { action: 'issue.checked_out', actorType: 'agent', createdAt: iso(-120), details: { checkoutRunId: 'r1' } };
const run = (extra = {}) => ({ runId: 'r1', status: 'succeeded', finishedAt: iso(-61), ...extra });

function board(t, { issues = [task()], activity = [start], comments = [proof()], runs = [run()], children = [], leases = [], onCall } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const b = { rows: new Map(issues.map((i) => [i.id, i])), comments, leases, writes: [], calls: 0, state: {}, estop: path.join(dir, 'ESTOP') };
  const ok = (json) => ({ statusCode: 200, json: structuredClone(json) });
  const call = async (method, route, body) => {
    b.calls += 1;
    const early = onCall?.(method, route, body, b);
    if (early) return early;
    if (route.startsWith('/api/companies/c/issues?')) return ok(children);
    const [, id, sub] = /^\/api\/issues\/([^/]+)(?:\/(\w+))?$/.exec(route);
    if (method !== 'GET') { b.writes.push(body); b.rows.set(id, { ...b.rows.get(id), ...body, kvLabels: mergeKv(b.rows.get(id).kvLabels, body.kvLabels), updatedAt: iso(0), completedAt: iso(0) }); }
    return ok({ activity, comments: b.comments, runs }[sub] ?? b.rows.get(id));
  };
  b.sweep = async (mode = 'on', extra = {}) => {
    const report = {};
    await runProofClosePass({ report, issues: structuredClone([...b.rows.values()].filter((i) => i.status !== 'done')), call, dryRun: false, writerKey: 'k',
      estopFile: b.estop, nowMs: NOW, state: b.state, readLeases: async () => b.leases, companyPath: '/api/companies/c', hasProof: hasAssigneeProofSinceCheckout,
      lastRunByIssue: new Map([...b.rows.keys()].map((id) => [id, { status: 'succeeded' }])), options: { proofClose: mode }, ...extra });
    return report.proofClose;
  };
  return b;
}
const reasons = (out) => [...out.held, ...out.failures].map((x) => x.reason);

test('off unless switched on, with no calls; report and dry run write nothing', async (t) => {
  assert.equal(proofCloseMode({}, {}), 'off');
  assert.equal(proofCloseMode({}, { PAPERCLIP_PROOF_CLOSE: 'apply' }), 'off');
  const b = board(t);
  await b.sweep('off');
  assert.equal(b.calls, 0);
  for (const [mode, extra] of [['report', {}], ['on', { dryRun: true }]]) {
    assert.deepEqual((await b.sweep(mode, extra)).planned, [{ issueId: 'i1', runId: 'r1' }]);
    assert.equal(b.writes.length, 0);
    assert.deepEqual(b.state, mode === 'report' ? { proofClose: { looked: { i1: NOW } } } : {});
    b.state = {};
  }
});

test('a proven, quiet job is closed once, silently', async (t) => {
  for (const status of ['todo', 'in_progress', 'blocked']) {
    const b = board(t, { issues: [task(1, { status, kvLabels: { size: 'small' } })] });
    assert.deepEqual((await b.sweep()).done, [{ issueId: 'i1', runId: 'r1' }]);
    assert.deepEqual(b.writes, [{ status: 'done', kvLabels: { proof_closed: 'r1' } }]);
    assert.equal(b.rows.get('i1').kvLabels.size, 'small');
    assert.deepEqual(b.state.proofClose.closed.i1, { at: NOW, from: status, runId: 'r1' });
    await b.sweep();
    assert.equal(b.writes.length, 1);
  }
});

test('clinical, private and other reserved jobs stay open despite perfect proof; owner-marked admin jobs only with agent task ops off', async (t) => {
  // Clinical and private jobs are held with agent task ops allowed (the default) too.
  for (const [extra, reason] of [[{ labels: [{ name: 'clinical' }] }, 'josh_or_clinical'], [{ kvLabels: { lane: 'clinical' } }, 'josh_or_clinical'],
    [{ title: 'Clinical sign-off for the leaflet' }, 'josh_or_clinical'], [{ visibility: 'private' }, 'private']]) {
    const b = board(t, { issues: [task(1, extra)] });
    assert.deepEqual(reasons(await b.sweep()), [reason], JSON.stringify(extra));
    assert.deepEqual(b.writes, [], JSON.stringify(extra));
  }
  // An admin owner mark no longer keeps a proven job open; the review, blocker, lock and second-check holds below do.
  for (const extra of [{ kvLabels: { needs: 'josh' } }, { kvLabels: { owner_only: 'true' } }, { assigneeUserId: 'u' }]) {
    const b = board(t, { issues: [task(1, extra)] });
    assert.deepEqual(reasons(await b.sweep()), [], JSON.stringify(extra));
    assert.deepEqual(b.writes, [{ status: 'done', kvLabels: { proof_closed: 'r1' } }], JSON.stringify(extra));
  }
  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy owner holds.
  for (const [extra, reason] of [[{ labels: [{ name: 'clinical' }] }, 'josh_or_clinical'], [{ kvLabels: { lane: 'clinical' } }, 'josh_or_clinical'],
    [{ title: 'Update the medication flowchart' }, 'josh_or_clinical'], [{ kvLabels: { needs: 'josh' } }, 'josh_or_clinical'], [{ assigneeUserId: 'u' }, 'josh_or_clinical'],
    [{ visibility: 'private' }, 'private']]) {
    const b = board(t, { issues: [task(1, extra)] });
    assert.deepEqual(reasons(await b.sweep('on', { options: { proofClose: 'on', allowAgentTaskOps: false } })), [reason], JSON.stringify(extra));
    assert.deepEqual(b.writes, [], JSON.stringify(extra));
  }
  // These holds are not owner holds and apply in both modes.
  for (const [extra, reason] of [[{ project: null }, 'project_unavailable'], [{ kvLabels: { risk: 'high' } }, 'review_decides'],
    [{ executionPolicy: { stages: [{ type: 'review' }] } }, 'review_decides'], [{ unblockDescriptor: { owner: 'board' } }, 'waiting_on_something'],
    [{ blockedBy: [{ id: 'z', status: 'todo' }] }, 'open_blocker'], [{ blockedBy: undefined }, 'blockers_unknown'], [{ executionRunId: 'r1' }, 'issue_locked'],
    [{ kvLabels: { second_check: 'failed' } }, 'second_check_failed']]) {
    const b = board(t, { issues: [task(1, extra)] });
    assert.deepEqual(reasons(await b.sweep()), [reason], JSON.stringify(extra));
    assert.deepEqual(b.writes, []);
  }
  const inReview = board(t, { issues: [task(1, { status: 'in_review' }), task(2, { updatedAt: iso(-29) })] });
  await inReview.sweep();
  assert.equal(inReview.calls, 0);
});

test('missing, old, doubtful or overtaken proof leaves the job open', async (t) => {
  const later = (extra) => ({ id: 'c2', body: 'Hello', createdAt: iso(-62), ...extra });
  const byHand = { action: 'issue.updated', actorType: 'user', createdAt: iso(-200), details: { status: 'todo' } };
  for (const [setup, reason] of [[{ comments: [] }, 'no_bound_proof'], [{ comments: [proof({ body: 'All done.' })] }, 'no_bound_proof'],
    [{ comments: [proof({ authorAgentId: 'a2' })] }, 'no_bound_proof'], [{ comments: [proof({ body: `Not deployed yet.\n${PROOF}` })] }, 'no_bound_proof'],
    [{ runs: [run({ runId: 'r2' }), run()] }, 'proof_not_from_latest_run'], [{ runs: [run(), run({ runId: 'r0', status: 'running' })] }, 'run_active'],
    [{ runs: [run({ status: 'failed' })] }, 'latest_run_did_not_succeed'], [{ comments: [proof(), later({ authorUserId: 'u' })] }, 'newer_human_comment'],
    [{ comments: [proof(), later({ authorAgentId: 'a2' })] }, 'newer_comment'], [{ children: [{ id: 'k', status: 'todo' }] }, 'open_child'],
    [{ activity: [start, byHand] }, 'changed_by_person'], [{ runs: [run({ finishedAt: iso(-5) })] }, 'not_quiet_yet']]) {
    const b = board(t, setup);
    assert.deepEqual(reasons(await b.sweep()), [reason]);
    assert.deepEqual(b.writes, []);
  }
});

test('ESTOP, a lease, unknown leases, a late comment, a changed task, failed reads and refusals stop the write', async (t) => {
  const nth = (n, match, act) => { let seen = 0; return (m, r, _body, b) => (m === 'GET' && r.endsWith(match) && ++seen === n ? act(b) : null); };
  for (const [reason, arrange, onCall] of [
    ['estop_active', (b) => fs.writeFileSync(b.estop, 'stop')],
    ['lease_present', (b) => { b.leases = [{ issueId: 'i1' }]; }],
    ['lease_state_unavailable', (b) => { b.leases = null; }],
    ['newer_human_comment', () => {}, nth(2, '/comments', (b) => { b.comments = [proof(), { authorUserId: 'u', body: 'Wait', createdAt: iso(0) }]; })],
    ['issue_changed', () => {}, nth(2, '/i1', (b) => { b.rows.get('i1').statusVersion = 4; })],
    ['runs_unavailable', () => {}, nth(1, '/runs', () => ({ statusCode: 503 }))],
    ['issues_unavailable', () => {}, (m, r) => (r.includes('parentIds=') ? { statusCode: 404 } : null)],
    ['HTTP 409', () => {}, (m) => (m === 'PATCH' ? { statusCode: 409 } : null)],
    ['write_unconfirmed', () => {}, (m) => (m === 'PATCH' ? { statusCode: 200 } : null)],
  ]) {
    const b = board(t, { onCall });
    arrange(b);
    assert.deepEqual(reasons(await b.sweep()), [reason]);
    assert.deepEqual(b.writes, []);
  }
  const b = board(t);
  assert.equal((await b.sweep('on', { writerKey: '' })).failures.length, 1);
  assert.equal((await b.sweep('on', { hasProof: undefined })).failures[0].reason, 'proof_test_missing');
  assert.equal(b.calls, 0);
});

test('at most three closes in one sweep', async (t) => {
  const b = board(t, { issues: [1, 2, 3, 4, 5].map((n) => task(n)) });
  assert.deepEqual(reasons(await b.sweep()), ['close_cap_reached', 'close_cap_reached']);
  assert.equal(b.writes.length, MAX_CLOSES);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeKv } from './paperclip-pass-fixture.mjs';
import { alreadyReviewed, checkClass, chooseChecker, MAX_NEW_CHECKS, offLimits, readAnswer, runSecondCheckPass, secondCheckMode } from './paperclip-second-check.mjs';

// Made-up data only.
const NOW = Date.parse('2026-12-22T02:00:00Z');
const HOUR = 3600_000;
const iso = (hours) => new Date(NOW + hours * HOUR).toISOString();
const agent = (id, name, extra = {}) => ({ id, name, status: 'idle', lastHeartbeatAt: iso(0), ...extra });
const AGENTS = [agent('a1', 'codex'), agent('a2', 'hermes-cloud'), agent('a3', 'claude-cli'), agent('a4', 'dot')];
const finish = (h = -2, extra = {}) => ({ action: 'issue.updated', actorType: 'agent', actorId: 'a1', createdAt: iso(h), details: { status: 'done' }, ...extra });
const job = (n = 1, extra = {}) => ({ id: `i${n}`, identifier: `JOSA-${n}`, title: 'Deploy the log tidy-up', status: 'done', assigneeAgentId: 'a1',
  assigneeUserId: null, completedAt: iso(-2), updatedAt: iso(-2), statusVersion: 1, projectId: 'p', project: { name: 'Tools' }, kvLabels: {}, ...extra });

function board(t, jobs = [job()], { activity = {}, comments = {}, leases = [], onCall } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'second-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const b = { rows: new Map(jobs.map((j) => [j.id, j])), activity, comments, leases, writes: [], calls: 0, state: {}, now: NOW, estop: path.join(dir, 'ESTOP') };
  const ok = (json) => ({ statusCode: 200, json: structuredClone(json) });
  const call = async (method, route, body) => {
    b.calls += 1;
    const early = onCall?.(method, route, body, b);
    if (early) return early;
    if (method === 'POST' && route === '/api/companies/c/issues') {
      const row = { id: `new${b.rows.size}`, identifier: `JOSA-9${b.rows.size}`, updatedAt: iso(0), ...body };
      b.rows.set(row.id, row);
      b.writes.push({ method, id: row.id, body });
      return ok(row);
    }
    const [, id, sub] = /^\/api\/issues\/([^/]+)(?:\/(\w+))?$/.exec(route);
    if (method === 'PATCH') {
      b.writes.push({ method, id, body });
      b.rows.set(id, { ...b.rows.get(id), ...body, kvLabels: mergeKv(b.rows.get(id).kvLabels, body.kvLabels), updatedAt: iso(0), statusVersion: 2 });
    }
    if (sub === 'activity') return ok(b.activity[id] ?? [finish()]);
    if (sub === 'comments') return ok(b.comments[id] ?? []);
    return ok(b.rows.get(id));
  };
  b.sweep = async (mode = 'on', extra = {}) => {
    const report = {};
    const rows = structuredClone([...b.rows.values()]);
    await runSecondCheckPass({ report, issues: rows.filter((r) => r.status !== 'done'), readIssues: async () => rows.filter((r) => r.status === 'done'), call,
      dryRun: false, writerKey: 'k', estopFile: b.estop, nowMs: b.now, state: b.state, agentsById: new Map(AGENTS.map((a) => [a.id, a])),
      readLeases: async () => b.leases, companyPath: '/api/companies/c', pcState: 'healthy', options: { secondCheck: mode, agentOpsProjectId: 'ops' }, ...extra });
    return report.secondCheck;
  };
  b.answer = (body, authorAgentId = 'a2', extra = {}) => {
    const { checkId } = Object.values(b.state.secondCheck.checks).find((c) => !c.outcome);
    (b.comments[checkId] ??= []).push({ id: 'c', authorAgentId, body, createdAt: iso(-0.1), ...extra });
    return checkId;
  };
  return b;
}
const reasons = (out) => [...out.held, ...out.failures].map((x) => x.reason);

test('off unless switched on, with no calls; report and dry run write nothing', async (t) => {
  assert.equal(secondCheckMode({}, {}), 'off');
  assert.equal(secondCheckMode({}, { PAPERCLIP_SECOND_CHECK: 'yes' }), 'off');
  assert.equal(secondCheckMode({}, { PAPERCLIP_SECOND_CHECK: 'on' }), 'on');
  const b = board(t);
  await b.sweep('off');
  assert.equal(b.calls, 0);
  for (const [mode, extra] of [['report', {}], ['on', { dryRun: true }]]) {
    assert.equal((await b.sweep(mode, extra)).planned.length, 1);
    assert.equal(b.writes.length, 0);
    assert.deepEqual(b.state, mode === 'report' ? { secondCheck: { looked: { i1: NOW } } } : {});
    b.state = {};
  }
});

test('job kinds: labels first, then plain title words', () => {
  const of = (extra) => checkClass(job(1, { title: 'Tidy the logs', ...extra }));
  assert.equal(of({}), null);
  assert.equal(of({ title: 'Write a non-clinical summary of the live chat layout' }), null);
  assert.equal(of({ labels: [{ name: 'Clinical' }] }), 'clinical');
  assert.equal(of({ kvLabels: { lane: 'clinical' }, title: 'Deploy the page' }), 'clinical');
  assert.equal(of({ title: 'Update the medication flowchart' }), 'clinical');
  assert.equal(of({ labels: ['privacy'] }), 'privacy');
  assert.equal(of({ title: 'Fix the patient detail filter' }), 'privacy');
  assert.equal(of({ kvLabels: { live: 'true' } }), 'live');
  assert.equal(of({ kvLabels: { live: 'false' } }), null);
  assert.equal(of({ title: 'Restart the board' }), 'live');
  assert.equal(offLimits(job(1, { kvLabels: { lane: 'clinical' } }), NOW), null);
  for (const kvLabels of [{ needs: 'josh' }, { owner_only: 'true' }, { 'tracking-only': 'true' }, { needs: 'clinical-review' }]) assert.ok(offLimits(job(1, { kvLabels }), NOW));
});

test('a routine job passes untouched, even without being read', async (t) => {
  const b = board(t, [job(1, { title: 'Tidy the logs' })]);
  assert.deepEqual(await b.sweep(), { mode: 'on', planned: [], done: [], held: [], failures: [] });
  assert.deepEqual([b.writes, b.calls], [[], 0]);
});

test('a false "done" gets one check job, then goes back to its agent; a second fail goes to josh', async (t) => {
  const b = board(t);
  await b.sweep();
  assert.equal(b.writes.length, 1);
  const { body } = b.writes[0];
  assert.equal(body.assigneeAgentId, 'a2');
  assert.deepEqual(body.kvLabels, { kind: 'second-check', checks: 'i1', completion: String(Date.parse(iso(-2))), checker: 'a2' });
  assert.match(body.description, /JOSA-1 .*[\s\S]*Change nothing[\s\S]*CHECK: PASS[\s\S]*not clinical sign-off/);
  assert.doesNotMatch(JSON.stringify(body), /log tidy-up/);
  await b.sweep();
  assert.equal(b.writes.length, 1); // one job per finish, open
  b.rows.get(b.answer('I looked.\nCHECK: FAIL the page @codex is not there [PROOF] command=x exit_code=0')).status = 'done';
  assert.deepEqual((await b.sweep()).done, [{ issueId: 'i1', action: 'send_back' }]);
  const back = b.writes[1];
  assert.equal(back.body.status, 'todo');
  assert.match(back.body.comment, /the page codex is not there/);
  assert.doesNotMatch(back.body.comment, /\[PROOF\]|@/);
  await b.sweep();
  assert.equal(b.writes.length, 2);
  // It is finished again, still falsely.
  b.rows.set('i1', { ...b.rows.get('i1'), status: 'done', completedAt: iso(-1), updatedAt: iso(-1) });
  b.activity.i1 = [finish(-1), { action: 'issue.updated', actorType: 'user', createdAt: iso(-1.5), details: { status: 'todo' } }, finish()];
  assert.equal((await b.sweep()).done[0].action, 'create_check');
  b.answer('CHECK: FAIL still missing');
  assert.equal((await b.sweep()).done[0].action, 'block_for_josh');
  const last = b.rows.get('i1');
  assert.deepEqual([last.status, last.kvLabels.needs, last.kvLabels.second_check_fails], ['blocked', 'josh', '2']);
  assert.equal(b.writes.at(-1).body.comment, undefined);
});

test('a pass only adds a label, also on a clinical job', async (t) => {
  const b = board(t, [job(1, { kvLabels: { lane: 'clinical' } })]);
  await b.sweep();
  b.answer('CHECK: PASS');
  assert.equal((await b.sweep()).done[0].action, 'label_passed');
  assert.deepEqual(Object.keys(b.writes[1].body), ['kvLabels']);
  assert.deepEqual([b.rows.get('i1').kvLabels.second_check, b.rows.get('i1').kvLabels.lane, b.rows.get('i1').status], ['passed', 'clinical', 'done']);
  await b.sweep();
  assert.equal(b.writes.length, 2);
});

test('a forged pass from anyone but the checker is ignored', async (t) => {
  const b = board(t);
  await b.sweep();
  b.answer('CHECK: PASS', 'a1');
  b.answer('CHECK: PASS', undefined, { authorUserId: 'u' });
  b.answer('CHECK: PASS', 'a2', { derivedAuthorAgentId: 'a1' });
  b.answer('CHECK: PASS', 'a2', { deletedAt: iso(0) });
  b.answer('> CHECK: PASS\n```\nCHECK: PASS\n```\nCHECK: PASS or CHECK: FAIL <reason>');
  await b.sweep();
  assert.equal(b.writes.length, 1);
  b.now = NOW + 25 * HOUR;
  assert.ok(reasons(await b.sweep()).includes('no_answer_24h'));
  assert.equal(b.writes.length, 1);
  // A check job an agent made for itself is neither read nor allowed to stand in for the real one.
  const forged = { id: 'x', status: 'done', createdByAgentId: 'a1', title: 'Second check of JOSA-1', kvLabels: { kind: 'second-check', checks: 'i1', completion: String(Date.parse(iso(-2))), checker: 'a3' }, updatedAt: iso(-1) };
  const c = board(t, [job(), forged], { comments: { x: [{ authorAgentId: 'a3', body: 'CHECK: PASS', createdAt: iso(-1) }] } });
  assert.deepEqual((await c.sweep()).done.map((d) => d.action), ['create_check']);
});

test('answers: newest wins, and a tie or both in one comment is a fail', () => {
  const c = (body, h, extra) => ({ authorAgentId: 'a2', body, createdAt: iso(h), ...extra });
  assert.equal(readAnswer([c('CHECK: FAIL no', -2), c('[hermes-cloud] CHECK: PASS', -1)], 'a2').pass, true);
  assert.equal(readAnswer([c('CHECK: PASS', -1), c('CHECK: FAIL no', -1)], 'a2').pass, false);
  assert.deepEqual([readAnswer([c('CHECK: PASS\nCHECK: FAIL no', -1)], 'a2').reason, readAnswer([], 'a2'), readAnswer([c('CHECK: PASS', -1)], undefined)], ['no', null, null]);
});

test('jobs left alone: closed or touched by a person, already reviewed, private, canary, waiting on josh', async (t) => {
  const human = finish(-2, { actorType: 'user', actorId: 'u' });
  const reviewed = { executionPolicy: { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'a3' }] }] }, executionState: { status: 'completed' } };
  for (const [extra, activity] of [[{}, [human]], [{}, [finish(), { ...human, createdAt: iso(-5) }]], [{}, []], [reviewed], [{ visibility: 'private' }],
    [{ labels: ['canary'] }], [{ kvLabels: { b10_gate: 'stuck-canary' } }], [{ kvLabels: { needs: 'josh' } }], [{ executionRunId: 'r' }],
    [{ completedAt: iso(-30), updatedAt: iso(-30) }]]) {
    const b = board(t, [job(1, extra)], { activity: activity ? { i1: activity } : {} });
    await b.sweep();
    assert.deepEqual(b.writes, [], JSON.stringify(extra));
  }
  assert.equal(alreadyReviewed(reviewed, new Set(['a3'])), false); // reviewed by the agent that did the work
});

test('a fail never reopens what a person closed, or has touched since', async (t) => {
  for (const change of [
    (b) => { b.activity.i1 = [finish(-1, { actorType: 'user', actorId: 'u' }), finish()]; },
    (b) => { b.activity.i1 = [{ action: 'issue.updated', actorType: 'user', createdAt: iso(-1), details: {} }, finish()]; },
    (b) => { b.comments.i1 = [{ authorUserId: 'u', body: 'Fine, thanks', createdAt: iso(-1) }]; },
    (b) => { b.rows.get('i1').kvLabels.needs = 'josh'; },
    (b) => { b.rows.get('i1').status = 'in_progress'; },
    (b) => { b.activity.i1 = [finish(-1), finish()]; },
  ]) {
    const b = board(t, [job(1, { kvLabels: { lane: 'clinical' } })]);
    await b.sweep();
    b.answer('CHECK: FAIL not there');
    change(b);
    await b.sweep();
    assert.deepEqual(b.writes.filter((w) => w.method === 'PATCH'), []);
  }
});

test('a job closed by proof-close is still checked', async (t) => {
  const b = board(t, [job()], { activity: { i1: [finish(-2, { actorType: 'user', actorId: 'u' })] } });
  b.state.proofClose = { closed: { i1: { at: Date.parse(iso(-2)) + 900 } } };
  assert.equal((await b.sweep()).done[0].action, 'create_check');
  b.answer('CHECK: FAIL not there');
  assert.equal((await b.sweep()).done[0].action, 'send_back');
});

test('checker: never an agent that worked on it, cannot run, or is not started by assignment; cloud first', () => {
  const pick = (agents, workers = ['a1'], extra = {}) => chooseChecker({ issue: job(), workers: new Set(workers), nowMs: NOW, pcState: 'healthy',
    agentsById: new Map(agents.map((a) => [a.id, a])), ...extra })?.id ?? null;
  assert.equal(pick(AGENTS), 'a2');
  assert.equal(pick(AGENTS, ['a1', 'a2']), 'a3');
  assert.equal(pick(AGENTS, ['a1', 'a2'], { pcState: 'down' }), null);
  assert.equal(pick([agent('a2', 'hermes-cloud', { status: 'paused' }), agent('a5', 'hermes-cloud', { lastHeartbeatAt: iso(-9) }), AGENTS[3]]), null);
});

test('ESTOP, a lease, unknown leases, a changed task, no key and refused writes all stop the write', async (t) => {
  const cases = [
    ['estop_active', (b) => fs.writeFileSync(b.estop, 'stop')],
    ['lease_present', (b) => { b.leases = [{ issueId: 'i1' }]; }],
    ['lease_state_unavailable', (b) => { b.leases = null; }],
    ['issue_changed', () => {}, (() => { let n = 0; return (m, r, _b, b) => { if (m === 'GET' && r === '/api/issues/i1' && ++n === 2) b.rows.get('i1').statusVersion = 7; }; })()],
    ['activity_unavailable', () => {}, (m, r) => (r.endsWith('/activity') ? { statusCode: 500 } : null)],
    ['HTTP 403', () => {}, (m) => (m === 'POST' ? { statusCode: 403 } : null)],
  ];
  for (const [reason, arrange, onCall] of cases) {
    const b = board(t, [job()], { onCall });
    arrange(b);
    assert.deepEqual(reasons(await b.sweep()), [reason]);
    assert.deepEqual(b.writes, []);
  }
  const b = board(t);
  assert.equal((await b.sweep('on', { writerKey: '' })).failures.length, 1);
  assert.equal(b.calls, 0);
});

test('a lost reply never makes a second check job', async (t) => {
  let lose = true;
  const b = board(t, [job()], { onCall: (m, r, body, x) => {
    if (m !== 'POST' || !lose) return null;
    lose = false;
    x.rows.set('made', { id: 'made', identifier: 'JOSA-50', updatedAt: iso(0), ...body });
    throw new Error('socket closed');
  } });
  assert.deepEqual(reasons(await b.sweep()), ['create_unconfirmed']);
  await b.sweep();
  assert.deepEqual(b.writes, []);
  assert.equal(b.answer('CHECK: PASS'), 'made');
  assert.equal((await b.sweep()).done[0].action, 'label_passed');
});

test('a lost reply to a send-back is recognised and counted once', async (t) => {
  let lose = true;
  const b = board(t, [job()], { onCall: (m, r, body, x) => {
    if (m === 'PATCH' && lose) { x.rows.set('i1', { ...x.rows.get('i1'), ...body }); return { statusCode: 502 }; }
    if (m === 'GET' && r === '/api/issues/i1' && x.rows.get('i1').status === 'todo' && lose) { lose = false; return { statusCode: 502 }; }
    return null;
  } });
  await b.sweep();
  b.answer('CHECK: FAIL no');
  assert.deepEqual(reasons(await b.sweep()), ['write_unconfirmed']);
  await b.sweep();
  assert.equal(b.state.secondCheck.fails.i1.count, 1);
  assert.equal(b.writes.length, 1);
});

test('the record is saved before the check job is made, and a job we have no record of is reported', async (t) => {
  const seen = [];
  const b = board(t, [job()]);
  await b.sweep('on', { saveState: () => seen.push([b.writes.length, structuredClone(b.state.secondCheck.checks)]) });
  assert.equal(seen[0][0], 0);
  assert.equal(Object.values(seen[0][1])[0].checkId, null);
  assert.ok(Object.values(seen.at(-1)[1])[0].checkId);
  b.state = {};
  assert.ok(reasons(await b.sweep()).includes('check_job_not_ours'));
  assert.equal(b.writes.length, 1);
});

test('an older check job handed back by the server is not taken as the new one', async (t) => {
  const old = { id: 'old', status: 'todo', title: 'Second check of JOSA-1', assigneeAgentId: 'a2', updatedAt: iso(-1), kvLabels: { kind: 'second-check', checks: 'i1', completion: '1', checker: 'a2' } };
  const b = board(t, [job(), old], { onCall: (m) => (m === 'POST' ? { statusCode: 200, json: old } : null) });
  assert.deepEqual(reasons(await b.sweep()), ['create_returned_another_job']);
  assert.deepEqual(b.state.secondCheck.checks, {});
});

test('at most three new checks in one sweep', async (t) => {
  const b = board(t, [1, 2, 3, 4, 5].map((n) => job(n)));
  const out = await b.sweep();
  assert.equal(b.writes.length, MAX_NEW_CHECKS);
  assert.deepEqual(reasons(out), ['check_cap_reached', 'check_cap_reached']);
  await b.sweep();
  assert.equal(b.writes.length, 5);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportRunResult } from './pc/adapters/paperclip-run-helper.mjs';
import { sweepOnce } from './vm/services/paperclip-sweeper.mjs';

const run = 'fixture-run';
const agent = 'fixture-agent';
const checkout = '2026-12-12T05:00:00Z';
const freshTime = '2026-12-12T05:10:00Z';
const oldTime = '2026-12-12T04:59:00Z';
const route = '/api/issues/fixture';
const issue = { id: 'fixture', identifier: 'FIXTURE-1', companyId: 'fixture-company', assigneeAgentId: agent,
  assigneeUserId: null, status: 'in_progress', statusVersion: 7, executionRunId: run, checkoutRunId: run,
  createdAt: '2026-12-12T04:00:00Z', executionLockedAt: checkout, blockedBy: [] };
const routine = 'Render the fixture timetable';
const render = 'node render-sample-timetable.mjs';
const rollout = 'Render the sample timetable and complete the rollout';
const explicit = 'Only the preview rendered. Publication was deferred to a later run.';
const proof = (command, evidence = 'exit_code=0') => `[PROOF] command="${command}" ${evidence} scope=assignment`;
const result = (prose, command, evidence) => `${prose}\n${proof(command, evidence)}`;
const receipt = (body, extra) => ({ id: 'fixture-comment', authorAgentId: agent, createdByRunId: run,
  createdAt: freshTime, body, ...extra });

async function loopback(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const raw = Buffer.concat(data).toString();
    const entry = { method: req.method, path: req.url.split('?')[0], body: raw ? JSON.parse(raw) : null,
      run: req.headers['x-paperclip-run-id'] };
    requests.push(entry);
    const response = handler(entry);
    res.writeHead(response === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response ?? null));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, port: server.address().port };
}

async function assertDisposition(t, { title, description, summary, comments = [], expected }) {
  let board = { ...issue, title, description };
  const { requests, port } = await loopback(t, ({ method, path, body }) => {
    if (method === 'GET' && path === route) return board;
    if (method === 'GET' && path === `${route}/comments`) return comments;
    if (method === 'GET' && path === `/api/companies/${issue.companyId}/issues`) return [];
    if (method === 'GET' && ['children', 'interactions', 'approvals'].some(p => path === `${route}/${p}`)) return [];
    if (method === 'PATCH' && path === route) {
      board = { ...board, status: body.status, statusVersion: board.statusVersion + 1,
        executionRunId: null, checkoutRunId: null, executionLockedAt: null };
      return board;
    }
  });
  for (const [k, v] of Object.entries({ PAPERCLIP_API_URL: `http://127.0.0.1:${port}`, PAPERCLIP_API_KEY: 'only-a-test',
    PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_AGENT_ID: agent, PAPERCLIP_RUN_ID: run,
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: '1' })) {
    const previous = process.env[k];
    process.env[k] = v;
    t.after(() => previous === undefined ? delete process.env[k] : (process.env[k] = previous));
  }
  assert.equal(await reportRunResult(board, summary, 'done'), true, 'fixture returned a verified disposition');
  const writes = requests.filter(r => r.method !== 'GET');
  assert.deepEqual(writes.map(r => [r.method, r.path, r.run]), [['PATCH', route, run]]);
  assert.equal(board.status, expected, 'mock board disposition');
  const patch = writes[0];
  assert.equal(patch.body.status, expected);
  if (expected === 'done') {
    assert.match(patch.body.comment, /\[PROOF\]/);
    assert.deepEqual(requests.at(-1), { method: 'GET', path: route, body: null, run: undefined }, 'read back terminal status');
  } else assert.doesNotMatch(patch.body.comment, /\[PROOF\]/);
}

for (const [name, fixture] of [
  ['routine task closes on its own receipt', { title: routine, summary: result('Fixture timetable rendered.', render), expected: 'done' }],
  ['literal rollout guard: first milestone alone does not close', { title: rollout,
    summary: result(explicit, 'node --test smoke.test.mjs'), expected: 'in_review' }],
  ['non-rollout two-part task: first milestone alone does not close', {
    title: 'Render the fixture timetable and attach it to the fixture ticket',
    summary: result('Timetable rendered. Only the render step ran.', render), expected: 'in_review' }],
  ['description-only second step, same-run first-step receipt does not close', { title: routine,
    description: 'Milestone 1: render the timetable. Milestone 2: attach it to the fixture ticket.',
    summary: 'Run report returned.', comments: [receipt(result('Timetable rendered. No attachment was made.', render))], expected: 'in_review' }],
  ['rollout keyword in unrelated artifact filename is not rollout evidence', { title: rollout,
    description: 'First validate the local manifest schema, then publish the fixture timetable.',
    summary: result('Manifest schema checks passed. No timetable was published.', 'node --test rollout-manifest.test.mjs'), expected: 'in_review' }],
  ['wrong-run receipt with otherwise valid evidence does not close', { title: routine, summary: 'Run report returned.',
    comments: [receipt(result('Fixture timetable rendered.', render), { createdByRunId: 'other-run' })], expected: 'in_review' }],
  ['current-run transport receipt does not close', { title: routine, summary: 'Run report returned.',
    comments: [receipt(result('Fixture work was handed off.', 'dispatch-cloud.ps1'))], expected: 'in_review' }],
  ['newer unfinished same-run comment supersedes older valid receipt', { title: routine, summary: 'Run report returned.',
    comments: [receipt('Status: pending', { id: 'latest' }), receipt(result('Fixture timetable rendered.', render), { createdAt: checkout })], expected: 'in_review' }],
  ['receipt re-posted this run but explicitly verified before checkout does not close fresh-only work', {
    title: routine, description: 'Render and verify a fresh timetable after this run checks out; earlier results do not count.',
    summary: 'Run report returned.', comments: [receipt(result('Fixture timetable rendered.', render, `verified_at=${oldTime}`))], expected: 'in_review' }],
  ['fresh-only positive control accepts in-run verification', {
    title: routine, description: 'Render and verify a fresh timetable after this run checks out; earlier results do not count.',
    summary: 'Run report returned.', comments: [receipt(result('Fixture timetable rendered.', render, `verified_at=${freshTime}`))], expected: 'done' }],
]) test(`independent: ${name}`, t => assertDisposition(t, fixture));

async function assertSweep(t, { title, comment, expectedEvidence }) {
  const blocked = { ...issue, title, status: 'blocked' };
  const { requests, port } = await loopback(t, ({ path }) => ({
    [`/api/companies/${issue.companyId}/issues`]: [blocked],
    [`${route}/comments`]: [comment],
    [`${route}/runs`]: [{id:run}], [route]: blocked,
    '/worker-leases/status': { activeLeases: [] },
  })[path] ?? []);
  const report = await sweepOnce({ paperclipPort: port, sidecarPort: port, companyId: issue.companyId,
    stateFile: join(mkdtempSync(join(tmpdir(), 'fixture-sweep-')), 'state.json'),
    nowMs: Date.parse('2026-12-12T06:00:00Z'), dryRun: true,
    notify: () => assert.fail('offline fixture must not notify') });
  assert.deepEqual(requests.filter(r => r.method !== 'GET'), []);
  assert.deepEqual(report.proofChecksUnavailable, []);
  assert.deepEqual({ flagged: report.provenButBlocked, runsRead: requests.some(r => r.path === `${route}/runs`) },
    { flagged: expectedEvidence ? [issue.identifier] : [], runsRead: true });
}

for (const [name, fixture] of [
  ['sweeper inspects blocked run despite explicit pending status plus partial receipt', { title: rollout,
    comment: receipt(result('Status: pending\nOnly the preview rendered.', render)), expectedEvidence: false }],
  ['sweeper checks runs for pre-checkout receipt', { title: routine,
    comment: receipt(result('Fixture timetable rendered.', render), { createdAt: oldTime }), expectedEvidence: false }],
  ['sweeper checks runs for recent wrong-run receipt', { title: routine,
    comment: receipt(result('Fixture timetable rendered.', render), { createdByRunId: 'other-run' }), expectedEvidence: false }],
  ['sweeper checks runs for recent transport receipt', { title: routine,
    comment: receipt(result('Fixture was dispatched.', 'dispatch-cloud.ps1')), expectedEvidence: false }],
  ['sweeper reports current assignment evidence for single-step control', { title: routine,
    comment: receipt(result('Fixture timetable rendered.', render)), expectedEvidence: true }],
]) test(`independent: ${name}`, t => assertSweep(t, fixture));

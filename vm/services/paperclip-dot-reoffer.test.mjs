import test from 'node:test';
import assert from 'node:assert/strict';
import { reofferOnce, settings, memoryState, reofferText, DEFAULT_DOT_AGENT_ID as DOT } from './paperclip-dot-reoffer.mjs';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const min = (m) => new Date(NOW - m * 60_000).toISOString();
const ENV = { PAPERCLIP_COMPANY_ID: 'co1' };
const off = () => ({ active: false });

function fake({ runs = [], issues = {}, comments = {} }) {
  const writes = [];
  const api = async (method, path, body) => {
    if (method === 'GET' && path.includes('/heartbeat-runs')) return { statusCode: 200, json: runs };
    let m;
    if (method === 'GET' && (m = path.match(/^\/api\/issues\/([^/]+)\/comments$/))) return { statusCode: 200, json: comments[m[1]] ?? [] };
    if (method === 'GET' && (m = path.match(/^\/api\/issues\/([^/]+)$/))) return issues[m[1]] ? { statusCode: 200, json: issues[m[1]] } : { statusCode: 404, json: null };
    writes.push({ method, path, body });
    return { statusCode: 200, json: {} };
  };
  return { api, writes };
}
const missed = (id, issueId, ago = 5) => ({ id, agentId: DOT, status: 'failed', errorCode: 'dot_offer_unaccepted', issueId, finishedAt: min(ago), createdAt: min(ago + 2) });
const openIssue = (extra = {}) => ({ status: 'todo', assigneeAgentId: DOT, ...extra });
const run = (f, opts = {}) => reofferOnce({ api: f.api, env: ENV, nowMs: NOW, estop: off, apply: true, ...opts });
const markers = (n) => Array.from({ length: n }, (_, i) => ({ body: `x [dot-reoffer ${i + 1}/3]`, createdAt: min(100 - i) }));

test('missed offer gets comment 1/3', async () => {
  const f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue() } });
  const rep = await run(f);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].path, '/api/issues/i1/comments');
  assert.match(f.writes[0].body.body, /\[dot-reoffer 1\/3\]/);
  assert.match(f.writes[0].body.body, /automation/);
  assert.deepEqual(rep.commented, [{ issueId: 'i1', n: 1 }]);
});

test('third re-offer then exhausted note once', async () => {
  let f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue() }, comments: { i1: markers(2) } });
  await run(f);
  assert.match(f.writes[0].body.body, /\[dot-reoffer 3\/3\]/);
  f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue() }, comments: { i1: markers(3) } });
  await run(f);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].method, 'PATCH');
  assert.equal(f.writes[0].path, '/api/issues/i1');
  assert.equal(f.writes[0].body.status, 'blocked');
  assert.equal(f.writes[0].body.unblockDescriptor?.owner, 'board'); // Paperclip refuses a park that names nobody
  assert.match(f.writes[0].body.comment, /\[dot-reoffer exhausted\]/);
  f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue() }, comments: { i1: [...markers(3), { body: '[dot-reoffer exhausted]' }] } });
  await run(f);
  assert.equal(f.writes.length, 0);
});

test('skips done, blocked, in_review, cancelled, reassigned, already running', async () => {
  const runs = ['a', 'b', 'c', 'd', 'e', 'f'].map((i) => missed(`r${i}`, i));
  runs.push({ id: 'live', agentId: DOT, status: 'running', issueId: 'f', startedAt: min(5), createdAt: min(5) });
  const issues = {
    a: openIssue({ status: 'done' }), b: openIssue({ status: 'blocked' }), c: openIssue({ status: 'in_review' }),
    d: openIssue({ status: 'cancelled' }), e: openIssue({ assigneeAgentId: 'someone-else' }), f: openIssue(),
  };
  const f = fake({ runs, issues });
  await run(f);
  assert.equal(f.writes.length, 0);
});

test('stalled run is cancelled then re-offered', async () => {
  const f = fake({
    runs: [{ id: 'rs', agentId: DOT, status: 'running', issueId: 'i1', startedAt: min(60), createdAt: min(61) }],
    issues: { i1: openIssue() },
  });
  const rep = await run(f);
  assert.equal(f.writes[0].path, '/api/heartbeat-runs/rs/cancel');
  assert.match(f.writes[1].body.body, /\[dot-reoffer 1\/3\]/);
  assert.deepEqual(rep.cancelled, ['rs']);
});

test('recent running run is not stalled; old failures outside lookback ignored', async () => {
  const f = fake({
    runs: [{ id: 'r1', agentId: DOT, status: 'running', issueId: 'i1', startedAt: min(10) }, missed('r2', 'i2', 120)],
    issues: { i1: openIssue(), i2: openIssue() },
  });
  await run(f);
  assert.equal(f.writes.length, 0);
});

test('does not re-offer twice for the same failure', async () => {
  const f = fake({ runs: [missed('r1', 'i1', 10)], issues: { i1: openIssue() }, comments: { i1: [{ body: '[dot-reoffer 1/3]', createdAt: min(3) }] } });
  await run(f);
  assert.equal(f.writes.length, 0);
});

test('dry run writes nothing', async () => {
  const f = fake({
    runs: [missed('r1', 'i1'), { id: 'rs', agentId: DOT, status: 'running', issueId: 'i2', startedAt: min(90) }],
    issues: { i1: openIssue(), i2: openIssue() },
  });
  const lines = [];
  await run(f, { apply: false, log: (l) => lines.push(l) });
  assert.equal(f.writes.length, 0);
  assert.ok(lines.some((l) => l.includes('would re-offer')));
});

test('ESTOP stops everything', async () => {
  const f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue() } });
  const rep = await run(f, { estop: () => ({ active: true }) });
  assert.equal(f.writes.length, 0);
  assert.equal(rep.estop, true);
});

test('unreadable run feed changes nothing; one issue error does not stop others', async () => {
  let rep = await reofferOnce({ api: async () => ({ statusCode: 500, json: null }), env: ENV, nowMs: NOW, estop: off, apply: true });
  assert.equal(rep.feed, false);
  const f = fake({ runs: [missed('r1', 'bad'), missed('r2', 'i2')], issues: { i2: openIssue() } });
  rep = await run(f);
  assert.equal(f.writes.length, 1);
  assert.equal(rep.commented[0].issueId, 'i2');
});

test('bad env falls back to defaults', () => {
  const s = settings({ PAPERCLIP_DOT_AGENT_ID: '!!', PAPERCLIP_DOT_REOFFER_LOOKBACK_MIN: 'abc', PAPERCLIP_DOT_STALL_MIN: '-5', PAPERCLIP_DOT_REOFFER_MAX: '2.5' });
  assert.deepEqual(s, { dotAgentId: DOT, lookbackMin: 60, stallMin: 45, max: 3 });
  assert.equal(settings({ PAPERCLIP_DOT_REOFFER_MAX: '5' }).max, 5);
});

test('logs never contain comment bodies', async () => {
  const f = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue({ description: 'SECRET TASK TEXT' }) }, comments: { i1: [{ body: 'SECRET COMMENT' }] } });
  const lines = [];
  await run(f, { log: (l) => lines.push(l) });
  assert.ok(!lines.join('\n').includes('SECRET'));
});

test('exhausted issue: an extra stalled run is still cancelled, no new offer', async () => {
  const stall = { id: 's9', agentId: DOT, status: 'running', issueId: 'i1', startedAt: min(60), createdAt: min(60) };
  const f = fake({ runs: [stall], issues: { i1: openIssue({ status: 'blocked' }) }, comments: { i1: [...markers(3), { body: '[dot-reoffer exhausted]' }] } });
  const rep = await run(f);
  assert.deepEqual(f.writes.map((w) => w.path), ['/api/heartbeat-runs/s9/cancel']);
  assert.deepEqual(rep.cancelled, ['s9']);
  assert.equal(rep.commented.length, 0);
});

test('cancel ok but comment fails: re-offer is retried next pass', async () => {
  const state = memoryState();
  const stall = { id: 's1', agentId: DOT, status: 'running', issueId: 'i1', startedAt: min(60), createdAt: min(60) };
  const f1 = fake({ runs: [stall], issues: { i1: openIssue() } });
  const api1 = async (method, path, body) => (method === 'POST' && path.endsWith('/comments') ? { statusCode: 503, json: null } : f1.api(method, path, body));
  await reofferOnce({ api: api1, env: ENV, nowMs: NOW, estop: off, apply: true, state });
  assert.ok(state.load().i1, 'pending recorded');
  const cancelled = { ...stall, status: 'cancelled' };
  const f2 = fake({ runs: [cancelled], issues: { i1: openIssue() } });
  const rep = await reofferOnce({ api: f2.api, env: ENV, nowMs: NOW + 180_000, estop: off, apply: true, state });
  assert.deepEqual(rep.commented, [{ issueId: 'i1', n: 1 }]);
  assert.equal(state.load().i1, undefined, 'pending cleared');
});

test('pending cleared without a second comment when the earlier comment did land', async () => {
  const state = memoryState({ i1: { atMs: NOW - 60_000 } });
  const f = fake({ runs: [], issues: { i1: openIssue() }, comments: { i1: [{ body: 'x [dot-reoffer 1/3]', createdAt: new Date(NOW - 30_000).toISOString() }] } });
  const rep = await reofferOnce({ api: f.api, env: ENV, nowMs: NOW, estop: off, apply: true, state });
  assert.equal(f.writes.length, 0);
  assert.equal(rep.skipped[0].reason, 'recently_reoffered');
  assert.equal(state.load().i1, undefined);
});

test('a task Paperclip blocked because its Dot offer lapsed is offered again, up to the same limit', async () => {
  const lapsed = () => openIssue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Dot did not accept this offer before it expired. Reassign the task to a suitable agent.' } });
  let f = fake({ runs: [missed('r1', 'i1')], issues: { i1: lapsed() }, comments: { i1: [{ body: 'a person', createdAt: min(50) }] } });
  await run(f);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].method, 'PATCH');
  assert.equal(f.writes[0].body.status, 'todo');
  assert.match(f.writes[0].body.comment, /\[dot-reoffer 1\/3\]/);

  f = fake({ runs: [missed('r1', 'i1')], issues: { i1: lapsed() }, comments: { i1: markers(3) } });
  await run(f);
  assert.equal(f.writes[0].body.status, 'blocked');
  assert.match(f.writes[0].body.comment, /exhausted/);

  // Dot had already answered, so the lapsed offer was only a repeat.
  f = fake({ runs: [missed('r1', 'i1')], issues: { i1: lapsed() }, comments: { i1: [{ body: 'Done', authorAgentId: DOT, createdAt: min(40) }] } });
  await run(f);
  // Blocked by a person for another reason.
  const g = fake({ runs: [missed('r1', 'i1')], issues: { i1: openIssue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Wait for the owner.' } }) } });
  await run(g);
  assert.equal(f.writes.length + g.writes.length, 0);
});

test('a lapsed task Dot already answered still has its stalled run cancelled, with no new offer', async () => {
  const stall = { id: 's2', agentId: DOT, status: 'running', issueId: 'i1', startedAt: min(60), createdAt: min(60) };
  const issue = openIssue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Dot did not accept this offer before it expired. Reassign the task to a suitable agent.' } });
  const f = fake({ runs: [missed('r1', 'i1'), stall], issues: { i1: issue }, comments: { i1: [{ body: 'Done', authorAgentId: DOT, createdAt: min(40) }] } });
  const state = memoryState();
  const rep = await run(f, { state });
  assert.deepEqual(f.writes.map((w) => w.path), ['/api/heartbeat-runs/s2/cancel']);
  assert.equal(rep.skipped[0].reason, 'dot_already_replied');
  assert.equal(state.load().i1, undefined);
});

test('a routine note after Dot\'s answer does not start the offers again, but a real request does (JOSA-2575)', async () => {
  const issue = () => openIssue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Dot did not accept this offer before it expired. Reassign the task to a suitable agent.' } });
  const answer = { body: 'Done', authorAgentId: DOT, createdAt: min(50) };
  const stage = { body: 'Sweeper: review stage added for codex (josa-board-rules rule 15).', authorUserId: 'board', createdAt: min(45) };
  const go = async (...comments) => { const f = fake({ runs: [missed('r1', 'i1')], issues: { i1: issue() }, comments: { i1: comments } }); return [await run(f), f.writes.length]; };
  const offered = { body: reofferText(1, 3, false), authorUserId: 'board', createdAt: min(40) };
  for (const notes of [[answer, stage], [answer, stage, offered]]) {
    const [rep, writes] = await go(...notes);
    assert.equal(writes, 0);
    assert.equal(rep.skipped[0].reason, 'dot_already_replied');
  }
  for (const body of ['Please also check the second page.', 'Sweeper: every blocking task reads done or cancelled, so this task is resumed.']) {
    assert.equal((await go(answer, stage, { body, authorUserId: 'board', createdAt: min(40) }))[1], 1, body);
  }
  assert.equal((await go(stage))[1], 1, 'Dot never answered');
});

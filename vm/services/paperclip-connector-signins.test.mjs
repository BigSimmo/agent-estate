import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runAutomationCheck } from './paperclip-automation-checker.mjs';
import { SIGNIN_JOB, SIGNIN_KEY, SIGNIN_UNREADABLE } from './paperclip-connector-signins.mjs';

const NOW = Date.parse('2026-12-27T04:00:00Z');
const READ = '2026-12-27T02:40:00Z';
const row = (id, result = 'worked', lastWorkedAt = result === 'worked' ? READ : null, untestedSince = result === 'could not test' ? READ : null) =>
  ({ id, result, lastWorkedAt, untestedSince });
const tests = (connectors = [row('notion')], extra = {}) => ({ version: 1, readAt: READ, connectors, ...extra });
const body = (payload, digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex')) =>
  `# Tests\n\n\`\`\`json\n${JSON.stringify({ digest, payload }, null, 1)}\n\`\`\`\n`;
const job = (id, extra = {}) => ({ id, owner: 'nobody', host: 'claude-routine', status: 'active', maxGapMinutes: 12960, ...extra });

async function check({ code = 200, text = '', issues = [], status = 'active', unreadableSince = {}, directory = '| old | 2026-12-27T03:00:00Z |' }) {
  const writes = [];
  const call = async (method, route, payload) => {
    if (method !== 'GET') { writes.push({ method, route, payload }); return { statusCode: 200, json: {} }; }
    if (route.endsWith(`/documents/${SIGNIN_KEY}`)) return { statusCode: code, json: { body: text } };
    if (route.endsWith('/documents/automation-freshness')) return { statusCode: 404 };
    return directory === null ? { statusCode: 503 } : { statusCode: 200, json: { body: directory } };
  };
  const report = await runAutomationCheck({ call, companyPath: '/api/companies/t', issues, agentsById: new Map(), projectId: 'ops',
    register: { hubIssue: 'JOSA-770', jobs: [job(SIGNIN_JOB, { status }), job('old')] }, hubIssueId: 'hub', nowMs: NOW, dryRun: false, unreadableSince });
  return { report, state: Object.fromEntries((report.results ?? []).map((r) => [r.id, r.state])),
    posts: writes.filter((w) => w.method === 'POST'), writes, page: writes.find((w) => w.method === 'PUT')?.payload.body };
}

test('working sign-ins are fresh, and an untested connector is shown as not covered without an alert', async () => {
  const { report, state, posts, page } = await check({ text: body(tests([row('notion'), row('zotero', 'could not test')])) });
  assert.deepEqual(state, { [SIGNIN_JOB]: 'fresh', old: 'fresh' });
  assert.equal(report.complete, true);
  assert.equal(posts.length, 0);
  assert.match(page, /Worked: notion\n[\s\S]*Not covered \(could not test\): zotero/);
});

test('a refused sign-in raises one alert that stays unchanged and closes on recovery', async () => {
  const bad = [row('notion', 'failed', '2026-12-20T02:40:00Z'), row('railway')];
  const first = await check({ text: body(tests(bad)) });
  assert.equal(first.state[SIGNIN_JOB], 'attention');
  assert.equal(first.posts.length, 1);
  assert.match(first.posts[0].payload.description, /Connector sign-in refused\*\*\n- notion\n/);
  const open = { id: 'i1', title: first.posts[0].payload.title, status: 'todo', description: first.posts[0].payload.description };
  assert.equal((await check({ text: body(tests(bad)), issues: [open] })).posts.length, 0);
  // An alert written before the wording changed is still recognised as the checker's own, not a person's note.
  const oldWording = { ...open, description: open.description.replace('found something that needs attention.', 'found scheduled jobs that need attention.') };
  assert.ok((await check({ text: body(tests()), issues: [oldWording] })).writes.some((w) => w.route.endsWith('/issues/i1') && w.payload.status === 'done'));
  const fixed = await check({ text: body(tests()), issues: [open] });
  assert.ok(fixed.writes.some((w) => w.route.endsWith('/issues/i1') && w.payload.status === 'done'));
});

test('a connector that used to work alerts only after two weekly runs without a test', async () => {
  const state = async (worked, since) =>
    (await check({ text: body(tests([row('notion'), row('figma', 'could not test', worked, since)])) })).state[SIGNIN_JOB];
  // One missed test, even when the run before it never happened.
  assert.equal(await state('2026-12-13T02:40:00Z', READ), 'fresh');
  assert.equal(await state('2026-12-13T02:40:00Z', '2026-12-20T02:45:00Z'), 'attention');
  assert.equal(await state(null, '2026-12-13T02:45:00Z'), 'fresh', 'never worked: shown as not covered only');
});

test('an altered, malformed or unreachable document is unreadable, and never stops the other jobs', async () => {
  const bad = [
    { text: 'nothing here' }, { text: body(tests(), 'f'.repeat(64)) }, { text: body(tests([])) }, { code: 500 },
    { text: body(tests([row('notion'), row('notion')])) }, { text: body(tests([row('<b>x</b>')])) }, { text: body(tests([null])) },
    { text: body(tests([row('notion', 'fine')])) }, { text: body(tests([row('notion', 'worked', null)])) },
    { text: body(tests([{ id: 'notion', result: 'failed' }])) }, { text: body(tests([row(7)])) }, { text: body(tests([row('notion', 'failed', 5)])) },
    { text: body(tests([row('notion', 'could not test', null, null)])) }, { text: body(tests([row('notion')], { readAt: '2027-01-27T02:40:00Z' })) },
  ];
  for (const input of bad) {
    const { report, state, posts } = await check(input);
    assert.deepEqual(state, { old: 'fresh' }, JSON.stringify(input));
    assert.ok(report.failures.some((f) => f.id === SIGNIN_JOB && f.reason === SIGNIN_UNREADABLE));
    assert.equal(report.complete, true);
    assert.equal(posts.length, 0);
  }
  const later = await check({ code: 500, unreadableSince: { [SIGNIN_JOB]: NOW - 25 * 60 * 60 * 1000 } });
  assert.equal(later.posts.length, 1);
});

test('no document yet is stale, an old one goes stale after nine days, and a paused job is never read', async () => {
  assert.equal((await check({ code: 404 })).state[SIGNIN_JOB], 'stale');
  const old = '2026-12-17T02:40:00Z';
  assert.equal((await check({ text: body(tests([row('notion', 'worked', old)], { readAt: old })) })).state[SIGNIN_JOB], 'stale');
  const paused = await check({ code: 500, status: 'paused' });
  assert.equal(paused.state[SIGNIN_JOB], 'paused');
  assert.deepEqual(paused.report.failures, []);
});

test('it is still checked when the Schedule directory cannot be read', async () => {
  assert.equal((await check({ text: body(tests()), directory: null })).state[SIGNIN_JOB], 'fresh');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monitorBackups } from './backup-freshness.mjs';

const now = Date.parse('2026-12-20T00:00:00Z');
const issueRepo = 'BigSimmo/agent-estate';
const sources = [
  { name: 'release backup', repo: 'example/releases', check: 'release' },
  { name: 'Hermes backup', repo: 'example/commits', check: 'commit', path: 'hermes' },
  { name: 'retired backup', repo: 'example/retired', check: 'commit', retired: true },
  { name: 'private backup', repo: 'example/private', check: 'release', private: true },
];

test('reports freshness, retirement and missing credentials and reconciles one issue per source', async () => {
  const issues = [
    { number: 1, title: 'Backup stale: release backup', state: 'open' },
    { number: 2, title: 'Backup stale: retired backup', state: 'open' },
  ];
  const writes = [];
  let commitDate = '2026-12-18T00:00:00Z';
  const fetch = async (url, { method, headers, body }) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    if (pathname === '/repos/example/releases/releases/latest') {
      assert.equal(headers.Authorization, undefined);
      return Response.json({ published_at: '2026-12-19T12:00:00Z' });
    }
    if (pathname === '/repos/example/commits/commits') {
      assert.equal(headers.Authorization, undefined);
      assert.equal(searchParams.get('path'), 'hermes');
      assert.equal(searchParams.get('per_page'), '1');
      return Response.json([{ commit: { committer: { date: commitDate } } }]);
    }
    if (pathname === '/repos/example/private/releases/latest') {
      assert.equal(headers.Authorization, 'Bearer mock-backup-read-token');
      return Response.json({ published_at: '2026-12-19T12:00:00Z' });
    }
    assert.equal(headers.Authorization, 'Bearer mock-issues-token');
    const path = '/repos/' + issueRepo + '/issues';
    if (pathname === path && method === 'GET') {
      assert.equal(searchParams.get('state'), 'all');
      return Response.json(issues);
    }
    const update = JSON.parse(body);
    writes.push([method, pathname, update]);
    if (pathname === path && method === 'POST') {
      const issue = { ...update, number: 3, state: 'open' };
      issues.push(issue);
      return Response.json(issue, { status: 201 });
    }
    assert.equal(method, 'PATCH');
    const issue = issues.find(({ number }) => pathname === path + '/' + number);
    assert.ok(issue);
    return Response.json(Object.assign(issue, update));
  };
  const run = backupReadToken => monitorBackups({
    sources, issueRepo, issueToken: 'mock-issues-token', backupReadToken, now, fetch,
  });
  const first = await run();
  assert.deepEqual(first.map(({ status }) => status), [
    'fresh', 'stale', 'retired', 'skipped: no token',
  ]);
  assert.equal(first[0].ageHours, 12);
  assert.equal(first[1].ageHours, 48);
  assert.deepEqual(writes.map(([method]) => method), ['PATCH', 'POST', 'PATCH']);
  assert.equal(issues[0].state, 'closed');
  assert.equal(issues[1].state, 'closed');
  assert.equal(issues[1].state_reason, 'not_planned');
  assert.equal(issues[2].title, 'Backup stale: Hermes backup');

  // A later stale backup updates the same issue, then recovery closes it.
  commitDate = '2026-12-18T06:00:00Z';
  await run();
  assert.equal(writes.at(-1)[0], 'PATCH');
  assert.match(issues[2].body, /2026-12-18T06:00:00/);
  commitDate = '2026-12-18T12:00:00Z';
  assert.equal((await run())[1].status, 'fresh');
  assert.equal(issues[2].state, 'closed');
  commitDate = '2026-12-18T11:00:00Z';
  assert.equal((await run())[1].status, 'stale');
  assert.equal(issues[2].state, 'open');
  assert.equal(writes.filter(([method]) => method === 'POST').length, 1);
  assert.equal((await run('mock-backup-read-token'))[3].status, 'fresh');
});

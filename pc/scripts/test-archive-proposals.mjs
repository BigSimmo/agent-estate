import assert from 'node:assert/strict';
import test from 'node:test';
import { selectArchiveProposals, collectProposals, parseArgs } from './archive-proposals.mjs';

const NOW = new Date('2026-12-19T00:00:00Z');
const day = (n) => new Date(NOW.getTime() - n * 864e5).toISOString();
const task = (id, status, completedAt) => ({ id, identifier: `JOSA-${id}`, status, completedAt });
const pr = (repo, branch, state, mergedAt, number = 1) => ({ repo, branch, state, mergedAt, number });

test('done/cancelled tasks older than 14 days are proposed; younger or no completedAt are not', () => {
  const r = selectArchiveProposals({
    now: NOW,
    prs: [],
    tasks: [
      task('a', 'done', day(15)),
      task('b', 'cancelled', day(30)),
      task('c', 'done', day(13)),
      task('d', 'done', day(14)),
      task('e', 'done', null),
      task('f', 'in_progress', day(40)),
    ],
  });
  assert.deepEqual(r.tasks.map((t) => t.id), ['b', 'a']);
  assert.deepEqual(Object.keys(r.tasks[0]).sort(), ['completedAt', 'id', 'identifier']);
  assert.equal(r.generatedAt, NOW.toISOString());
});

test('merged branches older than 14 days proposed; open/unmerged/protected never', () => {
  const r = selectArchiveProposals({
    now: NOW,
    tasks: [],
    prs: [
      pr('o/r', 'old-merged', 'closed', day(20), 5),
      pr('o/r', 'recent', 'closed', day(3), 6),
      pr('o/r', 'open-one', 'open', null, 7),
      pr('o/r', 'closed-unmerged', 'closed', null, 8),
      pr('o/r', 'review-base', 'closed', day(60), 9),
      pr('o/r', 'main', 'closed', day(60), 10),
      pr('o/r', 'reopened', 'closed', day(30), 11),
      pr('o/r', 'reopened', 'open', null, 12),
    ],
  });
  assert.deepEqual(r.branches, [{ repo: 'o/r', branch: 'old-merged', mergedAt: day(20), pr: 5 }]);
});

test('output is sorted deterministically', () => {
  const r = selectArchiveProposals({
    now: NOW,
    tasks: [task('z', 'done', day(20)), task('y', 'done', day(30)), task('x', 'done', day(20))],
    prs: [pr('b/r', 'k', 'closed', day(20), 2), pr('a/r', 'z', 'closed', day(20), 3), pr('a/r', 'a', 'closed', day(20), 4)],
  });
  assert.deepEqual(r.tasks.map((t) => t.id), ['y', 'x', 'z']);
  assert.deepEqual(r.branches.map((b) => `${b.repo}:${b.branch}`), ['a/r:a', 'a/r:z', 'b/r:k']);
});

test('collectProposals uses only GET requests on injected clients', async () => {
  const calls = [];
  const paperclip = async (req) => {
    calls.push({ client: 'paperclip', ...req });
    return [task('a', 'done', day(20)), task('b', 'done', day(1))];
  };
  const github = async (req) => {
    calls.push({ client: 'github', ...req });
    if (req.path.includes('page=2')) return [];
    return [{ number: 5, state: 'closed', merged_at: day(20), head: { ref: 'feat', repo: { full_name: 'o/r' } } },
            { number: 6, state: 'closed', merged_at: day(20), head: { ref: 'fork-br', repo: { full_name: 'x/fork' } } }];
  };
  const r = await collectProposals({ paperclip, github, repos: ['o/r'], now: NOW });
  assert.ok(calls.length >= 2);
  assert.ok(calls.every((c) => c.method === 'GET'), JSON.stringify(calls));
  assert.deepEqual(r.tasks.map((t) => t.id), ['a']);
  assert.deepEqual(r.branches, [{ repo: 'o/r', branch: 'feat', mergedAt: day(20), pr: 5 }]);
});

test('script source contains no mutating verbs', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./archive-proposals.mjs', import.meta.url), 'utf8');
  for (const w of ['archive(', 'PATCH', 'POST', 'PUT', 'DELETE', 'git push', '.delete(', '.update(']) {
    assert.ok(!src.includes(w), `forbidden token: ${w}`);
  }
});

test('parseArgs reads --repos list', () => {
  assert.deepEqual(parseArgs(['--repos', 'a/b,c/d']).repos, ['a/b', 'c/d']);
  assert.deepEqual(parseArgs(['--repos=a/b']).repos, ['a/b']);
  assert.deepEqual(parseArgs([]).repos, []);
});

test('parseArgs rejects a --tasks-path that could point at another host', () => {
  assert.equal(parseArgs(['--tasks-path', '/api/companies/x/issues']).tasksPath, '/api/companies/x/issues');
  assert.throws(() => parseArgs(['--tasks-path', 'https://evil.example/x']));
  assert.throws(() => parseArgs(['--tasks-path', '//evil.example/x']));
  assert.throws(() => parseArgs(['--tasks-path', '/\\evil.example/x']));
});

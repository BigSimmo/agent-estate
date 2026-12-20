import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, evaluatePr, main, guardPaths, loadConfig, parseApproval } from './guard-review.mjs';

const config = loadConfig();
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (body = 'AUTHOR-AGENT: agent-one\nsummary') => ({ head: { sha: HEAD }, user: { login: 'shared-login' }, body });
const comment = (body, over = {}) => ({ body, author_association: 'OWNER', user: { login: 'shared-login', type: 'User' }, ...over });
const GUARD = ['vm/services/paperclip-guard-proxy.mjs'];
const run = (o) => evaluate({ pr: pr(), files: GUARD, comments: [], reviews: [], config, ...o });

test('no guard files -> success', () => {
  const r = run({ files: ['docs/readme.md', 'pc/scripts/tool.mjs'] });
  assert.deepEqual(r, { state: 'success', description: 'no guard files changed' });
});
test('guard file, no approval -> failure', () => assert.equal(run({}).state, 'failure'));
test('approval for an older sha -> failure', () => {
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`)] }).state, 'failure');
});
test('REVIEWER equal to AUTHOR-AGENT -> failure', () => {
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: Agent-One`)] }).state, 'failure');
});
test('missing AUTHOR-AGENT -> failure', () => {
  const r = run({ pr: pr('no declaration'), comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] });
  assert.equal(r.state, 'failure');
});
test('missing REVIEWER from same login -> failure', () => {
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD}`)] }).state, 'failure');
});
test('untrusted association is ignored', () => {
  const c = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { author_association: 'NONE' });
  assert.equal(run({ comments: [c] }).state, 'failure');
});
test('github-actions bot comment is ignored', () => {
  const c = comment(`REVIEW: APPROVE ${HEAD}`, { user: { login: 'github-actions[bot]', type: 'Bot' } });
  assert.equal(run({ comments: [c] }).state, 'failure');
});
test('valid independent approval for head -> success naming reviewer', () => {
  const r = run({ comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /agent-two/);
});
test('short sha prefix approval (>=7) -> success', () => {
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD.slice(0, 8)}\nREVIEWER: agent-two`)] }).state, 'success');
});
test('formal APPROVED review from a different login on head -> success', () => {
  const rv = { state: 'APPROVED', commit_id: HEAD, author_association: 'COLLABORATOR', user: { login: 'other-human' } };
  assert.equal(run({ reviews: [rv] }).state, 'success');
});
test('formal review on older sha, from the author, or later changes-requested -> failure', () => {
  const base = { state: 'APPROVED', commit_id: HEAD, author_association: 'COLLABORATOR', user: { login: 'other-human' } };
  assert.equal(run({ reviews: [{ ...base, commit_id: OLD }] }).state, 'failure');
  assert.equal(run({ reviews: [{ ...base, user: { login: 'Shared-Login' } }] }).state, 'failure');
  assert.equal(run({ reviews: [base, { ...base, state: 'CHANGES_REQUESTED' }] }).state, 'failure');
});
test('comment from a different login needs no declarations', () => {
  const c = comment(`REVIEW: APPROVE ${HEAD}`, { user: { login: 'second-account', type: 'User' } });
  assert.equal(run({ pr: pr('no declaration'), comments: [c] }).state, 'success');
});
test('empty or truncated file list fails closed', () => {
  assert.equal(run({ files: [] }).state, 'failure');
  assert.equal(run({ files: Array(3000).fill('a.md') }).state, 'failure');
});
test('parseApproval needs a whole line', () => {
  assert.equal(parseApproval(`please REVIEW: APPROVE ${HEAD}`), null);
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD} lgtm`), HEAD);
});
test('guard list catches the real guard files', () => {
  const files = [
    'vm/services/paperclip-phi.mjs', 'vm/services/paperclip-guard-proxy.mjs', 'pc/adapters/owner-approval.mjs',
    'pc/worker/phi-filter.mjs', '.github/workflows/estate-checks.yml', 'pc/openclaw/browsernode-estop-guard.cjs',
    'pc/worker/tests/estop-expiry.test.mjs', 'pc/worker/vendor/sensitive-patterns.json', 'AGENTS.md', '.github/CODEOWNERS',
    'tools/guard-review/guard-review.mjs',
  ];
  assert.deepEqual(guardPaths(files, config), [...files].sort());
  assert.deepEqual(guardPaths(['docs/graphics.md', 'pc/scripts/philosophy.mjs', 'README.md', 'vm/services/paperclip-mcp.mjs'], config), []);
});

// ---- GitHub I/O (mocked fetch) ----
function mockGithub({ failFiles = false, prs = [] } = {}) {
  const posts = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || 'GET';
    const ok = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    if (method === 'POST') { posts.push({ path, body: JSON.parse(init.body) }); return ok({}); }
    if (path.endsWith('/files')) return failFiles ? { ok: false, status: 503, text: async () => '' } : ok([{ filename: GUARD[0] }]);
    if (path.endsWith('/comments') || path.endsWith('/reviews')) return ok([]);
    if (path.endsWith('/pulls')) return ok(prs);
    if (path.includes('/pulls/')) return ok(pr());
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { posts, restore: () => { globalThis.fetch = real; } };
}

test('status goes pending before inputs are fetched, so a failed fetch cannot leave a stale success', async () => {
  const m = mockGithub({ failFiles: true });
  try {
    await assert.rejects(evaluatePr({ repo: 'o/r', number: 1, token: 't', config }), /503/);
    assert.equal(m.posts.length, 1);
    assert.equal(m.posts[0].body.state, 'pending');
    assert.equal(m.posts[0].body.context, 'guard-review');
    assert.ok(m.posts[0].path.endsWith(`/statuses/${HEAD}`));
  } finally { m.restore(); }
});

test('successful evaluation posts pending then the result', async () => {
  const m = mockGithub();
  try {
    await evaluatePr({ repo: 'o/r', number: 1, token: 't', config });
    assert.deepEqual(m.posts.map((p) => p.body.state), ['pending', 'failure']);
  } finally { m.restore(); }
});

test('workflow_run path resolves the PR from the head sha (fork PRs) and ignores stale heads', async () => {
  const m = mockGithub({ prs: [{ number: 1, state: 'open', head: { sha: HEAD } }, { number: 2, state: 'open', head: { sha: OLD } }, { number: 3, state: 'closed', head: { sha: HEAD } }] });
  try {
    const code = await main({ GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', HEAD_SHA: HEAD });
    assert.equal(code, 0);
    assert.deepEqual(m.posts.map((p) => p.body.state), ['pending', 'failure']);
  } finally { m.restore(); }
});

test('main refuses without a PR number or head sha', async () => {
  assert.equal(await main({ GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }), 1);
});

test('workflow triggers: comment deletion and review events routed through workflow_run', async () => {
  const { readFileSync } = await import('node:fs');
  const wf = readFileSync(new URL('../../.github/workflows/guard-review.yml', import.meta.url), 'utf8');
  assert.match(wf, /issue_comment:\n\s+types: \[created, edited, deleted\]/);
  assert.match(wf, /workflow_run:\n\s+workflows: \[guard-review-review-events\]/);
  assert.doesNotMatch(wf, /^\s{2}pull_request_review:/m);
  const rv = readFileSync(new URL('../../.github/workflows/guard-review-review-events.yml', import.meta.url), 'utf8');
  assert.match(rv, /pull_request_review:\n\s+types: \[submitted, dismissed\]/);
  assert.doesNotMatch(rv, /checkout|secrets\./);
});

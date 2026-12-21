import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, guardPaths, loadConfig, parseApproval, processPr, main, paged, topPaths, matchesPathWord } from './guard-review.mjs';

const config = loadConfig();
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (body = 'AUTHOR-AGENT: agent-one\nsummary') => ({ head: { sha: HEAD }, user: { login: 'shared-login' }, body });
const comment = (body, over = {}) => ({ body, author_association: 'OWNER', user: { login: 'shared-login', type: 'User' }, ...over });
const GUARD = ['vm/services/paperclip-guard-proxy.mjs'];
const run = (o) => evaluate({ pr: pr(), files: GUARD, comments: [], reviews: [], config, ...o });

const GUARD_SCOPE = { ...config, scope: 'guard' };
const ALL_SCOPE = { ...config, scope: 'all' };
const PLAIN = ['docs/readme.md', 'pc/scripts/tool.mjs'];

const SELF = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`);
test('scope guard: no guard files + author self-review -> success', () => {
  const r = run({ files: PLAIN, config: GUARD_SCOPE, comments: [SELF] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /SELF-REVIEW: PASS/);
});
// Josh, 21 Dec 2026: "only require a review for high risk PRs to prevent this backlog."
test('repo config reviews only high-risk PRs', () => assert.equal(config.scope, 'guard'));
test('repo config: plain PR passes on self-review, high-risk paths still need an approval', () => {
  assert.equal(run({ files: PLAIN, comments: [SELF] }).state, 'success');
  for (const f of ['vm/services/paperclip-phi.mjs', 'pc/adapters/owner-approval.mjs', 'pc/worker/phi-filter.mjs',
    'vm/scripts/deploy-sidecar.sh', 'pc/scripts/secret-scan.mjs', 'docs/clinical-notes.md', 'vm/patient-check.mjs',
    'pc/scripts/rotate-token.mjs', '.github/workflows/x.yml', 'pc/estop/stop.ps1', 'AGENTS.md',
    'pc/scripts/paperclip-key-consumers.mjs', '.githooks/pre-commit', 'pc/hooks/pre-tool.mjs',
    'CLAUDE.md', 'GEMINI.md', 'pc/CLAUDE.md', 'pc/bridges/paperclip-review-autoclose.py', 'pc/bridges/test_paperclip_review_autoclose.py']) {
    assert.equal(run({ files: ['docs/readme.md', f], comments: [SELF] }).state, 'failure', f);
  }
});
test('low risk: no self-review, stale, wrong agent, no AUTHOR-AGENT or untrusted -> failure', () => {
  const fail = (o) => assert.equal(run({ files: PLAIN, ...o }).state, 'failure', JSON.stringify(o.comments?.[0]?.body || o));
  fail({ comments: [] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`)] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD.slice(0, 12)}\nREVIEWER: agent-one`)] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-two`)] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD}`)] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD} if ok\nREVIEWER: agent-one`)] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, { author_association: 'NONE' })] });
  fail({ comments: [comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, { user: { login: 'someone-else', type: 'User' } })] });
  fail({ comments: [SELF], pr: pr('summary only') });
});
test('low risk: a trusted REVIEW: CHANGES holds until a later independent approval', () => {
  const changes = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`, { updated_at: '2026-12-21T01:00:00Z' });
  const self = { ...SELF, updated_at: '2026-12-21T02:00:00Z' };
  const r = run({ files: PLAIN, comments: [changes, self] });
  assert.equal(r.state, 'failure');
  assert.match(r.description, /CHANGES/);
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { updated_at: '2026-12-21T03:00:00Z' });
  assert.equal(run({ files: PLAIN, comments: [changes, self, approve] }).state, 'success');
});
test('low risk: an independent approval of the exact head passes without a self-review', () => {
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const r = run({ files: PLAIN, comments: [approve] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /independent approval/);
  assert.equal(run({ files: PLAIN, comments: [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`)] }).state, 'failure');
  assert.equal(run({ files: PLAIN, comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-one`)] }).state, 'failure');
});
test('scope all: plain PR without approval -> failure', () => {
  const r = run({ files: PLAIN, config: ALL_SCOPE });
  assert.equal(r.state, 'failure');
  assert.match(r.description, /every PR needs review/);
});
test('scope all: plain PR with independent approval -> success', () => {
  const r = run({ files: PLAIN, config: ALL_SCOPE, comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] });
  assert.equal(r.state, 'success');
});
test('scope all: approval on an older sha -> failure', () => {
  const r = run({ files: PLAIN, config: ALL_SCOPE, comments: [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`)] });
  assert.equal(r.state, 'failure');
});
test('scope all: exempt bot author passes plain PR but not a guard PR', () => {
  const bot = { head: { sha: HEAD }, user: { login: 'dependabot[bot]', type: 'Bot' }, body: '' };
  assert.equal(evaluate({ pr: bot, files: PLAIN, comments: [], reviews: [], config: ALL_SCOPE }).state, 'success');
  assert.equal(evaluate({ pr: bot, files: GUARD, comments: [], reviews: [], config: ALL_SCOPE }).state, 'failure');
});
test('scope all: a User account with an exempt-looking login is not exempt', () => {
  const fake = { head: { sha: HEAD }, user: { login: 'dependabot[bot]', type: 'User' }, body: '' };
  assert.equal(evaluate({ pr: fake, files: PLAIN, comments: [], reviews: [], config: ALL_SCOPE }).state, 'failure');
  const noType = { head: { sha: HEAD }, user: { login: 'dependabot[bot]' }, body: '' };
  assert.equal(evaluate({ pr: noType, files: PLAIN, comments: [], reviews: [], config: ALL_SCOPE }).state, 'failure');
});
test('unknown scope fails closed, even with no guard files', () => {
  for (const scope of ['ALL', 'everything', '', null]) {
    const r = evaluate({ pr: { head: { sha: HEAD }, user: { login: 'someone' }, body: '' }, files: PLAIN, comments: [], reviews: [], config: { ...config, scope } });
    assert.equal(r.state, 'failure', String(scope));
  }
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
test('short sha approval -> failure (full 40-char sha required)', () => {
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD.slice(0, 8)}\nREVIEWER: agent-two`)] }).state, 'failure');
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD.slice(0, 39)}\nREVIEWER: agent-two`)] }).state, 'failure');
});
test('later REVIEW: CHANGES cancels an earlier approval; a later approval wins again', () => {
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const no = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-three`);
  assert.equal(run({ comments: [ok, no] }).state, 'failure');
  assert.equal(run({ comments: [comment('REVIEW: CHANGES\nREVIEWER: agent-three'), ok] }).state, 'success');
  assert.equal(run({ comments: [ok, comment('REVIEW: CHANGES', { author_association: 'NONE' })] }).state, 'success');
});
test('a changes request cancels a formal approval before it, from either source', () => {
  const rv = (state, at, login = 'other-human') => ({ state, commit_id: HEAD, submitted_at: at, author_association: 'COLLABORATOR', user: { login } });
  const changes = comment('REVIEW: CHANGES\nREVIEWER: agent-three', { created_at: '2026-12-20T12:00:00Z' });
  assert.equal(run({ reviews: [rv('APPROVED', '2026-12-20T11:00:00Z')], comments: [changes] }).state, 'failure');
  assert.equal(run({ reviews: [rv('APPROVED', '2026-12-20T13:00:00Z')], comments: [changes] }).state, 'success');
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-20T11:00:00Z' });
  assert.equal(run({ comments: [ok], reviews: [rv('CHANGES_REQUESTED', '2026-12-20T12:00:00Z', 'third-human')] }).state, 'failure');
  const later = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-20T13:00:00Z' });
  assert.equal(run({ comments: [later], reviews: [rv('CHANGES_REQUESTED', '2026-12-20T12:00:00Z', 'third-human')] }).state, 'success');
});
test('an edit moves a verdict in the timeline', () => {
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-20T11:00:00Z' });
  const editedToChanges = comment('REVIEW: CHANGES\nREVIEWER: agent-three', { created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T12:00:00Z' });
  assert.equal(run({ comments: [editedToChanges, ok] }).state, 'failure');
  const changes = comment('REVIEW: CHANGES\nREVIEWER: agent-three', { created_at: '2026-12-20T11:00:00Z' });
  const editedToApprove = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T12:00:00Z' });
  assert.equal(run({ comments: [editedToApprove, changes] }).state, 'success');
});
test('failure message asks for the full sha', () => assert.match(run({}).description, /full 40-char head sha/));
test('indented or quoted approval line does not count', () => {
  assert.equal(run({ comments: [comment(`    REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] }).state, 'failure');
  assert.equal(run({ comments: [comment(`> REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] }).state, 'failure');
});
test('PR with no author login fails closed unless the declarations prove independence', () => {
  const anon = { ...pr(), user: null };
  const other = comment(`REVIEW: APPROVE ${HEAD}`, { user: { login: 'second-account', type: 'User' } });
  const rv = { state: 'APPROVED', commit_id: HEAD, author_association: 'COLLABORATOR', user: { login: 'other-human' } };
  assert.equal(run({ pr: anon, comments: [other] }).state, 'failure');
  assert.equal(run({ pr: anon, reviews: [rv] }).state, 'failure');
  assert.equal(run({ pr: anon, comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] }).state, 'success');
});
test('paged fails closed instead of truncating', async () => {
  const full = async () => Array(100).fill({});
  await assert.rejects(paged('/x', 't', full, 3), /refusing a truncated list/);
  let n = 0;
  const two = async () => (++n === 1 ? Array(100).fill({}) : [{}]);
  assert.equal((await paged('/x', 't', two, 3)).length, 101);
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
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD} lgtm`), null);
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD} if tests pass`), null);
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD}  `), HEAD);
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

// JOSA-1589 #4: substring matches (`token` in tokenizer, `auth` in oauth, `gate` in gateway)
// must not pull ordinary docs into high-risk review. Whole path segments still do.
const ORDINARY_SUBSTRING_DOCS = [
  'docs/tokenizer.md',
  'docs/tokenizer-habits-cheat-sheet.md',
  'docs/sender-guide.md',
  'docs/send-off-notes.md',
  'docs/webhook.md',
  'docs/hooked-on-markdown.md',
  'docs/aggregate-report.md',
  'docs/gateway-notes.md',
  'docs/delegate-list.md',
  'docs/deployment-handbook.md',
  'docs/installation-guide.md',
  'docs/prerelease-checklist.md',
  'docs/oauth.md',
  'docs/oauth-glossary.md',
  'docs/author-notes.md',
  'notes/keyboard-shortcuts.md',
  'docs/monkey-patch.md',
];
test('ordinary docs with high-risk substrings are not guard or top paths', () => {
  assert.equal(matchesPathWord('docs/tokenizer.md', 'token'), false);
  assert.equal(matchesPathWord('docs/oauth.md', 'auth'), false);
  assert.equal(matchesPathWord('docs/gateway-notes.md', 'gate'), false);
  assert.equal(matchesPathWord('docs/webhook.md', 'hook'), false);
  assert.equal(matchesPathWord('docs/deployment-handbook.md', 'deploy'), false);
  assert.equal(matchesPathWord('docs/installation-guide.md', 'install'), false);
  assert.equal(matchesPathWord('docs/prerelease-checklist.md', 'release'), false);
  assert.equal(matchesPathWord('docs/author-notes.md', 'auth'), false);
  assert.deepEqual(guardPaths(ORDINARY_SUBSTRING_DOCS, config), []);
  assert.deepEqual(topPaths(ORDINARY_SUBSTRING_DOCS, config), []);
  for (const f of ORDINARY_SUBSTRING_DOCS) {
    const r = run({ files: [f], comments: [SELF] });
    assert.equal(r.state, 'success', f);
    assert.match(r.description, /SELF-REVIEW: PASS/, f);
  }
});
test('whole-segment and explicit high-risk paths still need review', () => {
  const high = [
    'vm/services/paperclip-guard-proxy.mjs',
    'vm/services/paperclip-phi.mjs',
    'pc/worker/phi-filter.mjs',
    '.githooks/pre-commit',
    '.githooks/pre-push',
    '.github/workflows/estate-checks.yml',
    '.github/CODEOWNERS',
    'pc/hooks/pre-tool.mjs',
    'pc/scripts/rotate-token.mjs',
    'pc/scripts/ensure-windows-codex-auth-patch.mjs',
    'pc/scripts/ensure-oauth-reliability-patch.mjs',
    'pc/scripts/ensure-mcp-oauth-resource-patch.mjs',
    'servers/pc/browser-use/cf_access_browser_auth.py',
    'vm/scripts/deploy-sidecar.sh',
    'tools/deployment-receipt/verify.py',
    'pc/scripts/deployed-vs-repo-check.mjs',
    'deployment-layout.test.mjs',
    'vm/worker/install-worker.sh',
    'pc/scripts/secret-scan.mjs',
    'vm/worker/fetch-cloud-secrets.sh',
    'registry/credentials/api-vault-item-019ef770798d9c4aff5d.json',
    'pc/adapters/owner-approval.mjs',
    'hermes-pc-control/owner_approval.py',
    'docs/record-deploy.md',
    'docs/install-notes.md',
    'docs/clinical-notes.md',
    'AGENTS.md',
    'certs/server.pem',
    'pc/scripts/log-pipe-redactor.mjs',
    'pc/scripts/paperclip-key-consumers.mjs',
  ];
  assert.deepEqual(guardPaths(high, config), [...high].sort());
  for (const f of high) {
    assert.equal(run({ files: ['docs/readme.md', f], comments: [SELF] }).state, 'failure', f);
  }
  // Auth scripts stay high-risk (independent review or Codex + self-review). Top-level
  // oauth/deploy/hook/credential paths still refuse a Codex-only pass.
  assert.equal(evaluate({ pr: pr(), files: ['pc/scripts/ensure-windows-codex-auth-patch.mjs'], comments: [SELF], reviews: [], config }).state, 'failure');
  for (const f of ['pc/scripts/ensure-oauth-reliability-patch.mjs',
    'vm/scripts/deploy-sidecar.sh', 'pc/hooks/pre-tool.mjs',
    '.githooks/pre-push', 'vm/services/paperclip-guard-proxy.mjs', 'registry/credentials/login-vault-item-0445273622752ff5fcad.json',
    'tools/deployment-receipt/verify.py', 'pc/scripts/deployed-vs-repo-check.mjs',
    'pc/scripts/uninstall-pc-door-service.ps1', 'deployment-layout.test.mjs']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
});
test('segment matcher accepts hyphen and underscore phrases and .pem extensions', () => {
  assert.equal(matchesPathWord('pc/adapters/owner-approval.mjs', 'owner-approval'), true);
  assert.equal(matchesPathWord('hermes-pc-control/owner_approval.py', 'owner-approval'), true);
  assert.equal(matchesPathWord('docs/hard-line.md', 'hard-line'), true);
  assert.equal(matchesPathWord('certs/server.pem', '.pem'), true);
  assert.equal(matchesPathWord('docs/readme.md', 'token'), false);
  assert.equal(matchesPathWord('pc/scripts/rotate-token.mjs', 'token'), true);
});

// ---- I/O paths with a fake GitHub API (synthetic) ----
const fakeApi = ({ prs = { 7: pr() }, files = GUARD, comments = [], reviews = [], failOn = null, current = {} } = {}) => {
  const posts = [];
  const api = {
    async call(method, path, _t, body) {
      if (method === 'POST') { posts.push({ path, ...body }); return {}; }
      const st = /\/commits\/([0-9a-f]+)\/status$/.exec(path);
      if (st) return { statuses: current[st[1]] ? [{ context: 'guard-review', ...current[st[1]] }] : [] };
      const m = /\/pulls\/(\d+)$/.exec(path);
      if (m) return prs[m[1]];
      throw new Error(`unexpected ${method} ${path}`);
    },
    async paged(path) {
      if (failOn && path.includes(failOn)) throw new Error(`GET ${path} -> 500`);
      if (path.endsWith('/files')) return files.map((filename) => ({ filename }));
      if (path.endsWith('/comments')) return comments;
      if (path.endsWith('/reviews')) return reviews;
      if (path.includes('/pulls?state=open')) return Object.keys(prs).map((n) => ({ number: Number(n) }));
      throw new Error(`unexpected paged ${path}`);
    },
  };
  return { api, posts };
};
const quiet = (fn) => async (...a) => { const l = console.log, e = console.error; console.log = console.error = () => {}; try { return await fn(...a); } finally { console.log = l; console.error = e; } };
const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };

test('pending is posted first, then the final state', quiet(async () => {
  const { api, posts } = fakeApi();
  await processPr({ repo: 'o/r', number: 7, token: 't', config, api });
  assert.deepEqual(posts.map((p) => p.state), ['pending', 'failure']);
  assert.ok(posts.every((p) => p.path === `/repos/o/r/statuses/${HEAD}` && p.context === 'guard-review'));
}));
test('fetch error after head known posts failure then rethrows', quiet(async () => {
  const { api, posts } = fakeApi({ failOn: '/comments' });
  await assert.rejects(processPr({ repo: 'o/r', number: 7, token: 't', config, api }), /500/);
  assert.deepEqual(posts.map((p) => p.state), ['pending', 'failure']);
  assert.match(posts[1].description, /evaluation error/);
}));
test('deleted approval comment: re-evaluation without it fails (was success)', quiet(async () => {
  const approval = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const before = fakeApi({ comments: [approval] });
  await processPr({ repo: 'o/r', number: 7, token: 't', config, api: before.api });
  assert.equal(before.posts.at(-1).state, 'success');
  const after = fakeApi({ comments: [] });
  await processPr({ repo: 'o/r', number: 7, token: 't', config, api: after.api });
  assert.deepEqual(after.posts.map((p) => p.state), ['pending', 'failure']);
}));
test('workflow triggers: no pull_request_review, has deleted + schedule', async () => {
  const { readFileSync } = await import('node:fs');
  const y = readFileSync(new URL('../../.github/workflows/guard-review.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(y, /^\s*pull_request_review:/m);
  assert.match(y, /types: \[created, edited, deleted\]/);
  assert.match(y, /schedule:/);
  // PR body edits (RISK: high, AUTHOR-AGENT) re-run the default-branch check through workflow_run.
  assert.match(y, /workflows: \["Estate checks", "PR body edited"\]/);
  const ping = readFileSync(new URL('../../.github/workflows/pr-body-edited.yml', import.meta.url), 'utf8');
  assert.match(ping, /name: PR body edited/);
  assert.match(ping, /types: \[edited\]/);
});
test('scan mode evaluates every open PR and fails the run if one errors', quiet(async () => {
  const prs = { 7: pr(), 8: { ...pr(), head: { sha: OLD } } };
  const ok = fakeApi({ prs });
  assert.equal(await main(env, ['--scan'], ok.api), 0);
  assert.equal(ok.posts.filter((p) => p.state === 'pending').length, 0);
  assert.equal(ok.posts.length, 2);
  const bad = fakeApi({ prs, failOn: '/reviews' });
  assert.equal(await main(env, ['--scan'], bad.api), 1);
  assert.equal(bad.posts.filter((p) => p.state === 'failure').length, 2);
}));
test('main refuses without PR_NUMBER and without --scan', quiet(async () => {
  assert.equal(await main(env, [], fakeApi().api), 1);
}));
test('scan posts nothing when the current status already matches (status cap)', quiet(async () => {
  const first = fakeApi();
  await processPr({ repo: 'o/r', number: 7, token: 't', config, api: first.api });
  const final = first.posts.at(-1);
  const same = fakeApi({ current: { [HEAD]: { state: final.state, description: final.description } } });
  assert.equal(await main(env, ['--scan'], same.api), 0);
  assert.equal(same.posts.length, 0);
  const changed = fakeApi({ current: { [HEAD]: { state: 'success', description: 'old approval' } } });
  assert.equal(await main(env, ['--scan'], changed.api), 0);
  assert.deepEqual(changed.posts.map((p) => p.state), ['failure']);
}));
test('unreadable or malformed config replaces an earlier success with failure (event and scan)', quiet(async () => {
  const broken = () => { throw new Error('config unreadable'); };
  const ev = fakeApi();
  await assert.rejects(main({ ...env, PR_NUMBER: '7' }, [], ev.api, broken), /config unreadable/);
  assert.deepEqual(ev.posts.map((p) => p.state), ['pending', 'failure']);
  const sc = fakeApi({ current: { [HEAD]: { state: 'success', description: 'old approval' } } });
  assert.equal(await main(env, ['--scan'], sc.api, broken), 1);
  assert.deepEqual(sc.posts.map((p) => p.state), ['failure']);
  assert.match(sc.posts[0].description, /evaluation error/);
}));
test('structurally invalid config fails closed (empty object, wrong types) in event and scan mode', quiet(async () => {
  const { validateConfig } = await import('./guard-review.mjs');
  for (const bad of [{}, [], null, { paths: [], words: ['guard'] }, { paths: ['x'], words: 'guard' },
    { paths: ['x'], words: ['guard'], prefixes: [1] }, { paths: ['x'], words: ['guard'], phiBasenameWord: 'yes' },
    { paths: ['x'], words: ['guard'], scope: 'none' }, { paths: ['x'], words: ['guard'], topPaths: [1] },
    { paths: ['x'], words: ['guard'], topPrefixes: 'tools/' }]) {
    assert.throws(() => validateConfig(bad), /guard-review config/, JSON.stringify(bad));
  }
  assert.deepEqual(validateConfig(config), config, 'the shipped config is valid');
  const empty = () => validateConfig({});
  const ev = fakeApi();
  await assert.rejects(main({ ...env, PR_NUMBER: '7' }, [], ev.api, empty), /guard-review config/);
  assert.deepEqual(ev.posts.map((p) => p.state), ['pending', 'failure']);
  const sc = fakeApi({ current: { [HEAD]: { state: 'success', description: 'no guard files changed' } } });
  assert.equal(await main(env, ['--scan'], sc.api, empty), 1);
  assert.deepEqual(sc.posts.map((p) => p.state), ['failure']);
}));

test('RISK: high in the body or a trusted comment makes a plain PR need review', () => {
  const flaggedPr = pr('AUTHOR-AGENT: agent-one\nRISK: high\nsummary');
  assert.equal(evaluate({ pr: flaggedPr, files: PLAIN, comments: [], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: pr(), files: PLAIN, comments: [comment('RISK: high')], reviews: [], config }).state, 'failure');
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  assert.equal(evaluate({ pr: flaggedPr, files: PLAIN, comments: [approve], reviews: [], config }).state, 'success');
  // Untrusted or quoted markers do not count.
  assert.equal(evaluate({ pr: pr(), files: PLAIN, comments: [SELF, comment('RISK: high', { author_association: 'NONE' })], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: pr(), files: PLAIN, comments: [SELF, comment('> RISK: high')], reviews: [], config }).state, 'success');
});

test('exempt bot: low-risk PR passes without self-review, but a trusted CHANGES still holds it', () => {
  const bot = { head: { sha: HEAD }, user: { login: (config.exemptAuthors || ['dependabot[bot]'])[0], type: 'Bot' }, body: '' };
  const cfg = { ...config, exemptAuthors: [bot.user.login] };
  assert.equal(evaluate({ pr: bot, files: PLAIN, comments: [], reviews: [], config: cfg }).state, 'success');
  const changes = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-21T01:00:00Z' });
  const r = evaluate({ pr: bot, files: PLAIN, comments: [changes], reviews: [], config: cfg });
  assert.equal(r.state, 'failure');
  assert.match(r.description, /CHANGES/);
  const formal = [{ state: 'CHANGES_REQUESTED', author_association: 'OWNER', user: { login: 'reviewer' }, submitted_at: '2026-12-21T01:00:00Z', commit_id: HEAD }];
  assert.equal(evaluate({ pr: bot, files: PLAIN, comments: [], reviews: formal, config: { ...cfg, scope: 'all' } }).state, 'failure');
});

// Two levels (Josh, 21 Dec 2026 18:02 AWST).
const codexState = ({ commit = HEAD, unresolved = false, status = 'completed', login = 'chatgpt-codex-connector[bot]', type = 'Bot', sec = null, when = '2026-12-21T10:00:00Z' } = {}) => ({
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: commit, has_any_findings: unresolved, has_unresolved_findings: unresolved, status },
    security_review: sec || { commit_sha: null, has_any_findings: null, has_unresolved_findings: null, status: null },
  })} -->\n`,
  author_association: 'NONE', user: { login, type }, updated_at: when,
});
const MID = ['docs/readme.md', '.github/workflows/estate-checks.yml', 'AGENTS.md'];
test('middle level: clean Codex review of the head + self-review passes; either alone fails', () => {
  const ok = evaluate({ pr: pr(), files: MID, comments: [SELF, codexState()], reviews: [], config });
  assert.equal(ok.state, 'success');
  assert.match(ok.description, /clean automatic Codex review/);
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [codexState()], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF], reviews: [], config }).state, 'failure');
});
test('middle level: stale, findings, running, impostor, non-Bot, security findings, later finding state all fail', () => {
  for (const c of [codexState({ commit: OLD }), codexState({ unresolved: true }), codexState({ status: 'running' }),
    codexState({ login: 'chatgpt-codex-connector' }), codexState({ type: 'User' }),
    codexState({ sec: { commit_sha: HEAD, has_unresolved_findings: true, status: 'completed' } })]) {
    assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, c], reviews: [], config }).state, 'failure', c.body.slice(-160));
  }
  const later = codexState({ unresolved: true, when: '2026-12-21T11:00:00Z' });
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState(), later], reviews: [], config }).state, 'failure');
});
test('middle level: a trusted CHANGES holds even with a clean Codex review', () => {
  const changes = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-21T09:00:00Z' });
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [changes, SELF, codexState()], reviews: [], config }).state, 'failure');
});
test('top level never passes on the Codex bot; any other agent approval does; RISK: top lifts a PR', () => {
  for (const f of ['vm/services/paperclip-phi.mjs', 'vm/services/paperclip-guard-proxy.mjs', 'pc/adapters/owner-approval.mjs',
    'pc/scripts/secret-scan.mjs', 'docs/clinical-notes.md', 'vm/scripts/deploy-sidecar.sh', 'pc/estop/stop.ps1',
    'pc/scripts/rotate-token.mjs', 'pc/keys/a.json']) {
    assert.equal(evaluate({ pr: pr(), files: ['docs/readme.md', f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
    const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: any-agent`);
    assert.equal(evaluate({ pr: pr(), files: ['docs/readme.md', f], comments: [approve], reviews: [], config }).state, 'success', f);
  }
  const topPr = pr('AUTHOR-AGENT: agent-one\nRISK: top\n');
  assert.equal(evaluate({ pr: topPr, files: MID, comments: [SELF, codexState()], reviews: [], config }).state, 'failure');
});
test('RISK: top or a top path outside the guard list is never low risk', () => {
  const topPr = pr('AUTHOR-AGENT: agent-one\nRISK: top\n');
  assert.equal(evaluate({ pr: topPr, files: PLAIN, comments: [SELF], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: topPr, files: PLAIN, comments: [SELF, codexState()], reviews: [], config }).state, 'failure');
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  assert.equal(evaluate({ pr: topPr, files: PLAIN, comments: [approve], reviews: [], config }).state, 'success');
  for (const f of ['docs/install-notes.md', 'notes/release-plan.md']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
});
test('Codex state: running security review, malformed JSON and an earlier quoted clean marker do not count', () => {
  const running = codexState({ sec: { commit_sha: HEAD, has_unresolved_findings: false, status: 'running' } });
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, running], reviews: [], config }).state, 'failure');
  const bad = { ...codexState(), body: '<!-- codex-review-state:v1 {"code_review": "x"} -->' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, bad], reviews: [], config }).state, 'failure');
  const two = { ...codexState(), body: codexState().body + codexState({ unresolved: true }).body };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, two], reviews: [], config }).state, 'failure');
});
test('top level matches underscore names and emergency/hard-stop files', () => {
  for (const f of ['hermes-pc-control/owner_approval.py', 'vm/guard_proxy.mjs', 'pc/emergency_stop_holds.py', 'pc/hooks/hardstops.mjs', 'pc/pc-shell-gate.mjs', 'pc/shared-guard-adapter.mjs']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
});
test('approval enforcement is top level; a newer unreadable bot state beats an older clean one', () => {
  for (const f of ['approval_record.py', 'hermes-pc-control/_approve-cloud.py', 'pc/protect-ward-flow.mjs', 'pc/memory-guard.mjs']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
  const newerBad = { ...codexState({ when: '2026-12-21T11:00:00Z' }), body: '<!-- codex-review-state:v1 {not json} -->' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState(), newerBad], reviews: [], config }).state, 'failure');
});
test('hook code is top level; a malformed newest marker fails closed', () => {
  for (const f of ['pc/hooks/pre-tool.mjs', '.githooks/pre-push', 'servers/workers/shared/guard.ts']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
  const broken = { ...codexState({ when: '2026-12-21T11:00:00Z' }), body: '<!-- codex-review-state:v1 {"code_review": -->' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState(), broken], reviews: [], config }).state, 'failure');
});
test('cloud intake is top level; a truncated newest marker (no closing delimiter) fails closed', () => {
  assert.equal(evaluate({ pr: pr(), files: ['cloud-intake.mjs'], comments: [SELF, codexState()], reviews: [], config }).state, 'failure');
  const cut = { ...codexState({ when: '2026-12-21T11:00:00Z' }), body: '<!-- codex-review-state:v1 {"code_review": {"commit_sha"' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState(), cut], reviews: [], config }).state, 'failure');
  const tail = { ...codexState(), body: codexState().body + '\n<!-- codex-review-state:v1 {"code_review"' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, tail], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState()], reviews: [], config }).state, 'success');
});

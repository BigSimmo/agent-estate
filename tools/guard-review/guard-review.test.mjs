import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, guardPaths, loadConfig, parseApproval, processPr, main, paged, diffSignature, sameDiffHeads, topPaths, reviewCapState } from './guard-review.mjs';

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
test('scope guard: no guard files -> success with or without a self-review (item 23)', () => {
  const r = run({ files: PLAIN, config: GUARD_SCOPE, comments: [SELF] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /low risk/);
  assert.equal(run({ files: PLAIN, config: GUARD_SCOPE, comments: [] }).state, 'success');
});
// Josh, 21 Dec 2026: "only require a review for high risk PRs to prevent this backlog."
test('repo config reviews only high-risk PRs', () => assert.equal(config.scope, 'guard'));
test('repo config: plain PR passes with no self-review, high-risk paths still need an approval', () => {
  assert.equal(run({ files: PLAIN, comments: [] }).state, 'success');
  for (const f of ['vm/services/paperclip-phi.mjs', 'pc/adapters/owner-approval.mjs', 'pc/worker/phi-filter.mjs',
    'pc/scripts/secret-scan.mjs', 'docs/clinical-notes.md', 'vm/patient-check.mjs',
    '.github/workflows/x.yml', 'pc/estop/stop.ps1', 'AGENTS.md', 'pc/keys/a.json',
    '.githooks/pre-commit', 'CLAUDE.md', 'GEMINI.md', 'pc/CLAUDE.md', 'pc/bridges/paperclip-review-autoclose.py']) {
    assert.equal(run({ files: ['docs/readme.md', f], comments: [SELF] }).state, 'failure', f);
  }
});
test('low risk: a RISK: high or RISK: top line still makes a plain PR need review (item 23)', () => {
  for (const r of ['high', 'top']) {
    assert.equal(run({ files: PLAIN, pr: pr(`AUTHOR-AGENT: agent-one\nRISK: ${r}\n`), comments: [SELF] }).state, 'failure', r);
  }
});
test('item 22: matching is by whole path token, not substring', () => {
  for (const f of ['docs/keyboard-notes.md', 'pc/scripts/monkey.mjs', 'vm/scripts/deploy-sidecar.sh', 'pc/scripts/rotate-token.mjs',
    'pc/scripts/author-gate.mjs', 'docs/install-notes.md', 'pc/scripts/policy-lint.mjs', 'pc/hooks/pre-tool.mjs', 'pc/bridges/test_paperclip_review_autoclose.py']) {
    assert.deepEqual(guardPaths([f], config), [], f);
    assert.equal(run({ files: [f], comments: [] }).state, 'success', f);
  }
  for (const f of ['vm/services/paperclip-guard-proxy.mjs', 'pc/worker/vendor/patient-filter.mjs', 'pc/estop/stop.ps1', 'registry/credentials/x.json', 'pc/scripts/backup-gate/lib/pem.mjs']) {
    assert.deepEqual(guardPaths([f], config), [f], f);
  }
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
test('low risk: an independent approval of the exact head is credited', () => {
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const r = run({ files: PLAIN, comments: [approve] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /independent approval/);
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

test('AUTHOR-AGENT, REVIEWER, RISK: high and SELF-REVIEW: PASS match case-insensitively with trailing text', () => {
  const lowerAuthor = pr('author-agent: agent-one (cloud)\nsummary');
  const approveTrail = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two (independent cloud subagent)`);
  assert.equal(evaluate({ pr: lowerAuthor, files: GUARD, comments: [approveTrail], reviews: [], config }).state, 'success');
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD}\nreviewer: agent-two`)] }).state, 'success');
  const mixedSelf = comment(`Self-Review: PASS ${HEAD} after local tests\nReviewer: Agent-One`);
  assert.equal(evaluate({ pr: lowerAuthor, files: MID, comments: [mixedSelf, codexState()], reviews: [], config }).state, 'success');
  const flagged = pr('AUTHOR-AGENT: agent-one\nrisk: HIGH because hooks\nsummary');
  assert.equal(evaluate({ pr: flagged, files: PLAIN, comments: [], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: pr(), files: PLAIN, comments: [comment('Risk: high — live reassignment')], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: flagged, files: PLAIN, comments: [approveTrail], reviews: [], config }).state, 'success');
});

test('conditional REVIEW: APPROVE and CHANGES still block after marker parsing is loosened', () => {
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD} if tests pass`), null);
  assert.equal(parseApproval(`REVIEW: APPROVE ${HEAD} lgtm`), null);
  assert.equal(run({ comments: [comment(`REVIEW: APPROVE ${HEAD} if tests pass\nREVIEWER: agent-two`)] }).state, 'failure');
  assert.equal(run({ comments: [comment(`review: approve ${HEAD}\nREVIEWER: agent-two`)] }).state, 'failure');
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two (independent)`, { updated_at: '2026-12-21T01:00:00Z' });
  const changes = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-three`, { updated_at: '2026-12-21T02:00:00Z' });
  assert.equal(run({ comments: [ok, changes] }).state, 'failure');
  const laterSelf = { ...comment(`self-review: pass ${HEAD}\nreviewer: agent-one`), updated_at: '2026-12-21T03:00:00Z' };
  assert.equal(run({ files: PLAIN, comments: [changes, laterSelf] }).state, 'failure');
  const indented = comment(`REVIEW: APPROVE ${HEAD}\n    REVIEWER: agent-two`);
  assert.equal(run({ comments: [indented] }).state, 'failure');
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
    'pc/scripts/secret-scan.mjs', 'docs/clinical-notes.md', 'pc/estop/stop.ps1', 'pc/keys/a.json']) {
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
  assert.equal(evaluate({ pr: pr(), files: ['docs/clinical-notes.md'], comments: [SELF, codexState()], reviews: [], config }).state, 'failure');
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
  for (const f of ['hermes-pc-control/owner_approval.py', 'vm/guard_proxy.mjs', 'pc/emergency_stop_holds.py', 'pc/worker/hardstop.mjs', 'pc/pc-shell-gate.mjs', 'pc/shared-guard-adapter.mjs']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
});
test('approval enforcement is top level; a newer unreadable bot state beats an older clean one', () => {
  for (const f of ['hermes-pc-control/owner-approval.py', 'pc/memory-guard.mjs']) {
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
  }
  const newerBad = { ...codexState({ when: '2026-12-21T11:00:00Z' }), body: '<!-- codex-review-state:v1 {not json} -->' };
  assert.equal(evaluate({ pr: pr(), files: MID, comments: [SELF, codexState(), newerBad], reviews: [], config }).state, 'failure');
});
test('guard code is top level; a malformed newest marker fails closed', () => {
  for (const f of ['servers/workers/shared/guard.ts']) {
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

// ---- Owner override + same-diff carry-over (Josh, 21 Dec 2026 20:39 / 21:00 AWST) ----
const WORDS = 'JOSH-WORDS: "override review on PR 7" (21:05 AWST)';
test('owner override + self-review replaces the agent review on guard and top-level files', () => {
  const ov = comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`);
  for (const files of [GUARD, ['pc/adapters/owner-approval.mjs']]) {
    const r = run({ files, comments: [ov, SELF] });
    assert.equal(r.state, 'success', files[0]);
    assert.match(r.description, /OWNER-OVERRIDE/);
  }
});
test('owner override fails without words, self-review, exact sha, author login, or with a standing CHANGES', () => {
  const fail = (comments) => assert.equal(run({ comments }).state, 'failure', comments.map((c) => c.body).join(' | '));
  fail([comment(`OWNER-OVERRIDE: ${HEAD}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`)]);
  fail([comment(`OWNER-OVERRIDE: ${OLD}\n${WORDS}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: override (21:05 AWST)`), SELF]);
  fail([comment(`  OWNER-OVERRIDE: ${HEAD}\n${WORDS}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { user: { login: 'someone-else', type: 'User' } }), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { author_association: 'NONE' }), SELF]);
  const changes = comment(`REVIEW: CHANGES\nREVIEWER: agent-two`, { updated_at: '2026-12-21T01:00:00Z' });
  fail([changes, comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { updated_at: '2026-12-21T02:00:00Z' }), SELF]);
});
test('carry-over: an approval or self-review of an earlier same-diff head counts; others do not', () => {
  const approveOld = comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`);
  assert.equal(run({ comments: [approveOld] }).state, 'failure');
  assert.equal(run({ comments: [approveOld], sameDiff: [OLD] }).state, 'success');
  const selfOld = comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`);
  const highPr = pr('AUTHOR-AGENT: agent-one\nRISK: high\n');
  assert.equal(run({ files: PLAIN, pr: highPr, comments: [selfOld, codexState()], sameDiff: [OLD] }).state, 'success');
  assert.equal(run({ files: PLAIN, pr: highPr, comments: [selfOld, codexState()], sameDiff: ['c'.repeat(40)] }).state, 'failure');
  assert.equal(run({ files: PLAIN, pr: highPr, comments: [approveOld], sameDiff: [OLD] }).state, 'success');
});
test('diffSignature: order-free, fails closed on a missing patch or 300+ files', () => {
  const a = { filename: 'a.mjs', status: 'modified', sha: '1', patch: '@@ -1 +1 @@\n-x\n+y' };
  const b = { filename: 'b.md', status: 'added', sha: '2', patch: '@@ +1 @@\n+z' };
  assert.equal(diffSignature([a, b]), diffSignature([b, a]));
  assert.notEqual(diffSignature([a, b]), diffSignature([a, { ...b, sha: '3' }]));
  assert.notEqual(diffSignature([a]), diffSignature([{ ...a, patch: '@@ -2 +2 @@\n-x\n+y' }]));
  assert.equal(diffSignature([{ filename: 'bin.png', status: 'modified', sha: '4' }]), null);
  assert.equal(diffSignature(Array.from({ length: 300 }, (_, i) => ({ ...a, filename: `f${i}` }))), null);
  assert.equal(diffSignature(undefined), null);
});
test('sameDiffHeads: keeps only cited shas whose compare matches the head; errors leave a sha out', async () => {
  const same = [{ filename: 'a.mjs', status: 'modified', sha: '1', patch: 'p' }];
  const C = 'c'.repeat(40), D = 'd'.repeat(40);
  const files = { [HEAD]: same, [OLD]: same, [C]: [{ ...same[0], sha: '9' }] };
  const api = { async call(_m, path) {
    const m = /compare\/base1\.\.\.([0-9a-f]{40})$/.exec(path);
    if (!m || !files[m[1]]) throw new Error('404');
    return { files: files[m[1]] };
  } };
  const comments = [
    comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`),
    comment(`SELF-REVIEW: PASS ${C}\nREVIEWER: agent-one`),
    comment(`REVIEW: APPROVE ${D}\nREVIEWER: agent-two`),
    comment(`REVIEW: APPROVE ${'e'.repeat(40)}\nREVIEWER: x`, { author_association: 'NONE' }),
  ];
  const got = await sameDiffHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD }, base: { sha: 'base1' } }, comments });
  assert.deepEqual(got, [OLD]);
  assert.deepEqual(await sameDiffHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD } }, comments }), []);
});
test('sameDiffHeads: a trusted formal APPROVED review sha is a carry-over candidate', async () => {
  const same = [{ filename: 'a.mjs', status: 'modified', sha: '1', patch: 'p' }];
  const api = { async call(_m, path) { if (/compare\/base1\.\.\.[0-9a-f]{40}$/.test(path)) return { files: same }; throw new Error('404'); } };
  const reviews = [{ state: 'APPROVED', author_association: 'MEMBER', commit_id: OLD, user: { login: 'reviewer' } },
    { state: 'APPROVED', author_association: 'NONE', commit_id: 'c'.repeat(40), user: { login: 'x' } }];
  const got = await sameDiffHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD }, base: { sha: 'base1' } }, comments: [], reviews });
  assert.deepEqual(got, [OLD]);
});
// After #365 dropped deploy/install words, these real deploy and install tools stay top level
// only through explicit topPaths/topPrefixes. Ordinary deployment docs stay low risk.
test('explicit deploy and install tools stay top level without restoring dropped words', () => {
  const top = [
    'tools/deployment-receipt/verify.py',
    'tools/deployment-receipt/test_verify.py',
    'tools/deployment-receipt/README.md',
    'pc/scripts/deployed-vs-repo-check.mjs',
    'pc/scripts/test-deployed-vs-repo-check.mjs',
    'pc/scripts/uninstall-pc-door-service.ps1',
  ];
  assert.deepEqual(topPaths(top, config), [...top].sort());
  for (const f of top) {
    assert.equal(run({ files: [f], comments: [] }).state, 'failure', f);
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
    const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [approve], reviews: [], config }).state, 'success', f);
  }
  for (const f of ['docs/deployment-handbook.md', 'docs/installation-guide.md', 'deployment-layout.test.mjs', 'vm/scripts/deploy-sidecar.sh']) {
    assert.deepEqual(topPaths([f], config), [], f);
    assert.equal(run({ files: [f], comments: [] }).state, 'success', f);
  }
  for (const word of ['token', 'hook', 'gate', 'deploy', 'auth', 'approv', 'install', 'release']) {
    assert.equal((config.words || []).includes(word), false, word);
    assert.equal((config.topWords || []).includes(word), false, word);
  }
});
// Review cap (JOSA-1658). Two reviewer rounds still block. From the third, a non-safety finding does not,
// once the exact head is approved and the author records one follow-up. A reviewer safety mark still blocks.
const at = (n) => ({ updated_at: `2026-12-21T0${n}:00:00Z` });
const roundChanges = (n, extra = '') => comment(`REVIEW: CHANGES\nREVIEWER: agent-two${extra}`, at(n));
const roundApprove = (sha, n) => comment(`REVIEW: APPROVE ${sha}\nREVIEWER: agent-two`, at(n));
const authorFollowUp = (n = 6) => comment('FOLLOW-UP: JOSA-1700', at(n));
test('two review rounds: a later non-safety CHANGES still blocks, follow-up or not', () => {
  const comments = [roundApprove(HEAD, 1), roundChanges(2), authorFollowUp()];
  assert.equal(run({ comments }).state, 'failure');
  assert.match(run({ comments }).description, /CHANGES/);
});
test('round 3 non-safety finding merges after an exact-head approval and an author follow-up', () => {
  const finding = comment('REVIEW: CHANGES naming is unclear\nREVIEWER: agent-two', at(4));
  const base = [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), finding];
  assert.equal(run({ comments: base }).state, 'failure');
  assert.match(run({ comments: base }).description, /FOLLOW-UP/);
  const reviewerFiled = comment('FOLLOW-UP: JOSA-1700\nREVIEWER: agent-two', at(5));
  assert.equal(run({ comments: [...base, reviewerFiled] }).state, 'failure');
  const ok = run({ comments: [...base, authorFollowUp()] });
  assert.equal(ok.state, 'success');
  assert.match(ok.description, /follow-up filed/);
  assert.match(ok.description, /agent-two/);
});
test('round 3 reviewer-marked safety finding stays blocked after approval and a follow-up', () => {
  for (const mark of ['SAFETY: phi', 'SAFETY: secret', 'SAFETY: estop', 'SAFETY: approval', 'SAFETY: identity', 'SAFETY: top', 'SAFETY: guard', 'SAFETY: custom-risk', 'SAFETY: style', 'RISK: top']) {
    const finding = comment(`REVIEW: CHANGES\nREVIEWER: agent-two\n${mark}`, at(5));
    const comments = [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), finding, authorFollowUp(6)];
    const r = run({ comments });
    assert.equal(r.state, 'failure', mark);
    assert.match(r.description, /safety hole/, mark);
  }
  const later = run({ comments: [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), comment('REVIEW: CHANGES\nREVIEWER: agent-two\nSAFETY: estop', at(5)), authorFollowUp(6), roundApprove(HEAD, 7)] });
  assert.equal(later.state, 'failure');
  assert.match(later.description, /safety hole/);
  const sharedFormal = (reviewer) => ({
    state: 'CHANGES_REQUESTED',
    body: `REVIEWER: ${reviewer}\nSAFETY: estop`,
    commit_id: HEAD,
    submitted_at: '2026-12-21T05:00:00Z',
    author_association: 'MEMBER',
    user: { login: 'shared-login', type: 'User' },
  });
  const base = [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), authorFollowUp(6)];
  const sharedBlocked = run({ comments: base, reviews: [sharedFormal('agent-two')] });
  assert.equal(sharedBlocked.state, 'failure');
  assert.match(sharedBlocked.description, /safety hole/);
  const sharedAuthor = run({ comments: base, reviews: [sharedFormal('agent-one')] });
  assert.equal(sharedAuthor.state, 'success');
});
test('review cap does not let an owner override past a standing CHANGES', () => {
  const ov = comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, at(5));
  const comments = [roundChanges(1), roundChanges(2), roundChanges(3), ov, { ...SELF, ...at(6) }, authorFollowUp(7)];
  assert.equal(run({ comments }).state, 'failure');
});
test('a new commit after round 2 still needs an approval of that head', () => {
  const NEW = 'c'.repeat(40);
  const prNew = { head: { sha: NEW }, user: { login: 'shared-login' }, body: 'AUTHOR-AGENT: agent-one\nsummary' };
  const finding = comment('REVIEW: CHANGES naming is unclear\nREVIEWER: agent-two', at(4));
  const comments = [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), finding, authorFollowUp()];
  const r = run({ pr: prNew, comments });
  assert.equal(r.state, 'failure');
  assert.match(r.description, /REVIEW: APPROVE/);
  const approvedNew = run({ pr: prNew, comments: [...comments, roundApprove(NEW, 7)] });
  assert.equal(approvedNew.state, 'success');
  // Low-risk new code after round 2 also requires exact-head approval before the early success path.
  const lowUnapproved = run({ pr: prNew, files: ['README.md'], comments });
  assert.equal(lowUnapproved.state, 'failure');
  assert.match(lowUnapproved.description, /exact head/);
  const lowApproved = run({ pr: prNew, files: ['README.md'], comments: [...comments, roundApprove(NEW, 7)] });
  assert.equal(lowApproved.state, 'success');
});
test('an author safety label does not count as a reviewer safety hole', () => {
  const finding = comment('REVIEW: CHANGES naming is unclear\nREVIEWER: agent-two', at(4));
  const authorSafety = comment('REVIEW: CHANGES\nREVIEWER: agent-one\nSAFETY: phi\nSAFETY: secret\nRISK: top', at(5));
  const comments = [roundChanges(1), roundChanges(2), roundApprove(HEAD, 3), finding, authorSafety, authorFollowUp(6)];
  const r = run({ comments });
  assert.equal(r.state, 'success');
  assert.match(r.description, /follow-up filed/);
});
test('carry-over never applies to a Codex state (security review is per head)', () => {
  const codexOld = { body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${OLD}","status":"completed","has_unresolved_findings":false},"security_review":{"commit_sha":"${HEAD}","status":"running"}} -->`,
    author_association: 'NONE', user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' } };
  const selfOld = comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`);
  const r = run({ files: GUARD, comments: [codexOld, selfOld], sameDiff: [OLD] });
  assert.equal(r.state, 'failure');
});
test('automatic Codex review issue comments count toward review rounds and dedupe by commit sha', () => {
  const codexComment = (sha, status = 'completed', n = 1) => ({
    body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: sha, status, has_unresolved_findings: false } })} -->`,
    author_association: 'NONE',
    user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' },
    ...at(n),
  });
  const codexFormal = (sha) => ({ user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' }, commit_id: sha, submitted_at: '2026-12-21T01:30:00Z' });
  const prObj = { head: { sha: HEAD }, user: { login: 'shared-login' }, body: 'AUTHOR-AGENT: agent-one\nsummary' };
  const base = { pr: prObj, comments: [codexComment(OLD, 'completed', 1), codexComment(OLD, 'completed', 2), roundApprove(HEAD, 3), roundChanges(4), authorFollowUp(6)], reviews: [codexFormal(OLD)] };
  assert.equal(reviewCapState({ ...base, head: HEAD, author: 'shared-login', authorAgent: 'agent-one' }).rounds, 3);
  assert.equal(run(base).state, 'success');
  const runningOnly = { pr: prObj, comments: [codexComment(OLD, 'running', 1), roundApprove(HEAD, 3), roundChanges(4), authorFollowUp(6)], reviews: [] };
  assert.equal(reviewCapState({ ...runningOnly, head: HEAD, author: 'shared-login', authorAgent: 'agent-one' }).rounds, 2);
  assert.equal(run(runningOnly).state, 'failure');
});

test('review cap: changes requests keep their handling across every pass path', () => {
  const at = (m) => `2026-12-21T0${m}:00:00Z`;
  const rounds = ['four', 'five', 'six'].map((n, i) => comment(`REVIEW: CHANGES\nREVIEWER: ${n}`, { created_at: at(i) }));
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: at(4) });
  const follow = comment('FOLLOW-UP: JOSA-1', { created_at: at(5) });
  const later = (body) => comment(body, { created_at: at(6) });
  const formal = (body) => ({ state: 'CHANGES_REQUESTED', body, commit_id: HEAD, submitted_at: at(6), author_association: 'OWNER', user: { login: 'shared-login' } });
  for (const files of [GUARD, ['AGENTS.md'], PLAIN]) {
    const go = (comments, reviews = []) => run({ files, comments: [...rounds, ok, ...comments], reviews });
    assert.equal(go([follow]).state, 'success');
    for (const body of ['REVIEW: CHANGES\nSAFETY: phi', '<!-- guard-review:review-cap -->\nREVIEW: CHANGES\nSAFETY: phi\nREVIEWER: agent-two']) {
      assert.match(go([follow, later(body)]).description, /safety hole/);
    }
    assert.match(go([follow], [formal('SAFETY: phi')]).description, /safety hole/);
  }
  // An unsigned finding after the approval still needs the follow-up record.
  const unsigned = run({ files: PLAIN, comments: [...rounds, ok, later('REVIEW: CHANGES')] });
  assert.match(unsigned.description, /FOLLOW-UP/);
  // The automatic-review path is not an approval, so a changes request still holds it.
  const state = { code_review: { commit_sha: HEAD, status: 'completed', has_unresolved_findings: false } };
  const codex = comment(`<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`, { user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' }, created_at: at(7) });
  const self = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, { created_at: at(8) });
  assert.equal(run({ files: ['AGENTS.md'], comments: [...rounds, codex, self, follow] }).state, 'failure');
});

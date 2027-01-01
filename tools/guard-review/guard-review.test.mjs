import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, conditionalGrant, guardPaths, hasOwnerWords, loadConfig, parseApproval, processPr, main, paged, diffSignature, sameDiffHeads, compareHeads, cleanMergeHeads, topPaths, neverReviewed, harmlessPatch, ownerWordsPaths, independentVerdicts, camelTokens, trustedCommenter, REVIEW_APP, stopOrFilterPaths, grantsOverride } from './guard-review.mjs';

const { ownReviewUntil, ...config } = loadConfig(); // the 24-hour rule has its own test
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (body = 'AUTHOR-AGENT: agent-one\nsummary') => ({ number: 7, head: { sha: HEAD }, user: { login: 'shared-login' }, body });
const comment = (body, over = {}) => ({ body, author_association: 'OWNER', user: { login: 'shared-login', type: 'User' }, ...over });
const GUARD = ['vm/services/paperclip-guard-proxy.mjs'];
const run = (o) => evaluate({ pr: pr(), files: GUARD, comments: [], reviews: [], config, ...o });

// Git file modes for a fake repository, so earlier commits can be compared.
const tree = (names, over = {}) => ({ truncated: false, tree: names.map((path) => ({ path, mode: over[path] || '100644', sha: 'f'.repeat(40) })) });
const withBase = (files) => ({ files, merge_base_commit: { sha: '9'.repeat(40) } });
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
    'pc/scripts/secret-scan.mjs', 'vm/patient-check.mjs',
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
    'pc/scripts/author-gate.mjs', 'docs/install-notes.md', 'pc/scripts/policy-lint.mjs', 'pc/hooks/pre-tool.mjs', 'pc/bridges/test_paperclip_review_autoclose.py',
    'docs/clinical-notes.md', 'registry/credentials/x.json']) {
    assert.deepEqual(guardPaths([f], config), [], f);
    assert.equal(run({ files: [f], comments: [] }).state, 'success', f);
  }
  for (const f of ['vm/services/paperclip-guard-proxy.mjs', 'pc/worker/vendor/patient-filter.mjs', 'pc/estop/stop.ps1', 'pc/scripts/backup-gate/lib/pem.mjs']) {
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
test('independent approval of the same head needs no SELF-REVIEW', () => {
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const r = run({ comments: [approve] });
  assert.equal(r.state, 'success');
  assert.match(r.description, /independent approval/);
  assert.equal(run({ comments: [approve, SELF] }).state, 'success');
  const otherLogin = comment(`REVIEW: APPROVE ${HEAD}`, { user: { login: 'other-human', type: 'User' }, author_association: 'COLLABORATOR' });
  assert.equal(run({ comments: [otherLogin] }).state, 'success');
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
    'pc/worker/vendor/sensitive-patterns.json', 'AGENTS.md', '.github/CODEOWNERS',
    'tools/guard-review/guard-review.mjs',
  ];
  assert.deepEqual(guardPaths(files, config), [...files].sort());
  assert.deepEqual(guardPaths(['docs/graphics.md', 'pc/scripts/philosophy.mjs', 'README.md', 'vm/services/paperclip-mcp.mjs'], config), []);
});

// ---- I/O paths with a fake GitHub API (synthetic) ----
const fakeApi = ({ prs = { 7: pr() }, files = GUARD, comments = [], reviews = [], failOn = null, current = {}, commits = [] } = {}) => {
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
      if (path.endsWith('/commits')) return commits.map((sha) => ({ sha }));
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
test('scheduled evaluation errors replace an old success once and still fail on repeats', quiet(async () => {
  const current = { [HEAD]: { state: 'success', description: 'old approval' } };
  const { api, posts } = fakeApi({ failOn: '/comments', current });
  const evaluate = () => processPr({ repo: 'o/r', number: 7, token: 't', config, api, onlyIfChanged: true });
  await assert.rejects(evaluate, /500/);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].state, 'failure');
  current[HEAD] = posts[0];
  await assert.rejects(evaluate, /500/);
  assert.equal(posts.length, 1);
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
test('one workflow runs both checks, from the default branch, on every push, edit and comment that can matter', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const at = (name) => new URL(`../../.github/workflows/${name}`, import.meta.url);
  const y = readFileSync(at('pr-gate.yml'), 'utf8');
  assert.doesNotMatch(y, /^\s*pull_request(_review|_target)?:/m);
  assert.match(y, /types: \[created, edited, deleted\]/);
  assert.match(y, /schedule:/);
  assert.ok(y.indexOf('guard-review.mjs') > 0 && y.indexOf('guard-review.mjs') < y.indexOf('pr-gate.mjs'));
  assert.match(y, /name: Set labels and status\n\s+if: \$\{\{ !cancelled\(\) \}\}/); // a review-check fault never hides a hold
  assert.equal(y.match(/GUARD_REVIEW_CONFIG:/g).length, 2); // the label and the status read the same list
  const ping = readFileSync(at('pr-gate-ping.yml'), 'utf8');
  for (const t of ['opened', 'reopened', 'synchronize', 'edited']) assert.match(ping, new RegExp(`\\b${t}\\b`));
  for (const old of ['guard-review.yml', 'pr-body-edited.yml']) assert.equal(existsSync(at(old)), false);
});
test('another repository supplies its own list; a missing or empty one stops the check', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'guard-config-'));
  const was = process.env.GUARD_REVIEW_CONFIG;
  try {
    process.env.GUARD_REVIEW_CONFIG = join(dir, 'c.json');
    assert.throws(() => loadConfig());
    writeFileSync(process.env.GUARD_REVIEW_CONFIG, '{}');
    assert.throws(() => loadConfig());
    writeFileSync(process.env.GUARD_REVIEW_CONFIG, JSON.stringify({ paths: ['src/x.ts'], words: ['estop'] }));
    assert.deepEqual(loadConfig().paths, ['src/x.ts']);
    process.env.GUARD_REVIEW_CONFIG = '';
    assert.deepEqual(loadConfig(), { ...config, ownReviewUntil });
  } finally {
    if (was === undefined) delete process.env.GUARD_REVIEW_CONFIG; else process.env.GUARD_REVIEW_CONFIG = was;
    rmSync(dir, { recursive: true, force: true });
  }
});
const TIMER = '.github/workflows/estate-snapshot.yml';
const hunk = (...changed) => ['@@ -3,2 +3,2 @@', ' on:', ...changed].join('\n');
test('an easy-to-undo workflow change passes on the self-review alone; anything else listed does not', () => {
  const easy = hunk("-    - cron: '0 */6 * * *'", "+    - cron: '7,37 * * * *'", '-    timeout-minutes: 30', '+    timeout-minutes: 10', '+  cancel-in-progress: true', "+      - 'docs/**'", '-      - pc/**', '+  # why', '+');
  const judge = (patch, over = {}) => run({ files: [TIMER], patches: new Map([[TIMER, patch]]), comments: [SELF], ...over }).state;
  assert.equal(judge(easy), 'success');
  assert.equal(judge(easy, { files: [TIMER, 'pc/scripts/tool.mjs'] }), 'success');
  for (const comments of [[], [SELF, comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`, { updated_at: '2026-12-22T01:00:00Z' })],
    [comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`)]]) assert.equal(judge(easy, { comments }), 'failure');
  assert.equal(judge(easy, { pr: pr('AUTHOR-AGENT: agent-one\nRISK: high') }), 'failure');
  assert.equal(judge(undefined), 'failure');
  for (const other of ['AGENTS.md', '.githooks/pre-push', 'vm/services/paperclip-guard-proxy.mjs', 'pc/bridges/paperclip-review-autoclose.py', '.github/workflows/pr-gate.yml', '.github/workflows/pr-gate-ping.yml', 'src/estop.ts']) {
    assert.equal(judge(easy, { files: [TIMER, other], patches: new Map([[TIMER, easy], [other, easy]]) }), 'failure', other);
  }
  for (const line of ['run: curl x', '- run: npm test', '- run: node tools/x.mjs', 'name: PR gate pong', 'contents: write', 'uses: a/b@v1', 'if: false', 'permissions: {}', "- cron: '0 1 * * *'",
    '- main', 'timeout-minutes: 0', 'recipients = everyone', "- '!**/*'", 'return true;', "KEY: ${{ secrets.X }}", '- synchronize']) {
    for (const sign of ['+', '-']) assert.equal(judge(hunk(`${sign}  ${line}`)), 'failure', sign + line);
  }
});
test("Josh's 24-hour rule: the author's own review stands in for the outside one, says so, and ends by itself", () => {
  const until = { ...config, ownReviewUntil };
  const inside = Date.parse('2026-12-31T23:00:00+08:00');
  const judge = (files, comments, now = inside, over = {}) => run({ files, comments, config: until, now, ...over });
  const words = comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "I approve PR 7" (22 Dec 2026 08:30 AWST)`);
  assert.equal(judge(['AGENTS.md'], [SELF]).state, 'success');
  assert.match(judge(['AGENTS.md'], [SELF]).description, /^own-agent review by agent-one/);
  for (const f of ['pc/adapters/owner-approval.mjs', 'pc/estop/stop.ps1', 'vm/services/paperclip-phi.mjs']) {
    assert.equal(judge([f], [SELF]).state, 'failure', `${f} without his words`);
    assert.equal(judge([f], [SELF, words]).state, 'success', f);
    assert.doesNotMatch(judge([f], [SELF, words]).description, /independent/);
    assert.equal(judge([f], [SELF, words], Date.parse('2027-01-01T21:48:31+08:00')).state, 'failure', `${f} after it ends`);
  }
  assert.equal(judge(['AGENTS.md'], []).state, 'failure');
  assert.equal(judge(['AGENTS.md'], [comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`)], inside, { sameDiff: [OLD] }).state, 'failure', 'exact version only');
  assert.equal(judge(['AGENTS.md'], [SELF, comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`, { updated_at: '2026-12-22T01:00:00Z' })]).state, 'failure');
  assert.equal(run({ files: ['AGENTS.md'], comments: [SELF], config: { ...config, ownReviewUntil: 'soon' }, now: inside }).state, 'failure');
});
test('the quoted words may name the emergency stop, a refusal still refuses, and the status says which word did it', () => {
  const files = ['vm/services/paperclip-phi.mjs'];
  const posted = { updated_at: '2026-12-22T02:00:00Z', created_at: '2026-12-22T02:00:00Z', user: { login: 'shared-login', type: 'User' } };
  const judge = (words) => run({ files, comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, posted),
    comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${words}" (22 Dec 2026 08:30 AWST)`, posted)] });
  for (const ok of ['I approve PR 7, including the emergency stop change', 'Yes, I approve merging PR 7 so the held commands are listed']) assert.equal(judge(ok).state, 'success', ok);
  for (const no of ['stop PR 7', 'emergency stop PR 7', "don't approve the emergency stop change", 'I approve PR 7, stop the rest', 'is PR 7 held',
    'This needs an emergency stop', 'Hit the emergency stop on this PR', 'Pull the emergency stop now', 'Leave the held commands alone', 'I approve PR 7 but use the emergency stop', 'I approve using the emergency stop on PR 7', 'I approve PR 7, now stop for the emergency stop']) assert.equal(judge(no).state, 'failure', no);
  assert.match(judge('stop PR 7').description, /"stop" reads as a refusal/);
});
test("Josh's yes survives a proven clean update, but never for the emergency stop or patient filter", () => {
  const files = ['pc/adapters/owner-approval.mjs'];
  const comments = [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`), comment(`OWNER-APPROVAL: ${OLD}\nJOSH-WORDS: "I approve PR 7" (22 Dec 2026 08:30 AWST)`)];
  assert.equal(run({ files, comments, sameDiff: [OLD], cleanUpdate: [OLD] }).state, 'success');
  assert.equal(run({ files, comments, sameDiff: [OLD] }).state, 'failure', 'an edited document or test is not a clean update');
  assert.equal(run({ files, comments }).state, 'failure');
  for (const f of ['vm/services/paperclip-phi.mjs', 'pc/adapters/estop.mjs']) assert.equal(run({ files: [...files, f], comments, sameDiff: [OLD], cleanUpdate: [OLD] }).state, 'failure', f);
});
test('the wording edge-platform accepted before it shared this script still counts', () => {
  for (const ok of ['override the blocker and merge PR 7', 'I approve merge of PR 7', 'explicit permission for PR 7', 'permission granted to merge PR 7', 'go ahead and merge PR 7']) assert.equal(grantsOverride(ok, 7), true, ok);
  for (const no of ['approve reviews on PR 7', 'go ahead with reviews on PR 7', 'I approve review of PR 7', 'go ahead with 7', 'merge 7', 'Yes, override review and merge 7', 'go ahead and review PR 7', 'explicit permission to test PR 7', 'go ahead and merge PR 7 later maybe', 'explicit permission for PR 9, fixes #7', 'permission granted']) assert.equal(grantsOverride(no, 7), false, no);
});
test('after changes are asked for, it says whose turn it is', () => {
  for (const files of [GUARD, ['vm/services/paperclip-phi.mjs']]) {
    const sent = (sha) => comment(`REVIEW: CHANGES ${sha}\nREVIEWER: agent-two`, { updated_at: '2026-12-22T01:00:00Z' });
    assert.match(run({ files, comments: [sent(HEAD)] }).description, /REVIEW: CHANGES holds/); // author's turn
    const fixed = run({ files, comments: [sent(OLD)], prCommits: [OLD, HEAD], changedSince: [OLD] });
    assert.equal(fixed.state, 'failure');
    assert.doesNotMatch(fixed.description, /REVIEW: CHANGES/); // a reviewer's turn
  }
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
  const needsWords = new Set(['vm/services/paperclip-phi.mjs', 'pc/worker/vendor/light-filter.mjs', 'pc/worker/vendor/light-finder.mjs', 'pc/adapters/owner-approval.mjs', 'pc/scripts/secret-scan.mjs', 'pc/estop/stop.ps1']);
  for (const f of ['vm/services/paperclip-phi.mjs', 'pc/worker/vendor/light-filter.mjs', 'pc/worker/vendor/light-finder.mjs', 'vm/services/paperclip-guard-proxy.mjs', 'pc/adapters/owner-approval.mjs',
    'pc/scripts/secret-scan.mjs', 'pc/estop/stop.ps1', 'pc/keys/a.json']) {
    assert.equal(evaluate({ pr: pr(), files: ['docs/readme.md', f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
    const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: any-agent`);
    assert.equal(evaluate({ pr: pr(), files: ['docs/readme.md', f], comments: [approve], reviews: [], config }).state, needsWords.has(f) ? 'failure' : 'success', f);
    if (needsWords.has(f)) {
      const withWords = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: any-agent\n${WORDS}`);
      assert.equal(evaluate({ pr: pr(), files: ['docs/readme.md', f], comments: [withWords], reviews: [], config }).state, 'success', `${f} + JOSH-WORDS`);
    }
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
  assert.equal(evaluate({ pr: pr(), files: ['cloud-intake.mjs'], comments: [SELF, codexState()], reviews: [], config }).state, 'failure');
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
const WORDS = 'JOSH-WORDS: "override review on PR 7" (22 Dec 2026 08:30 AWST)';
const POSTED = { created_at: '2026-12-22T00:40:00Z' }; // 08:40 in Perth
test('owner override + self-review replaces the agent review on non-owner-words guard and top-level files', () => {
  const ov = comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, POSTED);
  for (const files of [GUARD, ['pc/scripts/uninstall-pc-door-service.ps1']]) {
    const r = run({ files, comments: [ov, SELF] });
    assert.equal(r.state, 'success', files[0]);
    assert.match(r.description, /OWNER-OVERRIDE/);
  }
});
test('owner override fails without words, self-review, exact sha, author login, or with a standing CHANGES', () => {
  const fail = (list) => {
    const comments = list.map((c) => ({ ...POSTED, ...c }));
    assert.equal(run({ comments }).state, 'failure', comments.map((c) => c.body).join(' | '));
  };
  fail([comment(`OWNER-OVERRIDE: ${HEAD}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`)]);
  fail([comment(`OWNER-OVERRIDE: ${OLD}\n${WORDS}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: override PR 7 (22 Dec 2026 08:30 AWST)`), SELF]);
  fail([comment(`  OWNER-OVERRIDE: ${HEAD}\n${WORDS}`), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { user: { login: 'someone-else', type: 'User' } }), SELF]);
  fail([comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { author_association: 'NONE' }), SELF]);
  const changes = comment(`REVIEW: CHANGES\nREVIEWER: agent-two`, { updated_at: '2026-12-21T01:00:00Z' });
  fail([changes, comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { updated_at: '2026-12-22T02:00:00Z' }), SELF]);
  fail([changes, comment(`OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "I give explicit permission to merge PR 7" (22 Dec 2026 08:30 AWST)`, { updated_at: '2026-12-22T02:00:00Z' }), SELF]);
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
  assert.notEqual(diffSignature([a]), diffSignature([{ ...a, patch: '@@ -1 +1 @@\n-x\n+w' }]));
  assert.notEqual(diffSignature([a]), diffSignature([{ ...a, sha: '3', patch: '@@ -9 +9 @@\n-x\n+y' }]), 'a repeated block changed elsewhere');
  assert.equal(diffSignature([a]), diffSignature([{ ...a, sha: '3', patch: '@@ -1 +4 @@\n-x\n+y' }]), 'comments added above it');
  assert.equal(diffSignature([{ filename: 'bin.png', status: 'modified', sha: '4' }]), null);
  assert.equal(diffSignature(Array.from({ length: 300 }, (_, i) => ({ ...a, filename: `f${i}` }))), null);
  assert.equal(diffSignature(undefined), null);
});
test('sameDiffHeads: keeps only cited shas whose compare matches the head; errors leave a sha out', async () => {
  const same = [{ filename: 'a.mjs', status: 'modified', sha: '1', patch: '@@ -1 +1 @@\n-x\n+p' }];
  const C = 'c'.repeat(40), D = 'd'.repeat(40);
  const files = { [HEAD]: same, [OLD]: same, [C]: [{ ...same[0], patch: '@@ -1 +1 @@\n-x\n+q' }] };
  const api = { async call(_m, path) {
    if (path.includes('/git/trees/')) return tree(['a.mjs']);
    const m = /compare\/base1\.\.\.([0-9a-f]{40})$/.exec(path);
    if (!m || !files[m[1]]) throw new Error('404');
    return withBase(files[m[1]]);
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
  const same = [{ filename: 'a.mjs', status: 'modified', sha: '1', patch: '@@ -1 +1 @@\n-x\n+p' }];
  const api = { async call(_m, path) { if (path.includes('/git/trees/')) return tree(['a.mjs']); if (/compare\/base1\.\.\.[0-9a-f]{40}$/.test(path)) return withBase(same); throw new Error('404'); } };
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
    'pc/scripts/uninstall-pc-door-service.ps1',
  ];
  assert.deepEqual(topPaths(top, config), [...top].sort());
  for (const f of top) {
    assert.equal(run({ files: [f], comments: [] }).state, 'failure', f);
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [SELF, codexState()], reviews: [], config }).state, 'failure', f);
    const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
    assert.equal(evaluate({ pr: pr(), files: [f], comments: [approve], reviews: [], config }).state, 'success', f);
  }
  for (const f of ['docs/deployment-handbook.md', 'docs/installation-guide.md', 'deployment-layout.test.mjs', 'vm/scripts/deploy-sidecar.sh',
    'tools/deployment-receipt/test_verify.py', 'tools/deployment-receipt/README.md', 'pc/scripts/deployed-vs-repo-check.mjs']) {
    assert.deepEqual(topPaths([f], config), [], f);
    assert.equal(run({ files: [f], comments: [] }).state, 'success', f);
  }
  for (const word of ['token', 'hook', 'gate', 'deploy', 'auth', 'approv', 'install', 'release']) {
    assert.equal((config.words || []).includes(word), false, word);
    assert.equal((config.topWords || []).includes(word), false, word);
  }
});
test('carry-over never applies to a Codex state (security review is per head)', () => {
  const codexOld = { body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${OLD}","status":"completed","has_unresolved_findings":false},"security_review":{"commit_sha":"${HEAD}","status":"running"}} -->`,
    author_association: 'NONE', user: { login: 'chatgpt-codex-connector[bot]', type: 'Bot' } };
  const selfOld = comment(`SELF-REVIEW: PASS ${OLD}\nREVIEWER: agent-one`);
  const r = run({ files: GUARD, comments: [codexOld, selfOld], sameDiff: [OLD] });
  assert.equal(r.state, 'failure');
});

// ---- Item 14: exact bigsimmo-agents[bot], login-difference gate, and JOSH-WORDS for hard safety files ----
const AGENTS_BOT = 'bigsimmo-agents[bot]';
const botComment = (body, login = AGENTS_BOT, over = {}) => ({
  body,
  author_association: 'CONTRIBUTOR',
  user: { login, type: 'Bot' },
  ...over,
});

test('item 14: trusts exact bigsimmo-agents[bot] only, enforces REVIEWER != AUTHOR-AGENT, rejects all other bots', () => {
  const byBigSimmo = { head: { sha: HEAD }, user: { login: 'BigSimmo', type: 'User' }, body: 'AUTHOR-AGENT: codex\nsummary' };
  const approve = `REVIEW: APPROVE ${HEAD}\nREVIEWER: grokbot`;
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [botComment(approve)], reviews: [], config }).state, 'success');
  // Missing/same REVIEWER or missing AUTHOR-AGENT fails for bigsimmo-agents[bot].
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [botComment(`REVIEW: APPROVE ${HEAD}`)], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [botComment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: Codex`)], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: { ...byBigSimmo, body: 'no author' }, files: GUARD, comments: [botComment(approve)], reviews: [], config }).state, 'failure');
  // Other bots never count, even with COLLABORATOR association.
  for (const other of ['github-actions[bot]', 'cubic-dev-ai[bot]', 'bigsimmo-agents-evil[bot]']) {
    const c = botComment(approve, other, { author_association: 'COLLABORATOR' });
    assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [c], reviews: [], config }).state, 'failure', other);
  }
  // A User login masquerading as the App fails closed.
  const spoof = { body: approve, author_association: 'CONTRIBUTOR', user: { login: AGENTS_BOT, type: 'User' } };
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [spoof], reviews: [], config }).state, 'failure');
  // Non-allowlisted bots with OWNER/COLLABORATOR association never pass trustedCommenter (cannot set RISK or CHANGES).
  const evilRisk = botComment('RISK: high', 'untrusted-helper[bot]', { author_association: 'OWNER' });
  const evilChanges = botComment(`REVIEW: CHANGES ${HEAD}`, 'untrusted-helper[bot]', { author_association: 'OWNER' });
  const evilUserSuffix = { body: 'RISK: top', author_association: 'OWNER', user: { login: 'spoofed[bot]', type: 'User' } };
  assert.equal(evaluate({ pr: byBigSimmo, files: ['docs/note.md'], comments: [evilRisk], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [botComment(approve), evilChanges], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: byBigSimmo, files: ['docs/note.md'], comments: [evilUserSuffix], reviews: [], config }).state, 'success');
  // bigsimmo-agents[bot] COMMENTED PR review counts on current head; PENDING/DISMISSED/other-head do not.
  const rev = (over = {}) => botComment(approve, AGENTS_BOT, { state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-12-22T01:00:00Z', ...over });
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [], reviews: [rev()], config }).state, 'success');
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [], reviews: [rev({ state: 'DISMISSED' })], config }).state, 'failure');
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [], reviews: [rev({ state: 'PENDING' })], config }).state, 'failure');
  assert.equal(evaluate({ pr: byBigSimmo, files: GUARD, comments: [], reviews: [rev({ commit_id: OLD })], config }).state, 'failure');
});

test('item 14: requireDifferentLogin gate blocks same-login approvals when enabled', () => {
  const gated = { ...config, requireDifferentLogin: true };
  const approve = `REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`;
  assert.equal(evaluate({ pr: pr(), files: GUARD, comments: [comment(approve)], reviews: [], config: gated }).state, 'failure');
  const byAgents = { head: { sha: HEAD }, user: { login: AGENTS_BOT, type: 'Bot' }, body: 'AUTHOR-AGENT: codex' };
  assert.equal(evaluate({ pr: byAgents, files: GUARD, comments: [botComment(approve)], reviews: [], config: gated }).state, 'failure');
  assert.equal(evaluate({ pr: pr(), files: GUARD, comments: [botComment(approve)], reviews: [], config: gated }).state, 'success');
  // Default config keeps gate off pending live JOSA-1704/JOSA-1705 bot test.
  assert.equal(Boolean(config.requireDifferentLogin), false);
});

test('item 14: ESTOP, patient filter, secret scanner, and approval rules require JOSH-WORDS alongside agent approval', () => {
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const wordsBound = comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`);
  const wordsInline = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two\n${WORDS}`);
  const wordsWrongSha = comment(`OWNER-APPROVAL: ${OLD}\n${WORDS}`);
  const wordsUnbound = comment(WORDS);
  const wordsUntrusted = comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, { author_association: 'NONE' });
  const ovOnly = comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`);
  for (const f of ['pc/estop/stop.ps1', 'pc/worker/phi-filter.mjs', 'vm/services/paperclip-phi.mjs',
    'vm/services/paperclip-upload-scan.mjs', 'pc/adapters/owner-approval.mjs', 'tools/guard-review/guard-review.mjs',
    'pc/worker/vendor/sensitive-patterns.json']) {
    assert.equal(run({ files: [f], comments: [approve] }).state, 'failure', `${f}: approve alone`);
    assert.equal(run({ files: [f], comments: [approve, wordsWrongSha] }).state, 'failure', `${f}: wrong sha`);
    assert.equal(run({ files: [f], comments: [approve, wordsUnbound] }).state, 'failure', `${f}: unbound`);
    assert.equal(run({ files: [f], comments: [approve, wordsUntrusted] }).state, 'failure', `${f}: untrusted`);
    assert.equal(run({ files: [f], comments: [ovOnly, SELF] }).state, 'failure', `${f}: override without agent approval`);
    assert.equal(run({ files: [f], comments: [approve, wordsBound] }).state, 'success', `${f}: approve + bound words`);
    assert.equal(run({ files: [f], comments: [wordsInline] }).state, 'success', `${f}: inline approve + words`);
  }
  // Regular guard file outside those 4 classes still passes with agent approval alone.
  assert.equal(run({ files: GUARD, comments: [approve] }).state, 'success');
});

test('item 14 pass 2: stale/cancelled JOSH-WORDS rejected, bot review-inline JOSH-WORDS refused, bot RISK lines honoured, distinct REVIEWER enforced on all logins', () => {
  const f = ['pc/estop/stop.ps1'];
  // 1a. Stale JOSH-WORDS before REVIEW: CHANGES cannot pair with a later approve without fresh JOSH-WORDS.
  const earlyWords = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two\n${WORDS}`, { created_at: '2026-12-22T01:00:00Z' });
  const changes = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-three`, { created_at: '2026-12-22T02:00:00Z' });
  const laterApprove = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, { created_at: '2026-12-22T03:00:00Z' });
  assert.equal(run({ files: f, comments: [earlyWords, changes, laterApprove] }).state, 'failure');
  const changesWithWords = comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-three\n${WORDS}`, { created_at: '2026-12-22T04:00:00Z' });
  assert.equal(run({ files: f, comments: [changesWithWords, { ...laterApprove, created_at: '2026-12-22T05:00:00Z' }] }).state, 'failure');
  // 1b. OWNER-OVERRIDE alone never satisfies hasOwnerWords even alongside a separate agent approval.
  const ov = comment(`OWNER-OVERRIDE: ${HEAD}\n${WORDS}`, { created_at: '2026-12-22T05:00:00Z' });
  assert.equal(run({ files: f, comments: [laterApprove, ov] }).state, 'failure');
  // 1c. bigsimmo-agents[bot] COMMENTED PR review with inline JOSH-WORDS is refused as owner authorization;
  // a human OWNER must post OWNER-APPROVAL/JOSH-WORDS directly on the exact 40-char head SHA.
  const byBigSimmo = { head: { sha: HEAD }, user: { login: 'BigSimmo', type: 'User' }, body: 'AUTHOR-AGENT: codex' };
  const botRev = botComment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: grokbot\n${WORDS}`, AGENTS_BOT,
    { state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-12-22T06:00:00Z' });
  assert.equal(evaluate({ pr: byBigSimmo, files: f, comments: [], reviews: [botRev], config }).state, 'failure');
  const ownerWords = comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, { user: { login: 'BigSimmo', type: 'User' } });
  assert.equal(evaluate({ pr: byBigSimmo, files: f, comments: [ownerWords], reviews: [botRev], config }).state, 'success');
  // 2. bigsimmo-agents[bot] (CONTRIBUTOR) RISK: high / RISK: top comments lift low-risk paths.
  assert.equal(run({ files: PLAIN, comments: [botComment('RISK: high because live state')] }).state, 'failure');
  assert.equal(run({ files: PLAIN, comments: [botComment('RISK: top')] }).state, 'failure');
  // 3. On owner-words paths, different login STILL requires declared REVIEWER != AUTHOR-AGENT.
  const byAgents = { head: { sha: HEAD }, user: { login: AGENTS_BOT, type: 'Bot' }, body: 'AUTHOR-AGENT: codex' };
  const sameName = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: codex\n${WORDS}`, { user: { login: 'BigSimmo', type: 'User' } });
  const missingName = comment(`REVIEW: APPROVE ${HEAD}\n${WORDS}`, { user: { login: 'BigSimmo', type: 'User' } });
  const diffName = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: grokbot\n${WORDS}`, { user: { login: 'BigSimmo', type: 'User' } });
  assert.equal(evaluate({ pr: byAgents, files: f, comments: [sameName], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: byAgents, files: f, comments: [missingName], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: byAgents, files: f, comments: [diffName], reviews: [], config }).state, 'success');
  const formalMissing = { state: 'APPROVED', commit_id: HEAD, author_association: 'OWNER', user: { login: 'BigSimmo', type: 'User' }, body: WORDS, submitted_at: '2026-12-22T06:00:00Z' };
  const formalDiff = { ...formalMissing, body: `REVIEWER: grokbot\n${WORDS}` };
  assert.equal(evaluate({ pr: byAgents, files: f, comments: [], reviews: [formalMissing], config }).state, 'failure');
  assert.equal(evaluate({ pr: byAgents, files: f, comments: [], reviews: [formalDiff], config }).state, 'success');
});

test('item 14: RISK lines in a trusted bot review body escalate; pending and untrusted reviews do not', () => {
  const rev = (body, over = {}) => botComment(body, AGENTS_BOT, { state: 'COMMENTED', commit_id: HEAD, ...over });
  for (const line of ['RISK: high', 'RISK: top']) {
    assert.equal(run({ files: PLAIN, reviews: [rev(line)] }).state, 'failure', line);
    assert.equal(run({ files: PLAIN, reviews: [rev(line, { commit_id: OLD, state: 'DISMISSED' })] }).state, 'failure', `${line} dismissed`);
    assert.equal(run({ files: PLAIN, reviews: [rev(line, { state: 'PENDING' })] }).state, 'success', `${line} pending`);
    assert.equal(run({ files: PLAIN, reviews: [rev(line, { author_association: 'NONE' })] }).state, 'success', `${line} untrusted`);
  }
});

test('item 14: hasOwnerWords refuses bots and non-OWNER collaborators/members; requires human OWNER with exact 40-char head SHA', () => {
  const f = ['pc/estop/stop.ps1'];
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const ownerApprovalBody = `OWNER-APPROVAL: ${HEAD}\n${WORDS}`;
  const approveWithWords = `REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two\n${WORDS}`;

  // (a) Bot-posted OWNER-APPROVAL / JOSH-WORDS (including bigsimmo-agents[bot], even with spoofed OWNER association) is refused.
  const botComments = [
    botComment(ownerApprovalBody, AGENTS_BOT, { author_association: 'CONTRIBUTOR' }),
    botComment(ownerApprovalBody, AGENTS_BOT, { author_association: 'OWNER' }),
    botComment(approveWithWords, AGENTS_BOT, { author_association: 'CONTRIBUTOR' }),
    botComment(ownerApprovalBody, 'github-actions[bot]', { author_association: 'OWNER' }),
    botComment(ownerApprovalBody, 'cubic-dev-ai[bot]', { author_association: 'OWNER' }),
    { body: ownerApprovalBody, author_association: 'OWNER', user: { login: 'spoofed[bot]', type: 'User' } },
    { body: ownerApprovalBody, author_association: 'OWNER', user: { login: 'BigSimmo', type: 'Bot' } },
    { body: ownerApprovalBody, author_association: 'OWNER', user: { login: 'BigSimmo' } },
  ];
  for (const bc of botComments) {
    assert.equal(hasOwnerWords([bc], [], HEAD), false, `comment refused: ${bc.user.login}/${bc.user.type}/${bc.author_association}`);
    assert.equal(run({ files: f, comments: [approve, bc] }).state, 'failure', `eval comment refused: ${bc.user.login}`);
  }
  const botReview = botComment(ownerApprovalBody, AGENTS_BOT, { state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-12-22T06:00:00Z', author_association: 'OWNER' });
  assert.equal(hasOwnerWords([], [botReview], HEAD), false);
  assert.equal(run({ files: f, comments: [approve], reviews: [botReview] }).state, 'failure');

  // (b) Non-OWNER collaborator or member OWNER-APPROVAL is refused.
  for (const assoc of ['COLLABORATOR', 'MEMBER', 'CONTRIBUTOR', 'NONE']) {
    const nonOwner = comment(ownerApprovalBody, { author_association: assoc, user: { login: 'helper-human', type: 'User' } });
    assert.equal(hasOwnerWords([nonOwner], [], HEAD), false, `non-owner comment ${assoc}`);
    assert.equal(run({ files: f, comments: [approve, nonOwner] }).state, 'failure', `eval non-owner ${assoc}`);
    const nonOwnerRev = { ...nonOwner, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-12-22T06:00:00Z' };
    assert.equal(hasOwnerWords([], [nonOwnerRev], HEAD), false, `non-owner review ${assoc}`);
  }

  // (c) Human OWNER with exact 40-char head SHA passes; short, old, or carry-over SHA array fails.
  const humanOwner = comment(ownerApprovalBody, { author_association: 'OWNER', user: { login: 'BigSimmo', type: 'User' } });
  assert.equal(hasOwnerWords([humanOwner], [], HEAD), true);
  assert.equal(run({ files: f, comments: [approve, humanOwner] }).state, 'success');
  assert.equal(hasOwnerWords([humanOwner], [], OLD), false);
  assert.equal(hasOwnerWords([humanOwner], [], HEAD.slice(0, 12)), false);
  assert.equal(hasOwnerWords([humanOwner], [], [HEAD]), false);
  const oldOwner = comment(`OWNER-APPROVAL: ${OLD}\n${WORDS}`, { author_association: 'OWNER', user: { login: 'BigSimmo', type: 'User' } });
  assert.equal(run({ files: f, comments: [approve, oldOwner], sameDiff: [OLD] }).state, 'failure');
});
// ---- Two rounds at most, judged by what the change does (Josh, 22 Dec 2026 22:36 AWST) ----
test('documents, tests and registry records are never flagged; rule files and moved guard files still are', () => {
  for (const f of ['docs/estop-drill.md', 'pc/worker/tests/estop-expiry.test.mjs', 'pc/worker/tests/test_phi_filter.py', 'registry/automations/clinical-check.json']) {
    assert.equal(neverReviewed(f, config), true, f);
    assert.equal(run({ files: [f], pr: pr('AUTHOR-AGENT: agent-one\nRISK: top\n') }).state, 'failure', `${f} with RISK`);
  }
  for (const f of ['docs/estop-drill.md', 'registry/automations/clinical-check.json']) assert.equal(run({ files: [f] }).state, 'success', f);
  // Item 14 (stricter side kept on merge): a test file named for ESTOP or PHI is an owner-words path, so it still
  // needs an independent approval plus Josh's JOSH-WORDS, even though it never needs an ordinary outside review.
  for (const f of ['pc/worker/tests/estop-expiry.test.mjs', 'pc/worker/tests/test_phi_filter.py']) assert.equal(run({ files: [f] }).state, 'failure', f);
  for (const f of ['AGENTS.md', 'pc/CLAUDE.md', '.github/CODEOWNERS', 'pc/worker/vendor/sensitive-patterns.json', 'registry/estop.mjs',
    '.github/workflows/test-anything.yml', '.githooks/test-push', 'pc/clinical/dose-table.md',
    'pc/worker/fixtures/phi-sample.json', 'pc/worker/fixtures/patient-filter.mjs', 'vm/tests/estop-helper.mjs', 'pc/estop/test-stop.ps1']) {
    assert.equal(run({ files: [f] }).state, 'failure', f);
  }
  assert.equal(run({ files: ['docs/old-notes.md', GUARD[0]] }).state, 'failure', 'a guard file renamed into docs keeps its old name in the list');
});
test('a protected file with only comment changes needs no review; anything else or no patch does', () => {
  const f = GUARD[0];
  const go = (patch, file = f) => run({ files: [file], patches: new Map([[file, patch]]) }).state;
  assert.equal(go('@@ -1,2 +1,2 @@\n-// old note\n+// new note\n const a = 1;'), 'success');
  assert.equal(go('@@ -1,2 +1,2 @@\n-# old note\n+# new note\n a = 1', 'pc/privacy/check.py'), 'success');
  // Item 14 (stricter side kept on merge): a comment-only edit to an owner-words file (here PHI) still needs JOSH-WORDS.
  assert.equal(go('@@ -1,2 +1,2 @@\n-# old note\n+# new note\n a = 1', 'vm/phi/check.py'), 'failure');
  for (const [patch, file] of [['@@ -1,2 +1,2 @@\n-// old note\n+// new note\n+const b = 2;'],
    ['@@ -1,2 +1,3 @@\n const t = `\n+// text inside a template\n `;'],
    ['@@ -40,3 +40,3 @@ const RULES\n a\n-// block: names\n+// block: nothing\n b'], // may sit inside a string that opened above
    ['@@ -1,2 +1,2 @@\n-// old\n+// new\n a\n@@ -40,2 +40,2 @@\n-// c\n+// d\n b'],
    ['@@ -1,2 +1,3 @@\n /* note\n+// */ stop();\n a'],
    ['@@ -1,2 +1,3 @@\n a = """\n+# text\n """', 'vm/phi/check.py'],
    ['@@ -1,2 +1,2 @@\n-# old\n+# new\n a: 1', 'pc/estop/rules.yaml'],
    ['@@ -1,2 +1,3 @@\n run \\\n+# breaks the command\n   --strict', 'pc/estop/stop.sh'],
    ['@@ -1 +1,2 @@\n+/// <reference path="other.ts" />\n const a = 1;', 'vm/phi/check.ts'], // tells the compiler what to load
    ['@@ -1 +1,2 @@\n+// @ts-ignore\n const a = 1;']]) assert.equal(go(patch, file), 'failure', patch);
  assert.equal(go(undefined), 'failure');
  assert.equal(go(''), 'failure');
});
test('a read-only test workflow may gain a test step without review; nothing else in a workflow may change', () => {
  const wf = '.github/workflows/estate-checks.yml';
  const ok = '@@ -1 +1,3 @@\n x\n+      - name: Review handover tests\n+        run: node --test vm/services/paperclip-review-handover.test.mjs';
  assert.equal(harmlessPatch(wf, ok, config), true);
  assert.equal(harmlessPatch('.github/workflows/estate-snapshot.yml', ok, config), false, 'other workflows');
  for (const line of ['        run: node --test a.test.mjs && curl x', '        run: node tools/x.mjs', '        run: node --test tools/x.mjs',
    '        run: node --test --require ./x a.test.mjs', '        run: node --test ../a.test.mjs', '    permissions: write-all', '      - uses: a/b@v1',
    '        if: false', '      - name: ${{ github.token }}', '        continue-on-error: true']) {
    assert.equal(harmlessPatch(wf, `@@ -1 +1,2 @@\n x\n+${line}`, config), false, line);
  }
  assert.equal(harmlessPatch(wf, '@@ -1,2 +1 @@\n x\n-        run: node --test a.test.mjs', config), false, 'removing a test');
});
test('processPr passes patches on, and a file with no patch stays flagged', quiet(async () => {
  const patchApi = (patch) => {
    const { api, posts } = fakeApi();
    const { call, paged: old } = api;
    api.call = async (m, path, ...a) => (path.includes('/compare/') ? withBase([]) : path.includes('/git/trees/') ? tree(GUARD) : call(m, path, ...a));
    api.paged = async (path, ...a) => (path.endsWith('/files') ? [{ filename: GUARD[0], status: 'modified', patch }] : old(path, ...a));
    return { api, posts };
  };
  for (const [patch, state] of [['@@ -1 +1 @@\n-// a\n+// b', 'success'], ['@@ -1 +1 @@\n-a\n+b', 'failure'], [undefined, 'failure']]) {
    const { api, posts } = patchApi(patch);
    await processPr({ repo: 'o/r', number: 7, token: 't', api, config });
    assert.equal(posts.at(-1).state, state, String(patch));
  }
}));
test('carry-over survives document, test and comment edits, but not code or rule-file edits', () => {
  const sig = (files) => diffSignature(files, config);
  const code = { filename: 'vm/services/paperclip-guard-proxy.mjs', status: 'modified', patch: '@@ -1,2 +1,2 @@ f()\n-x\n+y\n z' };
  const base = sig([code]);
  const md = { filename: 'docs/a.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' };
  assert.equal(sig([code, md, { ...md, filename: 'a.test.mjs' }]), base);
  assert.equal(sig([{ ...code, patch: '@@ -1,2 +1,3 @@ f()\n+// why\n-x\n+y\n z' }]), base);
  assert.equal(sig([code, { filename: 'b.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-// a\n+// b' }]), base);
  assert.notEqual(sig([code, { ...md, filename: 'b.mjs' }]), base);
  for (const filename of ['AGENTS.md', 'pc/worker/fixtures/phi-helper.mjs', 'pc/worker/vendor/sensitive-patterns.json']) assert.notEqual(sig([code, { ...md, filename }]), base, filename);
  const mid = { filename: 'b.mjs', status: 'modified', patch: '@@ -40 +40 @@\n-// a\n+// b' };
  assert.notEqual(sig([code, mid]), base, 'a comment-looking line whose surroundings are not all visible');
  assert.notEqual(diffSignature([code, md]), diffSignature([code]), 'no config: nothing is left out');
  assert.notEqual(sig([code, { filename: 'docs/a.md', previous_filename: 'pc/a.mjs', status: 'renamed', changes: 0 }]), base);
  assert.notEqual(sig([{ ...code, patch: '@@ -1,2 +1,2 @@ f()\n-x\n+y\n other' }]), base, 'surrounding code differs');
  assert.equal(sig([md]), sig([{ ...md, patch: '@@ -1 +1 @@\n-a\n+c' }]), 'a documents-only PR has nothing reviewed to compare');
});
const at = (n) => ({ updated_at: `2026-12-22T0${n}:00:00Z` });
const verdict = (word, sha, n, who = 'agent-two') => comment(`REVIEW: ${word} ${sha}\nREVIEWER: ${who}`, at(n));
const closed = (sha, n, over = '') => comment(`MUST-FIX-CLOSED: ${sha}\nTEST: node --test x.test.mjs, 12 of 12\nREVIEWER: agent-one${over}`, at(n));
const THIRD = 'c'.repeat(40);
// Josh's words spoken at n:00 UTC on 22 Dec (n + 8 in Perth) and posted by the author five minutes later.
const said = (text, n, over = {}) => comment(`OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${text}" (22 Dec 2026 ${String(n + 8).padStart(2, '0')}:00 AWST)`,
  { created_at: `2026-12-22T0${n}:05:00Z`, ...over });
// Both earlier commits belong to the PR and differ from the head in reviewed code.
const go2 = (o) => run({ prCommits: [OLD, THIRD, HEAD], changedSince: [OLD, THIRD], ...o });
test('two rounds: the author may close must-fixes with a test only after round two', () => {
  assert.equal(go2({ comments: [verdict('CHANGES', OLD, 1), closed(HEAD, 3)] }).state, 'failure', 'one round used');
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  const open = go2({ comments: two });
  assert.equal(open.state, 'failure', 'an open must-fix is never an approval');
  assert.match(open.description, /two review rounds used/);
  const done = go2({ comments: [...two, closed(HEAD, 3)] });
  assert.equal(done.state, 'success');
  assert.match(done.description, /must-fixes closed/);
  assert.equal(go2({ comments: [...two, verdict('APPROVE', HEAD, 3)] }).state, 'success', 'an approval still wins');
});
test('two rounds: a closing note must be complete, current, later than the verdict and from the author', () => {
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 3)];
  const fail = (c, why) => assert.equal(go2({ comments: [...two, c] }).state, 'failure', why);
  fail(closed(HEAD, 2), 'written before the last verdict');
  fail(closed(THIRD, 4), 'names an older commit');
  fail(comment(`MUST-FIX-CLOSED: ${HEAD}\nREVIEWER: agent-one`, at(4)), 'no test');
  fail(comment(`MUST-FIX-CLOSED: ${HEAD}\nTEST: ran it`, at(4)), 'no name');
  fail(comment(`MUST-FIX-CLOSED: ${HEAD}\nTEST: ran it\nREVIEWER: agent-two`, at(4)), 'not the author agent');
  fail({ ...closed(HEAD, 4), author_association: 'NONE' }, 'untrusted');
  fail({ ...closed(HEAD, 4), user: { login: 'someone-else', type: 'User' } }, 'other login');
  assert.equal(go2({ comments: [...two, closed(HEAD, 4), verdict('CHANGES', HEAD, 5)] }).state, 'failure', 'a later fault reopens it');
});
test('two rounds: two reviewers on one commit are one round; the author cannot use up rounds', () => {
  assert.equal(go2({ comments: [verdict('CHANGES', OLD, 1), verdict('CHANGES', OLD, 2, 'agent-three'), closed(HEAD, 3)] }).state, 'failure');
  assert.equal(go2({ comments: [verdict('CHANGES', OLD, 1, 'agent-one'), verdict('CHANGES', THIRD, 2), closed(HEAD, 3)] }).state, 'failure');
  assert.equal(go2({ comments: [comment('REVIEW: CHANGES\nREVIEWER: agent-two', at(1)), verdict('CHANGES', THIRD, 2), closed(HEAD, 3)] }).state, 'failure', 'no commit named');
});
test('two rounds: approved, then the reviewed code changed -> stops and asks for Josh, never a silent pass', () => {
  const r = go2({ comments: [verdict('CHANGES', OLD, 1), verdict('APPROVE', THIRD, 2), closed(HEAD, 3)] });
  assert.equal(r.state, 'failure');
  assert.match(r.description, /tell Josh/);
});
test('two rounds: Josh can settle a disagreement, but only after round two and after the last verdict', () => {
  const self = { ...SELF, ...at(4) };
  const words = (n) => said('override review on PR 7', n);
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  assert.equal(go2({ comments: [...two, self, words(3)] }).state, 'success');
  assert.equal(go2({ comments: [verdict('CHANGES', OLD, 0), words(1), verdict('CHANGES', THIRD, 2), self] }).state, 'failure', 'words older than the fault');
  assert.equal(go2({ comments: [two[0], self, words(3)] }).state, 'failure', 'only one round used');
});
test('item 14 + two rounds: owner-words paths never pass on MUST-FIX-CLOSED or an agent-posted OWNER-OVERRIDE', () => {
  const f = ['pc/estop/stop.ps1'];
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  assert.equal(go2({ comments: [...two, closed(HEAD, 3)] }).state, 'success', 'control: ordinary guard file closes');
  assert.equal(go2({ files: f, comments: [...two, closed(HEAD, 3)] }).state, 'failure', 'closing note on an owner-words path');
  assert.equal(go2({ files: f, comments: [...two, { ...SELF, ...at(4) }, said('override review on PR 7', 3)] }).state, 'failure', 'override on an owner-words path');
  const approve = verdict('APPROVE', HEAD, 4);
  assert.equal(go2({ files: f, comments: [...two, approve] }).state, 'failure', 'approval without Josh\'s words');
  const owner = comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, at(5));
  assert.equal(go2({ files: f, comments: [...two, approve, owner] }).state, 'success', 'approval + human OWNER JOSH-WORDS');
});
test('low risk: a must-fix still holds, and the author may close it after one round', () => {
  assert.equal(go2({ files: PLAIN, comments: [verdict('CHANGES', OLD, 1)] }).state, 'failure');
  assert.equal(go2({ files: PLAIN, comments: [verdict('CHANGES', OLD, 1), closed(HEAD, 2)] }).state, 'success');
});
test('two rounds: only commits of this PR count, and the commit sent back cannot be closed unfixed', () => {
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  assert.equal(go2({ comments: [...two, closed(HEAD, 3)] }).state, 'success');
  assert.equal(go2({ comments: [...two, closed(HEAD, 3)], prCommits: [THIRD, HEAD] }).state, 'failure', 'an invented first round');
  assert.equal(run({ comments: [...two, closed(HEAD, 3)], changedSince: [OLD, THIRD] }).state, 'failure', 'no commit list');
  assert.equal(go2({ comments: [...two, closed(HEAD, 3)], changedSince: [OLD] }).state, 'failure', 'reviewed code not proven to have changed');
  assert.equal(go2({ comments: [verdict('CHANGES', OLD, 1), verdict('CHANGES', HEAD, 2), closed(HEAD, 3)] }).state, 'failure', 'same commit');
  assert.equal(go2({ files: PLAIN, comments: [verdict('CHANGES', HEAD, 1), closed(HEAD, 2)] }).state, 'failure', 'same commit, low risk');
});
test('owner override: the quoted words must name this PR and be newer than the last verdict of any kind', () => {
  const self = { ...SELF, ...at(5) };
  const words = said;
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  for (const text of ['Yes, override and merge PR 7', 'override the agent review on PR #7 please',
    'Yes, override and merge PRs 9 and 7', 'Override PR 9, and PR 7.', 'ok override the review for PR 7 and merge it',
    'I give explicit permission to merge PR 7', 'approve PR 7', 'I approve merging PR 7', 'yes, merge PR 7',
    'go ahead with PR 7', 'I give you full permission for PR 7',
    'you have my explicit permission to merge PR 7', 'permission granted for PR 7']) {
    assert.equal(go2({ comments: [...two, self, words(text, 3)] }).state, 'success', text);
    assert.equal(run({ comments: [self, words(text, 3)] }).state, 'success', text);
  }
  for (const text of ['yes to all', 'override review on PR 77', 'override review on PR 17', 'approve PR 9', 'what is PR 7 about?',
    "don't override PR 7", 'do not override the review on PR 7', 'never override PR 7', 'should I override PR 7?', 'override PR 7?',
    'what happens if I override PR 7', 'yes, but override PR 7 only after the tests pass', 'override PR 7 when it is green', 'override PR 9, leave PR 7',
    'the override on PR 7 worries me', 'override PR 7 tomorrow', 'no, override PR 7', 'do not approve PR 7',
    'forwarded: I approve merging PR 7', '> I give explicit permission to merge PR 7', 'quoted: approve PR 7',
    'I decided for Josh: approve PR 7', 'Yes, override review and merge 7', 'go ahead with 7',
    'I approve merging PR 9 on 7 Dec', 'approve PR 9, task JOSA-7', 'I give permission to merge 2 copies of PR 9 for item 7',
    'the permission model for PR 7', 'approval is required for PR 7', 'this discusses permission for PR 7',
    'I need permission for PR 7', 'waiting for approval on PR 7',
    'Yes, merge PR 9, skip PR 7', 'Yes, but only PR 9, PR 7 needs work', 'Yes, close PR 7',
    'Approve PR 9 (closes #7)', 'Yes, do PR 9 instead of PR 7', 'Yes, Josh said approve PR 7',
    'Yes, "approve PR 7"', 'Yes, merge PR 7 (not really)', 'Yes, approve PR 7 (do not merge)',
    'Approve PR 7 (if CI passes)', 'Approve PR 9; PR 7 is broken', 'OK, check PR 7', 'Yes, drop PR 7',
    'Approve PR 9, fixes #7']) {
    assert.equal(go2({ comments: [...two, self, words(text, 3)] }).state, 'failure', text);
    assert.equal(run({ comments: [self, words(text, 3)] }).state, 'failure', text);
  }
  const later = [verdict('CHANGES', OLD, 1), words('override review on PR 7', 2), verdict('APPROVE', THIRD, 3), self];
  assert.equal(go2({ comments: later }).state, 'failure', 'posted before the last verdict');
});
test('a PR of documents only: an approval survives an edit, and an edit is no proof that reviewed code changed', async () => {
  const doc = (line) => [{ filename: 'docs/estop.md', status: 'modified', patch: `@@ -5 +5 @@\n-x\n+${line}` }];
  const files = { [HEAD]: doc('new'), [OLD]: doc('old'), [THIRD]: [...doc('old'), { filename: 'a.mjs', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }] };
  const api = { async call(_m, path) { return path.includes('/git/trees/') ? tree(['docs/estop.md', 'a.mjs']) : withBase(files[path.slice(-40)]); } };
  const got = await compareHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD }, base: { sha: 'base1' } }, config,
    comments: [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)] });
  assert.deepEqual(got, { same: [OLD], changed: [THIRD], clean: [] });
});
test('compareHeads reports earlier commits as same or changed, and an unreadable one as neither', async () => {
  const file = (patch) => ({ filename: 'a.mjs', status: 'modified', patch });
  const files = { [HEAD]: [file('@@ -5 +5 @@\n-x\n+y')], [OLD]: [file('@@ -5 +5 @@\n-x\n+z')], [THIRD]: [file('@@ -5 +5 @@\n-x\n+y')] };
  const api = { async call(_m, path) { if (path.includes('/git/trees/')) return tree(['a.mjs']); const f = files[path.slice(-40)]; if (!f) throw new Error('404'); return withBase(f); } };
  const comments = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2), verdict('CHANGES', 'd'.repeat(40), 3)];
  const got = await compareHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD }, base: { sha: 'base1' } }, comments, config });
  assert.deepEqual(got, { same: [THIRD], changed: [OLD], clean: [] });
});
test('processPr counts rounds from the real commits of the PR and closes only a real fix', quiet(async () => {
  const comments = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2), closed(HEAD, 3)];
  const go = async (commits, fixed) => {
    const { api, posts } = fakeApi({ prs: { 7: { ...pr(), base: { sha: 'base1' } } }, comments, commits });
    const { call } = api;
    api.call = async (m, path, ...a) => (path.includes('/git/trees/') ? tree(GUARD) : path.includes('/compare/')
      ? withBase([{ filename: GUARD[0], status: 'modified', patch: `@@ -5 +5 @@\n-x\n+${fixed && path.endsWith(HEAD) ? 'fixed' : 'fault'}` }]) : call(m, path, ...a));
    await processPr({ repo: 'o/r', number: 7, token: 't', api, config });
    return posts.at(-1).state;
  };
  assert.equal(await go([OLD, THIRD, HEAD], true), 'success');
  assert.equal(await go([OLD, THIRD, HEAD], false), 'failure');
  assert.equal(await go([THIRD, HEAD], true), 'failure');
}));
// A patch does not show a file mode, so carry-over also compares Git modes.
test('carry-over needs matching, readable Git modes for reviewed files only', async () => {
  const code = { filename: 'src/estop.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' };
  const comment1 = { filename: 'src/hub.ts', status: 'modified', patch: '@@ -1 +1 @@\n-// a\n+// b' };
  const doc = { filename: 'HUB.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' };
  const comments = [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`)];
  const names = ['src/estop.ts', 'src/hub.ts', 'HUB.md'];
  const go = async (headTree, files = [code, comment1, doc]) => {
    const api = { async call(_m, path) {
      if (path.includes('/compare/')) return withBase(files);
      return path.includes(`/trees/${HEAD}`) ? headTree : tree(names);
    } };
    const got = await compareHeads({ repo: 'o/r', token: 't', api, pr: { ...pr(), base: { sha: 'base1' } }, comments, config });
    return run({ comments, sameDiff: got.same }).state;
  };
  assert.equal(await go(tree(names)), 'success');
  assert.equal(await go(tree(names, { 'HUB.md': '100755' })), 'success', 'a document');
  assert.equal(await go(tree(names, { 'src/estop.ts': '100755' })), 'failure', 'made executable');
  assert.equal(await go(tree(names, { 'src/hub.ts': '100755' })), 'failure', 'made executable beside a comment edit');
  assert.equal(await go(tree(['src/hub.ts', 'HUB.md'])), 'failure', 'mode missing');
  assert.equal(await go({ ...tree(names), truncated: true }), 'failure', 'listing cut short');
});
test('owner override: an old note edited later, or words older than the verdict, never clears it', () => {
  const self = { ...SELF, ...at(5) };
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  const go = (note) => go2({ comments: [...two, self, note] }).state;
  assert.equal(go(said('override review on PR 7', 1, { updated_at: '2026-12-22T04:00:00Z' })), 'failure', 'an old note edited after the verdict');
  assert.equal(go(said('override review on PR 7', 1, { created_at: '2026-12-22T03:00:00Z' })), 'failure', 'old words posted again');
  assert.equal(go(said('override review on PR 7', 4, { created_at: '2026-12-22T03:00:00Z' })), 'failure', 'words from after the note');
  assert.equal(go(said('override review on PR 7', 3, { updated_at: '2026-12-22T04:00:00Z' })), 'success', 'a new note with a typo fixed');
  const body = (when) => ({ ...said('override review on PR 7', 3), body: `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "override review on PR 7" (${when})` });
  for (const when of ['11:00 AWST', '31 Feb 2026 11:00 AWST', '22 Dec 2026 25:00 AWST', 'today AWST']) assert.equal(go(body(when)), 'failure', when);
});
test('low risk: after two rounds Josh can override a standing CHANGES, and not before', () => {
  const self = { ...SELF, ...at(5) };
  const two = [verdict('CHANGES', OLD, 1), verdict('CHANGES', THIRD, 2)];
  const words = said('override review on PR 7', 3);
  for (const files of [PLAIN, ['docs/readme.md']]) {
    assert.equal(go2({ files, comments: [...two, self, words], changedSince: [] }).state, 'success');
    assert.equal(go2({ files, comments: [two[0], self, words], changedSince: [] }).state, 'failure', 'one round used');
    assert.equal(go2({ files, comments: [...two, words], changedSince: [] }).state, 'failure', 'no self-review');
  }
});
test('a protected file with a comment edit still needs review when its mode changed or cannot be read', quiet(async () => {
  const go = async (headTree) => {
    const { api, posts } = fakeApi({ prs: { 7: { ...pr(), base: { sha: 'base1' } } } });
    const { call, paged: old } = api;
    api.paged = async (path, ...a) => (path.endsWith('/files') ? [{ filename: GUARD[0], status: 'modified', patch: '@@ -1 +1 @@\n-// a\n+// b' }] : old(path, ...a));
    api.call = async (m, path, ...a) => (path.includes('/compare/') ? withBase([]) : path.includes(`/trees/${HEAD}`) ? headTree()
      : path.includes('/git/trees/') ? tree(GUARD) : call(m, path, ...a));
    await processPr({ repo: 'o/r', number: 7, token: 't', api, config });
    return posts.at(-1).state;
  };
  assert.equal(await go(() => tree(GUARD)), 'success');
  assert.equal(await go(() => tree(GUARD, { [GUARD[0]]: '100755' })), 'failure', 'made executable');
  assert.equal(await go(() => { throw new Error('500'); }), 'failure', 'unreadable');
  assert.equal(await go(() => ({ ...tree(GUARD), truncated: true })), 'failure', 'cut short');
}));

// ---- Review fixes, 23 Dec 2026 (owner rule: every changed file on an owner-words path needs approval + JOSH-WORDS) ----
const OWNER_LOGIN = { user: { login: 'BigSimmo', type: 'User' }, author_association: 'OWNER' };
test('fix 1: an owner-words file edited between S and H, even a test or comment, ends carry-over; a clean base merge keeps it', () => {
  const sig = (files) => diffSignature(files, config);
  const phi = { filename: 'vm/services/paperclip-phi.mjs', status: 'modified', patch: '@@ -1,2 +1,2 @@ f()\n-x\n+y\n z' };
  const base = sig([phi]);
  assert.notEqual(sig([{ ...phi, patch: '@@ -1,2 +1,3 @@ f()\n+// why\n-x\n+y\n z' }]), base, 'comment in a PHI file');
  assert.notEqual(sig([phi, { filename: 'vm/services/paperclip-phi.test.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]), base, 'its test');
  assert.notEqual(sig([phi, { filename: 'vm/services/paperclip-upload-scan.test.mjs', status: 'added', patch: '@@ -0,0 +1 @@\n+a' }]), base, 'secret-scanner test');
  assert.notEqual(sig([phi, { filename: 'pc/worker/tests/estop-expiry.test.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]), base, 'ESTOP test');
  // A clean base merge: the owner-words patch is byte-for-byte the same, and unrelated docs/tests changed.
  assert.equal(sig([phi, { filename: 'docs/a.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }, { filename: 'pc/x.test.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]), base);
  // End to end: an approval of S and JOSH-WORDS naming H do not pass without a fresh approval of H.
  const f = ['vm/services/paperclip-phi.mjs'];
  const oldApprove = comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`);
  const words = comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, OWNER_LOGIN);
  assert.equal(run({ files: f, comments: [oldApprove, words], sameDiff: [] }).state, 'failure', 'owner-words change: S is not same-diff');
  assert.equal(run({ files: f, comments: [oldApprove, words], sameDiff: [OLD] }).state, 'success', 'clean base merge: S carries over');
  assert.equal(run({ files: f, comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`), words] }).state, 'success');
});
test('fix 1: compareHeads drops S when only a test of an owner-words file changed', async () => {
  const phi = { filename: 'vm/services/paperclip-phi.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-x\n+p' };
  const t = { filename: 'vm/services/paperclip-phi.test.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' };
  const files = { [HEAD]: [phi, { ...t, patch: '@@ -1 +1 @@\n-a\n+c' }], [OLD]: [phi, t] };
  const api = { async call(_m, path) {
    if (path.includes('/git/trees/')) return tree([phi.filename, t.filename]);
    const m = /compare\/base1\.\.\.([0-9a-f]{40})$/.exec(path);
    return withBase(files[m[1]]);
  } };
  const comments = [comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two`)];
  const got = await compareHeads({ repo: 'o/r', token: 't', api, pr: { head: { sha: HEAD }, base: { sha: 'base1' } }, comments, config });
  assert.deepEqual(got, { same: [], changed: [OLD], clean: [] });
});
test('fix 2: tests of owner-words subjects match (camelCase, test names, explicit entries) without substring over-match', () => {
  assert.deepEqual(camelTokens('test/estopState.test.ts'), ['test', 'estop', 'state', 'test', 'ts']);
  assert.deepEqual(camelTokens('src/getPHIFilter.ts'), ['src', 'get', 'phi', 'filter', 'ts']);
  for (const f of ['vm/services/paperclip-upload-scan.test.mjs', 'pc/x/estopState.test.mjs', 'pc/x/test_estop_drill.py',
    'pc/worker/tests/phi-filter-canonical.test.mjs', 'pc/adapters/tests/owner-approval.test.mjs', 'pc/x/getPHIFilter.mjs']) {
    assert.deepEqual(ownerWordsPaths([f], config), [f], f);
    assert.equal(run({ files: [f], comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] }).state, 'failure', `${f}: needs JOSH-WORDS`);
  }
  for (const f of ['pc/x/graphite.test.mjs', 'pc/x/sophia.mjs', 'pc/x/upload.test.mjs', 'pc/x/scan.test.mjs', 'pc/x/secretary.mjs',
    'pc/x/restopper.mjs', 'docs/estop.md', 'vm/services/paperclip-upload.test.mjs']) {
    assert.deepEqual(ownerWordsPaths([f], config), [], f);
  }
});
test('fix 3: bigsimmo-agents[bot] verdicts with a distinct REVIEWER count as rounds, so MUST-FIX-CLOSED clears a non-owner-words PR', () => {
  const bot = (word, sha, n, who = 'agent-two') => botComment(`REVIEW: ${word} ${sha}\nREVIEWER: ${who}`, AGENTS_BOT, at(n));
  const two = [bot('CHANGES', OLD, 1), bot('CHANGES', THIRD, 2)];
  assert.equal(independentVerdicts(two, [], 'shared-login', 'agent-one').length, 2);
  assert.equal(go2({ comments: two }).state, 'failure', 'open must-fix holds');
  assert.equal(go2({ comments: [...two, closed(HEAD, 3)] }).state, 'success', 'closed after two bot rounds');
  assert.equal(go2({ comments: [bot('CHANGES', OLD, 1), closed(HEAD, 3)] }).state, 'failure', 'one bot round is not enough');
  // The bot speaking as the author agent, or naming no reviewer, never uses up a round (but still holds the PR).
  for (const who of ['agent-one', '']) {
    const own = [botComment(`REVIEW: CHANGES ${OLD}${who ? `\nREVIEWER: ${who}` : ''}`, AGENTS_BOT, at(1)), botComment(`REVIEW: CHANGES ${THIRD}${who ? `\nREVIEWER: ${who}` : ''}`, AGENTS_BOT, at(2))];
    assert.equal(go2({ comments: [...own, closed(HEAD, 3)] }).state, 'failure', `reviewer "${who}"`);
  }
  // Formal COMMENTED reviews from the bot count the same way.
  const rev = (sha, n) => botComment(`REVIEW: CHANGES ${sha}\nREVIEWER: agent-two`, AGENTS_BOT, { state: 'COMMENTED', commit_id: sha, submitted_at: `2026-12-22T0${n}:00:00Z` });
  assert.equal(go2({ reviews: [rev(OLD, 1), rev(THIRD, 2)], comments: [closed(HEAD, 3)] }).state, 'success', 'formal bot reviews');
  // Owner-words paths still need approval + JOSH-WORDS.
  const f = ['vm/services/paperclip-phi.mjs'];
  assert.equal(go2({ files: f, comments: [...two, closed(HEAD, 3)] }).state, 'failure', 'owner-words path');
  assert.equal(go2({ files: f, comments: [...two, bot('APPROVE', HEAD, 4), comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, { ...OWNER_LOGIN, ...at(5) })] }).state, 'success');
});
test('minor: JOSH-WORDS needs a real date no later than its post, and refuses refusals and questions', () => {
  const f = ['vm/services/paperclip-phi.mjs'];
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const words = (text, when = '22 Dec 2026 08:30', over = {}) => comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${text}" (${when} AWST)`, { ...OWNER_LOGIN, ...over });
  assert.equal(run({ files: f, comments: [approve, words('yes, merge PR 7')] }).state, 'success');
  assert.equal(run({ files: f, comments: [approve, words('yes, merge PR 7', '22 Dec 2026 08:30', { created_at: '2026-12-22T01:00:00Z' })] }).state, 'success');
  assert.equal(run({ files: f, comments: [approve, words('yes, merge PR 7', '31 Feb 2026 08:30')] }).state, 'failure', 'not a real date');
  assert.equal(run({ files: f, comments: [approve, words('yes, merge PR 7', '22 Dec 2026 10:30', { created_at: '2026-12-22T01:00:00Z' })] }).state, 'failure', 'spoken after posting');
  for (const no of ['no', 'Do not merge PR 7', "don't merge", 'not yet', 'merge PR 7?', 'hold PR 7', 'never']) {
    assert.equal(run({ files: f, comments: [approve, words(no)] }).state, 'failure', no);
  }
});
test('review 2 must-fix 1: curly apostrophes and other refusals in JOSH-WORDS never count as approval', () => {
  const f = ['vm/services/paperclip-phi.mjs'];
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const words = (text) => comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${text}" (22 Dec 2026 08:30 AWST)`, OWNER_LOGIN);
  for (const no of ['don\u2019t merge', 'don\u02bct merge', "won't approve", 'won\u2019t approve', "can't approve", 'cannot merge',
    'wont merge', 'cant merge', 'rejected', 'declined', 'holding PR 7', "shouldn't merge"]) {
    assert.equal(hasOwnerWords([words(no)], [], HEAD), false, no);
    assert.equal(run({ files: f, comments: [approve, words(no)] }).state, 'failure', no);
  }
  for (const yes of ['yes, merge PR 7', 'approved, merge it', 'go ahead with PR 7']) {
    assert.equal(run({ files: f, comments: [approve, words(yes)] }).state, 'success', yes);
  }
});
test('review 2: tests that exercise the PHI filter or owner-approval code directly are owner-words paths', () => {
  for (const f of ['pc/worker/tests/item8-save-path.test.mjs', 'pc/adapters/tests/held-commands.test.mjs']) {
    assert.deepEqual(ownerWordsPaths([f], config), [f], f);
    assert.equal(run({ files: [f], comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`)] }).state, 'failure', f);
  }
});

// ---- Clean updates from the base, proved by Git itself (24 Dec 2026) ----
const gitRepo = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-review-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const save = (files, message = 'x') => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git('add', '-A'); git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { dir, git, save };
};
const BODY = Array.from({ length: 30 }, (_, i) => `line ${i}`);
const edited = (changes) => BODY.map((l, i) => changes[i] ?? l).join('\n') + '\n';
test('cleanMergeHeads: a base update that moves the reviewed lines keeps the verdict; any hand edit does not', (t) => {
  const { dir, git, save } = gitRepo(t);
  save({ 'guard.mjs': edited({}), 'estop.mjs': edited({}) });
  git('checkout', '-qb', 'pr');
  const reviewed = save({ 'guard.mjs': edited({ 25: 'fixed' }) });
  git('checkout', '-q', 'main');
  const base = save({ 'guard.mjs': edited({ 1: 'new\nlines\nabove' }), 'estop.mjs': edited({ 3: 'base edit' }) });
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', 'main');
  const clean = git('rev-parse', 'HEAD');
  const go = (head, extra = {}) => cleanMergeHeads({ repo: 'o/r', base, head, shas: [reviewed], url: dir, ...extra }).same;
  assert.deepEqual(go(clean, { base: 'main' }), [reviewed], 'by the name of the base branch');
  assert.deepEqual(cleanMergeHeads({ repo: 'o/r', base, head: clean, shas: [reviewed], url: dir, keepExact: ['guard.mjs'] }).unproven, [reviewed]);
  assert.deepEqual(go(clean), [reviewed]);
  assert.deepEqual(go(clean, { keepExact: ['guard.mjs'] }), [], 'an owner-words file must be byte-for-byte the same');
  assert.deepEqual(go(clean, { shas: ['d'.repeat(40), reviewed] }), [reviewed], 'an unknown commit is left out');
  const later = save({ 'other.mjs': 'x' });
  assert.deepEqual(go(later), [], 'a commit after the merge');
  git('reset', '-q', '--hard', clean);
  writeFileSync(join(dir, 'guard.mjs'), readFileSync(join(dir, 'guard.mjs'), 'utf8') + 'slipped in\n');
  git('commit', '-qa', '--amend', '--no-edit');
  assert.deepEqual(go(git('rev-parse', 'HEAD')), [], 'an edit hidden in the merge commit');
  git('reset', '-q', '--hard', clean);
  git('update-index', '--chmod=+x', 'guard.mjs'); git('commit', '-qm', 'mode');
  assert.deepEqual(go(git('rev-parse', 'HEAD')), [], 'made executable');
});
test('cleanMergeHeads: a merge that had a conflict needs a fresh verdict, even one resolved to the PR side', (t) => {
  const { dir, git, save } = gitRepo(t);
  save({ 'guard.mjs': edited({}) });
  git('checkout', '-qb', 'pr');
  const reviewed = save({ 'guard.mjs': edited({ 5: 'mine' }) });
  git('checkout', '-q', 'main');
  const base = save({ 'guard.mjs': edited({ 5: 'theirs' }) });
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', '-X', 'ours', 'main');
  assert.deepEqual(cleanMergeHeads({ repo: 'o/r', base, head: git('rev-parse', 'HEAD'), shas: [reviewed], url: dir }).same, []);
});
test('compareHeads: a proven clean merge moves an earlier head to same, for approvals and changes alike; an error proves nothing', async () => {
  const file = (line) => [{ filename: GUARD[0], status: 'modified', patch: `@@ -${line} +${line} @@\n-x\n+y` }];
  const files = { [HEAD]: file(9), [OLD]: file(5), [THIRD]: file(6) };
  const asked = [];
  const go = (cleanMerge, comments) => compareHeads({ repo: 'o/r', token: 't', config, comments, pr: { ...pr(), base: { sha: 'base1' } }, api: {
    async call(_m, path) { return path.includes('/git/trees/') ? tree(GUARD) : withBase(files[path.slice(-40)]); },
    async paged() { return [{ filename: 'vm/services/paperclip-phi.mjs', previous_filename: 'pc/a.mjs' }, { filename: 'docs/a.md' }]; }, cleanMerge } });
  const comments = [verdict('CHANGES', THIRD, 1), verdict('APPROVE', OLD, 2)];
  assert.deepEqual(await go((a) => { asked.push(a); return { same: [OLD], unproven: [] }; }, comments), { same: [OLD], changed: [THIRD], clean: [OLD] });
  assert.deepEqual(asked[0].keepExact, ['vm/services/paperclip-phi.mjs']);
  assert.deepEqual(asked[0].shas, [THIRD, OLD]);
  // A commit with the same change by its diff is still asked about, because Josh's words need Git's own proof.
  files[OLD] = file(9);
  const again = await go((a) => { asked.push(a); return { same: [], unproven: [OLD] }; }, comments);
  assert.deepEqual([asked[1].shas, again.same, again.clean], [[THIRD, OLD], [OLD], []]);
  files[OLD] = file(5);
  assert.deepEqual(await go(() => { throw new Error('no git'); }, comments), { same: [], changed: [], clean: [] }, 'an unproven commit never counts as a fix either');
  assert.deepEqual(await go(() => ({ same: [], unproven: [OLD] }), comments), { same: [], changed: [THIRD], clean: [] });
  assert.deepEqual(await go(undefined, comments), { same: [], changed: [THIRD, OLD], clean: [] });
});
test('the reviews-only App is trusted by its exact account number, and by nothing else', () => {
  const app = { login: REVIEW_APP.login, id: 4242 };
  const from = (user, over = {}) => ({ author_association: 'NONE', user: { login: app.login, id: 4242, type: 'Bot', ...user }, ...over });
  assert.equal(trustedCommenter(from({}), app), true);
  assert.equal(trustedCommenter(from({ id: 4243 }), app), false);
  assert.equal(trustedCommenter(from({ type: 'User' }), app), false);
  assert.equal(trustedCommenter(from({ id: undefined }, { author_association: 'CONTRIBUTOR' }), app), false);
  assert.equal(trustedCommenter(from({ id: null }), { ...app, id: null }), false, 'no number set');
  assert.deepEqual({ ...REVIEW_APP }, { login: 'bigsimmo-reviewer[bot]', id: 371360510 });
  assert.equal(trustedCommenter(from({})), false, 'the right name with another number');
  assert.equal(trustedCommenter(from({ id: 371360510 })), true);
  assert.equal(hasOwnerWords([from({}, { body: `OWNER-APPROVAL: ${HEAD}\n${WORDS}`, author_association: 'OWNER' })], [], HEAD), false, "never Josh's words");
});
test('cleanMergeHeads: history that would undo base work is refused, even when the files look right', (t) => {
  const { dir, git, save } = gitRepo(t);
  const good = save({ 'guard.mjs': edited({}), 'other.mjs': edited({}) });
  const weak = save({ 'guard.mjs': edited({ 1: 'weak' }) });
  git('checkout', '-qb', 'pr');
  const reviewed = save({ 'other.mjs': edited({ 25: 'fixed' }) });
  const files = git('rev-parse', 'HEAD^{tree}');
  git('checkout', '-q', 'main');
  save({ 'guard.mjs': edited({}) });
  const go = (head) => cleanMergeHeads({ repo: 'o/r', base: 'main', head, shas: [reviewed], url: dir }).same;
  assert.deepEqual(go(git('commit-tree', files, '-p', good, '-m', 'rewritten')), [], 'the reviewed files moved to an older start');
  const x = save({ 'guard.mjs': edited({ 9: 'x' }) });
  git('checkout', '-qb', 'side', x);
  const y = save({ 'other.mjs': edited({ 3: 'y' }) });
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'side');
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', x);
  assert.deepEqual(go(git('rev-parse', 'HEAD')), [reviewed]);
  git('merge', '-q', '--no-edit', '-s', 'ours', y);
  assert.deepEqual(go(git('rev-parse', 'HEAD')), [], 'a base change taken in name only');
  assert.notEqual(weak, good);
});
test('cleanMergeHeads: two common points with the base are refused', (t) => {
  const { dir, git, save } = gitRepo(t);
  save({ 'guard.mjs': edited({}), 'other.mjs': edited({}), 'pr.mjs': edited({}) });
  git('checkout', '-qb', 'pr');
  const reviewed = save({ 'pr.mjs': edited({ 25: 'fixed' }) });
  git('checkout', '-qb', 'one', 'main');
  const one = save({ 'guard.mjs': edited({ 1: 'one' }) });
  git('checkout', '-qb', 'two', 'main');
  const two = save({ 'other.mjs': edited({ 1: 'two' }) });
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', 'one');
  git('merge', '-q', '--no-ff', '--no-edit', 'two');
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', one);
  git('merge', '-q', '--no-edit', '-s', 'ours', two);
  assert.deepEqual(cleanMergeHeads({ repo: 'o/r', base: 'main', head: git('rev-parse', 'HEAD'), shas: [reviewed], url: dir }), { same: [], unproven: [reviewed] });
});
test('cleanMergeHeads: a base branch that later drops the same edit needs a fresh verdict', (t) => {
  const { dir, git, save } = gitRepo(t);
  save({ 'guard.mjs': edited({}), 'other.mjs': edited({}) });
  git('checkout', '-qb', 'pr');
  const reviewed = save({ 'guard.mjs': edited({ 5: 'check' }), 'other.mjs': edited({ 5: 'feature' }) });
  git('checkout', '-q', 'main');
  save({ 'guard.mjs': edited({ 5: 'check' }) });
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', 'main');
  const head = git('rev-parse', 'HEAD');
  const go = () => cleanMergeHeads({ repo: 'o/r', base: 'main', head, shas: [reviewed], url: dir });
  assert.deepEqual(go().same, [reviewed]);
  git('checkout', '-q', 'main');
  save({ 'guard.mjs': edited({}) });
  assert.deepEqual(go(), { same: [], unproven: [reviewed] });
});
test('processPr: a hold posted while it was working is never covered by a success', async () => {
  const posted = [];
  let reads = 0;
  const api = {
    async call(method, path, _t, body) { if (method === 'POST') { posted.push(body.state); return {}; } return { ...pr(), base: { sha: 'base1' } }; },
    async paged(path) {
      if (path.endsWith('/files')) return [{ filename: 'src/x.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-x\n+y' }];
      if (path.endsWith('/comments')) return reads++ ? [verdict('CHANGES', HEAD, 1)] : [];
      return [];
    } };
  const result = await processPr({ repo: 'o/r', number: 7, token: 't', config, api });
  assert.equal(result.state, 'failure');
  assert.deepEqual(posted, ['pending', 'pending', 'failure']);
});

test('JOSA-2139: writer App can report a tested fix only on its own PR under the same agent', () => {
  const changes = (sha, n) => botComment(`REVIEW: CHANGES ${sha}\nREVIEWER: agent-two`, AGENTS_BOT, at(n));
  const two = [changes(OLD, 1), changes(THIRD, 2)];
  const note = botComment(closed(HEAD, 3).body, AGENTS_BOT, at(3));
  const app = { login: AGENTS_BOT, type: 'Bot' };
  const check = (receipt = note, user = app, rounds = two, extra = {}) => go2({
    pr: { ...pr(), user }, comments: [...rounds, receipt], ...extra,
  }).state;
  assert.equal(check(), 'success');
  assert.equal(check(note, app, two.slice(0, 1)), 'failure');
  assert.equal(check(note, app, two, { changedSince: [] }), 'failure');
  assert.equal(check(note, app, two, { files: ['tools/guard-review/guard-review.mjs'] }), 'failure');
  assert.equal(check(note, { ...app, type: 'User' }), 'failure');
  assert.equal(check({ ...note, user: { ...app, type: 'User' } }), 'failure');
  assert.equal(check({ ...note, author_association: 'NONE' }), 'failure');
  assert.equal(check({ ...note, body: note.body.replace('agent-one', 'agent-two') }), 'failure');
  assert.equal(check({ ...note, body: note.body.replace(HEAD, OLD) }), 'failure');
  assert.equal(check({ ...note, body: note.body.replace('TEST:', 'OMITTED:') }), 'failure');
  for (const user of [{ ...app, login: 'other[bot]' }, { ...REVIEW_APP, type: 'Bot' }]) {
    assert.equal(check({ ...note, user }, user), 'failure');
  }
});

// ---- Josh, 31 Dec 2026 20:23 and 20:24 AWST: recorded override from any chat, polite sign-offs, tests only ----
const APPROVE_BY_TWO = `REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`;
const RULES_FILE = 'tools/guard-review/guard-review.mjs';
const REPO = 'agent-estate';
const TALK = 'https://claude.ai/code/project/chan_0123456789abcdef#cmsg_1';
const NOON = Date.parse('2026-12-22T04:00:00Z'); // 12:00 AWST
const LISTED = '.github/workflows/listed.yml';
const listing = { ...config, appYesPaths: [LISTED, 'src/plain.ts'] };
const YES = `I approve ${REPO} PR 7`;
const appNote = (over = {}, { words = YES, when = '22 Dec 2026 08:30', link = `JOSH-MESSAGE: ${TALK}`, first = `OWNER-OVERRIDE: ${HEAD}` } = {}) => ({
  body: `${first}\nJOSH-WORDS: "${words}" (${when} AWST)\n${link}`, author_association: 'CONTRIBUTOR',
  user: { login: 'bigsimmo-agents[bot]', type: 'Bot' }, created_at: '2026-12-22T01:00:00Z', updated_at: '2026-12-22T01:00:00Z', ...over });
const judged = (files, comments, now = NOON, extra = {}) => run({ files, comments, now, ...extra }).state;
const selfOk = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`);
const inRepo = (body = 'AUTHOR-AGENT: agent-one') => ({ ...pr(body), base: { repo: { name: REPO } } });
const viaApp = (note, { files = [LISTED], now = NOON, notes = [selfOk], cfg = listing, body } = {}) => judged(files, [...notes, note], now, { config: cfg, pr: inRepo(body) });

test('31 Dec: the agents App can record an override with a link, for 24 hours, on listed files only', () => {
  assert.equal(viaApp(appNote()), 'success');
  assert.equal(viaApp(appNote(), { files: [LISTED, 'pc/x.test.mjs', 'docs/notes.md'] }), 'success', 'with a test and a document');
  assert.equal(viaApp(appNote(), { files: ['src/plain.ts'], body: 'AUTHOR-AGENT: agent-one\nRISK: high' }), 'success');
  assert.equal(viaApp(appNote(), { notes: [] }), 'failure', 'self-review still needed');
  assert.equal(viaApp(appNote(), { now: Date.parse('2026-12-23T00:30:00Z') }), 'success', 'exactly 24 hours');
  assert.equal(viaApp(appNote(), { now: Date.parse('2026-12-23T00:31:00Z') }), 'failure', 'after 24 hours');
  assert.equal(viaApp(appNote(), { cfg: { ...config, appYesPaths: undefined } }), 'failure', 'no list means none');
  for (const [why, note] of Object.entries({
    'no link': appNote({}, { link: '' }), 'indented link': appNote({}, { link: `  JOSH-MESSAGE: ${TALK}` }),
    edited: appNote({ updated_at: '2026-12-22T02:00:00Z' }), 'before he spoke': appNote({}, { when: '22 Dec 2026 09:30' }),
    'other head': appNote({}, { first: `OWNER-OVERRIDE: ${OLD}` }), 'no post time': appNote({ created_at: undefined, updated_at: undefined }),
    'other bot': appNote({ user: { login: 'helper[bot]', type: 'Bot' } }), 'fake app': appNote({ user: { login: 'bigsimmo-agents[bot]', type: 'User' } }),
    'reviews-only app': appNote({ user: { login: 'bigsimmo-reviewer[bot]', type: 'Bot', id: 371360510 } }),
    'spoofed owner': appNote({ author_association: 'OWNER' }), collaborator: appNote({ user: { login: 'someone', type: 'User' }, author_association: 'COLLABORATOR' }),
    'a refusal in the same note': appNote({}, { first: `JOSH-WORDS: "Don't merge it" (22 Dec 2026 08:40 AWST)\nOWNER-OVERRIDE: ${HEAD}` }),
    'a plain no in the same note': appNote({}, { first: `JOSH-WORDS: "No" (22 Dec 2026 08:40 AWST)\nOWNER-OVERRIDE: ${HEAD}` }),
    'an unreadable quote in the same note': appNote({}, { first: `JOSH-WORDS: "Do not merge" (22 Dec 2026, 8:40am AWST)\nOWNER-OVERRIDE: ${HEAD}` }),
    'a stale yes in the same note': appNote({}, { first: `JOSH-WORDS: "${YES}" (20 Dec 2026 08:30 AWST)\nOWNER-OVERRIDE: ${HEAD}` }),
  })) assert.equal(viaApp(note), 'failure', why);
  for (const link of ['https://example.com/claude.ai/x', 'https://claude.ai.example.com/chat/0123456789abcdef0', 'https://claude.ai/new', 'https://claude.ai/', 'https://claude.ai/chat/', 'https://chatgpt.com/', 'https://t.me/anychannel', 'https://t.me/anychannel/1', 'http://t.me/c/1/2',
    'https://claude.ai/chat/?x=0123456789abcdef', 'https://claude.ai/code/?returnTo=0123456789abcdef', 'https://claude.ai/chat/../x/0123456789abcdef0']) {
    assert.equal(viaApp(appNote({}, { link: `JOSH-MESSAGE: ${link}` })), 'failure', link);
  }
  for (const link of ['https://chatgpt.com/c/0123456789abcdef0', 'https://t.me/c/123/45']) assert.equal(viaApp(appNote({}, { link: `JOSH-MESSAGE: ${link}` })), 'success', link);
});
test('31 Dec: an App note needs a clear yes that names this repo and PR', () => {
  for (const words of [YES, `Yes, merge ${REPO} PR 7`, `I approve merging BigSimmo/${REPO} PR #7. No rush.`]) assert.equal(viaApp(appNote({}, { words })), 'success', words);
  for (const words of ['Thanks', 'What is on my calendar today', `I approve ${REPO} PR 99 only`, `I approve ${REPO} PR 99`, 'I approve PR 7', 'I approve other-repo PR 7', `I approve ${REPO} PR 70`,
    'Maybe later', 'Yes once the tests pass', 'Do nothing yet', 'Approval pending', 'Hang fire', 'Not yet', `${YES} once the tests pass`, `${YES}?`, `${YES}, but hold for now`, `${YES} later`,
    `${YES} as soon as CI is green`, `Josh said: ${YES}`, `${YES} subject to Codex. No worries.`, `I approve testing ${REPO} PR 7`, `${REPO} PR 7`]) {
    assert.equal(viaApp(appNote({}, { words })), 'failure', words);
  }
});
test('31 Dec: the App never records a yes for stop, filter, approval or merge-check files, even if one is listed', () => {
  const ok = comment(APPROVE_BY_TWO);
  const stops = ['pc/estop.mjs', 'pc/hardstops.mjs', 'pc/worker/patient-filter.mjs', 'x/sensitive-patterns.json', 'vm/services/paperclip-guard-proxy.mjs', 'pc/supermemory_guard.py', 'pc/PHIFilter.mjs', 'pc/mask-names.mjs', 'pc/halt.mjs'];
  for (const f of stops) assert.deepEqual(stopOrFilterPaths([f]), [f], f);
  for (const f of [...stops, RULES_FILE, 'tools/guard-review/guard-review.config.json', '.github/workflows/pr-gate.yml', 'pc/adapters/owner-approval.mjs', 'src/approvals.ts', 'src/estopState.test.ts']) {
    const cfg = { ...config, appYesPaths: [LISTED, f] };
    for (const first of [`OWNER-OVERRIDE: ${HEAD}`, `OWNER-APPROVAL: ${HEAD}`]) {
      const files = [f, LISTED];
      assert.equal(viaApp(appNote({}, { first }), { files, cfg }), 'failure', f);
      if (ownerWordsPaths([f], config).length) assert.equal(viaApp(appNote({}, { first }), { files, cfg, notes: [ok, selfOk] }), 'failure', `${f}, reviewed`);
    }
  }
  assert.equal(judged([RULES_FILE], [ok, comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, { ...OWNER_LOGIN })]), 'success', 'his own post still counts');
  // Any file that is not on the list keeps the App out, whatever it is called.
  for (const f of ['pc/worker/paperclip-pc-worker.mjs', 'src/other.ts', 'AGENTS.md', 'pc/x-helpers.mjs']) assert.equal(viaApp(appNote(), { files: [LISTED, f] }), 'failure', f);
  // The real list never holds a protected-rules file.
  for (const f of config.appYesPaths) assert.deepEqual([stopOrFilterPaths([f]), ownerWordsPaths([f], config)], [[], []], f);
});
test('31 Dec: a polite sign-off after a plain approval is no refusal; every real one still is', () => {
  const words = (t) => comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${t}" (22 Dec 2026 08:30 AWST)`, { ...OWNER_LOGIN });
  const go = (t) => hasOwnerWords([words(t)], [], HEAD);
  for (const t of ['I approve merging PR 7. No need to ask me again.', 'Yes, merge PR 7. Don\u2019t ask again', 'Approve PR 7. No rush.']) {
    assert.equal(go(t), true, t);
    assert.equal(grantsOverride(t, 7), true, t);
  }
  for (const t of ['No worries', 'No. No rush.', 'Not yet. No rush.', 'No need to ask me again', 'I approve PR 7. No.', 'I approve PR 7. Hold on. No rush.',
    'I approve PR 7? No worries.', 'I approve PR 7. No need to merge it.', 'I approve PR 7. No rush, wait for me.', 'I approve no worries',
    'I approve PR 7. Don\u2019t merge it. No worries.', 'I approve PR 7. Never ask again.', 'I approve the emergency stop fix. No rush.', 'I approve the ESTOP change. No rush.',
    'Merge PR 7 once the tests pass. No rush.', 'Go ahead and close PR 7. No worries.', 'I approve nothing. No worries.', 'Approve PR 7 but later. No rush.',
    'I approve PR 7 as soon as CI is green. No rush.', 'I approve PR 7 subject to Codex. No worries.', 'I give up. No worries.', 'I approve waiting. No rush.', 'I approve skipping PR 7. No rush.']) assert.equal(go(t), false, t);
});
test('31 Dec: only named tests need an independent review, not his words', () => {
  const t = 'tools/guard-review/guard-review.test.mjs';
  const checked = (over) => comment(`${APPROVE_BY_TWO}\nTESTS-CHECKED: no test is easier to pass`, over);
  assert.equal(judged([t], [checked()]), 'success');
  assert.equal(judged(['docs/notes.md'], []), 'success', 'documents alone need neither');
  assert.equal(judged([t], []), 'failure', 'needs a review');
  assert.equal(judged([t], [comment(APPROVE_BY_TWO)]), 'failure', 'reviewer must check the tests');
  assert.equal(judged([t], [comment(`${APPROVE_BY_TWO}\nTESTS-CHECKED: one is easier to pass`)]), 'failure');
  assert.equal(judged([t], [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-one\nTESTS-CHECKED: no test is easier to pass`)]), 'failure', 'own review');
  assert.equal(judged([t], [checked(), comment(`REVIEW: CHANGES ${HEAD}\nREVIEWER: agent-two`)]), 'failure', 'changes asked for');
  assert.equal(judged([t], [comment(APPROVE_BY_TWO), comment(`OWNER-APPROVAL: ${HEAD}\n${WORDS}`, { ...OWNER_LOGIN })]), 'success', 'his own words still do');
  const older = comment(`REVIEW: APPROVE ${OLD}\nREVIEWER: agent-two\nTESTS-CHECKED: no test is easier to pass`);
  assert.equal(judged([t], [older], NOON, { sameDiff: [OLD] }), 'failure', 'tests may have changed since the older head');
  // Anything else in the change brings his words back: code, a renamed code file, rule files, clinical text, test data, workflows.
  for (const f of [RULES_FILE, 'src/plain.ts', 'AGENTS.md', 'pc/skills/x/SKILL.md', 'clinical/doses.md', 'test/fixtures/data.json', '.github/workflows/test-x.yml', 'test/helper.mjs', 'vm/switchboard/test-gateway.mjs', 'test/notaryHelpers.test.ts', 'test/test-notaryFixture.mjs', 'pc/adapters/tests/test_helpers.py', 'pc/adapters/tests/test_utils.py', 'pc/adapters/tests/test_fixtures.py', 'test/test-data.mjs', 'test/data.test.mjs',
    'cloud-line-files.txt', 'pc/shared-browser-block.md', '.claude/agents/x.md', 'core.md', 'docs/lithium-dosing.md', 'docs/agent-rules.md', 'docs/guard-review.md', 'docs/money-and-limits.md', 'README.md', 'api.spec.json', 'deploy.e2e.sh']) {
    assert.equal(judged([t, f], [checked()]), 'failure', f);
  }
  const rev = (body) => ({ state: 'COMMENTED', commit_id: HEAD, submitted_at: '2026-12-22T01:00:00Z', body, author_association: 'CONTRIBUTOR', user: { login: 'bigsimmo-agents[bot]', type: 'Bot' } });
  assert.equal(judged([t], [], NOON, { reviews: [rev(APPROVE_BY_TWO)] }), 'failure');
  assert.equal(judged([t], [], NOON, { reviews: [rev(`${APPROVE_BY_TWO}\nTESTS-CHECKED: no test is easier to pass`)] }), 'success');
});

// Josh, 31 Dec 2026 22:04 AWST: "my yes with a condition counts once that condition is met".
test('a yes with a condition counts only when this run sees it met and the note says so for this head', () => {
  const self = { ...SELF, ...at(5) };
  const on = (n) => ({ created_at: `2026-12-22T0${n}:30:00Z` });
  const met = (condition, sha = HEAD, n = 4, extra = {}) => comment(`CONDITION-MET: ${condition} | all 12 checks passed | ${sha}`, { ...on(n), ...extra });
  const go = (text, line, more = {}) => run({ comments: [self, said(text, 3), ...(line ? [line] : [])], checksPassed: true, ...more });
  const yes = 'yes, merge PR 7 when green';
  assert.equal(go(yes, met('when green')).state, 'success');
  assert.equal(go('Merge PR 7 once the checks pass', met('once the checks pass')).state, 'success');
  assert.match(go(yes, null).description, /condition not met yet: "when green"/);
  for (const [why, r] of [['checks failed', go(yes, met('when green'), { checksPassed: false })], ['checks unknown', go(yes, met('when green'), { checksPassed: undefined })],
    ['old head', go(yes, met('when green', OLD))], ['other words', go(yes, met('when red'))], ['short sha', go(yes, met('when green', HEAD.slice(0, 12)))],
    ['before his yes', go(yes, met('when green', HEAD, 2))], ['stranger', go(yes, met('when green', HEAD, 4, { author_association: 'NONE' }))],
    ['indented', go(yes, comment(` CONDITION-MET: when green | all passed | ${HEAD}`, on(4)))],
    ['review not done', go('merge PR 7 after review', met('after review'))],
    ['both, review missing', go('merge PR 7 when green and after review', met('when green and after review'))],
    ['something else', go('merge PR 7 when PR 9 is merged', met('when PR 9 is merged'))],
    ['another day', go('merge PR 7 when green and tomorrow', met('when green and tomorrow'))],
    ['unless', go('merge PR 7 unless green', met('unless green'))], ['another PR', go('merge PR 9 when green', met('when green'))]]) assert.equal(r.state, 'failure', why);
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, at(4));
  assert.equal(run({ comments: [said('merge PR 7 after review', 3), approve] }).state, 'success', 'the review he asked for');
  assert.deepEqual(conditionalGrant('merge PR 7 when green and after review', 7).needs, ['checks', 'review']);
  assert.equal(conditionalGrant('no, merge PR 7 when green', 7), null);
  assert.equal(conditionalGrant('should I merge PR 7 when green?', 7), null);
});
test('the checks are read from GitHub, not from the note', async () => {
  const go = async (conclusion) => {
    const posts = [];
    const body = (c) => ({ ...c, created_at: c.created_at || '2026-12-22T00:00:00Z' });
    const comments = [{ ...SELF, ...at(5) }, said('yes, merge PR 7 when green', 3), comment(`CONDITION-MET: when green | all passed | ${HEAD}`, { created_at: '2026-12-22T04:30:00Z' })].map(body);
    const api = {
      paged: async (p) => (p.endsWith('/files') ? [{ filename: GUARD[0], status: 'added' }] : p.includes('/comments') ? comments : []),
      call: async (method, p, token, b) => {
        if (method === 'POST') { posts.push(b); return {}; }
        if (p.includes('/check-runs')) return { total_count: 1, check_runs: [{ id: 1, name: 'tests', status: 'completed', conclusion }] };
        if (p.includes('/status')) return { statuses: [{ context: 'guard-review', state: 'failure' }] };
        if (p.includes('/compare/')) return { files: [] };
        return { ...pr(), base: { sha: OLD, ref: 'review-base' } };
      },
    };
    await processPr({ repo: 'BigSimmo/agent-estate', number: 7, token: 't', config, api });
    return posts.at(-1).state;
  };
  assert.equal(await go('success'), 'success');
  assert.equal(await go('failure'), 'failure');
});

test("a condition in Josh's words on a protected file holds until this run has seen it met", () => {
  const files = ['pc/estop/stop.ps1'];
  const ok = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`);
  const owner = (t) => comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${t}" (22 Dec 2026 10:00 AWST)`, { author_association: 'OWNER', user: { login: 'BigSimmo', type: 'User' } });
  const go = (t, more = {}) => run({ files, comments: [ok, owner(t)], checksPassed: true, ...more });
  const real = "I approve merging and installing ai-rules PR 1002, agent-estate PRs 647, 622 and 538, hermes-agent PR 39 and josh-mcp-gateway PR 91, merging mcp-servers PR 71 without installing it, and updating the saved copies of the five live safety files to match what's running.";
  for (const t of [real, 'I approve merging and installing PRs 647 and 622, once an independent reviewer approves each one, after a backup',
    'I approve merging edge-platform PR 293, agent-estate PR 678 and ai-rules PRs 1016 and 1019, and putting them live, once an independent reviewer approves each one.', 'I approve merging PR 7', 'I approve merging the following PRs: 7 and 9', 'merge PR 7 as soon as possible']) {
    assert.equal(go(t, { checksPassed: false }).state, 'success', t);
  }
  for (const t of ['merge PR 7 when green', 'merge PR 7 the moment CI passes', 'merge PR 7 but only when green', 'When green, merge PR 7', 'merge PR 7 when green and reviewed']) {
    assert.equal(go(t).state, 'success', t);
    assert.match(go(t, { checksPassed: false }).description, /condition not met yet/, t);
    assert.equal(go(t, { checksPassed: undefined }).state, 'failure', t);
  }
  for (const t of ['merge PR 7 once PR 9 is merged', 'merge PR 7 tomorrow', 'merge PR 7 unless green', 'merge PR 7 at 5pm', 'merge PR 7 when green and PR 9 is merged',
    'merge PR 7 in an hour', 'merge PR 7 at 17:00', 'merge PR 7, 17:00', 'merge PR 7 where safe', 'merge PR 7 except the filter file', 'merge PR 7 when green and I approve it', 'merge PR 7 after review and merging PR 9',
    'after review and merging PR 9, merge PR 7', 'merge PR 7 and 8 hours later install it', 'merge PR 7 with care for the filter', 'merge PR 7. This excludes the filter.', 'I approve merging PR 7, and updating the saved copies of the files where safe',
    'merge PR 7 now or tomorrow', 'merge PR 7 for testing', 'merge most of PR 7', 'I approve guard fixes', 'merge PR 7 after a backup', 'merge PR 7 when green, once PR 9 lands', 'merge PR 7 before review', 'merge PR 7 if I say so', 'merge PR 7 once Sam approves', 'merge PR 7 when I approve']) {
    assert.equal(go(t).state, 'failure', t);
    assert.match(go(t).description, /condition not met yet/, t);
  }
  assert.equal(hasOwnerWords([owner('merge PR 7 once an independent reviewer approves it')], [], HEAD), false, 'no reviewer seen');
});

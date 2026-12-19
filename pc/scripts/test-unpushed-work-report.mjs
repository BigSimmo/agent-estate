import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./unpushed-work-report.mjs', import.meta.url));
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
const SECRET_MESSAGE = 'SECRET-COMMIT-MESSAGE-xyzzy';

let base, bare, roots;
const repos = {};

function makeClone(name) {
  const dir = join(roots, name);
  git(base, 'clone', '-q', bare, dir);
  git(dir, 'checkout', '-q', '-B', 'main', 'origin/main');
  return dir;
}

before(() => {
  base = mkdtempSync(join(tmpdir(), 'unpushed-report-'));
  roots = join(base, 'roots');
  mkdirSync(roots);
  bare = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = join(base, 'seed');
  git(base, 'clone', '-q', bare, seed);
  git(seed, 'checkout', '-q', '-B', 'main');
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', 'a.txt');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', 'origin', 'main');

  repos.clean = makeClone('clean');
  repos.dirty = makeClone('dirty');
  writeFileSync(join(repos.dirty, 'a.txt'), 'changed\n');
  writeFileSync(join(repos.dirty, 'new.txt'), 'new\n');
  repos.ahead = makeClone('ahead');
  writeFileSync(join(repos.ahead, 'b.txt'), 'b\n');
  git(repos.ahead, 'add', 'b.txt');
  git(repos.ahead, 'commit', '-q', '-m', SECRET_MESSAGE);
  git(repos.ahead, 'checkout', '-q', '-b', 'topic');
  repos.stash = makeClone('stash');
  writeFileSync(join(repos.stash, 'a.txt'), 'stashed\n');
  git(repos.stash, 'stash', 'push', '-q');
  // must be skipped and not descended into
  mkdirSync(join(roots, 'node_modules', 'pkg', '.git'), { recursive: true });
  mkdirSync(join(roots, 'clean', 'nested', '.git'), { recursive: true });
  // a linked worktree has a .git file
  repos.wt = join(roots, 'linked');
  git(repos.clean, 'worktree', 'add', '-q', '-b', 'wtbranch', repos.wt);
});

after(() => rmSync(base, { recursive: true, force: true }));

const snapshot = dir => [
  git(dir, 'status', '--porcelain'),
  git(dir, 'for-each-ref'),
  git(dir, 'stash', 'list'),
  git(dir, 'rev-parse', 'HEAD'),
].join('\n--\n');

test('reports counts, leaves repos unchanged, prints no commit messages', () => {
  const before = Object.fromEntries(Object.entries(repos).map(([k, d]) => [k, snapshot(d)]));
  const out = execFileSync('node', [script, '--root', roots], { encoding: 'utf8', env: gitEnv });
  const report = JSON.parse(out);
  assert.ok(report.checkedAt);
  const byName = Object.fromEntries(report.items.map(i => [i.path.split(/[\\/]/).pop(), i]));
  assert.deepEqual(Object.keys(byName).sort(), ['ahead', 'clean', 'dirty', 'linked', 'stash']);
  assert.equal(report.checkouts, 5);
  assert.equal(byName.clean.repo, 'remote');
  assert.deepEqual(
    [byName.clean.uncommitted, byName.clean.unpushedCommits, byName.clean.stashes],
    [0, 0, 0],
  );
  assert.equal(byName.dirty.uncommitted, 2);
  assert.equal(byName.ahead.unpushedCommits, 1);
  assert.equal(byName.ahead.noUpstream, 1); // topic has no upstream
  assert.equal(byName.stash.stashes, 1);
  assert.equal(byName.stash.uncommitted, 0);
  assert.equal(byName.linked.noUpstream, 1);
  assert.equal(report.dirty, 1);
  assert.equal(report.unpushed, 1);
  assert.ok(!out.includes(SECRET_MESSAGE));
  assert.ok(!out.includes(bare), 'remote URL must not be printed');
  for (const [k, d] of Object.entries(repos)) assert.equal(snapshot(d), before[k], k + ' changed');
});

test('missing root is harmless', () => {
  const report = JSON.parse(execFileSync('node', [script, '--root', join(base, 'nope')], { encoding: 'utf8' }));
  assert.equal(report.checkouts, 0);
});

test('a broken checkout reports error without aborting', () => {
  const broken = join(roots, 'broken');
  mkdirSync(broken);
  writeFileSync(join(broken, '.git'), 'gitdir: /nonexistent\n');
  const report = JSON.parse(execFileSync('node', [script, '--root', roots], { encoding: 'utf8', env: gitEnv }));
  assert.ok(report.items.find(i => i.path.endsWith('broken')).error);
  assert.equal(report.checkouts, 6);
  rmSync(broken, { recursive: true, force: true });
});

test('source contains no forbidden git subcommands', () => {
  const src = readFileSync(script, 'utf8');
  const forbidden = ['fetch', 'push', 'pull', 'commit', 'checkout', 'clean', 'reset', 'merge', 'rebase',
    'add', 'rm', 'gc', 'prune', 'apply', 'pop', 'drop', 'clone', 'switch', 'restore', 'branch'];
  for (const word of forbidden) {
    assert.ok(!new RegExp(`['"\`]${word}['"\`]`).test(src), `forbidden token ${word}`);
  }
  assert.ok(!/shell\s*:\s*true|\bexec\(|execSync|spawnSync\(\s*['"`]git\s/.test(src));
});

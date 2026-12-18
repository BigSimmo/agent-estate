import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

const root = fileURLToPath(new URL('.', import.meta.url));
const generator = join(root, 'tracker-ownership-http-fixture.mjs');
const native = process.env.PAPERCLIP_NATIVE_CHECKOUT;
const patch = join(root, '../proposals/tracker-ownership.patch');
const revision = '89c6e38ad182962d6deb99f58580b822131316f2';
const reference = 'server/src/__tests__/issue-update-lock-contention-postgres.test.ts';
const route = 'server/src/routes/issues.ts';
const paths = [reference, route, 'server/src/services/index.ts', 'server/src/services/issues.ts', 'server/src/services/cross-issue-influence-limit.ts', 'server/src/middleware/error-handler.ts'];
const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_CEILING_DIRECTORIES: dirname(root.slice(0, -1)) };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv });
const invoke = (...args) => spawnSync(process.execPath, [generator, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 5_000 });

test('generate parseable native HTTP cases only from exact patched inputs; refuse overwrite and source drift', () => {
  assert.ok(native, 'set PAPERCLIP_NATIVE_CHECKOUT to the pinned upstream repository');
  assert.ok(existsSync(generator), 'offline generator is missing');
  const checkout = mkdtempSync(join(tmpdir(), 'pinned-blobs-'));
  for (const path of paths) {
    const destination = join(checkout, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, git(native, 'show', `${revision}:${path}`));
  }
  const unpatched = invoke(checkout);
  assert.equal(unpatched.status, 1);
  assert.match(unpatched.stderr, /pin mismatch/);
  assert.equal(unpatched.stdout, '');
  git(checkout, 'apply', '--check', '--whitespace=error', patch);
  git(checkout, 'apply', '--whitespace=error', patch);
  git(checkout, 'apply', '--reverse', '--check', patch);

  git(checkout, 'apply', '--whitespace=error', join(root, '../proposals/tracker-conflict.patch'));
  const generated = invoke(checkout);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(generated.stderr, '');
  const source = generated.stdout;
  assert.match(source, /issueRoutes\(db,/);
  assert.match(source, /startEmbeddedPostgresTestDatabase/);
  assert.match(source, /127\.0\.0\.1/);
  assert.match(source, /deadline: 5_000/);
  assert.match(source, /performance\.now\(\)/);
  assert.match(source, /\.toBe\(200\)/);
  assert.match(source, /\.toBe\(409\)/);
  assert.match(source, /issue_assignment_changed/);
  assert.match(source, /toEqual\(before\)/);
  const js = stripTypeScriptTypes(source, { mode: 'strip' });
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], { encoding: 'utf8', input: js, env: { PATH: process.env.PATH } });
  assert.equal(checked.status, 0, checked.stderr);

  const output = join(checkout, 'tracker-ownership-http.test.ts');
  assert.equal(invoke(checkout, '--out', output).status, 0);
  assert.equal(readFileSync(output, 'utf8'), source);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  assert.match(invoke(checkout, '--out', output).stderr, /EEXIST/);
  assert.equal(readFileSync(output, 'utf8'), source);
  writeFileSync(join(checkout, route), '// synthetic drift\n', { flag: 'a' });
  const drift = invoke(checkout);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /pin mismatch/);
  assert.equal(drift.stdout, '');
});
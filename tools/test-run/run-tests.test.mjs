import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./run-tests.mjs', import.meta.url));
const PASS = "import test from 'node:test';\ntest('ok', () => {});\n";
const FAIL = "import test from 'node:test';\ntest('broken on purpose', () => { throw new Error('deliberate'); });\n";

function repo(t, files, exceptions = [], check = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'run-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...files, 'tools/test-run/exceptions.json': JSON.stringify({ exceptions }) })) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  const result = spawnSync(process.execPath, [RUNNER, '--root', root, ...(check ? ['--check'] : [])], { encoding: 'utf8' });
  return { code: result.status, out: result.stdout + result.stderr };
}

test('a new test is found by its name, with no list to update', t => {
  const { code, out } = repo(t, { 'a/new.test.mjs': PASS, 'b/test-other.mjs': PASS });
  assert.equal(code, 0, out);
  assert.match(out, /2 test files run, 0 failed/);
});

test('a C# or PowerShell test cannot be left out unnoticed', t => {
  const { code, out } = repo(t, { 'a/test-thing.cs': '', 'a/test-thing.ps1': '' }, [], true);
  assert.equal(code, 1, out);
  assert.match(out, /PROBLEM a\/test-thing\.cs/);
  assert.match(out, /PROBLEM a\/test-thing\.ps1/);
});

test('a deliberate break turns the run red', t => {
  const { code, out } = repo(t, { 'a/new.test.mjs': FAIL });
  assert.equal(code, 1, out);
  assert.match(out, /FAIL .*a\/new\.test\.mjs/);
});

test('a test that is neither matched nor listed fails; listing it with a reason passes', t => {
  const files = { 'a/thing_tests.ps1': 'exit 0\n' };
  const missing = repo(t, files, [], true);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /PROBLEM a\/thing_tests\.ps1: looks like a test but is not run/);
  assert.equal(repo(t, files, [{ file: 'a/thing_tests.ps1', reason: 'PC only.' }], true).code, 0);
});

test('a listed line needs a reason and a file that still exists', t => {
  const { code, out } = repo(t, { 'a/x.test.mjs': PASS }, [{ file: 'a/x.test.mjs', reason: ' ' }, { file: 'gone.test.mjs', reason: 'old' }], true);
  assert.equal(code, 1);
  assert.match(out, /a\/x\.test\.mjs: listed without a reason/);
  assert.match(out, /gone\.test\.mjs: listed but no longer in the repository/);
});

test('a unittest file with no main block is still run', t => {
  const body = 'import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.fail("deliberate")\n';
  const { code, out } = repo(t, { 'a-b/test_x.py': body });
  assert.equal(code, 1, out);
  assert.match(out, /deliberate/);
});

test('a skipped test name leaves the rest of the file running', t => {
  const { code, out } = repo(t, { 'a/x.test.mjs': PASS + "test('needs the PC', () => { throw new Error('no PC'); });\n" },
    [{ file: 'a/x.test.mjs', skipTest: 'needs the PC', reason: 'PC only.' }]);
  assert.equal(code, 0, out);
  assert.match(out, /1 test files run, 0 failed/);
});

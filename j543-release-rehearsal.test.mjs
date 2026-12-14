import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const RELEASE = '48c11e69507e89e1379997198c68401c650a2a0d';
const PRIOR = '2409021f56300b645232fa8967fa0dd8a9b9a23b'; // Historical fixture, not a claim about live installs.
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PARSER = 'paperclip-completion-evidence.mjs';
const PC_PARSER = `windows/adapters/${PARSER}`;
const VM_PARSER = `linux/services/${PARSER}`;
const HELPER = 'windows/adapters/paperclip-run-helper.mjs';
const SWEEPER = 'linux/services/paperclip-sweeper.mjs';
const FILES = [
  [PC_PARSER, `vm/services/${PARSER}`],
  [VM_PARSER, `vm/services/${PARSER}`],
  [HELPER, 'pc/adapters/paperclip-run-helper.mjs'],
  ...[SWEEPER, 'linux/services/paperclip-ops-common.mjs', 'linux/services/paperclip-phi.mjs',
    'linux/services/paperclip-shadow.mjs'].map(dest => [dest, dest.replace('linux/', 'vm/')]),
];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readHashes = dir => Object.fromEntries(FILES.map(([dest]) => [dest, sha256(readFileSync(join(dir, dest)))]));

function fromGit(ref, dir) {
  return Object.fromEntries(FILES.map(([dest, source]) => {
    const bytes = execFileSync('git', ['-c', 'protocol.allow=never', 'cat-file', 'blob', `${ref}:${source}`], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
    });
    const file = join(dir, dest);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
    return [dest, sha256(bytes)];
  }));
}

function verify(dir, expected) {
  const hashes = readHashes(dir);
  assert.equal(hashes[PC_PARSER], hashes[VM_PARSER], `${dir}: parser pair does not match`);
  for (const [dest] of FILES) {
    assert.equal(hashes[dest], expected[dest], `${dir}: SHA-256 mismatch for ${dest}`);
  }
}

function copySet(from, to) {
  for (const [dest] of FILES) {
    const file = join(to, dest);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(from, dest), file, constants.COPYFILE_EXCL);
  }
}

function promote(from, to, beforeFile) {
  // Both parsers come first. Each rename is atomic locally; the set is not.
  for (const [dest] of FILES) {
    beforeFile?.(dest);
    renameSync(join(from, dest), join(to, dest));
  }
}

function smoke(dir) {
  // A fresh process per check prevents the ESM cache from hiding what is on disk.
  execFileSync(process.execPath, ['--permission', `--allow-fs-read=${dir}`, '--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { completionProof } from './${HELPER}';
    import { hasAssigneeProofSinceCheckout } from './${SWEEPER}';
    const at = '2026-01-01T00:00:00Z';
    const issue = { id: 'fixture', status: 'blocked', title: 'Check one result', assigneeAgentId: 'a',
      checkoutRunId: 'r', executionLockedAt: at };
    const activity = [{ action: 'issue.checked_out', createdAt: at, details: { checkoutRunId: 'r' } }];
    const receipt = '[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment';
    for (const [body, accepted] of [[receipt, true], ['Status: pending\\n' + receipt, false]]) {
      const comments = [{ body, authorAgentId: 'a', createdByRunId: 'r', createdAt: '2026-01-01T00:01:00Z' }];
      assert.equal(Boolean(completionProof(body, issue)), accepted);
      assert.equal(hasAssigneeProofSinceCheckout(issue, activity, comments), accepted);
    }
  `], { cwd: dir, env: {} });
}

function rehearsal(root) {
  const installed = join(root, 'installed');
  const staged = join(root, 'staged');
  const backup = join(root, 'backup');
  const prior = fromGit(PRIOR, installed);
  const release = fromGit(RELEASE, staged);
  verify(installed, prior);
  copySet(installed, backup);
  verify(backup, prior);
  smoke(installed);

  function rollback() {
    verify(backup, prior);
    const restore = mkdtempSync(join(root, 'restore-'));
    copySet(backup, restore);
    verify(restore, prior);
    promote(restore, installed);
    verify(installed, prior);
    smoke(installed);
  }

  function install(beforeFile) {
    verify(staged, release);
    verify(backup, prior);
    smoke(staged);
    try {
      promote(staged, installed, beforeFile);
      verify(installed, release);
      smoke(installed);
    } catch (installError) {
      try {
        rollback();
      } catch (rollbackError) {
        throw new AggregateError([installError, rollbackError], 'Install and rollback failed');
      }
      throw installError;
    }
  }

  return { installed, staged, backup, prior, release, install, rollback };
}

function fixture(t) {
  const root = mkdtempSync(join(ROOT, '.j543-rehearsal-'));
  t.after(() => rmSync(root, { recursive: true }));
  return rehearsal(root);
}

test('stages, installs and rolls back the two matched parser copies and their consumers', t => {
  const r = fixture(t);
  const priorHash = r.prior[PC_PARSER];
  const releaseHash = r.release[PC_PARSER];
  assert.notEqual(releaseHash, priorHash, 'rollback must restore different parser bytes');
  assert.notEqual(r.release[SWEEPER], r.prior[SWEEPER], 'rollback also restores changed consumer bytes');
  assert.deepEqual(readHashes(r.installed), r.prior);
  assert.deepEqual(readHashes(r.staged), r.release);
  assert.deepEqual(readHashes(r.backup), r.prior);
  r.install();
  assert.deepEqual(readHashes(r.installed), r.release);
  r.rollback();
  assert.deepEqual(readHashes(r.installed), r.prior);
  assert.deepEqual(readHashes(r.backup), r.prior, 'rollback must preserve the backup');
  t.diagnostic(`both parser copies: release SHA-256 ${releaseHash}; restored SHA-256 ${priorHash}`);
});

test('failed second parser rename restores the prior set before either consumer is promoted', t => {
  const r = fixture(t);
  let mixed;
  const attempted = [];
  assert.throws(() => r.install(dest => {
    attempted.push(dest);
    if (dest !== VM_PARSER) return;
    mixed = readHashes(r.installed);
    const second = join(r.staged, dest);
    renameSync(second, `${second}.interrupted`); // Simulate losing the staged source after preflight.
  }), err => err.code === 'ENOENT' && err.path === join(r.staged, VM_PARSER));
  assert.deepEqual(attempted, [PC_PARSER, VM_PARSER]);
  assert.deepEqual(mixed, { ...r.prior, [PC_PARSER]: r.release[PC_PARSER] });
  assert.deepEqual(readHashes(r.installed), r.prior);
  assert.deepEqual(readHashes(r.backup), r.prior);
  t.diagnostic('second rename returned ENOENT; observed one new parser and then verified full restoration');
});

test('preflight rejects both a mismatch and a matching pair with the wrong release hash', t => {
  const r = fixture(t);
  const wrong = '// not the pinned parser\n';
  writeFileSync(join(r.staged, PC_PARSER), wrong);
  assert.throws(() => r.install(), /parser pair does not match/);
  assert.deepEqual(readHashes(r.installed), r.prior);
  writeFileSync(join(r.staged, VM_PARSER), wrong);
  assert.throws(() => r.install(), /SHA-256 mismatch/);
  assert.deepEqual(readHashes(r.installed), r.prior);
});

test('rollback refuses a corrupted backup before changing either installed copy', t => {
  const r = fixture(t);
  r.install();
  writeFileSync(join(r.backup, SWEEPER), '// corrupted consumer\n');
  assert.throws(() => r.rollback(), /SHA-256 mismatch for linux\/services\/paperclip-sweeper\.mjs/);
  assert.deepEqual(readHashes(r.installed), r.release);
});

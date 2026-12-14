import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const RELEASE = '48c11e69507e89e1379997198c68401c650a2a0d';
const PRIOR = '2409021f56300b645232fa8967fa0dd8a9b9a23b'; // Historical fixture, not a claim about live installs.
const PRE_PARSER = 'fa52c7e136075ace9af4c4b41c93c6ddf9dfd26c';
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
const present = file => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const readHashes = dir => Object.fromEntries(FILES.map(([dest]) => {
  const file = join(dir, dest);
  return [dest, present(file) ? sha256(readFileSync(file)) : null];
}));

function fromGit(ref, dir) {
  return Object.fromEntries(FILES.map(([dest, source]) => {
    // Absence is explicit baseline state, never inferred from a Git read failure.
    if (ref === PRE_PARSER && (dest === PC_PARSER || dest === VM_PARSER)) return [dest, null];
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

function copySet(from, to, expected) {
  for (const [dest] of FILES) {
    if (expected[dest] === null) continue;
    const file = join(to, dest);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(from, dest), file, constants.COPYFILE_EXCL);
  }
}

function promote(from, to, expected, beforeFile) {
  // Both parsers come first. Each rename is atomic locally; the set is not.
  for (const [dest] of FILES) {
    beforeFile?.(dest);
    const target = join(to, dest);
    if (expected[dest] === null) {
      if (present(target)) unlinkSync(target);
    } else {
      renameSync(join(from, dest), target);
    }
  }
}

function smoke(dir, parserless = false) {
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
    const cases = ${parserless} ? [['No proof yet.', false]] : [[receipt, true], ['Status: pending\\n' + receipt, false]];
    for (const [body, accepted] of cases) {
      const comments = [{ body, authorAgentId: 'a', createdByRunId: 'r', createdAt: '2026-01-01T00:01:00Z' }];
      assert.equal(Boolean(completionProof(body, issue)), accepted);
      assert.equal(hasAssigneeProofSinceCheckout(issue, activity, comments), accepted);
    }
  `], { cwd: dir, env: {} });
}

function rehearsal(root, baseline = PRIOR) {
  const installed = join(root, 'installed');
  const staged = join(root, 'staged');
  const backup = join(root, 'backup');
  const prior = fromGit(baseline, installed);
  const release = fromGit(RELEASE, staged);
  verify(installed, prior);
  copySet(installed, backup, prior);
  verify(backup, prior);
  smoke(installed, baseline === PRE_PARSER);

  function rollback() {
    verify(backup, prior);
    const restore = mkdtempSync(join(root, 'restore-'));
    copySet(backup, restore, prior);
    verify(restore, prior);
    promote(restore, installed, prior);
    verify(installed, prior);
    smoke(installed, baseline === PRE_PARSER);
  }

  function install(beforeFile) {
    verify(staged, release);
    verify(backup, prior);
    smoke(staged);
    try {
      promote(staged, installed, release, beforeFile);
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

function fixture(t, baseline) {
  const root = mkdtempSync(join(ROOT, '.j543-rehearsal-'));
  t.after(() => rmSync(root, { recursive: true }));
  return rehearsal(root, baseline);
}

function parserlessFixture(t) {
  const r = fixture(t, PRE_PARSER);
  const unrelated = [[`${PC_PARSER}.operator-copy`, 'synthetic Windows sidecar\n'],
    [`${VM_PARSER}.operator-copy`, 'synthetic Linux sidecar\n'],
    ['local-state.txt', 'synthetic operator state\n']];
  const fingerprints = unrelated.map(([path, contents]) => {
    const file = join(r.installed, path);
    writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
    const { ino, mode } = lstatSync(file);
    return { file, contents, ino, mode };
  });
  const verifyUnrelated = () => {
    for (const { file, contents, ino, mode } of fingerprints) {
      assert.equal(readFileSync(file, 'utf8'), contents, file);
      const stat = lstatSync(file);
      assert.deepEqual({ ino: stat.ino, mode: stat.mode }, { ino, mode }, file);
    }
  };
  const verifyBaseline = () => {
    for (const dir of [r.installed, r.backup]) {
      for (const parser of [PC_PARSER, VM_PARSER]) {
        assert.equal(lstatSync(join(dir, parser), { throwIfNoEntry: false }), undefined, `${dir}: ${parser} must be absent`);
      }
      assert.deepEqual(readHashes(dir), r.prior);
    }
    verifyUnrelated();
  };
  verifyBaseline();
  return { ...r, verifyBaseline, verifyUnrelated };
}

test('successful rollout rolls back to the historical parserless baseline without touching unrelated files', t => {
  const r = parserlessFixture(t);
  r.install();
  assert.deepEqual(readHashes(r.installed), r.release);
  r.verifyUnrelated();
  r.rollback();
  r.verifyBaseline();
  t.diagnostic('manual rollback restored four baseline files and two parser absences; three unrelated files unchanged');
});

test('failed second consumer rename rolls back after the first consumer and both parsers were promoted', t => {
  const r = parserlessFixture(t);
  assert.notEqual(r.release[HELPER], r.prior[HELPER]);
  assert.notEqual(r.release[SWEEPER], r.prior[SWEEPER]);
  let mixed;
  const attempted = [];
  assert.throws(() => r.install(dest => {
    attempted.push(dest);
    if (dest !== SWEEPER) return;
    mixed = readHashes(r.installed);
    r.verifyUnrelated();
    const secondConsumer = join(r.staged, dest);
    renameSync(secondConsumer, `${secondConsumer}.interrupted`);
  }), err => err.code === 'ENOENT' && err.path === join(r.staged, SWEEPER));
  assert.deepEqual(attempted, [PC_PARSER, VM_PARSER, HELPER, SWEEPER]);
  assert.deepEqual(mixed, { ...r.prior, [PC_PARSER]: r.release[PC_PARSER], [VM_PARSER]: r.release[VM_PARSER],
    [HELPER]: r.release[HELPER] });
  r.verifyBaseline();
  t.diagnostic('second consumer rename returned ENOENT; observed three promoted files, then verified automatic rollback and three unchanged unrelated files');
});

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

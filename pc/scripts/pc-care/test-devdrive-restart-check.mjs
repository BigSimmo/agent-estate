import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'devdrive-restart-check.ps1');
const shell = ['pwsh', 'powershell'].find(s => spawnSync(s, ['-NoProfile', '-Command', '1']).status === 0);
const skip = shell ? false : 'PowerShell is not installed';
// A Wednesday afternoon, outside the backup hours. No time zone, so it is read as local time.
const good = { now: '2027-01-06T14:00:00', bootTime: '2027-01-01T08:00:00', dReady: true, dLabel: 'Dev', dSizeBytes: 100,
  vhdExists: true, task: 'present', missing: [], bitlockerC: 1 };

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'devdrive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state', 'before.json');
  return { state, run(stage, facts, ...extra) {
    const file = path.join(dir, 'facts.json');
    writeFileSync(file, JSON.stringify({ ...good, ...facts }));
    return spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Stage', stage, '-StateFile', state, '-FactsFile', file, ...extra], { encoding: 'utf8' });
  } };
}
const after = { now: '2027-01-06T14:10:00', bootTime: '2027-01-06T14:05:00' };

test('Before needs the recovery key answer unless protection is plainly off', { skip }, t => {
  const s = setup(t);
  for (const bitlockerC of [1, 0, -1]) assert.equal(s.run('Before', { bitlockerC }).status, 1);
  assert.equal(existsSync(s.state), false);
  assert.equal(s.run('Before', { bitlockerC: 2 }).status, 0);
  assert.equal(s.run('Before', {}, '-RecoveryKeyListed', 'yes').status, 0);
});

test('Before refuses when anything D: needs is missing, or in backup hours', { skip }, t => {
  const s = setup(t);
  for (const bad of [{ dReady: false }, { vhdExists: false }, { task: 'missing' }, { task: 'unknown' }, { missing: ['D:\\x'] },
    { now: '2027-01-06T02:00:00' }, { now: '2027-01-03T06:00:00' }]) {
    assert.equal(s.run('Before', bad, '-RecoveryKeyListed', 'yes').status, 1, JSON.stringify(bad));
  }
  assert.equal(existsSync(s.state), false);
});

test('After passes only after a real restart with the same D:', { skip }, t => {
  const s = setup(t);
  assert.equal(s.run('After', after).status, 1, 'no Before record');
  assert.equal(s.run('Before', {}, '-RecoveryKeyListed', 'yes').status, 0);
  assert.match(s.run('After', {}).stdout, /has not restarted/);
  assert.match(s.run('After', { ...after, dReady: false }).stdout, /D: is not there/);
  assert.match(s.run('After', { ...after, dSizeBytes: 5 }).stdout, /different disk/);
  const ok = s.run('After', after);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(s.run('After', after).status, 1, 'already consumed');
  assert.equal(s.run('Before', {}, '-RecoveryKeyListed', 'yes').status, 0);
  assert.equal(s.run('Before', { dReady: false }, '-RecoveryKeyListed', 'yes').status, 1);
  assert.equal(s.run('After', after).status, 1, 'failed Before invalidated old evidence');
});

test('handles relative StateFile after Set-Location, corrupt state, clock skew, offsets and zero size', { skip }, t => {
  const s = setup(t);
  const dir = path.dirname(path.dirname(s.state));
  const sub = path.join(dir, 'pwd-sub');
  const beforeFacts = path.join(dir, 'b.json');
  const afterFacts = path.join(dir, 'a.json');
  writeFileSync(beforeFacts, JSON.stringify({ ...good, now: '2027-01-06T14:00:00+08:00', bootTime: '2027-01-01T08:00:00+08:00' }));
  writeFileSync(afterFacts, JSON.stringify({ ...good, now: '2027-01-06T06:10:00Z', bootTime: '2027-01-06T06:05:00Z' }));

  // Relative -StateFile after Set-Location must be created and consumed in the PowerShell PWD.
  const relRun = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `
    New-Item -ItemType Directory -Force -Path '${sub.replaceAll("'", "''")}' | Out-Null
    Set-Location -LiteralPath '${sub.replaceAll("'", "''")}'
    & '${script.replaceAll("'", "''")}' -Stage Before -RecoveryKeyListed yes -StateFile 'rel.json' -FactsFile '${beforeFacts.replaceAll("'", "''")}' | Out-Null
    $bRc = $LASTEXITCODE
    $existsAfterBefore = Test-Path -LiteralPath 'rel.json'
    & '${script.replaceAll("'", "''")}' -Stage After -StateFile 'rel.json' -FactsFile '${afterFacts.replaceAll("'", "''")}' | Out-Null
    $aRc = $LASTEXITCODE
    $existsAfterAfter = Test-Path -LiteralPath 'rel.json'
    "$bRc|$existsAfterBefore|$aRc|$existsAfterAfter"
  `], { encoding: 'utf8' });
  assert.equal(relRun.status, 0, relRun.stdout + relRun.stderr);
  assert.equal(relRun.stdout.trim(), '0|True|0|False');

  // Exact backup window boundaries (local wall clock: 01:45-05:30 Mon-Sat, 00:00-07:30 Sun).
  assert.equal(s.run('Before', { now: '2027-01-06T01:45:00' }, '-RecoveryKeyListed', 'yes').status, 1);
  assert.equal(s.run('Before', { now: '2027-01-06T05:30:00' }, '-RecoveryKeyListed', 'yes').status, 0);
  assert.equal(s.run('Before', { now: '2027-01-03T07:29:00' }, '-RecoveryKeyListed', 'yes').status, 1);
  assert.equal(s.run('Before', { now: '2027-01-03T07:30:00' }, '-RecoveryKeyListed', 'yes').status, 0);

  // Zero disk size fails Before.
  assert.equal(s.run('Before', { dSizeBytes: 0 }, '-RecoveryKeyListed', 'yes').status, 1);

  // Clock step-back where before.bootTime > before.now must NOT pass After without bootTime advancing.
  assert.equal(s.run('Before', { now: '2027-01-06T14:00:00+08:00', bootTime: '2027-01-06T14:05:00+08:00' }, '-RecoveryKeyListed', 'yes').status, 0);
  const sameBoot = s.run('After', { now: '2027-01-06T14:06:00+08:00', bootTime: '2027-01-06T14:05:00+08:00' });
  assert.equal(sameBoot.status, 1);
  assert.match(sameBoot.stdout, /has not restarted/);

  // Corrupted StateFile fails cleanly with FAIL (After).
  writeFileSync(s.state, '{not-valid-json');
  const corrupt = s.run('After', after);
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stdout, /FAIL \(After\)/);
  assert.match(corrupt.stdout, /unreadable or invalid/);
});

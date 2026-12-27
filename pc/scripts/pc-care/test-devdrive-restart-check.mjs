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

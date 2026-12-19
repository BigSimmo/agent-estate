import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, isSafeTarMember } from './paperclip-age.mjs';
import { runGate } from '../run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIND_PATH = path.join(HERE, 'paperclip-age.mjs');

function hasBinary(bin, args = ['--version']) {
  const r = spawnSync(bin, args, { stdio: 'ignore', timeout: 10000 });
  return r.error?.code !== 'ENOENT';
}

const HAS_AGE = hasBinary('age') && hasBinary('age-keygen', ['-h']) && hasBinary('tar');

test('paperclip-age kind round-trips synthetic tar.gz.age backup and cleans temp dir', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-age-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const r = await check({ tmpDir });
  assert.equal(r.kind, 'paperclip');
  assert.equal(r.ok, true, r.reason);
  assert.equal(typeof r.msElapsed, 'number');
  assert.ok(r.msElapsed >= 0);
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'scratch files and throwaway keys must be cleaned up');

  if (!HAS_AGE) {
    assert.equal(r.skipped, true);
    assert.equal(r.files, 0);
    assert.match(r.reason, /age|tar/i);
    return;
  }

  assert.notEqual(r.skipped, true);
  assert.ok(r.files >= 5, `expected at least 5 synthetic files, got ${r.files}`);
  assert.equal(r.tamperRejected, true);
  assert.equal(r.wrongKeyRejected, true);

  // Also works when tmpDir is omitted (creates and removes its own scratch dir).
  const noArg = await check();
  assert.equal(noArg.kind, 'paperclip');
  assert.equal(noArg.ok, true, noArg.reason);
  assert.equal(noArg.files, r.files);
});

test('missing age or age-keygen binary returns skipped:true without throwing', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-age-missing-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const missingAge = await check({ tmpDir, ageBin: path.join(tmpDir, 'no-such-age-bin') });
  assert.equal(missingAge.kind, 'paperclip');
  assert.equal(missingAge.ok, true);
  assert.equal(missingAge.skipped, true);
  assert.equal(missingAge.files, 0);
  assert.match(missingAge.reason, /age/i);
  assert.deepEqual(fs.readdirSync(tmpDir), []);

  const missingKeygen = await check({ tmpDir, ageKeygenBin: path.join(tmpDir, 'no-such-age-keygen') });
  assert.equal(missingKeygen.kind, 'paperclip');
  assert.equal(missingKeygen.ok, true);
  assert.equal(missingKeygen.skipped, true);
  assert.equal(missingKeygen.files, 0);
  assert.match(missingKeygen.reason, /age-keygen/i);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('non-ENOENT tool failure reports ok:false rather than skipped', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-age-fail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // node.exe exists (no ENOENT) but rejects age-keygen flags with a non-zero exit code.
  const r = await check({ tmpDir, ageKeygenBin: process.execPath });
  assert.equal(r.kind, 'paperclip');
  assert.equal(r.ok, false);
  assert.notEqual(r.skipped, true);
  assert.ok(r.reason && r.reason.length > 0);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('direct CLI invocation prints one JSON line and skips cleanly when PATH lacks age', (t) => {
  const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-age-emptypath-'));
  t.after(() => fs.rmSync(emptyPathDir, { recursive: true, force: true }));

  const direct = spawnSync(process.execPath, [KIND_PATH], { encoding: 'utf8', timeout: 60000 });
  assert.equal(direct.status, 0, direct.stderr || direct.stdout);
  const lines = direct.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `expected single JSON line, got: ${direct.stdout}`);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.kind, 'paperclip');
  assert.equal(parsed.ok, true);
  if (HAS_AGE) {
    assert.notEqual(parsed.skipped, true);
    assert.ok(parsed.files >= 5);
  }

  const env = {
    PATH: emptyPathDir,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
  };
  const noAge = spawnSync(process.execPath, [KIND_PATH], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(noAge.status, 0, noAge.stderr || noAge.stdout);
  const noAgeLines = noAge.stdout.trim().split(/\r?\n/);
  assert.equal(noAgeLines.length, 1);
  const skipped = JSON.parse(noAgeLines[0]);
  assert.equal(skipped.kind, 'paperclip');
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.files, 0);
  assert.match(skipped.reason, /age/i);
});

test('integrates with shared backup-gate runner', async () => {
  const r = await runGate({ only: ['paperclip-age'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.kinds.length, 1);
  assert.equal(r.kinds[0].kind, 'paperclip');
  assert.equal(r.kinds[0].ok, true);
  if (HAS_AGE) {
    assert.equal(r.passed, 1);
    assert.equal(r.skipped, 0);
    assert.equal(r.failed, 0);
  }
});

test('isSafeTarMember rejects traversal and absolute paths', () => {
  assert.equal(isSafeTarMember('manifest.json'), true);
  assert.equal(isSafeTarMember('meta/notes.txt'), true);
  assert.equal(isSafeTarMember('./meta/notes.txt'), true);
  assert.equal(isSafeTarMember('../escape.txt'), false);
  assert.equal(isSafeTarMember('meta/../../escape.txt'), false);
  assert.equal(isSafeTarMember('/etc/passwd'), false);
  assert.equal(isSafeTarMember('C:/Windows/win.ini'), false);
  assert.equal(isSafeTarMember('meta\\..\\escape.txt'), false);
  assert.equal(isSafeTarMember(''), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, findProducer, encryptL308, decryptL308 } from './browsernode.mjs';
import { runGate } from '../run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIND_PATH = path.join(HERE, 'browsernode.mjs');

function hasRealBrowserNodePrereqs() {
  if (process.platform !== 'win32') return false;
  if (!findProducer()) return false;
  const env = { ...process.env };
  for (const bin of ['python', 'python3']) {
    const r = spawnSync(bin, ['-c', 'import cryptography, sqlite3, zipfile'], {
      stdio: 'ignore',
      env,
      timeout: 15000,
    });
    if (r.error?.code === 'ENOENT') continue;
    return !r.error && r.status === 0;
  }
  return false;
}

const HAS_PREREQS = hasRealBrowserNodePrereqs();

test('browsernode kind round-trips synthetic .ocbackup and cleans temp dir', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const r = await check({ tmpDir });
  assert.equal(r.kind, 'browsernode');
  assert.equal(r.ok, true, r.reason);
  assert.equal(typeof r.msElapsed, 'number');
  assert.ok(r.msElapsed >= 0);
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'scratch files and throwaway data must be cleaned up');

  if (!HAS_PREREQS) {
    assert.equal(r.skipped, true);
    assert.equal(r.files, 0);
    assert.ok(r.reason && r.reason.length > 0);
    return;
  }

  assert.notEqual(r.skipped, true);
  assert.equal(r.producerMode, 'real-daily-backup');
  assert.ok(r.files >= 7, `expected at least 7 synthetic files, got ${r.files}`);
  assert.equal(r.tamperRejected, true);
  assert.equal(r.wrongKeyRejected, true);

  // Also works when tmpDir is omitted (creates and removes its own scratch dir).
  const noArg = await check();
  assert.equal(noArg.kind, 'browsernode');
  assert.equal(noArg.ok, true, noArg.reason);
  assert.equal(noArg.files, r.files);
});

test('missing producer or missing python binary returns skipped:true without throwing', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-missing-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const missingProducer = await check({
    tmpDir,
    producerPath: path.join(tmpDir, 'no-such-daily-backup.py'),
  });
  assert.equal(missingProducer.kind, 'browsernode');
  assert.equal(missingProducer.ok, true);
  assert.equal(missingProducer.skipped, true);
  assert.equal(missingProducer.files, 0);
  assert.match(missingProducer.reason, /daily_backup|producer/i);
  assert.deepEqual(fs.readdirSync(tmpDir), []);

  // Use a stub producer path outside tmpDir so missing-python is tested even without BrowserNode installed.
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-stub-'));
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const stubProducer = path.join(stubDir, 'stub-daily-backup.py');
  fs.writeFileSync(stubProducer, '# stub\n');

  const missingPython = await check({
    tmpDir,
    producerPath: stubProducer,
    pythonBin: path.join(stubDir, 'no-such-python-bin'),
  });
  assert.equal(missingPython.kind, 'browsernode');
  assert.equal(missingPython.ok, true);
  assert.equal(missingPython.skipped, true);
  assert.equal(missingPython.files, 0);
  assert.match(missingPython.reason, /python/i);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('non-ENOENT python failure reports ok:false rather than skipped', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-fail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-fail-stub-'));
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const stubProducer = path.join(stubDir, 'stub-daily-backup.py');
  fs.writeFileSync(stubProducer, '# stub\n');

  // node.exe exists (no ENOENT) and rejects Python's `-c` flag with a non-zero exit code.
  const r = await check({ tmpDir, producerPath: stubProducer, pythonBin: process.execPath });
  assert.equal(r.kind, 'browsernode');
  assert.equal(r.ok, false);
  assert.notEqual(r.skipped, true);
  assert.ok(r.reason && r.reason.length > 0);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('L308ENC1 pure-Node codec round-trips multi-chunk payloads and rejects tampering', () => {
  const key = Buffer.from('synthetic-throwaway-key-for-l308-unit-test', 'utf8');
  const wrongKey = Buffer.from('wrong-throwaway-key-for-l308-unit-test', 'utf8');

  // Multi-chunk (4 chunks at chunkSize=1024)
  const payload = crypto.randomBytes(3500);
  const enc = encryptL308(payload, key, { chunkSize: 1024 });
  assert.equal(enc.subarray(0, 8).toString('ascii'), 'L308ENC1');
  assert.deepEqual(decryptL308(enc, key), payload);

  // Empty payload (1 empty chunk, matching daily_backup.py max(1, len(raw)))
  const emptyEnc = encryptL308(Buffer.alloc(0), key);
  assert.deepEqual(decryptL308(emptyEnc, key), Buffer.alloc(0));

  // Tampered ciphertext bit
  const badCt = Buffer.from(enc);
  badCt[badCt.length - 10] ^= 0x01;
  assert.throws(() => decryptL308(badCt, key));

  // Tampered salt bit
  const badSalt = Buffer.from(enc);
  badSalt[10] ^= 0x01;
  assert.throws(() => decryptL308(badSalt, key));

  // Wrong passphrase
  assert.throws(() => decryptL308(enc, wrongKey));

  // Bad magic header
  const badMagic = Buffer.from(enc);
  badMagic[0] = 0x58;
  assert.throws(() => decryptL308(badMagic, key), /header/i);

  // Truncated payload
  assert.throws(() => decryptL308(enc.subarray(0, enc.length - 5), key), /truncated/i);

  // Swapped chunks must fail AAD chunk-index authentication
  const headerLen = 8 + 16;
  const ctLen0 = enc.readUInt32BE(headerLen);
  const chunk0End = headerLen + 4 + 12 + ctLen0;
  const ctLen1 = enc.readUInt32BE(chunk0End);
  const chunk1End = chunk0End + 4 + 12 + ctLen1;
  const swapped = Buffer.concat([
    enc.subarray(0, headerLen),
    enc.subarray(chunk0End, chunk1End),
    enc.subarray(headerLen, chunk0End),
    enc.subarray(chunk1End),
  ]);
  assert.throws(() => decryptL308(swapped, key));
});

test('direct CLI invocation prints one JSON line and skips cleanly when producer is missing', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsernode-cli-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const direct = spawnSync(process.execPath, [KIND_PATH], { encoding: 'utf8', timeout: 60000 });
  assert.equal(direct.status, 0, direct.stderr || direct.stdout);
  const lines = direct.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, `expected single JSON line, got: ${direct.stdout}`);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.kind, 'browsernode');
  assert.equal(parsed.ok, true);
  if (HAS_PREREQS) {
    assert.notEqual(parsed.skipped, true);
    assert.ok(parsed.files >= 7);
    assert.equal(parsed.tamperRejected, true);
    assert.equal(parsed.wrongKeyRejected, true);
  }

  const noProd = spawnSync(process.execPath, [KIND_PATH], {
    encoding: 'utf8',
    env: { ...process.env, BROWSERNODE_PRODUCER: path.join(tmpDir, 'missing-daily-backup.py') },
    timeout: 60000,
  });
  assert.equal(noProd.status, 0, noProd.stderr || noProd.stdout);
  const skipLines = noProd.stdout.trim().split(/\r?\n/);
  assert.equal(skipLines.length, 1);
  const skipped = JSON.parse(skipLines[0]);
  assert.equal(skipped.kind, 'browsernode');
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.files, 0);
  assert.match(skipped.reason, /daily_backup|producer/i);
});

test('integrates with shared backup-gate runner', async () => {
  const r = await runGate({ only: ['browsernode'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.kinds.length, 1);
  assert.equal(r.kinds[0].kind, 'browsernode');
  assert.equal(r.kinds[0].ok, true);
  if (HAS_PREREQS) {
    assert.equal(r.passed, 1);
    assert.equal(r.skipped, 0);
    assert.equal(r.failed, 0);
  }
});

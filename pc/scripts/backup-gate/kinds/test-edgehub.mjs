import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { check } from './edgehub.mjs';
import { rmTree } from '../lib/kind-util.mjs';
import { runGate } from '../run.mjs';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgehub fixture-'));
  t.after(() => rmTree(dir));
  return dir;
}

test('opens and verifies a synthetic Edge Hub R2 snapshot', async (t) => {
  const tmpDir = scratch(t);
  const result = await check({ tmpDir });
  assert.equal(result.kind, 'edgehub');
  assert.equal(result.ok, true, result.reason);
  assert.ok(Number.isFinite(result.msElapsed) && result.msElapsed >= 0);
  if (result.skipped) {
    const probe = spawnSync('pwsh', ['--version'], { timeout: 10000 });
    assert.equal(probe.error?.code, 'ENOENT');
    assert.equal(result.files, 0);
    t.skip(result.reason);
    return;
  }
  assert.equal(result.files, 4);
  assert.equal(result.records, 8);
  assert.equal(result.tamperRejected, true);
  assert.equal(result.truncatedRejected, true);

  const entries = fs.readdirSync(path.join(tmpDir, 'backups'));
  assert.equal(entries.length, 1);
  const envelope = JSON.parse(fs.readFileSync(path.join(tmpDir, 'backups', entries[0]), 'utf8'));
  assert.deepEqual(Object.keys(envelope).sort(), [
    'ciphertextB64', 'created_at', 'id', 'ivB64', 'keyVersion', 'label', 'sha256', 'size_bytes',
  ]);
  assert.equal(entries[0], envelope.id + '.json');
  assert.equal(envelope.keyVersion, 'v1');
  assert.equal(Buffer.from(envelope.ivB64, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.ciphertextB64, 'base64').length, envelope.size_bytes);
  assert.match(envelope.sha256, /^[0-9a-f]{64}$/);
});

test('only missing PowerShell is skipped', async (t) => {
  const tmpDir = scratch(t);
  const missing = await check({ tmpDir, pwshBin: path.join(tmpDir, 'missing-pwsh.exe') });
  assert.equal(missing.kind, 'edgehub');
  assert.equal(missing.ok, true);
  assert.equal(missing.skipped, true);
  assert.equal(missing.files, 0);
  assert.match(missing.reason, /pwsh/i);

  const failed = await check({ tmpDir: scratch(t), pwshBin: process.execPath });
  assert.equal(failed.ok, false);
  assert.notEqual(failed.skipped, true);
  assert.match(failed.reason, /ZIP/i);
});

test('the backup gate discovers and runs the Edge Hub kind', async () => {
  const result = await runGate({ only: ['edgehub'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.kinds.length, 1);
  assert.equal(result.kinds[0].kind, 'edgehub');
  assert.equal(result.passed + result.skipped, 1);
});

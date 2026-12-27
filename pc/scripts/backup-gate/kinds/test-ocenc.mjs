import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, findProducer } from './ocenc.mjs';

test('ocenc kind restores the real producer output (or skips if absent)', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocenc-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const r = await check({ tmpDir });
  assert.equal(r.kind, 'ocenc');
  assert.equal(r.ok, true, r.reason);
  if (!findProducer()) { assert.equal(r.skipped, true); assert.match(r.reason, /producer/i); return; }
  assert.ok(r.files >= 4);
  assert.equal(r.tamperRejected, true);
});

test('findProducer checks OCENC_PRODUCER, then agent-backups, then legacy openclaw-backups-enc', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocenc-find-'));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origProducer = process.env.OCENC_PRODUCER;
  t.after(() => {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUserProfile;
    if (origProducer === undefined) delete process.env.OCENC_PRODUCER; else process.env.OCENC_PRODUCER = origProducer;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  delete process.env.OCENC_PRODUCER;
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  const legacy = path.join(tmpDir, 'openclaw-backups-enc', 'tools', 'openclaw-backup.mjs');
  const renamed = path.join(tmpDir, 'agent-backups', 'tools', 'openclaw-backup.mjs');
  const explicit = path.join(tmpDir, 'explicit-backup.mjs');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, '');
  assert.equal(findProducer(), legacy);
  fs.mkdirSync(path.dirname(renamed), { recursive: true });
  fs.writeFileSync(renamed, '');
  assert.equal(findProducer(), renamed);
  fs.writeFileSync(explicit, '');
  process.env.OCENC_PRODUCER = explicit;
  assert.equal(findProducer(), explicit);
});

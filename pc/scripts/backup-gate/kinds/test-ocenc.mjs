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

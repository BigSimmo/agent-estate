import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check } from './git-bundle.mjs';

test('git bundle round-trips two branches', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const r = await check({ tmpDir });
  assert.equal(r.kind, 'wardflow-bundle');
  assert.equal(r.ok, true, r.reason);
  if (!r.skipped) assert.ok(r.files >= 2);
});

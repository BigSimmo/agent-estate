import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEstop, writeEstop } from './paperclip-ops-common.mjs';

function tmp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'estop-nd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ESTOP');
}
const inMs = (ms) => new Date(Date.now() + ms).toISOString();

test('a short relayed expiry cannot downgrade a permanent stop', (t) => {
  const f = tmp(t);
  writeEstop('root stop', 'root', f);
  writeEstop('relay', 'pc-worker', f, inMs(1000));
  const s = readEstop(f);
  assert.equal(s.active, true);
  assert.equal(s.expires_at, undefined);
});

test('a shorter expiry cannot shorten a longer temporary stop', (t) => {
  const f = tmp(t);
  const long = inMs(3_600_000);
  writeEstop('long', 'a', f, long);
  writeEstop('short', 'b', f, inMs(1000));
  assert.equal(readEstop(f).expires_at, new Date(Date.parse(long)).toISOString());
});

test('a permanent stop replaces a temporary one', (t) => {
  const f = tmp(t);
  writeEstop('temp', 'a', f, inMs(60_000));
  writeEstop('perm', 'root', f);
  assert.equal(readEstop(f).expires_at, undefined);
});

test('with no active stop, a temporary stop keeps its expiry', (t) => {
  const f = tmp(t);
  const exp = inMs(60_000);
  writeEstop('temp', 'a', f, exp);
  assert.equal(readEstop(f).expires_at, new Date(Date.parse(exp)).toISOString());
});

test('an invalid marker path cannot clear the stop', (t) => {
  const file = tmp(t);
  assert.equal(readEstop(file).active, false);
  assert.equal(readEstop(path.dirname(file)).active, true);
  writeEstop('test', 'fixture', file);
  assert.equal(readEstop(path.join(file, 'marker')).active, true);
  assert.equal(readEstop(path.join(file, 'nested', 'marker')).active, true);
});

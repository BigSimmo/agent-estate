import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStrictIsoTimestampMs, readEstop, writeEstop } from './paperclip-ops-common.mjs';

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

test('an unreadable or malformed ESTOP marker keeps the stop active', (t) => {
  const file = tmp(t);
  assert.equal(readEstop(file).active, false);
  assert.equal(readEstop(path.dirname(file)).active, true);
  writeFileSync(file, '{ invalid ESTOP marker');
  assert.equal(readEstop(file).active, true);
});

test('readEstop and writeEstop fail closed on non-ISO or invalid expires_at values', (t) => {
  const file = tmp(t);
  const badValues = [
    '1',
    1,
    '0',
    '2',
    '100',
    [1],
    'test 1',
    'foo 2020',
    '2020-02-30T00:00:00Z',
    '2021-02-29T00:00:00Z',
    '2020-13-01T00:00:00Z',
    '2020-01-32T00:00:00Z',
    '2020-01-01T24:00:00Z',
    '2020-01-01T00:60:00Z',
    '2020-01-01T00:00:60Z',
    '2020-01-01T00:00:00+24:00',
    '2020-01-01T00:00:00+08:60',
    '2020-01-01T00:00:00.0001Z',
    '2020-01-01T00:00:00.123456Z',
    '9999-12-31T23:59:59-01:00',
    '0000-01-01T00:00:00+01:00',
    '2020-01-01T00:00:00',
    ' 2020-01-01T00:00:00Z',
    '2020-01-01T00:00:00Z ',
  ];
  for (const v of badValues) {
    assert.equal(Number.isNaN(parseStrictIsoTimestampMs(v)), true, `reject ${JSON.stringify(v)}`);
    writeFileSync(file, JSON.stringify({ reason: 'stop', expires_at: v }));
    const s = readEstop(file);
    assert.equal(s.active, true, `readEstop must stay active for ${JSON.stringify(v)}`);
    assert.equal(s.expires_at, undefined, `readEstop must ignore invalid expires_at ${JSON.stringify(v)}`);
  }

  // Non-ISO expiresAt passed to writeEstop creates a permanent stop (no expires_at).
  const wFile = tmp(t);
  writeEstop('bad-exp', 'tester', wFile, 'foo 2099');
  const ws = readEstop(wFile);
  assert.equal(ws.active, true);
  assert.equal(ws.expires_at, undefined);

  // Offset overflow past UTC year 9999 passed to writeEstop fails closed as a permanent stop.
  const oFile = tmp(t);
  writeEstop('overflow-exp', 'tester', oFile, '9999-12-31T23:59:59-01:00');
  const osRes = readEstop(oFile);
  assert.equal(osRes.active, true);
  assert.equal(osRes.expires_at, undefined);

  // Boundary UTC years 0000 and 9999 remain valid strict ISO timestamps (no expanded year).
  assert.equal(Number.isFinite(parseStrictIsoTimestampMs('0000-01-01T00:00:00.000Z')), true);
  assert.equal(Number.isFinite(parseStrictIsoTimestampMs('9999-12-31T23:59:59.999Z')), true);

  // Valid past UTC and offset ISO-8601 timestamps expire cleanly.
  for (const v of ['2020-01-01T00:00:00Z', '2020-01-01T08:00:00+08:00', '2020-02-29T12:00:00.500Z']) {
    writeFileSync(file, JSON.stringify({ reason: 'temp', expires_at: v }));
    assert.equal(readEstop(file).active, false, `past valid ISO should expire: ${v}`);
  }

  // Valid future UTC and offset ISO-8601 timestamps remain active with canonical expires_at.
  const futureUtc = inMs(3_600_000);
  writeFileSync(file, JSON.stringify({ reason: 'temp', expires_at: futureUtc }));
  const fs = readEstop(file);
  assert.equal(fs.active, true);
  assert.equal(fs.expires_at, new Date(Date.parse(futureUtc)).toISOString());

  const futureYear = new Date().getUTCFullYear() + 1;
  const futureOff = `${futureYear}-06-15T12:00:00+08:00`;
  writeFileSync(file, JSON.stringify({ reason: 'temp', expires_at: futureOff }));
  const fos = readEstop(file);
  assert.equal(fos.active, true);
  assert.equal(fos.expires_at, new Date(Date.parse(futureOff)).toISOString());
});

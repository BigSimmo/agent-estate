import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadQuietHours, shouldHold } from './quiet-hours.mjs';

function awst(hhmm) {
  return Date.parse(`2026-12-22T${hhmm}:00+08:00`);
}

test('quiet-hours boundaries: 20:59 open, 21:00 hold, 06:59 hold, 07:00 open', () => {
  assert.equal(shouldHold('routine', awst('20:59')), false);
  assert.equal(shouldHold('routine', awst('21:00')), true);
  assert.equal(shouldHold('routine', awst('02:00')), true);
  assert.equal(shouldHold('routine', awst('06:59')), true);
  assert.equal(shouldHold('routine', awst('07:00')), false);
  assert.equal(shouldHold('amber', awst('23:15')), true);
  assert.equal(shouldHold('info', awst('05:30')), true);
});

test('never holds ESTOP, safety alerts, or direct replies even at 02:00 AWST', () => {
  const twoAm = awst('02:00');
  for (const cat of ['estop', 'ESTOP', 'safety_alert', 'safety', 'red', 'critical', 'direct_reply', 'reply',
    'security', 'owner_reply', 'reply_to_josh', 'outage', 'dead_man', 'guard_trip', 'phi_stop', 'secret_leak', 'failed_backup',
    'failed_restore', 'unknown', '', null, undefined]) {
    assert.equal(shouldHold(cat, twoAm), false, `${cat} must never be held`);
  }
});

test('missing or corrupt quiet-hours.json fails open (holds nothing)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-hours-'));
  try {
    const missing = join(dir, 'does-not-exist.json');
    assert.equal(loadQuietHours(missing), null);
    assert.equal(shouldHold('routine', awst('02:00'), missing), false);

    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{bad json', 'utf8');
    assert.equal(loadQuietHours(corrupt), null);
    assert.equal(shouldHold('routine', awst('02:00'), corrupt), false);

    const badTime = join(dir, 'bad-time.json');
    writeFileSync(badTime, JSON.stringify({ tz: 'AWST', start: '25:00', end: '07:00', shifts: [] }), 'utf8');
    assert.equal(loadQuietHours(badTime), null);
    assert.equal(shouldHold('routine', awst('02:00'), badTime), false);

    const badTz = join(dir, 'bad-tz.json');
    writeFileSync(badTz, JSON.stringify({ tz: 'UTC', start: '21:00', end: '07:00', shifts: [] }), 'utf8');
    assert.equal(loadQuietHours(badTz), null);
    assert.equal(shouldHold('routine', awst('02:00'), badTz), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

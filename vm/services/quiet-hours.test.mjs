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

test('clinical shifts hold routine alerts during daytime and overnight shifts without holding safety alerts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quiet-hours-shifts-'));
  try {
    const file = join(dir, 'quiet-hours.json');
    writeFileSync(file, JSON.stringify({
      tz: 'AWST',
      start: '21:00',
      end: '07:00',
      shifts: [
        { date: '2026-12-22', start: '08:00', end: '16:30' },
        { days: ['wed'], start: '19:00', end: '20:30' },
        { days: ['thu'], start: '20:00', end: '08:00' }, // overnight into Friday morning
        { start: '25:00', end: '10:00' }, // malformed: ignored
        null,
      ],
    }), 'utf8');
    // 2026-12-22 is Tuesday; 2026-12-23 is Wednesday; 2026-12-24 is Thursday; 2026-12-25 is Friday.
    assert.equal(shouldHold('routine', Date.parse('2026-12-22T07:59:00+08:00'), file), false);
    assert.equal(shouldHold('routine', Date.parse('2026-12-22T08:00:00+08:00'), file), true);
    assert.equal(shouldHold('routine', Date.parse('2026-12-22T16:30:00+08:00'), file), false);
    assert.equal(shouldHold('estop', Date.parse('2026-12-22T10:00:00+08:00'), file), false);
    assert.equal(shouldHold('reply_to_josh', Date.parse('2026-12-22T10:00:00+08:00'), file), false);
    assert.equal(shouldHold('routine', Date.parse('2026-12-23T19:30:00+08:00'), file), true);
    assert.equal(shouldHold('routine', Date.parse('2026-12-23T20:45:00+08:00'), file), false);
    // Thursday overnight shift holds Friday 07:30 AWST (past default 07:00) and releases at 08:00.
    assert.equal(shouldHold('routine', Date.parse('2026-12-25T07:30:00+08:00'), file), true);
    assert.equal(shouldHold('routine', Date.parse('2026-12-25T08:00:00+08:00'), file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate, main, nodePinFrom } from './pc-care-report.mjs';

const PIN = 'A'.repeat(64);
const good = { drives: [{ name: 'C:', freeGB: 200, totalGB: 900 }, { name: 'D:', freeGB: 40, totalGB: 100 }], uptimeDays: 3, rebootPending: false,
  lastUpdateDays: 10, defenderOn: true, defenderAgeDays: 1, bitlockerC: 1, nodeHash: PIN, goldenConfigDays: 5, failingTasks: [], requestedTasks: 1, unreadTasks: [] };
const kit = { steps: [{ stage: 'sign-in', item: 'x', status: 'pending-owner' }, { stage: 'winget', item: 'Made.Up', status: 'planned' }] };

test('a healthy PC has nothing to look at; kit gaps are listed but are not alarms', () => {
  const r = evaluate(good, kit, PIN);
  assert.deepEqual([r.attention, r.unknown], [[], []]);
  assert.deepEqual(r.kitGaps, ['winget: Made.Up']);
});

test('each fault is reported', () => {
  const bad = { drives: [{ name: 'C:', freeGB: 3, totalGB: 900 }], uptimeDays: 60, rebootPending: true, lastUpdateDays: 90, defenderOn: false,
    defenderAgeDays: 30, bitlockerC: 2, nodeHash: 'B'.repeat(64), goldenConfigDays: 100, failingTasks: [{ name: 'made up job', result: 1 }] };
  assert.equal(evaluate(bad, kit, PIN).attention.length, 11);
});

test('what cannot be read is never counted as fine', () => {
  const r = evaluate(null, null, null);
  assert.deepEqual(r.ok, []);
  assert.ok(r.unknown.length >= 9);
});

test('reads the Node lock from the real messaging script', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'switchboard-service.ps1');
  assert.match(nodePinFrom(readFileSync(script, 'utf8')), /^[0-9A-F]{64}$/);
});

test('writes a report, notifies only when needed, and fails if the PC could not be read', async t => {
  const out = mkdtempSync(path.join(tmpdir(), 'pc-care-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const calls = [];
  const runner = facts => (cmd, args) => {
    calls.push(args);
    if (args.includes('-Command')) return { status: 0, stdout: facts ? JSON.stringify(facts) : 'error' };
    if (args.includes('-Json')) return { status: 1, stdout: JSON.stringify(kit) };
    return { status: 0, stdout: '' };
  };
  const argv = ['--out', out, '--notify', 'made-up.ps1'];
  const now = new Date(2027, 0, 4, 9);
  const pin = nodePinFrom(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'switchboard-service.ps1'), 'utf8'));
  assert.equal(await main(argv, { run: runner({ ...good, nodeHash: pin }), env: {}, now }), 0);
  assert.equal(calls.length, 2, 'no notice when all is well');
  assert.match(readFileSync(path.join(out, 'pc-care-2027-01-04.md'), 'utf8'), /All checks passed/);
  assert.ok(!calls.flat().includes('-Apply'));
  calls.length = 0;
  assert.equal(await main(argv, { run: runner(null), env: {}, now }), 1);
  assert.equal(calls.length, 3, 'a notice when the PC could not be read');
});

test('incomplete protection and task observations remain unknown', () => {
  for (const bitlockerC of [null, 0, -1, 3, '1']) {
    const r = evaluate({ ...good, bitlockerC, unreadTasks: ['hidden'] }, kit, PIN);
    assert.deepEqual(r.unknown, ['disk encryption', 'scheduled job: hidden']);
  }
  assert.ok(evaluate({ ...good, requestedTasks: 0 }, kit, PIN).unknown.includes('scheduled job coverage'));
});

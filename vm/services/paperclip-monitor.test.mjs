import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePaperclipMonitor } from './paperclip-monitor.mjs';

const at = Date.parse;
const opensAtMs = at('2026-12-14T00:25:00Z');
const deadlineAtMs = at('2026-12-14T00:30:00Z');
const checkSweep = (nowMs, receipts, coverage = { fromMs: opensAtMs, throughMs: nowMs }) =>
  evaluatePaperclipMonitor({ nowMs, sweep: { opensAtMs, deadlineAtMs, coverage, receipts } }).sweep;

test('a sweep is missed at its deadline only with complete receipt coverage', () => {
  assert.equal(checkSweep(deadlineAtMs - 1, []).status, 'pending');
  assert.equal(checkSweep(deadlineAtMs, undefined).status, 'unknown');
  assert.equal(checkSweep(deadlineAtMs, [], null).status, 'unknown');
  assert.equal(checkSweep(deadlineAtMs, [], { fromMs: opensAtMs + 1, throughMs: deadlineAtMs }).status, 'unknown');
  assert.equal(checkSweep(deadlineAtMs, [], { fromMs: opensAtMs, throughMs: deadlineAtMs - 1 }).status, 'unknown');
  const missed = checkSweep(deadlineAtMs, []);
  assert.equal(missed.status, 'missed');
  assert.equal(missed.incidentKey, `paperclip:sweep:${deadlineAtMs}`);
  assert.equal(checkSweep(deadlineAtMs + 60_000, []).incidentKey, missed.incidentKey);
});

test('a late sweep receipt recovers the same incident and identical rows count once', () => {
  const nowMs = deadlineAtMs + 60_000;
  const late = Object.freeze({ id: 'sweep-a', atMs: deadlineAtMs });
  const later = Object.freeze({ id: 'sweep-b', atMs: nowMs });
  const receipts = Object.freeze([later, late, late]);
  const recovered = checkSweep(nowMs, receipts);
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.receiptAtMs, deadlineAtMs);
  assert.equal(recovered.receiptCount, 2);
  assert.equal(recovered.incidentKey, checkSweep(deadlineAtMs, []).incidentKey);
  assert.equal(checkSweep(nowMs, receipts, null).status, 'unknown');
});

test('sweep receipt evidence is scoped to the window and the evaluation time', () => {
  assert.equal(checkSweep(deadlineAtMs, [
    { id: 'older', atMs: opensAtMs - 1 }, { id: 'future', atMs: deadlineAtMs + 1 },
  ]).status, 'missed');
  assert.equal(checkSweep(deadlineAtMs, [{ id: 'on-time', atMs: opensAtMs }], null).status, 'ok');
  assert.equal(checkSweep(deadlineAtMs, [{ atMs: opensAtMs }]).status, 'unknown');
  assert.equal(checkSweep(deadlineAtMs, [
    { id: 'same', atMs: opensAtMs }, { id: 'same', atMs: opensAtMs + 1 },
  ]).status, 'unknown');
});

const perthDate = '2026-12-14';
const digestOpen = at('2026-12-14T00:30:00Z');
const digestClose = at('2026-12-14T01:00:00Z');
const checkDigest = (nowMs, receipts, coverage = { fromMs: digestOpen, throughMs: nowMs }) =>
  evaluatePaperclipMonitor({ nowMs, digest: { perthDate, coverage, receipts } }).digest;

test('the Perth digest can arrive from 08:30 until just before 09:00 local time', () => {
  assert.equal(checkDigest(digestOpen - 1, []).status, 'pending');
  assert.equal(checkDigest(digestOpen, [{ id: 'early', perthDate, atMs: digestOpen - 1 }]).status, 'pending');
  assert.equal(checkDigest(digestOpen, [{ id: 'on-time', perthDate, atMs: digestOpen }]).status, 'ok');
  assert.equal(checkDigest(digestClose - 1, []).status, 'pending');
  assert.equal(checkDigest(digestClose, [{ id: 'on-time', perthDate, atMs: digestClose - 1 }]).status, 'ok');
  assert.equal(checkDigest(digestClose, [], null).status, 'unknown');
  const missed = checkDigest(digestClose, []);
  assert.equal(missed.status, 'missed');
  assert.equal(missed.incidentKey, 'paperclip:digest:2026-12-14');
  assert.equal(missed.opensAtMs, digestOpen);
  assert.equal(missed.deadlineAtMs, digestClose);
});

test('a digest can recover after the Perth day rolls over, but not from another day’s receipt', () => {
  const nowMs = at('2026-12-15T00:40:00Z');
  const nextDay = { id: 'next', perthDate: '2026-12-15', atMs: nowMs };
  const late = { id: 'late', perthDate, atMs: nowMs - 1 };
  assert.equal(checkDigest(nowMs, [nextDay]).status, 'missed');
  const recovered = checkDigest(nowMs, [nextDay, late, late], { fromMs: digestOpen, throughMs: digestClose - 1 });
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.receiptAtMs, late.atMs);
  assert.equal(recovered.receiptCount, 1);
  assert.equal(recovered.incidentKey, checkDigest(digestClose, []).incidentKey);
  assert.equal(checkDigest(nowMs, [nextDay, { ...nextDay, perthDate }]).status, 'unknown');
});

test('the two checks remain independent when one feed or date is invalid', () => {
  const nowMs = digestClose;
  const sweep = { opensAtMs, deadlineAtMs, receipts: [{ id: 'done', atMs: opensAtMs }] };
  const badDate = evaluatePaperclipMonitor({ nowMs, sweep, digest: { perthDate: '2026-02-30', receipts: [] } });
  assert.equal(badDate.sweep.status, 'ok');
  assert.equal(badDate.digest.status, 'unknown');
  assert.equal(badDate.digest.incidentKey, null);
  const badSweep = evaluatePaperclipMonitor({
    nowMs, sweep: { ...sweep, receipts: [null] }, digest: { perthDate, receipts: [{ id: 'sent', perthDate, atMs: digestOpen }] },
  });
  assert.equal(badSweep.sweep.status, 'unknown');
  assert.equal(badSweep.digest.status, 'ok');
  assert.equal(evaluatePaperclipMonitor({ nowMs: NaN, sweep }).sweep.status, 'unknown');
});

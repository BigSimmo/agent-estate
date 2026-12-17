import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportCoverage } from './paperclip-coverage.mjs';

const routes = ['telegram', 'desktop', 'cli', 'schedule', 'worker', 'subagent'];
const since = '2026-12-14T09:00:00.000Z';
const through = '2026-12-14T10:00:00.000Z';
const observedAt = '2026-12-14T10:03:00.000Z';
const now = Date.parse('2026-12-14T10:05:00.000Z');
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const start = (n, route = 'telegram', extra = {}) => ({
  eventId: id(n), runId: id(n + 100), issueId: null, agentId: id(300), projectId: id(301),
  route, startedAt: through, ...extra,
});
const receipt = (row, extra = {}) => ({ ...row, issueId: row.issueId ?? id(400), confirmed: true, ...extra });
const feed = (rows, extra = {}) => ({ since, observedAt, complete: true, coveredRoutes: routes, rows, ...extra });
const report = (starts, receipts) => reportCoverage({ since, through, starts, receipts }, now);
const measured = (declared, confirmed, unmatchedReceipts = 0) => ({
  status: 'measured', declared, confirmed, unconfirmed: declared - confirmed, unmatchedReceipts,
});
const unknown = { status: 'unknown', declared: null, confirmed: null, unconfirmed: null, unmatchedReceipts: null };

test('all six routes reconcile independently; repeated declarations and receipts count once', () => {
  const starts = routes.map((route, i) => start(i, route));
  const receipts = starts.map((row) => receipt(row));
  const result = report(feed([...starts, { ...starts[0], delivery: 'verified' }]), feed([...receipts, receipts[0]]));
  assert.deepEqual(result, {
    status: 'measured', routes: Object.fromEntries(routes.map((route) => [route, measured(1, 1)])),
  });
});

test('a local verified delivery is not proof, and an undeclared board receipt is not a success', () => {
  const result = report(feed([{ ...start(1), delivery: 'verified' }]), feed([receipt(start(2))]));
  assert.deepEqual(result.routes.telegram, measured(1, 0, 1));
  assert.deepEqual(result.routes.desktop, measured(0, 0));
});

test('each identity field must match exactly; a known issue cannot be replaced', () => {
  const row = start(1, 'telegram', { issueId: id(401) });
  for (const extra of [{ eventId: id(2) }, { runId: id(102) }, { agentId: id(302) },
    { projectId: id(303) }, { issueId: id(402) }, { startedAt: since }, { route: 'desktop' }]) {
    const result = report(feed([row]), feed([receipt(row, extra)]));
    assert.deepEqual(result.routes.telegram, measured(1, 0, extra.route ? 0 : 1));
    if (extra.route) assert.deepEqual(result.routes.desktop, measured(0, 0, 1));
  }
});

test('stale, absent, incomplete, or late-starting feeds are unknown, not zero', () => {
  for (const unavailable of [undefined, feed([], { observedAt: '2026-12-14T09:54:59.999Z' }),
    feed([], { complete: false }), feed([], { observedAt: '2026-12-14T09:59:59.999Z' }),
    feed([], { since: '2026-12-14T09:00:00.001Z' }), feed([], { observedAt: '2026-12-14T10:05:00.001Z' })]) {
    for (const result of [report(unavailable, feed([])), report(feed([]), unavailable)]) {
      assert.deepEqual(result, { status: 'unknown', routes: Object.fromEntries(routes.map((route) => [route, unknown])) });
    }
  }
});

test('missing route coverage does not hide counts on independently covered routes', () => {
  const result = report(feed([]), feed([], { coveredRoutes: ['worker'] }));
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.routes.worker, measured(0, 0));
  assert.deepEqual(result.routes.subagent, unknown);
});

test('the window includes both endpoints and ignores valid history or newer starts', () => {
  const starts = [start(1, 'cli', { startedAt: '2026-12-14T08:59:59.999Z' }), start(2, 'cli', { startedAt: since }),
    start(3, 'cli'), start(4, 'cli', { startedAt: '2026-12-14T10:00:00.001Z' })];
  assert.deepEqual(report(feed(starts), feed(starts.map((row) => receipt(row)))).routes.cli, measured(2, 2));
});

test('conflicting event or run identities cannot count as successful on any affected route', () => {
  const row = start(1);
  const other = start(2, 'desktop', { runId: row.runId });
  const alias = start(3, 'schedule', { runId: 'abc00000-0000-0000-0000-000000000000' });
  const uppercase = start(4, 'subagent', { runId: alias.runId.toUpperCase() });
  const cases = [
    [[alias, uppercase], [receipt(alias), receipt(uppercase)], ['schedule', 'subagent']],
    [[row, { ...row, agentId: id(302) }], [receipt(row)], ['telegram']],
    [[row, other], [receipt(row), receipt(other)], ['telegram', 'desktop']],
    [[row], [receipt(row), receipt(row, { issueId: id(402) })], ['telegram']],
    [[row], [receipt(row), receipt(other)], ['telegram', 'desktop']],
    [[row, { ...row, startedAt: '2026-12-14T08:00:00.000Z' }], [receipt(row)], ['telegram']],
  ];
  for (const [starts, receipts, affected] of cases) {
    for (const reverse of [false, true]) {
      const result = report(feed(reverse ? starts.toReversed() : starts), feed(reverse ? receipts.toReversed() : receipts));
      assert.equal(result.status, 'unknown');
      for (const route of affected) assert.deepEqual(result.routes[route], unknown);
      assert.deepEqual(result.routes.worker, measured(0, 0));
    }
  }
});

test('malformed or non-board rows fail closed without echoing input', () => {
  const row = start(1);
  const verified = receipt(row);
  const marker = 'synthetic-free-text-not-for-output';
  const cases = [
    [feed([{ ...row, title: marker }]), feed([verified])],
    [feed([row]), feed([{ ...verified, title: marker }])],
    [feed([row]), feed([{ ...row, delivery: 'verified' }])],
    [feed([row]), feed([{ ...verified, confirmed: false }])],
    [feed([row]), feed([{ ...verified, issueId: null }])],
    [feed([row]), feed([{ ...verified, eventId: marker }])],
    [feed([row]), feed([{ ...verified, startedAt: '2026-12-14T10:03:00.001Z' }])],
  ];
  for (const [starts, receipts] of cases) {
    const result = report(starts, receipts);
    assert.equal(result.status, 'unknown');
    assert.deepEqual(result.routes.telegram, unknown);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(`${marker}|${row.eventId}`));
  }
});

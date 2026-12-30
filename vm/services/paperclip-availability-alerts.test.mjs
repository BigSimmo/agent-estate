import assert from 'node:assert/strict';
import test from 'node:test';
import { availabilityAlerts } from './paperclip-availability-alerts.mjs';

const nowMs = Date.parse('2026-12-30T10:00:00Z');
const until = Date.parse('2026-12-31T01:30:00Z');

function observe(state, reason, blocked, overrides = {}) {
  const newEscalations = [];
  const agent = { id: 'claude', name: 'Claude', availability: reason && { reason, blocked, until, ...overrides } };
  availabilityAlerts({ state, agents: [agent], nowMs, newEscalations });
  return newEscalations;
}

test('a continuous outage and its confirmed recovery each queue one notice', () => {
  let state = {};
  assert.deepEqual(observe(state, 'plan_limit', true), [{
    identifier: 'agent Claude',
    title: 'Plan limit reached. Expected reset 31 Dec, 09:30 AWST',
    reason: 'plan_limit',
    firstAt: nowMs,
  }]);
  state = JSON.parse(JSON.stringify(state));
  assert.deepEqual(observe(state, 'plan_limit', true, { until: until + 3600000 }), []);
  assert.deepEqual(observe(state, 'rate_limited', true), []);

  for (const reason of [undefined, 'unknown', 'paused', 'offline', 'error']) {
    assert.deepEqual(observe(state, reason, false), []);
  }
  availabilityAlerts({ state, agents: [], nowMs, newEscalations: [] });
  assert.deepEqual(observe(state, 'low', true), []);
  assert.deepEqual(observe(state, 'low', false).map((notice) => notice.reason), ['availability_recovered']);
  assert.deepEqual(observe(state, 'available', false), []);

  assert.equal(observe(state, 'no_credit', true, { until: null })[0].title, 'Out of credits');
  assert.equal(observe(state, 'available', false)[0].title, 'Available again');
});

test('only a confirmed quota, credit or rate outage queues a notice', () => {
  const state = {};
  for (const reason of ['unknown', 'paused', 'offline', 'error', 'low', 'other']) {
    assert.deepEqual(observe(state, reason, true), []);
  }
  assert.deepEqual(observe(state, 'no_credit', false), []);
  assert.deepEqual(observe(state, 'available', false), []);
  assert.deepEqual(observe(state, 'rate_limited', true, { until: nowMs - 1, detail: 'private evidence' }), [{
    identifier: 'agent Claude',
    title: 'Provider rate limit reached',
    reason: 'rate_limited',
    firstAt: nowMs,
  }]);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { runSender } from './trial-sender.mjs';

const startMs = 1_800_000_000_000;
const slotMs = 48 * 60 * 60 * 1000 / 50;
const openingMs = 5 * 60_000;
const cloud = 'openclaw-cloud';
const pc = 'hermes-local';

test('trusted reader index fixes its direction; both pauses are checked before reading the key', async () => {
  for (const [index, slot, role, to] of [[1, 1, pc, cloud], [2, 0, cloud, pc]]) {
    const checks = [];
    let reads = 0;
    const result = await runSender({
      index, startMs, now: () => startMs + slotMs * slot,
      stopped: agent => { checks.push(agent); return false; },
      readKey: async () => {
        assert.deepEqual(checks, [role, to]);
        reads++;
        return 'fixture credential';
      },
      makeClient: key => {
        assert.equal(key, 'fixture credential');
        return async args => {
          assert.equal(args.to, to);
          assert.match(args.question, /^Synthetic trial question\./);
          return { request_id: args.request_id, status: 'answered', by: to, level: 'A',
            startMs: 50, endMs: 125, answer: `discard this ${14 + 2 * slot}` };
        };
      },
    });
    assert.equal(reads, 1);
    assert.equal(result.status, 'answered');
    assert.equal(result.direction, role + '->' + to);
    assert.equal(Object.hasOwn(result, 'answer'), false);
  }
});

test('wrong reader, stale slot, closed window and stop uncertainty never read the key', async () => {
  const options = { index: 2, startMs, stopped: () => false };
  for (const [patch, notSent] of [
    [{ index: 1 }], [{ index: '2' }], [{ index: 3 }], [{ now: () => startMs - 1 }],
    [{ now: () => startMs + openingMs }, 'window_closed'], [{ now: () => startMs + slotMs * 50 }],
    [{ stopped: () => undefined }, 'stop_unreadable'], [{ stopped: agent => agent === pc }, 'stopped'],
    [{ stopped: () => { throw new Error('private stop error'); } }, 'stop_unreadable'],
  ]) {
    let reads = 0;
    const result = await runSender({ ...options, now: () => startMs, ...patch, readKey: () => { reads++; } });
    assert.equal(reads, 0);
    if (notSent === undefined) assert.equal(result, null);
    else assert.deepEqual([result.notSent, result.status, result.index], [notSent, 'unconfirmed', 0]);
  }
});

test('expiry while waiting for the credential cannot send; expiry during a call prevents resume', async () => {
  let current = startMs + openingMs - 1;
  let calls = 0;
  const options = {
    index: 2, startMs, now: () => current, stopped: () => false,
    makeClient: () => async args => {
      calls++;
      current++;
      return { request_id: args.request_id, status: 'waiting' };
    },
  };
  const expired = await runSender({ ...options, readKey: () => { current++; return 'fixture credential'; } });
  assert.equal(calls, 0);
  assert.equal(expired.notSent, 'window_closed');

  current = startMs + openingMs - 1;
  const result = await runSender({ ...options, readKey: () => 'fixture credential' });
  assert.equal(calls, 1);
  assert.equal(result.status, 'unconfirmed');
});

test('credential and client failures do not escape as arbitrary errors', async () => {
  const options = { index: 2, startMs, now: () => startMs, stopped: () => false };
  for (const readKey of [() => { throw new Error('raw credential error'); }, () => 'invalid fixture credential']) {
    const result = await runSender({ ...options, readKey });
    assert.equal(result.notSent, 'credential_failed');
    assert.ok(!JSON.stringify(result).includes('fixture'));
  }
});

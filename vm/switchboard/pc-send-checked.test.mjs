import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { checkedStop, runCheckedSender } from './pc-send-checked.mjs';

const start = 1_800_000_000_000;
const credential = 'a'.repeat(43);
const root = 'C:\\Program Files\\SwitchboardTrial';
const loadSender = () => import('./pc-send.mjs');
const input = frame => Readable.from([Buffer.from(frame ?? credential + '\n')]);

test('the fixed desktop guard must exit cleanly before the sender can proceed', () => {
  for (const result of [{ status: 1 }, { status: null }, { status: 0, signal: 'SIGTERM' },
    { status: 0, error: Error('synthetic guard failure') }, undefined]) {
    assert.equal(checkedStop('1', () => result)('hermes-local'), true);
  }
  assert.equal(checkedStop('2', () => { throw Error('synthetic launch failure'); })('openclaw-cloud'), true);
  assert.equal(checkedStop('1', () => ({ status: 0 }))('hermes-local'), false);
});

test('both sender identities use the exact checker command before reading or sending', async () => {
  for (const reader of ['1', '2']) {
    const commands = [];
    const slot = reader === '1' ? 1 : 0;
    const line = await runCheckedSender([reader, String(start)], input(), {
      loadSender, now: () => start + 3_456_000 * slot,
      launch(...command) { commands.push(command); return { status: 0 }; },
      makeClient(key) {
        assert.equal(commands.length, 2);
        assert.equal(key, credential);
        return async request => {
          assert.equal(commands.length, 4);
          return { request_id: request.request_id, by: request.to, level: 'A', status: 'answered',
            startMs: 5, endMs: 10, answer: `synthetic private answer ${14 + 2 * slot}` };
        };
      },
    });
    assert.deepEqual(JSON.parse(line), {
      id: `trial-${start}-${slot}`, index: slot,
      direction: reader === '1' ? 'hermes-local->openclaw-cloud' : 'openclaw-cloud->hermes-local',
      status: 'answered', elapsedMs: 0, spawned_ms: 5, answered_ms: 10,
    });
    assert.deepEqual(commands, Array.from({ length: 4 }, () => [root + '\\SwitchboardGuard.exe', ['query', reader], {
      cwd: root, windowsHide: true, shell: false, stdio: 'ignore', timeout: 6_000,
      env: { SystemRoot: process.env.SystemRoot },
    }]));
  }
});

test('a guard failure before a retry prevents another send', { timeout: 3000 }, async () => {
  let checks = 0, sends = 0;
  const line = await runCheckedSender(['2', String(start)], input(), {
    loadSender, now: () => start,
    launch() { return { status: ++checks === 5 ? 1 : 0 }; },
    makeClient: () => async request => {
      sends++;
      return { request_id: request.request_id, status: 'waiting' };
    },
  });
  assert.equal(JSON.parse(line).status, 'unresolved:still_waiting');
  assert.equal(checks, 5);
  assert.equal(sends, 1);
});

test('a denied guard does not read stdin, and the original strict validation still applies', async () => {
  let didRead = false, clients = 0;
  const deniedInput = new Readable({ read() { didRead = true; this.push(null); } });
  const settings = { loadSender, now: () => start, makeClient() { clients++; } };
  assert.equal(JSON.parse(await runCheckedSender(['2', String(start)], deniedInput, {
    ...settings, launch: () => ({ status: null }),
  })).status, 'not_sent:stopped');
  assert.equal(didRead, false);
  const allowed = { ...settings, launch: () => ({ status: 0 }) };
  await assert.rejects(runCheckedSender(['2', String(start), 'extra'], input(), allowed), /Invalid schedule/);
  await assert.rejects(runCheckedSender(['2', String(start)], input(credential + '\nextra'), allowed), /Invalid credential/);
  assert.equal(clients, 0);
});

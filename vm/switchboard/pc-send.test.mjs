import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { receiptLine, runScheduledSender, senderStop, slotLine } from './pc-send.mjs';

const trialStart = 1_800_000_000_000;
const args = ['2', String(trialStart)];
const token = 'a'.repeat(43);
const settings = { stopped: () => false, now: () => trialStart };

test('scheduled sender waits for exact bytes and EOF, then emits metadata only', { timeout: 3000 }, async () => {
  const input = new PassThrough();
  let calls = 0;
  const pending = runScheduledSender(args, input, {
    ...settings,
    makeClient(credential) {
      assert.equal(credential, token);
      calls++;
      return async request => {
        assert.equal(request.to, 'hermes-local');
        assert.match(request.question, /^Synthetic trial question\./);
        return { request_id: request.request_id, by: request.to, status: 'answered', level: 'A',
          startMs: 5, endMs: 10, answer: 'discard this fixture: 14' };
      };
    },
  });
  input.write(token.slice(0, 20));
  input.write(token.slice(20) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  input.end();
  const line = await pending;
  assert.match(line, /^[^\n]+\n$/);
  assert.deepEqual(JSON.parse(line), {
    id: `trial-${trialStart}-0`, index: 0, direction: 'openclaw-cloud->hermes-local',
    status: 'answered', elapsedMs: 0, spawned_ms: 5, answered_ms: 10,
  });
  assert.equal(calls, 1);
});

test('invalid credentials and arguments cannot create a client', async () => {
  const unused = () => assert.fail('unexpected client');
  for (const frame of [token, token + '\r\n', token + '\nextra', token.slice(1) + '\n',
    Buffer.concat([Buffer.from([0xe1]), Buffer.from(token.slice(1) + '\n')])]) {
    const input = Readable.from([Buffer.from(frame)]);
    await assert.rejects(runScheduledSender(args, input, { ...settings, makeClient: unused }), /credential frame/);
  }
  for (const invalid of [['0', args[1]], ['2\n', args[1]], ['2', args[1] + '\n'], ['2', '0'], [...args, 'extra']]) {
    await assert.rejects(runScheduledSender(invalid, new PassThrough(), { ...settings, makeClient: unused }), /schedule/);
  }
});

test('closed window or a stop leaves stdin unread', async () => {
  for (const [patch, status] of [
    [{ now: () => trialStart - 1 }, null], [{ stopped: () => true }, 'not_sent:stopped'],
    [{ stopped: () => undefined }, 'not_sent:stop_unreadable'],
    [{ now: () => trialStart + 5 * 60_000 }, 'not_sent:window_closed'],
  ]) {
    const input = new Readable({ read() { assert.fail('unexpected key read'); } });
    const line = await runScheduledSender(args, input, { ...settings, ...patch });
    if (status === null) assert.equal(line, null);
    else assert.equal(JSON.parse(line).status, status);
    assert.equal(input.destroyed, true);
  }
});

test('stop predicates use explicit state and treat access failures as blocked', () => {
  const root = 'C:\\Test\\state';
  const marker = root + '\\fixture';
  const pauses = root + '\\pauses';
  const env = { HERMES_ESTOP_PATH: marker, HERMES_AGENT_PAUSE_DIR: pauses };
  const paths = [];
  const stat = value => {
    paths.push(value);
    return { isDirectory: () => true };
  };
  const stopped = senderStop(env, options => {
    assert.deepEqual(options, { estopPath: marker, isUnattended: true, actionClass: 'send' });
    return { blocked: false };
  }, options => {
    assert.equal(options.pauseDir, pauses);
    return { blocked: options.agentId === 'hermes' };
  }, stat);
  assert.equal(stopped('hermes-local'), true);
  assert.equal(stopped('openclaw-cloud'), false);
  assert.deepEqual(new Set(paths), new Set([root, pauses]));
  const clear = () => ({ blocked: false });
  assert.equal(senderStop(env, clear, clear, () => { throw Error('access denied'); })('hermes-local'), true);
  for (const invalid of [{}, { ...env, HERMES_ESTOP_PATH: 'relative' }, { ...env, HERMES_AGENT_PAUSE_DIR: root + '\\..\\pauses' }]) {
    assert.throws(() => senderStop(invalid, clear, clear), /stop path/);
  }
});

test('metadata projection drops payloads and rejects mismatched or invalid results', () => {
  const result = { id: `trial-${trialStart}-0`, index: 0,
    direction: 'openclaw-cloud->hermes-local', status: 'unconfirmed', elapsedMs: 0 };
  assert.deepEqual(JSON.parse(receiptLine({ ...result, arbitrary: 'fixture' }, 2, trialStart)), { ...result, status: 'unresolved:unconfirmed' });
  for (const patch of [{ id: 'other' }, { direction: 'other' }, { status: 'other' }, { elapsedMs: -1 },
    { endMs: 110_001 }, { status: 'answered', startMs: 10, endMs: 9 }]) {
    assert.throws(() => receiptLine({ ...result, ...patch }, 2, trialStart), /receipt/);
  }
});

test('a failed credential still leaves exactly one record, and load is recorded with the slot', async () => {
  const run = frame => slotLine(() => runScheduledSender(args, Readable.from([Buffer.from(frame)]), {
    ...settings, load: async () => ({ cpu_pct: 96, free_mb: 1500 }), makeClient: () => async () => null,
  }));
  const failed = JSON.parse(await run('short\n'));
  assert.deepEqual([failed.status, failed.cpu_pct, failed.free_mb], ['not_sent:credential_failed', 96, 1500]);
  assert.equal(JSON.parse(await run(token + '\n')).status, 'unresolved:unconfirmed');
  await assert.rejects(slotLine(() => runScheduledSender(['2', '0'], new PassThrough(), settings)), /schedule/);
});

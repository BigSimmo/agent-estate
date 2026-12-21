import assert from 'node:assert/strict';
import test from 'node:test';
import { makeAsk, runTrial, trialSlot } from './trial.mjs';

const cloud = 'openclaw-cloud';
const pc = 'hermes-local';
const startMs = 1_800_000_000_000;
const slotMs = 48 * 60 * 60 * 1000 / 50;
const clock = () => startMs + 100;

test('standalone trial budget covers two 50s exchange waits and retries a lost response with the same id', async t => {
  const deadlines = [];
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return original(ms); });
  const ids = [];
  const result = await runTrial({
    enabled:true, role:cloud, startMs, now:clock, stopped:()=>false, pause:async()=>{},
    ask:async args => {
      ids.push(args.request_id);
      if (ids.length === 1) throw new TypeError('connection interrupted');
      return {request_id:args.request_id, status:'answered', by:pc, level:'A', answer:'synthetic',startMs:2,endMs:4};
    },
  });
  assert.equal(result.status,'answered');
  assert.deepEqual(ids,[result.id,result.id]);
  assert.ok(deadlines[0] > 100000);
});

test('assigns exactly fifty fixed, alternating slots without replaying missed slots', () => {
  const ids = new Set();
  const questions = new Set();
  for (let index = 0; index < 50; index++) {
    const sender = index % 2 === 0 ? cloud : pc;
    const recipient = sender === cloud ? pc : cloud;
    const now = startMs + slotMs * index;
    const slot = trialSlot(sender, startMs, now);
    assert.equal(slot.index, index);
    assert.equal(slot.to, recipient);
    assert.deepEqual(slot, trialSlot(sender, startMs, now + slotMs - 1));
    assert.equal(trialSlot(recipient, startMs, now), null);
    ids.add(slot.request_id);
    questions.add(slot.question);
  }
  assert.equal(ids.size, 50);
  assert.equal(questions.size, 50);
  assert.equal(trialSlot(cloud, startMs, startMs - 1), null);
  assert.equal(trialSlot(pc, startMs, startMs + 50 * slotMs), null);
});

test('default and wrong slot make no calls; waking late sends only the current slot', async () => {
  const ask = async () => assert.fail('unexpected call');
  const stopped = () => false;
  assert.equal(await runTrial({ role: cloud, startMs, now: clock, stopped, ask }), null);
  assert.equal(await runTrial({ enabled: true, role: pc, startMs, now: clock, stopped, ask }), null);
  let calls = 0;
  const result = await runTrial({
    enabled: true, role: pc, startMs, now: () => startMs + slotMs * 47, stopped,
    ask: async args => {
      calls++;
      return { request_id: args.request_id, status: 'unresolved' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.index, 47);
  assert.equal(result.status, 'unresolved');
});

test('resumes with exactly the same arguments and emits only allowed fields', async () => {
  const calls = [];
  const sender = { enabled: true, role: cloud, startMs, now: clock, stopped: () => false, pause: async () => {} };
  const result = await runTrial({
    ...sender,
    ask: async (args, signal) => {
      assert.equal(signal.aborted, false);
      calls.push(args);
      return calls.length === 1
        ? { request_id: args.request_id, status: 'waiting' }
        : { request_id: args.request_id, status: 'answered', by: pc, level: 'A',
            startMs: 22, endMs: 100, answer: 'discard me', reason: 'discard me too' };
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(result, {
    id: calls[0].request_id, index: 0, direction: 'openclaw-cloud->hermes-local',
    status: 'answered', startMs: 22, endMs: 100, elapsedMs: 0,
  });
});

test('fails closed before the first send and checks stops again before a resume', async () => {
  const options = { enabled: true, role: cloud, startMs, now: clock, pause: async () => {} };
  const denied = await runTrial({ ...options, stopped: () => undefined, ask: assert.fail });
  assert.equal(denied.status, 'unconfirmed');
  let calls = 0;
  const stopped = agent => agent === pc && calls > 0;
  const result = await runTrial({
    ...options, stopped,
    ask: async args => {
      calls++;
      return { request_id: args.request_id, status: 'waiting' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'unconfirmed');
});

test('pins the MCP endpoint and does not forward redirect, raw errors, or inconsistent receipts', async () => {
  const token = 'a'.repeat(43);
  const args = { request_id: 'demo-1', to: pc, question: 'Synthetic question' };
  const ask = makeAsk(token, async (url, init) => {
    assert.equal(url, 'https://switchboard-test.joshsimpson.workers.dev/mcp');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    const body = JSON.parse(init.body);
    assert.equal(body.method, 'tools/call');
    assert.equal(body.params.name, 'ask');
    assert.deepEqual(body.params.arguments, args);
    return Response.json({ jsonrpc: '2.0', id: body.id, result: {
      structuredContent: { status: 'waiting', request_id: args.request_id },
    } });
  });
  assert.deepEqual(await ask(args, AbortSignal.timeout(1000)), { status: 'waiting', request_id: 'demo-1' });
  assert.throws(() => makeAsk('raw-invalid-token'), /invalid trial credential/i);

  const options = { enabled: true, role: cloud, startMs, now: clock, stopped: () => false };
  for (const ask of [
    async () => { throw new Error('raw error text'); },
    async () => ({ status: 'answered', request_id: 'wrong-id', by: pc, level: 'A' }),
    async args => ({ status: 'answered', request_id: args.request_id, by: 'unverified', level: 'A' }),
    async args => ({ status: 'answered', request_id: args.request_id, by: pc, level: 'A', startMs:1, endMs:3 }),
    async args => ({ status: 'answered', request_id: args.request_id, by: pc, level: 'A', answer:'example' }),
  ]) {
    const result = await runTrial({ ...options, ask });
    assert.equal(result.status, 'unconfirmed');
    assert.deepEqual(Object.keys(result).sort(), ['direction', 'elapsedMs', 'id', 'index', 'status']);
  }
});

test('no bearer sent over unverified TLS', async () => {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    const ask = makeAsk('a'.repeat(43), () => assert.fail('unsafe request'));
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await assert.rejects(ask({}, AbortSignal.timeout(1000)), /TLS/);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

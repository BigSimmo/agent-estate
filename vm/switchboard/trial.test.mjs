import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAsk, reconcile, runTrial, slotRecord, trialSlot, validRecord } from './trial.mjs';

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
      return {request_id:args.request_id, status:'answered', by:pc, level:'A', answer:'synthetic 14',startMs:2,endMs:4};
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
            startMs: 22, endMs: 100, answer: 'discard me: 14', reason: 'discard me too' };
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

test('an answer counts only when it holds the correct sum', async () => {
  const options = { enabled: true, role: cloud, startMs, now: clock, stopped: () => false };
  for (const [answer, status] of [
    ['There are 14 blocks.', 'answered'], ['11 + 3 = 14', 'answered'], ['**14**', 'answered'],
    ['11 blue and 3 green', 'answered_wrong'], ['140', 'answered_wrong'], ['1.14', 'answered_wrong'],
    ['I cannot tell.', 'answered_wrong'],
  ]) {
    const result = await runTrial({ ...options, ask: async args => ({
      request_id: args.request_id, status: 'answered', by: pc, level: 'A', startMs: 1, endMs: 3, answer,
    }) });
    assert.equal(result.status, status, answer);
    const record = slotRecord(result);
    assert.deepEqual([record.status, record.spawned_ms, record.answered_ms], [status, 1, 3]);
    assert.ok(validRecord(record, 0, startMs));
  }
});

test('records the exchange reason from its fixed list and never free text', async () => {
  const options = { enabled: true, role: cloud, startMs, now: clock, stopped: () => false };
  for (const [receipt, status] of [
    [{ status: 'unresolved', reason: 'host full', startMs: 4 }, 'unresolved:host_full'],
    [{ status: 'unresolved', reason: 'private text' }, 'unresolved:unlisted'],
    [{ status: 'cancelled', reason: 'host stopped' }, 'unresolved:host_stopped'],
    [{ status: 'cancelled' }, 'unresolved:cancelled'],
    [{ refused: 'Switchboard is off' }, 'unresolved:switchboard_is_off'],
    [{ refused: { text: 'private' } }, 'unresolved:unlisted'],
    [null, 'unresolved:unconfirmed'],
  ]) {
    const record = slotRecord(await runTrial({
      ...options, ask: async args => receipt && { request_id: args.request_id, ...receipt },
    }));
    assert.equal(record.status, status);
    assert.equal(record.answered_ms, undefined);
    assert.ok(validRecord(record, 0, startMs));
  }
  const refusals = [
    [new Response('{"error":"disabled"}', { status: 503 }), 'disabled'],
    [new Response('not json', { status: 502 }), undefined],
    [Response.json({ jsonrpc: '2.0', id: 'x', result: { isError: true, structuredContent: { error: 'rate limited' } } }), 'rate limited'],
  ];
  for (const [response, refused] of refusals) {
    const ask = makeAsk('a'.repeat(43), async () => response);
    assert.deepEqual(await ask({ request_id: 'x' }, AbortSignal.timeout(1000)), { refused });
  }
});

test('a slot blocked before its first ask is not sent, a slot blocked later is unresolved', async () => {
  const options = { enabled: true, role: cloud, startMs, now: clock, pause: async () => {} };
  for (const [stopped, status] of [
    [() => true, 'not_sent:stopped'], [() => undefined, 'not_sent:stop_unreadable'],
    [() => { throw Error('private'); }, 'not_sent:stop_unreadable'], [() => 'window_closed', 'not_sent:window_closed'],
  ]) assert.equal(slotRecord(await runTrial({ ...options, stopped, ask: assert.fail })).status, status);
  let calls = 0;
  const later = await runTrial({ ...options, stopped: () => calls > 0,
    ask: async args => { calls++; return { request_id: args.request_id, status: 'waiting' }; } });
  assert.equal(slotRecord(later).status, 'unresolved:still_waiting');
});

const synthetic = (index, status = 'answered') => JSON.stringify(slotRecord({
  id: `trial-${startMs}-${index}`, index, direction: index % 2 ? `${pc}->${cloud}` : `${cloud}->${pc}`,
  status, elapsedMs: 9, startMs: 2, endMs: 5, load: { cpu_pct: 97, free_mb: 2048 },
})) + '\n';

test('reconcile accounts for all fifty slots and fails on missing, invalid or doubled records', () => {
  const files = Array.from({ length: 50 }, (_, index) => synthetic(index));
  const full = reconcile(files, startMs);
  assert.deepEqual([full.complete, full.answered, full.slots.length], [true, 50, 50]);
  assert.equal(full.slots[3].cpu_pct, 97);

  files[0] = undefined;
  files[1] = '';
  files[2] = synthetic(2) + synthetic(2);
  files[3] = synthetic(5);
  files[4] = synthetic(4, 'answered_wrong');
  files[5] = synthetic(5).replace('"answered"', '"not_sent:stopped"').replace(',"answered_ms":5', '');
  files[6] = synthetic(6).replace('"answered"', '"unresolved:made_up"');
  files[7] = synthetic(7).replace('}', ',"text":"x"}');
  const report = reconcile(files, startMs);
  assert.deepEqual([report.missing, report.invalid, report.complete], [[0, 1], [2, 3, 6, 7], false]);
  assert.deepEqual([report.answered, report.answered_wrong, report.not_sent], [42, 1, { stopped: 1 }]);
  assert.equal(reconcile([], startMs).missing.length, 50);
});

test('reconcile CLI exits 3 while any slot has no record', () => {
  const directory = mkdtempSync(join(tmpdir(), 'switchboard-slots-'));
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('./trial.mjs', import.meta.url)),
    '--reconcile', directory, '--start-ms', String(startMs)], { encoding: 'utf8', timeout: 10_000 });
  try {
    for (let index = 0; index < 49; index++) writeFileSync(join(directory, `slot-${index}.json`), synthetic(index));
    const short = run();
    assert.equal(short.status, 3);
    assert.deepEqual(JSON.parse(short.stdout).missing, [49]);
    writeFileSync(join(directory, 'slot-49.json'), synthetic(49));
    assert.equal(run().status, 0);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

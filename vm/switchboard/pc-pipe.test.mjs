import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { bridgeDial, createBackoff, runRelay } from './pc-pipe.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const within = { timeout: 3000 };

class Socket extends EventTarget {
  readyState = 1;
  sent = [];
  send(data) { this.sent.push(data); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  frame(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
}

test('relay and desktop bridge exchange raw frames over one session', within, async () => {
  const toDesktop = new PassThrough();
  const toRelay = new PassThrough();
  const gateway = new Socket();
  const dial = bridgeDial(toDesktop, toRelay);
  const desktopPending = dial({ version: 1 });
  let dials = 0;
  const relay = runRelay(toRelay, toDesktop, async ({ version, signal }) => {
    assert.equal(version, 1);
    assert(signal instanceof AbortSignal);
    dials++;
    return gateway;
  });
  const desktop = await desktopPending;
  assert.equal(desktop.readyState, 1);
  await assert.rejects(dial({ version: 1 }));
  desktop.send('{"request":"synthetic"}');
  await turn();
  assert.deepEqual(gateway.sent, ['{"request":"synthetic"}']);

  const response = new Promise(resolve => desktop.addEventListener('message', event => resolve(event.data), { once: true }));
  gateway.frame('{"reply":"synthetic"}');
  assert.equal(await response, '{"reply":"synthetic"}');
  desktop.close();
  await relay;
  assert.equal(desktop.readyState, 3);
  assert.equal(gateway.readyState, 3);
  assert.equal(dials, 1);
});

test('READY and a following frame in one chunk reach the desktop listener', within, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = bridgeDial(input, output)({ version: 1 });
  const wire = Buffer.from('READY\n{"text":"✨"}\n');
  input.write(wire.subarray(0, wire.length - 5));
  await turn();
  input.write(wire.subarray(wire.length - 5));
  const desktop = await pending;
  const first = await new Promise(resolve => desktop.addEventListener('message', event => resolve(event.data), { once: true }));
  assert.equal(first, '{"text":"✨"}');
  desktop.close();
});

test('desktop closes on malformed and oversize frames split across chunks', within, async () => {
  for (const [head, tail] of [
    [Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xe2, 0x9c])]), Buffer.from([0x28])],
    ['{"value":', '}\n'],
    [' '.repeat(16_384), ' '.repeat(16_385)],
  ]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = bridgeDial(input, output)({ version: 1 });
    input.write('READY\n');
    const desktop = await pending;
    const closed = new Promise(resolve => desktop.addEventListener('close', resolve, { once: true }));
    let errors = 0;
    desktop.addEventListener('error', () => errors++);
    desktop.addEventListener('message', () => assert.fail('invalid data was forwarded'));
    input.write(head);
    await turn();
    assert.equal(desktop.readyState, 1);
    input.write(tail);
    await closed;
    assert.equal(errors, 1);
    assert.equal(desktop.readyState, 3);
  }
});

test('relay closes a socket that resolves after abort without sending READY', within, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', chunk => chunks.push(chunk));
  const gateway = new Socket();
  const parent = new AbortController();
  let connect;
  const pending = new Promise(resolve => { connect = resolve; });
  let dialSignal;
  const relay = runRelay(input, output, ({ signal }) => {
    dialSignal = signal;
    return pending;
  }, parent.signal);
  await turn();
  assert(dialSignal);
  parent.abort();
  await relay;
  assert(dialSignal.aborted);

  const closed = new Promise(resolve => gateway.addEventListener('close', resolve, { once: true }));
  connect(gateway);
  await closed;
  assert.equal(gateway.readyState, 3);
  assert.deepEqual(chunks, []);
});

test('desktop rejects a missing or invalid handshake and closes malformed frames', within, async () => {
  for (const line of ['{"ready":true}\n', 'READY \n', '']) {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = bridgeDial(input, output)({ version: 1 });
    input.end(line);
    await assert.rejects(pending);
  }
  for (const invalid of ['[]\n', 'null\n', '{\n', ' '.repeat(32769), Buffer.from([0xff])]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = bridgeDial(input, output)({ version: 1 });
    input.write('READY\n');
    const desktop = await pending;
    const closed = new Promise(resolve => desktop.addEventListener('close', resolve, { once: true }));
    let errors = 0;
    desktop.addEventListener('error', () => errors++);
    input.write(invalid);
    await closed;
    assert.equal(errors, 1);
    assert.equal(desktop.readyState, 3);
  }
});

test('relay rejects framing and backpressure failures while abort stays clean', within, async () => {
  for (const failure of ['gateway', 'input', 'truncated', 'backpressure', 'abort']) {
    const input = new PassThrough();
    const output = new PassThrough({ highWaterMark: failure === 'backpressure' ? 1 : 32768 });
    const gateway = new Socket();
    const controller = new AbortController();
    const relay = runRelay(input, output, async () => gateway, controller.signal);
    const outcome = failure === 'abort' ? relay : assert.rejects(relay, { message: 'Relay session failed' });
    await turn();
    if (failure === 'gateway') gateway.frame('[]');
    if (failure === 'input') input.write('[]\n');
    if (failure === 'truncated') input.end('{');
    if (failure === 'abort') controller.abort();
    await outcome;
    assert.equal(gateway.readyState, 3);
    assert.equal(input.destroyed, true);
  }
});

test('backoff is jittered, doubles from 1 s to 30 s and resets only after a stable line', () => {
  let time = 0;
  const top = createBackoff({ random: () => 1, now: () => time });
  assert.deepEqual(Array.from({ length: 7 }, () => top.delay()), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  top.up();
  time += 1000;
  assert.equal(top.delay(), 30000);
  top.up();
  time += 30_000;
  assert.equal(top.delay(), 1000);
  assert.equal(createBackoff({ random: () => 0 }).delay(), 500);
});

function pair(t, dial) {
  const toDesktop = new PassThrough();
  const toRelay = new PassThrough();
  const ends = [];
  const controller = new AbortController();
  const open = bridgeDial(toDesktop, toRelay, () => ends.push('failed'), () => ends.push('ended'));
  const relay = runRelay(toRelay, toDesktop, dial, controller.signal);
  relay.catch(() => {});
  t.after(() => controller.abort());
  return { open, relay, ends };
}
const closed = socket => new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));

test('a lost line is announced and redialled through the same pipe; late frames never cross lines', within, async t => {
  const gateways = [];
  const { open, ends } = pair(t, async ({ version }) => {
    assert.equal(version, 1);
    gateways.push(new Socket());
    return gateways.at(-1);
  });
  const first = await open({ version: 1 });
  const lost = closed(first);
  // 4001 'replaced' is an ordinary loss. The relay waits to be asked, so it cannot fight the new line.
  gateways[0].dispatchEvent(new Event('close'));
  first.send('{"late":1}');
  await lost;
  await turn();
  assert.equal(gateways.length, 1);
  const second = await open({ version: 1 });
  first.send('{"late":2}');
  second.send('{"report":2}');
  await turn();
  assert.deepEqual(gateways[0].sent, []);
  assert.deepEqual(gateways[1].sent, ['{"report":2}']);
  const messages = [];
  second.addEventListener('message', event => messages.push(event.data));
  gateways[0].frame('{"stale":true}');
  gateways[1].frame('{"fresh":true}');
  await turn();
  assert.deepEqual(messages, ['{"fresh":true}']);
  assert.deepEqual(ends, []);
});

test('a desktop drop closes only the gateway line and the next dial opens another', within, async t => {
  const gateways = [];
  const { open, ends } = pair(t, async () => { gateways.push(new Socket()); return gateways.at(-1); });
  const first = await open({ version: 1 });
  first.addEventListener('message', () => assert.fail('dropped line delivered a frame'));
  first.drop();
  gateways[0].frame('{"late":true}');
  await turn();
  assert.equal(gateways[0].readyState, 3);
  assert.equal(gateways.length, 1);
  assert.equal((await open({ version: 1 })).readyState, 1);
  assert.equal(gateways.length, 2);
  assert.deepEqual(ends, []);
});

test('a failed redial reports down, an abandoned one is superseded, and a refusal ends the session', within, async t => {
  const gateway = new Socket();
  const results = [gateway, Object.assign(Error('x'), { transient: true }), null, new Socket(), Object.assign(Error('x'), { refused: 'auth' })];
  const signals = [];
  const { open, relay, ends } = pair(t, ({ signal }) => {
    signals.push(signal);
    const next = results.shift();
    if (next === null) return new Promise(() => {});
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const first = await open({ version: 1 });
  gateway.close();
  await closed(first);
  await assert.rejects(open({ version: 1 }), /before READY/);
  const abandoned = new AbortController();
  const waiting = open({ version: 1, signal: abandoned.signal });
  await turn();
  abandoned.abort();
  await assert.rejects(waiting, /aborted/);
  const live = await open({ version: 1 });
  assert.equal(signals[2].aborted, true);
  live.drop();
  const refusal = assert.rejects(relay, { message: 'Relay session refused: auth', refused: 'auth' });
  await assert.rejects(open({ version: 1 }));
  await refusal;
  assert.equal(ends.at(-1), 'ended');
});

test('the relay itself retries a transient failure before its first line', within, async t => {
  let dials = 0;
  const { open } = pair(t, async () => {
    if (++dials === 1) throw Object.assign(Error('x'), { transient: true });
    return new Socket();
  });
  assert.equal((await open({ version: 1 })).readyState, 1);
  assert.equal(dials, 2);
});

test('an abandoned desktop dial tells the relay to drop its late line', within, async t => {
  const gateways = [];
  let connect;
  const { open, ends } = pair(t, () => {
    gateways.push(new Socket());
    if (gateways.length > 1) return Promise.resolve(gateways.at(-1));
    return new Promise(resolve => { connect = () => resolve(gateways[0]); });
  });
  const abandoned = new AbortController();
  const waiting = open({ version: 1, signal: abandoned.signal });
  await turn();
  abandoned.abort();
  await assert.rejects(waiting, /aborted/);
  await turn();
  connect();
  await turn();
  assert.equal(gateways[0].readyState, 3);
  assert.equal(gateways.length, 1);
  const live = await open({ version: 1 });
  live.send('{"fresh":true}');
  await turn();
  assert.deepEqual(gateways[1].sent, ['{"fresh":true}']);
  assert.deepEqual(ends, []);
});

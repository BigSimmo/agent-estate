import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { bridgeDial, runRelay } from './pc-pipe.mjs';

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

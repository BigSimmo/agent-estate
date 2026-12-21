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
  input.write(wire.subarray(wire.length - 5));
  const desktop = await pending;
  const first = await new Promise(resolve => desktop.addEventListener('message', event => resolve(event.data), { once: true }));
  assert.equal(first, '{"text":"✨"}');
  desktop.close();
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

test('relay closes on gateway framing failure, output backpressure or abort', within, async () => {
  for (const failure of ['gateway', 'backpressure', 'abort']) {
    const input = new PassThrough();
    const output = new PassThrough({ highWaterMark: failure === 'backpressure' ? 1 : 32768 });
    const gateway = new Socket();
    const controller = new AbortController();
    const relay = runRelay(input, output, async () => gateway, controller.signal);
    await turn();
    if (failure === 'gateway') gateway.frame('[]');
    if (failure === 'abort') controller.abort();
    await relay;
    assert.equal(gateway.readyState, 3);
    assert.equal(input.destroyed, true);
  }
});

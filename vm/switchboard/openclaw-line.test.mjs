import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectGateway, readDevice } from './openclaw-line.mjs';
import { pair, reason } from './openclaw-pair.mjs';
import { startGateway } from './test-gateway.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;

test('connects with its own signed device, and matches answers to questions', async t => {
  const gateway = await startGateway(method => {
    if (method === 'agent') return [{ payload: { status: 'accepted' } }, { payload: { status: 'ok' } }];
    if (method === 'bad') return { error: { code: 'NO' }, payload: { status: 'error' } };
    if (method === 'silent') return undefined;
    return { payload: { method } };
  });
  t.after(() => gateway.close());
  const client = await connectGateway({ url: gateway.url, privateKey: key(), token: 'synthetic' });
  assert.deepEqual(gateway.connects[0].scopes, ['operator.read', 'operator.write']);
  assert.deepEqual(gateway.connects[0].auth, { token: 'synthetic' });
  assert.deepEqual(await Promise.all([client.request('a', {}), client.request('b', {})]), [{ method: 'a' }, { method: 'b' }]);
  assert.equal((await client.request('agent', {})).status, 'accepted');
  assert.equal((await client.request('agent', {}, { expectFinal: true })).status, 'ok');
  await assert.rejects(client.request('bad', {}), error => error.code === 'NO' && error.responsePayload.status === 'error' && error.requestSent !== false);
  // A question that left has an unknown end. One that never left has none.
  await assert.rejects(client.request('silent', {}, { timeoutMs: 50 }), error => /timeout/.test(error.message) && error.requestSent !== false);
  const cut = client.request('silent', {});
  gateway.close();
  await assert.rejects(cut, error => /closed/.test(error.message) && error.requestSent !== false);
  await assert.rejects(client.request('a', {}), error => error.requestSent === false);
});

test('refuses wider access, a bad challenge, silence and an unreachable gateway', async t => {
  const device = { privateKey: key(), token: 'synthetic' };
  for (const [auth, ts, expected] of [
    [() => ({ role: 'operator', scopes: ['operator.read', 'operator.write', 'operator.admin'] }), 1, /Unexpected gateway access/],
    [() => ({ role: 'node', scopes: [] }), 1, /Unexpected gateway access/],
    [undefined, 'now', /Invalid challenge/],
  ]) {
    const gateway = await startGateway(() => undefined, { auth, ts });
    t.after(() => gateway.close());
    await assert.rejects(connectGateway({ ...device, url: gateway.url }), expected);
  }
  await assert.rejects(connectGateway({ ...device, url: 'ws://127.0.0.1:9' }), /Gateway closed/);
});

test('a one-time code pairs a new device once, and only its own token is kept', async t => {
  const root = mkdtempSync(join(tmpdir(), 'openclaw-pair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let scopes = ['operator.read', 'operator.write'];
  const gateway = await startGateway(() => undefined, {
    auth: params => ({ role: 'operator', scopes, ...params.auth.bootstrapToken ? { deviceToken: 'own-token' } : {} }),
  });
  t.after(() => gateway.close());
  const file = join(root, 'switchboard', 'openclaw-device.json');
  const bootstrapToken = 'synthetic-one-time-code-000';
  const code = Buffer.from(JSON.stringify({ url: 'ws://elsewhere.invalid', bootstrapToken })).toString('base64url');
  await assert.rejects(pair('nonsense', file, gateway), /^Error: Invalid code$/);
  scopes = ['operator.read'];
  await assert.rejects(pair(code, file, gateway), /Not paired/);
  assert.equal(existsSync(file), false, 'a failed pairing keeps nothing');
  scopes = ['operator.read', 'operator.write'];
  gateway.connects.length = 0;
  const id = await pair(code, file, gateway);
  assert.deepEqual(gateway.connects.map(({ auth }) => auth), [{ bootstrapToken }, { token: 'own-token' }]);
  assert.ok(gateway.connects.every(({ device }) => device.id === id));
  assert.equal(readFileSync(file, 'utf8').includes(bootstrapToken), false);
  assert.equal(readDevice(file).token, 'own-token');
  await assert.rejects(pair(code, file, gateway), /Already paired/);
  writeFileSync(file, JSON.stringify({ url: 'ws://elsewhere.invalid:1', token: 'x' }));
  assert.throws(() => readDevice(file), /Invalid device/);
});

test('a device that must be approved first keeps its key and asks again with the same code', async t => {
  const root = mkdtempSync(join(tmpdir(), 'openclaw-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let refusals = 2;
  let refusal = 'PAIRING_REQUIRED';
  const gateway = await startGateway(() => undefined, {
    refuse: () => refusals-- > 0 ? { error: { code: 'NOT_PAIRED', details: { code: refusal } } } : undefined,
    auth: params => ({ role: 'operator', scopes: params.scopes, ...params.auth.bootstrapToken ? { deviceToken: 'own-token' } : {} }),
  });
  t.after(() => gateway.close());
  const file = join(root, 'device.json');
  const bootstrapToken = 'synthetic-one-time-code-000';
  const code = Buffer.from(JSON.stringify({ bootstrapToken })).toString('base64url');
  const told = [];
  const options = { url: gateway.url, tell: text => told.push(text), everyMs: 5, waitMs: 5_000 };
  const id = await pair(code, file, options);
  assert.deepEqual(gateway.connects.map(({ auth }) => auth), [{ bootstrapToken }, { bootstrapToken }, { bootstrapToken }, { token: 'own-token' }]);
  assert.ok(gateway.connects.every(({ device }) => device.id === id));
  assert.deepEqual(told, [`Waiting for approval of device ${id}`]);
  assert.equal(readDevice(file).token, 'own-token');

  const other = join(root, 'other.json');
  refusals = Infinity;
  await assert.rejects(pair(code, other, { ...options, waitMs: 20 }), /Not approved in time/);
  refusal = 'AUTH_BOOTSTRAP_TOKEN_INVALID';
  const refused = await startGateway(() => undefined, {
    refuse: () => ({ error: { code: 'NOT_PAIRED', details: { code: refusal } } }),
  });
  t.after(() => refused.close());
  await assert.rejects(pair(code, other, { ...options, url: refused.url }), error => error.details.code === refusal);
  assert.equal(refused.connects.length, 1, 'any other refusal is final');
  assert.equal(reason({ details: { code: 'LOOKS_LIKE_A_CODE_BUT_ISNT' } }), 'unexpected error');
  assert.equal(reason({ details: { code: 'secret-code' }, message: `Unexpected token in "${code}"` }), 'unexpected error');

  // During the wait a dropped line is tried again. Wider access, or a refusal without a reason code, ends it.
  for (const [failure, tries] of [
    [new Error('Gateway closed'), 3], [new Error('Unexpected gateway access'), 2],
    [Object.assign(new Error('Gateway refused'), { code: 'INVALID_REQUEST' }), 2],
  ]) {
    let count = 0;
    const connect = async (_, { connectTimeoutMs }) => {
      assert.ok(connectTimeoutMs > 0 && connectTimeoutMs <= 1_000, 'a try never outlasts the time that is left');
      count += 1;
      if (count === 2) throw failure;
      throw Object.assign(new Error('Gateway refused'), { details: { code: count === 1 ? 'PAIRING_REQUIRED' : 'AUTH_EXPIRED' } });
    };
    await assert.rejects(pair(code, other, { url: gateway.url, connect, everyMs: 5, waitMs: 1_000 }));
    assert.equal(count, tries, failure.message);
  }
  assert.equal(existsSync(other), false);
});

test('no try starts after the time is up, however late the program wakes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let tries = 0;
  const told = [];
  const connect = async () => {
    tries += 1;
    t.mock.timers.setTime(1_000_000 + 5_000);
    throw Object.assign(new Error('Gateway refused'), { details: { code: 'PAIRING_REQUIRED' } });
  };
  const code = Buffer.from(JSON.stringify({ bootstrapToken: 'synthetic-one-time-code-000' })).toString('base64url');
  await assert.rejects(pair(code, join(tmpdir(), 'never-written.json'), { connect, tell: text => told.push(text), everyMs: 1, waitMs: 1_000 }), /Not approved in time/);
  assert.equal(tries, 1);
  assert.equal(told.length, 1);
  assert.match(told[0], /^If device [0-9a-f]{64} is approved later, remove it$/);
});

test('a late approval after the deadline is closed and refused, and missing scopes fail cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'openclaw-late-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  const file = join(root, 'device.json');
  const code = Buffer.from(JSON.stringify({ bootstrapToken: 'synthetic-one-time-code-000' })).toString('base64url');
  let stopped = 0;
  let tries = 0;
  const told = [];
  const lateConnect = async () => {
    tries += 1;
    t.mock.timers.setTime(2_000_000 + 2_000);
    return {
      hello: { type: 'hello-ok', auth: { role: 'operator', deviceToken: 'late-token', scopes: ['operator.read', 'operator.write'] } },
      async stop() { stopped += 1; },
    };
  };
  await assert.rejects(pair(code, file, { connect: lateConnect, tell: text => told.push(text), waitMs: 1_000 }), /Not approved in time/);
  assert.deepEqual([tries, stopped, existsSync(file)], [1, 1, false]);
  assert.equal(told.length, 1);
  assert.match(told[0], /^If device [0-9a-f]{64} is approved later, remove it$/);

  t.mock.timers.setTime(2_000_000);
  stopped = 0;
  const noScopes = async () => ({
    hello: { type: 'hello-ok', auth: { role: 'operator', deviceToken: 'tok' } },
    async stop() { stopped += 1; },
  });
  await assert.rejects(pair(code, file, { connect: noScopes, waitMs: 1_000 }), /^Error: Not paired$/);
  assert.deepEqual([stopped, existsSync(file)], [1, false]);

  // A first-attempt timeout before the overall deadline fails as Gateway timeout; a deadline-clamped or expired one is Not approved in time.
  let earlyTries = 0;
  await assert.rejects(pair(code, file, {
    connect: async () => { earlyTries += 1; throw new Error('Gateway timeout'); },
    waitMs: 60_000,
  }), /^Error: Gateway timeout$/);
  assert.equal(earlyTries, 1);
  for (const [waitMs, elapsed] of [[1_000, 999], [60_000, 60_000]]) {
    t.mock.timers.setTime(2_000_000);
    const expiredTold = [];
    let count = 0;
    await assert.rejects(pair(code, file, {
      connect: async () => { count += 1; t.mock.timers.setTime(2_000_000 + elapsed); throw new Error('Gateway timeout'); },
      tell: text => expiredTold.push(text),
      waitMs,
    }), /^Error: Not approved in time$/);
    assert.equal(count, 1);
    assert.equal(expiredTold.length, 1);
    assert.match(expiredTold[0], /^If device [0-9a-f]{64} is approved later, remove it$/);
  }

  const cli = fileURLToPath(new URL('./openclaw-pair.mjs', import.meta.url));
  for (const input of ['not-valid-secret-code-12345', 'a'.repeat(9000)]) {
    const run = spawnSync(process.execPath, [cli, file], { input, encoding: 'utf8', timeout: 5_000 });
    assert.deepEqual([run.status, run.stdout, run.stderr], [1, 'Not paired: Invalid code\n', '']);
  }
});

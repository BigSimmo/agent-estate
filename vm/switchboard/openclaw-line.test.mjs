import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectGateway, readDevice } from './openclaw-line.mjs';
import { pair } from './openclaw-pair.mjs';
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
  await assert.rejects(pair('nonsense', file, gateway));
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

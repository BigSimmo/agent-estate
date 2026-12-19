import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authorizeLocalRequest, readClientToken } from './paperclip-mcp-http.mjs';

test('local MCP validates authority and bearer on every session request', () => {
  const token = randomBytes(32).toString('base64url');
  const host = '127.0.0.1:3101';
  const check = (headers, method = 'POST', url = '/mcp') =>
    authorizeLocalRequest({ method, url, rawHeaders: [], headers: { host, authorization: 'Bearer ' + token, ...headers } }, 3101, token);
  assert.equal(check({}), 200);
  assert.equal(check({ host: 'localhost:3101', origin: 'http://localhost:3101' }), 200);
  assert.equal(check({ host: 'other.invalid:3101' }), 403);
  assert.equal(check({ host: 'localhost:3102' }), 403);
  assert.equal(check({ origin: 'https://other.invalid' }), 403);
  assert.equal(check({ origin: 'null' }), 403);
  assert.equal(check({ authorization: undefined }, 'GET', '/health'), 200);
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal(check({ authorization: undefined, 'mcp-session-id': 'fixture' }, method), 401);
    assert.equal(check({ authorization: 'Bearer ' + (token[0] === 'a' ? 'b' : 'a') + token.slice(1) }, method), 401);
  }
  assert.throws(() => readClientToken(''), /TOKEN_FILE/);
});

test('authenticated requests discard client-supplied agent identity', () => {
  const token = randomBytes(32).toString('base64url');
  const host = 'localhost:3101';
  const authorization = `Bearer ${token}`;
  const req = {
    method: 'POST',
    url: '/mcp',
    headers: { host, authorization, 'x-paperclip-agent-id': 'fixture-one, fixture-two' },
    rawHeaders: [
      'Host', host,
      'X-Paperclip-Agent-Id', 'fixture-one',
      'Authorization', authorization,
      'x-paperclip-agent-id', 'fixture-two',
    ],
  };
  assert.equal(authorizeLocalRequest(req, 3101, token), 200);
  assert.deepEqual(req.headers, { host, authorization });
  assert.deepEqual(req.rawHeaders, ['Host', host, 'Authorization', authorization]);
});

test('readClientToken reads a valid dedicated token file and the local bearer is accepted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-mcp-token-'));
  const file = join(dir, 'client-token');
  const fixtureToken = 'fixture-client-token-AAAAAAAAAAAAAAAAAAAAAAAA_0123';
  const savedKey = process.env.PAPERCLIP_API_KEY;
  try {
    writeFileSync(file, `${fixtureToken}\n`, { mode: 0o600 });
    delete process.env.PAPERCLIP_API_KEY;
    const token = readClientToken(file);
    assert.equal(token, fixtureToken);
    const req = {
      method: 'POST',
      url: '/mcp',
      headers: { host: '127.0.0.1:3101', authorization: `Bearer ${token}` },
      rawHeaders: ['Host', '127.0.0.1:3101', 'Authorization', `Bearer ${token}`],
    };
    assert.equal(authorizeLocalRequest(req, 3101, token), 200);
  } finally {
    if (savedKey === undefined) delete process.env.PAPERCLIP_API_KEY;
    else process.env.PAPERCLIP_API_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readClientToken refuses a token file whose value equals PAPERCLIP_API_KEY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-mcp-token-'));
  const file = join(dir, 'client-token');
  const fixtureKey = 'fixture-upstream-key-BBBBBBBBBBBBBBBBBBBBBBBBBBBB_4567';
  const savedKey = process.env.PAPERCLIP_API_KEY;
  try {
    writeFileSync(file, `${fixtureKey}\n`, { mode: 0o600 });
    process.env.PAPERCLIP_API_KEY = fixtureKey;
    assert.throws(() => readClientToken(file), /dedicated random base64url client token/);
  } finally {
    if (savedKey === undefined) delete process.env.PAPERCLIP_API_KEY;
    else process.env.PAPERCLIP_API_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

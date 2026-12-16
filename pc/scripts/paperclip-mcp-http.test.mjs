import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { localRequestStatus, readClientToken } from './paperclip-mcp-http.mjs';

test('local MCP validates authority and bearer on every session request', () => {
  const token = randomBytes(32).toString('base64url');
  const host = '127.0.0.1:3101';
  const check = (headers, method = 'POST', url = '/mcp') =>
    localRequestStatus({ method, url, headers: { host, authorization: 'Bearer ' + token, ...headers } }, 3101, token);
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

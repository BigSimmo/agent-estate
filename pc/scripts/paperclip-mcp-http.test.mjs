import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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

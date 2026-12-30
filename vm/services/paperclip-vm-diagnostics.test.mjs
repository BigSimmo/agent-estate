import test from 'node:test';
import assert from 'node:assert/strict';
import { authorized, createDiagnosticsServer, redact } from './paperclip-vm-diagnostics.mjs';

test('redacts secrets and keys from excerpts', () => {
  assert.equal(redact('AGE-SECRET-KEY-1TESTKEYVALUE').includes('AGE-SECRET-KEY-'), false);
  assert.match(redact('Authorization Bearer abc.def'), /redacted/);
});

test('diagnostics require the existing credential and stay GET-only', async () => {
  const key = 'test-diagnostics-key';
  const server = createDiagnosticsServer({ key, collect: () => ({ ok: true, bootTime: 't', recentRuns: [] }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const denied = await fetch(`${base}/diagnostics`);
    assert.equal(denied.status, 401);
    const ok = await fetch(`${base}/diagnostics`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    const post = await fetch(`${base}/diagnostics`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
    assert.equal(post.status, 405);
    assert.equal(authorized({ headers: { authorization: `Bearer ${key}` } }, key), true);
    assert.equal(authorized({ headers: { authorization: 'Bearer wrong' } }, key), false);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

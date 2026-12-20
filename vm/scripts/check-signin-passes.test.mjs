import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { CHECKS, reachedPaperclip, runChecks } from './check-signin-passes.mjs';

test('only an answer from Paperclip itself counts as a pass', () => {
  assert.ok(reachedPaperclip(400, '{"error":"invalid_grant"}'));
  assert.ok(reachedPaperclip(401, '{"code":"INVALID_EMAIL_OR_PASSWORD"}'));
  for (const [status, text] of [
    [415, '{"error":"json_required"}'], [422, '{"error":"phi_blocked"}'], [400, '{"error":"invalid_json"}'],
    [423, '{"error":"estop_active"}'], [502, '{"error":"upstream_error"}'], [200, '{}'], [302, ''], [0, 'timeout'],
  ]) assert.equal(reachedPaperclip(status, text), false, `${status} ${text}`);
});

test('a proxy refusal on one sign-in fails only that check', async (t) => {
  const server = createServer((req, res) => {
    req.resume();
    const refused = req.url === '/mcp/oauth/token';
    res.writeHead(refused ? 415 : 401).end(refused ? '{"error":"json_required"}' : '{"error":"invalid"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const results = await runChecks(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(results.map((r) => r.ok), CHECKS.map(([, path]) => path !== '/mcp/oauth/token'));
});

#!/usr/bin/env node
// Checks that sign-ins get past the guard proxy and reach Paperclip. Sends made-up credentials only: Paperclip's own
// "wrong credentials" answer is a pass, and a refusal by the proxy is a failure. Run after every guard proxy change.
// Usage: node check-signin-passes.mjs [base URL, default http://127.0.0.1:3101]
import { pathToFileURL } from 'node:url';

const PROXY_ERRORS = /json_required|json_object_required|invalid_json|_blocked|estop_active|guard_proxy_error|upstream_error/;
const form = 'application/x-www-form-urlencoded';
const token = 'grant_type=refresh_token&refresh_token=made-up&client_id=made-up';

export const CHECKS = [
  ['claude renewal', '/mcp/oauth/token', form, token],
  ['dot renewal', '/mcp/runner/oauth/token', form, token],
  ['web login', '/api/auth/sign-in/email', 'application/json',
    JSON.stringify({ email: 'nobody@example.invalid', password: 'made-up-value' })],
];

export function reachedPaperclip(status, text) {
  return (status === 400 || status === 401) && !PROXY_ERRORS.test(text);
}

export async function runChecks(base) {
  const results = [];
  for (const [name, path, type, body] of CHECKS) {
    let status = 0;
    let text = '';
    try {
      const res = await fetch(base + path, {
        method: 'POST', headers: { 'content-type': type, origin: new URL(base).origin }, body,
        redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      text = err.message;
    }
    results.push({ name, ok: reachedPaperclip(status, text), status, text: text.slice(0, 160) });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await runChecks((process.argv[2] || 'http://127.0.0.1:3101').replace(/\/$/, ''));
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.status} ${r.text}`);
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

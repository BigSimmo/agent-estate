#!/usr/bin/env node
// Checks that sign-ins get past the guard proxy and reach Paperclip. Sends made-up credentials only: Paperclip's own
// refusal is a pass, and a refusal by the proxy is a failure. Run on the VM after every guard proxy change.
// Usage: node check-signin-passes.mjs   Exit 0 = pass, 1 = fail (undo the change), 2 = could not check (ESTOP is on).
import { pathToFileURL } from 'node:url';

const PROXY_ERRORS = /json_required|json_object_required|invalid_json|_blocked|estop_active|guard_proxy_error|upstream_error/;
const form = 'application/x-www-form-urlencoded';
const token = 'grant_type=refresh_token&refresh_token=made-up&client_id=made-up';
// A made-up resource, so Paperclip refuses the device request before it looks up the client or makes a code.
const resource = 'resource=https%3A%2F%2Fexample.invalid%2Fmcp%2Fpaperclip';
const device = `client_id=made-up&${resource}&scope=paperclip%3Aread`;
const devicePoll = 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=made-up' +
  `&client_id=made-up&${resource}`;

export const CHECKS = [
  ['claude renewal', '/mcp/oauth/token', form, token],
  ['dot renewal', '/mcp/runner/oauth/token', form, token],
  ['device sign-in', '/mcp/oauth/device_authorization', form, device],
  ['device sign-in poll', '/mcp/oauth/token', form, devicePoll],
  ['web login', '/api/auth/sign-in/email', 'application/json',
    JSON.stringify({ email: 'nobody@example.invalid', password: 'made-up-value' })],
];

export function reachedPaperclip(status, text) {
  if (PROXY_ERRORS.test(text)) return false;
  // 403 INVALID_ORIGIN is Paperclip's login refusing this script's local address; 429 is its rate limit.
  return status === 400 || status === 401 || status === 429 || (status === 403 && /INVALID_ORIGIN/.test(text));
}

/** True only for the guard proxy itself, so checking Paperclip directly by mistake cannot pass. */
export async function isGuardProxy(base) {
  try {
    const res = await fetch(`${base}/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    return (await res.json()).service === 'paperclip-guard-proxy';
  } catch {
    return false;
  }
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
  const base = (process.argv[2] || 'http://127.0.0.1:3101').replace(/\/$/, '');
  if (!await isGuardProxy(base)) {
    console.log(`FAIL  ${base} did not answer as the guard proxy`);
    process.exit(1);
  }
  const results = await runChecks(base);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.status} ${r.text}`);
  if (results.some((r) => r.status === 423)) {
    console.log('ESTOP is on, so sign-ins could not be checked. Run this again once Josh clears it.');
    process.exitCode = 2;
  } else {
    process.exitCode = results.every((r) => r.ok) ? 0 : 1;
  }
}

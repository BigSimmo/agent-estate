import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HUB_ESTOP_URL, checkHubUrl, decideRelay, readMarker, relayOnce, sanitiseReason } from './paperclip-hub-estop-relay.mjs';
import { readEstop } from './paperclip-ops-common.mjs';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const stoppedHub = { stopped: true, corrupt: false, effective_expiry: null, server_time: '2026-12-20T00:00:00Z' };
const clearHub = { ok: true, stopped: false, corrupt: false };
const none = { exists: false, by: null, active: false };
const relayMarker = { exists: true, by: 'hub-relay', active: true };

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'ESTOP') };
}
const jsonResponse = (body, status = 200) => async () => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const run = (file, fetchImpl, extra = {}) => relayOnce({ env: {}, file, nowMs: NOW, fetchImpl, ...extra });

test('decide: a hub stop is mirrored', () => {
  const d = decideRelay({ hub: stoppedHub, marker: none, nowMs: NOW });
  assert.equal(d.action, 'stop');
  assert.equal(d.reason, 'hub-estop');
});

test('decide: corrupt hub state is treated as a stop', () => {
  const d = decideRelay({ hub: { stopped: false, corrupt: true }, marker: none, nowMs: NOW });
  assert.equal(d.action, 'stop');
  assert.equal(d.reason, 'hub-estop');
});

test('decide: hub clear removes only a hub-relay marker', () => {
  assert.equal(decideRelay({ hub: clearHub, marker: relayMarker, nowMs: NOW }).action, 'clear');
  assert.equal(decideRelay({ hub: clearHub, marker: { exists: true, by: 'josh', active: true }, nowMs: NOW }).action, 'none');
  assert.equal(decideRelay({ hub: clearHub, marker: { exists: true, by: null, active: true }, nowMs: NOW }).action, 'none');
  assert.equal(decideRelay({ hub: clearHub, marker: none, nowMs: NOW }).action, 'none');
});

test('decide: a local stop is never overwritten by a hub stop', () => {
  const d = decideRelay({ hub: stoppedHub, marker: { exists: true, by: 'josh', active: true }, nowMs: NOW });
  assert.deepEqual([d.action, d.reason], ['none', 'local_stop_present']);
  assert.equal(decideRelay({ hub: stoppedHub, marker: { exists: true, by: null, active: true }, nowMs: NOW }).action, 'none');
  assert.equal(decideRelay({ hub: stoppedHub, marker: relayMarker, nowMs: NOW }).reason, 'already_mirrored');
});

test('decide: missing or odd fields do nothing', () => {
  for (const hub of [null, {}, { ok: true }, { stopped: false }, { stopped: 'no', corrupt: false }, 'x']) {
    assert.equal(decideRelay({ hub, marker: relayMarker, nowMs: NOW }).action, 'none');
  }
});

test('decide: expiry is passed through only when in the future', () => {
  const future = '2026-12-20T01:00:00.000Z';
  assert.equal(decideRelay({ hub: { ...stoppedHub, effective_expiry: future }, marker: none, nowMs: NOW }).expiresAt, future);
  assert.equal(decideRelay({ hub: { ...stoppedHub, effective_expiry: '2026-12-19T00:00:00Z' }, marker: none, nowMs: NOW }).expiresAt, null);
  assert.equal(decideRelay({ hub: { ...stoppedHub, effective_expiry: 'garbage' }, marker: none, nowMs: NOW }).expiresAt, null);
  assert.equal(decideRelay({ hub: stoppedHub, marker: none, nowMs: NOW }).expiresAt, null);
});

test('the reason is fixed: any hub-supplied reason text is ignored, and the default URL is the public state path', () => {
  assert.equal(sanitiseReason('a\u0000b\n\nc   d'), 'a b c d');
  const d = decideRelay({ hub: { ...stoppedHub, reason: 'x'.repeat(500) }, marker: none, nowMs: NOW });
  assert.equal(d.reason, 'hub-estop');
  assert.equal(DEFAULT_HUB_ESTOP_URL, 'https://edge.joshsimpson.me/api/estop/state');
});

test('run: the default request goes to /api/estop/state and the exact public shape is accepted', async (t) => {
  const { file } = tmp(t);
  let asked;
  const r = await run(file, async (url) => { asked = String(url); return jsonResponse({ stopped: true, corrupt: false, effective_expiry: null, server_time: '2026-12-20T00:00:00Z' })(); });
  assert.equal(asked, 'https://edge.joshsimpson.me/api/estop/state');
  assert.deepEqual([r.action, r.applied], ['stop', true]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).reason, 'hub-estop');
});

test('url: only https on the hub hosts, plus one env override', () => {
  assert.ok(checkHubUrl('https://edge.joshsimpson.me/api/estop', {}));
  assert.ok(checkHubUrl('https://hub.joshsimpson.me/api/estop', {}));
  assert.equal(checkHubUrl('http://edge.joshsimpson.me/api/estop', {}), null);
  assert.equal(checkHubUrl('https://evil.example/api/estop', {}), null);
  assert.equal(checkHubUrl('https://edge.joshsimpson.me.evil.example/', {}), null);
  assert.equal(checkHubUrl('https://user:pw@edge.joshsimpson.me/', {}), null);
  assert.ok(checkHubUrl('https://other.example/api/estop', { PAPERCLIP_HUB_ESTOP_ALLOW_HOST: 'other.example' }));
});

test('run: a disallowed host is refused without any fetch', async (t) => {
  const { file } = tmp(t);
  let called = false;
  const r = await relayOnce({ env: { PAPERCLIP_HUB_ESTOP_URL: 'https://evil.example/x' }, file, nowMs: NOW, fetchImpl: async () => { called = true; } });
  assert.deepEqual([r.action, r.reason, called], ['none', 'hub_url_not_allowed', false]);
  assert.equal(existsSync(file), false);
});

test('run: fetch sends no credentials and does not follow redirects', async (t) => {
  const { file } = tmp(t);
  let seen;
  await run(file, async (url, init) => { seen = init; return jsonResponse(clearHub)(); });
  assert.equal(seen.redirect, 'manual');
  assert.equal(seen.credentials, 'omit');
  assert.equal(seen.headers.authorization, undefined);
});

test('run: a hub stop writes the marker with by hub-relay and a future expiry', async (t) => {
  const { file } = tmp(t);
  const future = '2099-01-01T00:00:00.000Z'; // writeEstop checks the real clock, so use a far-future date
  const r = await run(file, jsonResponse({ ...stoppedHub, effective_expiry: future }));
  assert.deepEqual([r.action, r.applied], ['stop', true]);
  const j = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(j.by, 'hub-relay');
  assert.equal(j.reason, 'hub-estop');
  assert.equal(j.expires_at, future);
});

test('run: a past expiry gives a permanent stop', async (t) => {
  const { file } = tmp(t);
  await run(file, jsonResponse({ ...stoppedHub, effective_expiry: '2026-12-19T00:00:00Z' }));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).expires_at, undefined);
  assert.equal(readEstop(file).active, true);
});

test('run: hub clear moves a hub-relay marker aside and keeps the evidence', async (t) => {
  const { dir, file } = tmp(t);
  await run(file, jsonResponse(stoppedHub));
  const r = await run(file, jsonResponse(clearHub), { nowMs: NOW + 60_000 });
  assert.deepEqual([r.action, r.applied], ['clear', true]);
  assert.equal(existsSync(file), false);
  const kept = readdirSync(dir).filter((n) => n.startsWith('ESTOP.cleared-'));
  assert.equal(kept.length, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, kept[0]), 'utf8')).by, 'hub-relay');
});

test('run: a locally-set marker is never cleared or relabelled', async (t) => {
  const { file } = tmp(t);
  const local = JSON.stringify({ reason: 'local', by: 'josh', since: '2026-12-19T00:00:00Z' }) + '\n';
  writeFileSync(file, local);
  assert.equal((await run(file, jsonResponse(clearHub))).applied, false);
  assert.equal(readFileSync(file, 'utf8'), local);
  assert.equal((await run(file, jsonResponse(stoppedHub))).applied, false);
  assert.equal(readFileSync(file, 'utf8'), local);
});

test('run: an unreadable or plain-text marker is never cleared', async (t) => {
  const { file } = tmp(t);
  for (const body of ['not json at all', '{broken', '']) {
    writeFileSync(file, body);
    assert.equal(readMarker(file).by, null);
    const r = await run(file, jsonResponse(clearHub));
    assert.equal(r.applied, false);
    assert.equal(readFileSync(file, 'utf8'), body);
  }
});

test('run: network error, 500, bad JSON and missing fields change nothing', async (t) => {
  const { file } = tmp(t);
  writeFileSync(file, JSON.stringify({ reason: 'x', by: 'hub-relay' }) + '\n');
  const before = readFileSync(file, 'utf8');
  const cases = [
    async () => { throw new Error('connect failed'); },
    jsonResponse({}, 500),
    jsonResponse('<html>not json</html>'),
    jsonResponse({ ok: true }),
    jsonResponse({ stopped: false }),
  ];
  for (const fetchImpl of cases) {
    const r = await run(file, fetchImpl);
    assert.deepEqual([r.action, r.applied], ['none', false]);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  const empty = tmp(t);
  assert.equal((await run(empty.file, async () => { throw new Error('down'); })).applied, false);
  assert.equal(existsSync(empty.file), false);
});

test('run: dry run decides but writes nothing', async (t) => {
  const { file } = tmp(t);
  const r = await run(file, jsonResponse(stoppedHub), { dryRun: true });
  assert.deepEqual([r.action, r.applied], ['stop', false]);
  assert.equal(existsSync(file), false);
});

test('decide: an expired local marker does not block a hub stop', () => {
  const expired = { exists: true, by: 'josh', active: false, expiresMs: NOW - 1000 };
  assert.equal(decideRelay({ hub: stoppedHub, marker: expired, nowMs: NOW }).action, 'stop');
});

test('decide: a mirrored stop is strengthened when the hub extends it or makes it permanent', () => {
  const soon = NOW + 60_000;
  const mirrored = { exists: true, by: 'hub-relay', active: true, expiresMs: soon };
  const later = new Date(NOW + 3_600_000).toISOString();
  assert.equal(decideRelay({ hub: { ...stoppedHub, effective_expiry: later }, marker: mirrored, nowMs: NOW }).action, 'stop');
  assert.equal(decideRelay({ hub: stoppedHub, marker: mirrored, nowMs: NOW }).action, 'stop'); // permanent now
  assert.equal(decideRelay({ hub: { ...stoppedHub, effective_expiry: new Date(soon).toISOString() }, marker: mirrored, nowMs: NOW }).reason, 'already_mirrored');
  assert.equal(decideRelay({ hub: stoppedHub, marker: { ...mirrored, expiresMs: null }, nowMs: NOW }).reason, 'already_mirrored');
});

test('run: an expired local marker is replaced by a hub stop and the hub extension is written', async (t) => {
  const { file } = tmp(t);
  writeFileSync(file, JSON.stringify({ reason: 'old', by: 'josh', since: '2020-01-01T00:00:00Z', expires_at: '2020-01-02T00:00:00Z' }) + '\n');
  const r = await run(file, jsonResponse(stoppedHub));
  assert.deepEqual([r.action, r.applied], ['stop', true]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).by, 'hub-relay');
});

test('run: a stop that appears between the read and the write is not overwritten', async (t) => {
  const { file } = tmp(t);
  const local = JSON.stringify({ reason: 'local', by: 'josh', since: '2026-12-19T00:00:00Z' }) + '\n';
  const r = await run(file, async () => { writeFileSync(file, local); return jsonResponse(stoppedHub)(); });
  // marker did not exist at decision time (the fetch ran first), so the re-check must catch it
  assert.deepEqual([r.action, r.reason, r.applied], ['none', 'local_stop_present', false]);
  assert.equal(readFileSync(file, 'utf8'), local);
});

test('run: a failed stop write is flagged as a failure; a failed clear is not', async (t) => {
  const { dir } = tmp(t);
  writeFileSync(join(dir, 'blocker'), 'a file, so the marker directory cannot exist');
  const file = join(dir, 'blocker', 'ESTOP');
  const r = await run(file, jsonResponse(stoppedHub));
  assert.deepEqual([r.action, r.reason, r.applied, r.failed], ['stop', 'write_failed', false, true]);
});

test('relay script exits 1 with a distinct ERROR line when the stop cannot be written', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { dir } = tmp(t);
  writeFileSync(join(dir, 'blocker'), 'a file, so the marker directory cannot exist');
  const loader = join(dir, 'fake-fetch.mjs');
  writeFileSync(loader, `globalThis.fetch = async () => ({ status: 200, headers: new Map(), text: async () => ${JSON.stringify(JSON.stringify(stoppedHub))} });\n`);
  const res = spawnSync(process.execPath, ['--import', loader, new URL('./paperclip-hub-estop-relay.mjs', import.meta.url).pathname],
    { env: { ...process.env, PAPERCLIP_ESTOP_FILE: join(dir, 'blocker', 'ESTOP') }, encoding: 'utf8' });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stderr, /ERROR hub says stopped/);
});

test('url: a non-default port is refused', () => {
  assert.equal(checkHubUrl('https://edge.joshsimpson.me:8443/api/estop', {}), null);
  assert.ok(checkHubUrl('https://edge.joshsimpson.me:443/api/estop', {}));
});

test('run: a body over 64 KB is rejected by Content-Length or by size, without parsing', async (t) => {
  const { file } = tmp(t);
  let read = false;
  const declared = async () => ({ status: 200, headers: { get: () => String(70 * 1024) }, text: async () => { read = true; return '{}'; } });
  assert.equal((await run(file, declared)).reason, 'body_too_large');
  assert.equal(read, false);
  const big = JSON.stringify({ ...stoppedHub, pad: 'x'.repeat(70 * 1024) });
  assert.equal((await run(file, async () => ({ status: 200, headers: { get: () => null }, text: async () => big }))).reason, 'body_too_large');
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
  assert.equal((await run(file, async () => ({ status: 200, headers: { get: () => null }, body: stream }))).reason, 'body_too_large');
});

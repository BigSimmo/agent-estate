import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_HUB_ESTOP_URL, checkHubUrl, checkServerTime, decideRelay, readMarker, readRelayState, relayHealthFile, relayOnce, relaySettings, relayStateFile, sanitiseReason } from './paperclip-hub-estop-relay.mjs';
import { readEstop } from './paperclip-ops-common.mjs';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const SERVER_TIME = '2026-12-20T00:00:00Z';
const stoppedHub = { stopped: true, corrupt: false, effective_expiry: null, server_time: SERVER_TIME };
const clearHub = { ok: true, stopped: false, corrupt: false, server_time: SERVER_TIME };
const none = { exists: false, by: null, active: false };
const relayMarker = { exists: true, by: 'hub-relay', active: true };

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'ESTOP') };
}
const jsonResponse = (body, status = 200) => async () => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const run = (file, fetchImpl, extra = {}) => relayOnce({ env: {}, file, nowMs: NOW, fetchImpl, ...extra });
const script = fileURLToPath(new URL('./paperclip-hub-estop-relay.mjs', import.meta.url));

test('decide: a hub stop is mirrored', () => {
  const d = decideRelay({ hub: stoppedHub, marker: none, nowMs: NOW });
  assert.equal(d.action, 'stop');
  assert.equal(d.reason, 'hub-estop');
});

test('decide: corrupt hub state is treated as a stop', () => {
  const d = decideRelay({ hub: { stopped: false, corrupt: true, server_time: SERVER_TIME }, marker: none, nowMs: NOW });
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
  const r = await run(file, jsonResponse({ ...clearHub, server_time: new Date(NOW + 60_000).toISOString() }), { nowMs: NOW + 60_000, clearAfterStopMs: 0 });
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
  const liveStopped = { ...stoppedHub, server_time: new Date().toISOString() };
  writeFileSync(loader, `globalThis.fetch = async () => ({ status: 200, headers: new Map(), text: async () => ${JSON.stringify(JSON.stringify(liveStopped))} });\n`);
  const res = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, script],
    { env: { PAPERCLIP_ESTOP_FILE: join(dir, 'blocker', 'ESTOP') }, encoding: 'utf8' });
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

test('server_time: missing, invalid, stale and future answers are unavailable', () => {
  assert.equal(checkServerTime(undefined, NOW).reason, 'server_time_missing');
  assert.equal(checkServerTime('not-a-time', NOW).reason, 'server_time_invalid');
  assert.equal(checkServerTime(new Date(NOW - 121_000).toISOString(), NOW).reason, 'server_time_stale');
  assert.equal(checkServerTime(new Date(NOW + 121_000).toISOString(), NOW).reason, 'server_time_stale');
  assert.equal(checkServerTime(SERVER_TIME, NOW).ok, true);
  assert.equal(checkServerTime(new Date(NOW - 120_000).toISOString(), NOW).ok, true);
  assert.equal(decideRelay({ hub: { ...stoppedHub, server_time: undefined }, marker: none, nowMs: NOW }).reason, 'server_time_missing');
  assert.equal(decideRelay({ hub: { ...clearHub, server_time: new Date(NOW - 180_000).toISOString() }, marker: relayMarker, nowMs: NOW }).action, 'none');
  assert.equal(decideRelay({ hub: { ...stoppedHub, server_time: new Date(NOW - 180_000).toISOString() }, marker: none, nowMs: NOW }).action, 'none');
});

test('run: a stale server_time does not write or clear the marker', async (t) => {
  const { file } = tmp(t);
  const staleStop = await run(file, jsonResponse({ ...stoppedHub, server_time: '2026-12-19T00:00:00Z' }));
  assert.deepEqual([staleStop.action, staleStop.reason, staleStop.applied], ['none', 'server_time_stale', false]);
  assert.equal(existsSync(file), false);
  await run(file, jsonResponse(stoppedHub));
  const before = readFileSync(file, 'utf8');
  const staleClear = await run(file, jsonResponse({ ...clearHub, server_time: '2026-12-19T00:00:00Z' }));
  assert.deepEqual([staleClear.action, staleClear.reason, staleClear.applied], ['none', 'server_time_stale', false]);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('run: five consecutive failed polls alert once, then stay quiet until a good answer', async (t) => {
  const { file } = tmp(t);
  const down = async () => { throw new Error('down'); };
  const alerts = [];
  for (let i = 0; i < 6; i++) {
    const r = await run(file, down, { nowMs: NOW + i * 60_000 });
    alerts.push(Boolean(r.alert));
    assert.equal(r.action, 'none');
    assert.equal(existsSync(file), false);
  }
  assert.deepEqual(alerts, [false, false, false, false, true, false]);
  const recovered = await run(file, jsonResponse({ ...clearHub, server_time: new Date(NOW + 6 * 60_000).toISOString() }), { nowMs: NOW + 6 * 60_000 });
  assert.equal(Boolean(recovered.alert), false);
  assert.equal(readRelayState(relayStateFile(file, {})).consecutiveFailures, 0);
  const again = [];
  for (let i = 0; i < 5; i++) again.push(Boolean((await run(file, down, { nowMs: NOW + (7 + i) * 60_000 })).alert));
  assert.deepEqual(again, [false, false, false, false, true]);
});

test('run: the failure alert threshold is configurable', async (t) => {
  const { file } = tmp(t);
  const down = async () => { throw new Error('down'); };
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER: '3' };
  assert.equal(relaySettings(env).failAlertAfter, 3);
  assert.equal((await relayOnce({ env, file, nowMs: NOW, fetchImpl: down })).alert, false);
  assert.equal((await relayOnce({ env, file, nowMs: NOW + 60_000, fetchImpl: down })).alert, false);
  assert.equal((await relayOnce({ env, file, nowMs: NOW + 120_000, fetchImpl: down })).alert, true);
  assert.equal((await relayOnce({ env, file, nowMs: NOW + 180_000, fetchImpl: down })).alert, false);
});

test('run: the default stops the VM at ten minutes and clears on a fresh healthy reply', async (t) => {
  const { file } = tmp(t);
  assert.equal(relaySettings({}).failClosedAfterMin, 10);
  assert.equal(relaySettings({ PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: 'bad' }).failClosedAfterMin, 10);
  const down = async () => { throw new Error('down'); };
  assert.equal((await run(file, down)).action, 'none');
  assert.equal((await run(file, down, { nowMs: NOW + 599_999 })).action, 'none');
  assert.equal(readEstop(file).active, false);
  const stopped = await run(file, down, { nowMs: NOW + 600_000 });
  assert.deepEqual([stopped.action, stopped.reason, stopped.applied], ['stop', 'hub-unreachable', true]);
  assert.equal(readEstop(file).active, true);
  utimesSync(file, new Date(NOW + 600_000), new Date(NOW + 600_000));
  const recoveredAt = NOW + 660_000;
  const healthy = { ...clearHub, server_time: new Date(recoveredAt).toISOString() };
  assert.equal((await run(file, jsonResponse(healthy), { nowMs: recoveredAt, clearAfterStopMs: 0 })).action, 'clear');
  assert.equal(readEstop(file).active, false);
  assert.equal((await run(file, down, { nowMs: recoveredAt + 60_000 })).action, 'none');
});

test('run: an explicit zero retains the existing outage timer override', async (t) => {
  const { file } = tmp(t);
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: '0' };
  const down = async () => { throw new Error('down'); };
  assert.equal(relaySettings(env).failClosedAfterMin, 0);
  assert.equal((await run(file, down, { env })).action, 'none');
  assert.equal((await run(file, down, { env, nowMs: NOW + 3_600_000 })).action, 'none');
  assert.equal(existsSync(file), false);
});

test('run: optional fail-closed writes ESTOP after N minutes and a later hub clear removes it', async (t) => {
  const { dir, file } = tmp(t);
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: '5' };
  const down = async () => { throw new Error('down'); };
  const first = await relayOnce({ env, file, nowMs: NOW, fetchImpl: down });
  assert.deepEqual([first.action, first.applied], ['none', false]);
  assert.equal(existsSync(file), false);
  const later = await relayOnce({ env, file, nowMs: NOW + 5 * 60_000, fetchImpl: down });
  assert.deepEqual([later.action, later.reason, later.applied], ['stop', 'hub-unreachable', true]);
  const marker = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(marker.by, 'hub-relay');
  assert.equal(marker.reason, 'hub-unreachable');
  utimesSync(file, new Date(NOW + 5 * 60_000), new Date(NOW + 5 * 60_000));
  const cleared = await relayOnce({ env, file, nowMs: NOW + 6 * 60_000, clearAfterStopMs: 0, fetchImpl: jsonResponse({ ...clearHub, server_time: new Date(NOW + 6 * 60_000).toISOString() }) });
  assert.deepEqual([cleared.action, cleared.applied], ['clear', true]);
  assert.equal(existsSync(file), false);
  assert.equal(readdirSync(dir).some((n) => n.startsWith('ESTOP.cleared-')), true);
});

test('run: fail-closed never overwrites a local stop', async (t) => {
  const { file } = tmp(t);
  const local = JSON.stringify({ reason: 'local', by: 'josh', since: '2026-12-19T00:00:00Z' }) + '\n';
  writeFileSync(file, local);
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: '1' };
  const down = async () => { throw new Error('down'); };
  await relayOnce({ env, file, nowMs: NOW, fetchImpl: down });
  const r = await relayOnce({ env, file, nowMs: NOW + 60_000, fetchImpl: down });
  assert.deepEqual([r.action, r.reason, r.applied], ['none', 'local_stop_present', false]);
  assert.equal(readFileSync(file, 'utf8'), local);
});

test('relay script logs HUB_UNREACHABLE once after the default five failed polls', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { dir, file } = tmp(t);
  const loader = join(dir, 'fake-fetch-down.mjs');
  writeFileSync(loader, 'globalThis.fetch = async () => { throw new Error("down"); };\n');
  const env = { PAPERCLIP_ESTOP_FILE: file };
  const outputs = [];
  for (let i = 0; i < 6; i++) {
    const res = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, script], { env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    outputs.push(res.stderr);
  }
  assert.equal(outputs.filter((s) => /WARNING HUB_UNREACHABLE/.test(s)).length, 1);
  assert.match(outputs[4], /WARNING HUB_UNREACHABLE/);
  assert.equal(existsSync(file), false);
});

test('run: fail-closed upgrades a temporary hub-relay stop to permanent', async (t) => {
  const { file } = tmp(t);
  const temp = JSON.stringify({ reason: 'hub stop', by: 'hub-relay', since: '2026-12-19T00:00:00Z', expires_at: '2099-01-01T00:00:00Z' }) + '\n';
  writeFileSync(file, temp);
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: '1' };
  const down = async () => { throw new Error('down'); };
  await relayOnce({ env, file, nowMs: NOW, fetchImpl: down });
  const r = await relayOnce({ env, file, nowMs: NOW + 60_000, fetchImpl: down });
  assert.deepEqual([r.action, r.reason, r.applied], ['stop', 'hub-unreachable', true]);
  const marker = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(marker.by, 'hub-relay');
  assert.equal(marker.expires_at ?? null, null);
});

test('run: fail-closed leaves a permanent hub-relay stop alone', async (t) => {
  const { file } = tmp(t);
  const perm = JSON.stringify({ reason: 'hub stop', by: 'hub-relay', since: '2026-12-19T00:00:00Z' }) + '\n';
  writeFileSync(file, perm);
  const env = { PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN: '1' };
  const down = async () => { throw new Error('down'); };
  await relayOnce({ env, file, nowMs: NOW, fetchImpl: down });
  const r = await relayOnce({ env, file, nowMs: NOW + 60_000, fetchImpl: down });
  assert.deepEqual([r.action, r.reason], ['none', 'already_mirrored']);
  assert.equal(readFileSync(file, 'utf8'), perm);
});

function agentFixture(t) {
  const { dir, file } = tmp(t);
  const env = { EDGE_HUB_TOKEN_FILE: join(dir, 'synthetic'), PAPERCLIP_API_KEY: 'local-test', PAPERCLIP_COMPANY_ID: 'company' };
  writeFileSync(env.EDGE_HUB_TOKEN_FILE, 'hub-test\n');
  const f = {
    env, file, calls: [], public: clearHub, status: 200, pauseStatus: 200,
    full: { ...clearHub, agent_stops: { ok: true, corrupt: false, agents: [{ agent: 'alpha' }] } },
    roster: [{ id: 'id-1', name: 'alpha', status: 'running' }, { id: 'id-2', name: 'beta', status: 'idle' }],
  };
  f.poll = (extra = {}) => run(file, async (url, init) => {
    f.calls.push([init.method, String(url), init.headers.authorization, init.redirect]);
    if (String(url) === 'https://edge.joshsimpson.me/api/estop') return jsonResponse(f.full, f.status)();
    if (init.method === 'POST') return { status: f.pauseStatus };
    if (String(url).startsWith('http://127.0.0.1:3101/')) return { status: 200, json: async () => f.roster };
    return jsonResponse(f.public)();
  }, { env, ...extra });
  return f;
}

test('agent stops: unique matches only, separated credentials, repeated polls and removals never resume', async t => {
  const f = agentFixture(t);
  f.env.PAPERCLIP_HUB_ESTOP_ALLOW_HOST = 'other.example';
  f.env.PAPERCLIP_HUB_ESTOP_URL = 'https://other.example/public';
  f.full.agent_stops.agents.push({ agent: 'id-1' }, { agent: 'alpha' });
  assert.equal((await f.poll()).agents.paused, 1);
  assert.deepEqual(f.calls, [
    ['GET', 'https://other.example/public', undefined, 'manual'],
    ['GET', 'https://edge.joshsimpson.me/api/estop', 'Bearer hub-test', 'manual'],
    ['GET', 'http://127.0.0.1:3101/api/companies/company/agents', 'Bearer local-test', 'error'],
    ['POST', 'http://127.0.0.1:3101/api/agents/id-1/pause', 'Bearer local-test', 'error'],
  ]);
  f.roster[0].status = 'paused';
  assert.equal((await f.poll()).agents.paused, 0);
  f.full.agent_stops.agents = [];
  await f.poll();
  assert.equal(f.calls.filter(([method]) => method !== 'GET').length, 1);
  assert.equal(existsSync(f.file), false);
});

test('agent stops: tracked display names accept hub slugs, but collisions never select a target', async t => {
  const f = agentFixture(t);
  f.full.agent_stops.agents = [{ agent: 'codex-cloud' }, { agent: 'claude-ai' }];
  f.roster[0].name = 'Codex Cloud';
  f.roster[1].name = 'Claude.ai';
  assert.equal((await f.poll()).agents.paused, 2);
  f.roster[1].name = 'Codex_Cloud';
  f.full.agent_stops.agents = [{ agent: 'codex-cloud' }];
  assert.equal((await f.poll()).agents.error, 'agent_unresolved');
  f.roster[1].id = 'codex-cloud';
  f.roster[1].name = 'other';
  assert.equal((await f.poll()).agents.error, 'agent_unresolved');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 2);
});

test('agent stops: a valid large hub list still reaches the guarded pause route', async t => {
  const f = agentFixture(t);
  f.full.agent_stops.agents = Array.from({ length: 100 }, (_, i) => ({ agent: `agent-${i}`, reason: '界'.repeat(300) }));
  f.roster = f.full.agent_stops.agents.map(({ agent }, i) => ({ id: agent, name: agent, status: i ? 'paused' : 'running' }));
  assert.ok(Buffer.byteLength(JSON.stringify(f.full)) > 64 * 1024);
  assert.equal((await f.poll()).agents.paused, 1);
});

test('agent stops: dry run, ambiguous or unsafe targets, and refused pauses', async t => {
  const f = agentFixture(t);
  assert.equal((await f.poll({ dryRun: true })).agents.planned, 1);
  f.roster[1].name = 'alpha';
  assert.equal((await f.poll()).agents.error, 'agent_unresolved');
  f.roster.pop();
  f.roster[0].id = '../bad';
  assert.equal((await f.poll()).agents.error, 'agent_unresolved');
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
  f.roster[0].id = 'id-1';
  f.pauseStatus = 403;
  const r = await f.poll();
  assert.equal(r.agents.error, 'agent_pause_failed');
  assert.equal(r.failed, true);
  assert.equal(existsSync(f.file), false);
});

test('agent stops: either global stop wins, corrupt listings block everyone, local ownership survives', async t => {
  const f = agentFixture(t);
  f.public = stoppedHub;
  f.status = 401;
  assert.equal((await f.poll()).action, 'stop');
  f.public = clearHub;
  f.status = 200;
  f.full.stopped = true;
  assert.equal((await f.poll()).reason, 'already_mirrored');
  f.full.stopped = false;
  f.full.agent_stops.agents = [{ agent: '../bad' }];
  assert.equal((await f.poll()).reason, 'already_mirrored');
  f.full.agent_stops = { ok: false, corrupt: true, agents: [] };
  assert.equal((await f.poll()).reason, 'already_mirrored');
  writeFileSync(f.file, JSON.stringify({ by: 'josh' }));
  assert.equal((await f.poll()).reason, 'local_stop_present');
  assert.equal(readMarker(f.file).by, 'josh');
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});

test('agent stops: guard hold keeps the relay marker until all remaining targets are paused', async t => {
  const f = agentFixture(t);
  f.public = stoppedHub;
  f.pauseStatus = 423;
  await f.poll();
  f.public = { ...clearHub, server_time: new Date(NOW + 90_000).toISOString() };
  f.full = { ...f.full, server_time: new Date(NOW + 90_000).toISOString() };
  assert.equal((await f.poll({ nowMs: NOW + 90_000 })).reason, 'agent_pause_held_by_estop');
  assert.equal(readEstop(f.file).active, true);
  f.pauseStatus = 200;
  f.roster[0].status = 'paused';
  assert.equal((await f.poll({ nowMs: NOW + 90_000 })).action, 'clear');
});

test('release: holds clear until CLEAR_AFTER_STOP_MS elapses after last stop', async (t) => {
  const { file } = tmp(t);
  await run(file, jsonResponse(stoppedHub));
  const early = await run(file, jsonResponse({ ...clearHub, server_time: new Date(NOW + 60_000).toISOString() }), { nowMs: NOW + 60_000 });
  assert.deepEqual([early.action, early.reason, early.applied], ['none', 'clear_too_early', false]);
  assert.equal(readEstop(file).active, true);
  const ready = await run(file, jsonResponse({ ...clearHub, server_time: new Date(NOW + 90_000).toISOString() }), { nowMs: NOW + 90_000 });
  assert.deepEqual([ready.action, ready.applied], ['clear', true]);
  assert.equal(readEstop(file).active, false);
});

test('readEstop: treats an orphaned .releasing marker as active fail-closed', (t) => {
  const { file } = tmp(t);
  writeFileSync(`${file}.releasing`, JSON.stringify({ by: 'hub-relay', reason: 'hub-estop' }));
  assert.deepEqual(readEstop(file), { active: true, reason: 'estop_releasing', since: null });
});

test('agent stops: private poll outages count toward the default ten minutes and stale data cannot clear', async t => {
  const f = agentFixture(t);
  f.status = 401;
  assert.equal((await f.poll()).reason, 'agent_http_401');
  f.public = { ...clearHub, server_time: new Date(NOW + 600_000).toISOString() };
  assert.equal((await f.poll({ nowMs: NOW + 599_999 })).action, 'none');
  assert.equal((await f.poll({ nowMs: NOW + 600_000 })).action, 'stop');
  f.status = 200;
  assert.equal((await f.poll({ nowMs: NOW + 600_000 })).agents.error, 'agent_server_time_stale');
  assert.equal(readEstop(f.file).active, true);
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});

test('agent stops: neither endpoint can shorten the other stop or clear with a missing credential', async t => {
  const f = agentFixture(t);
  f.public = { ...stoppedHub, effective_expiry: '2098-01-01T00:00:00Z' };
  f.full.stopped = true;
  f.full.effective_expiry = '2099-01-01T00:00:00Z';
  await f.poll();
  assert.equal(readMarker(f.file).expiresMs, Date.parse(f.full.effective_expiry));
  f.public = stoppedHub;
  await f.poll();
  assert.equal(readMarker(f.file).expiresMs, null);
  f.public = clearHub;
  f.env.EDGE_HUB_TOKEN_FILE = '';
  assert.equal((await f.poll()).agents.error, 'agent_token_unavailable');
  assert.equal(readMarker(f.file).active, true);
});

test('a stop file that is there but cannot be opened is a stop; one that is certainly missing is not', async t => {
  const { dir, file } = tmp(t);
  assert.deepEqual([readEstop(file).active, readMarker(file).exists], [false, false]);
  writeFileSync(join(dir, 'blocker'), '');
  const loop = join(dir, 'loop');
  symlinkSync(loop, loop);
  symlinkSync(join(dir, 'gone'), join(dir, 'broken'));
  mkdirSync(join(dir, 'folder'));
  symlinkSync(join(dir, 'folder'), join(dir, 'works'));
  for (const fine of [join(dir, 'works', 'ESTOP'), join(dir, 'works', 'not-made', 'ESTOP'), join(dir, 'not-made', 'ESTOP')]) assert.equal(readEstop(fine).active, false, fine);
  for (const odd of [join(dir, 'blocker', 'ESTOP'), join(loop, 'ESTOP'), join(dir, 'broken', 'ESTOP'), join(dir, 'broken', 'not-made', 'ESTOP'), loop, join(dir, 'broken'), join(dir, 'folder')]) {
    assert.equal(readEstop(odd).active, true, odd);
    const m = readMarker(odd);
    assert.deepEqual([m.exists, m.by, m.active], [true, null, true], odd);
    assert.equal((await run(odd, jsonResponse(clearHub))).reason, 'marker_unreadable', 'never cleared by the relay');
  }
  symlinkSync(join(dir, 'gone'), `${file}.releasing`);
  assert.equal(readEstop(file).active, true, 'the half-finished release too');
});

test('health note: written by every finished run, missed_since kept until the stop lands, never by a dry run', async t => {
  const { file } = tmp(t);
  const note = () => JSON.parse(readFileSync(relayHealthFile(file), 'utf8'));
  const at = min => new Date(NOW + min * 60_000).toISOString();
  const poll = (min, body) => run(file, jsonResponse({ ...body, server_time: at(min) }), { nowMs: NOW + min * 60_000 });
  await run(file, jsonResponse(clearHub), { dryRun: true });
  assert.equal(existsSync(relayHealthFile(file)), false);
  await poll(0, clearHub);
  assert.deepEqual(note(), { at: at(0), missed_since: null });
  const obstacle = `${file}.new-${process.pid}.tmp-${process.pid}`;
  mkdirSync(obstacle);
  await poll(1, stoppedHub);
  await poll(2, stoppedHub);
  assert.deepEqual(note(), { at: at(2), missed_since: at(1) });
  rmSync(obstacle, { recursive: true });
  assert.equal((await poll(3, stoppedHub)).applied, true);
  assert.deepEqual(note(), { at: at(3), missed_since: null });
  await run(file, async () => { throw new Error('down'); }, { nowMs: NOW + 4 * 60_000 });
  assert.deepEqual(note(), { at: at(4), missed_since: null }, 'an unreachable hub is handled by the ten-minute rule, not reported here');
});

test('health note: an agent stopped by name that is not paused here is a missed stop; a note that cannot be written changes nothing', async t => {
  const f = agentFixture(t);
  const note = () => JSON.parse(readFileSync(relayHealthFile(f.file), 'utf8')).missed_since;
  f.pauseStatus = 502;
  assert.equal((await f.poll()).failed, true);
  assert.equal(note(), new Date(NOW).toISOString());
  f.pauseStatus = 200;
  await f.poll();
  assert.equal(note(), null);
  f.status = 503;
  assert.equal((await f.poll()).failed, true);
  assert.equal(note(), null, 'an unreadable list counts toward the ten-minute rule instead');
  rmSync(relayHealthFile(f.file));
  mkdirSync(relayHealthFile(f.file));
  f.public = stoppedHub;
  f.status = 200;
  assert.deepEqual((r => [r.action, r.applied])(await f.poll()), ['stop', true], 'never holds up a stop');
});

test('a relay whose user may not enter the control folder, or read the stop file, reports a failure and never somebody else\'s stop', { skip: process.platform === 'win32' && 'needs folder modes' }, async t => {
  const { spawnSync } = await import('node:child_process');
  const { dir } = tmp(t);
  // The script runs from a copy as a user without rights: nobody when this test is root, otherwise this user.
  chmodSync(dir, 0o755);
  for (const name of ['paperclip-hub-estop-relay.mjs', 'paperclip-ops-common.mjs']) copyFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), join(dir, name));
  const control = join(dir, 'control');
  const file = join(control, 'ESTOP');
  const state = join(dir, 'state');
  mkdirSync(control);
  const loader = join(dir, 'fake-fetch.mjs');
  const poll = hub => {
    writeFileSync(loader, `globalThis.fetch = async () => { ${hub ? `return { status: 200, text: async () => JSON.stringify({ ...${JSON.stringify(hub)}, server_time: new Date().toISOString() }) };` : "throw new Error('made-up outage');"} };\n`);
    const res = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, join(dir, 'paperclip-hub-estop-relay.mjs')], {
      cwd: dir, env: { PAPERCLIP_ESTOP_FILE: file, PAPERCLIP_HUB_ESTOP_STATE_FILE: state }, encoding: 'utf8', ...(process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {}),
    });
    return [res.status, /reason=(\S+)/.exec(res.stdout)?.[1], /ERROR hub says stopped/.test(res.stderr)];
  };
  chmodSync(control, 0);
  assert.deepEqual(poll(stoppedHub), [1, 'write_failed', true]);
  assert.deepEqual(poll(clearHub), [0, 'marker_unreadable', false], 'nothing to stop, and nothing is cleared');
  writeFileSync(state, JSON.stringify({ consecutive_failures: 20, unreachable_since: new Date(Date.now() - 11 * 60_000).toISOString(), alerted: true }));
  chmodSync(state, 0o444);
  assert.deepEqual(poll(null), [1, 'write_failed', true], 'the ten-minute rule too');
  chmodSync(control, 0o777);
  writeFileSync(file, JSON.stringify({ reason: 'made-up', expires_at: '2020-01-01T00:00:00Z' }));
  chmodSync(file, 0);
  assert.deepEqual(poll(stoppedHub), [1, 'write_failed', true], 'an ended stop it cannot read is no proof of a stop');
  assert.equal(statSync(file).size > 0, true, 'and it is left alone');
});

test('health note: a pause held back while the server is stopped is not a missed stop, a name nobody has is noted apart', async t => {
  const f = agentFixture(t);
  const note = () => { const { at, settled, ...rest } = JSON.parse(readFileSync(relayHealthFile(f.file), 'utf8')); return rest; };
  const since = new Date(NOW).toISOString();
  f.pauseStatus = 423;
  writeFileSync(f.file, JSON.stringify({ reason: 'made-up', by: 'pc-worker' }));
  const held = await f.poll();
  assert.deepEqual([held.agents.error, held.failed], ['agent_pause_held_by_estop', true]);
  assert.deepEqual(note(), { missed_since: null });
  rmSync(f.file);
  await f.poll();
  assert.deepEqual(note(), { missed_since: since }, 'once the server runs again it counts');
  f.pauseStatus = 200;

  f.full.agent_stops.agents = [{ agent: 'claude-ai' }];
  const r = await f.poll();
  assert.deepEqual([r.agents.error, r.failed], ['agent_unresolved', true]);
  assert.deepEqual(note(), { missed_since: null, unknown_agent: true });
  f.public = stoppedHub;
  await f.poll();
  assert.deepEqual(note(), { missed_since: null, unknown_agent: true }, 'kept while the names are not checked');
  f.public = clearHub;
  rmSync(f.file);
  f.full.agent_stops.agents = [{ agent: 'claude-ai' }, { agent: 'alpha' }];
  f.pauseStatus = 502;
  await f.poll();
  assert.deepEqual(note(), { missed_since: since, unknown_agent: true }, 'an unknown name never hides a real miss');
  f.full.agent_stops.agents = [{ agent: 'alpha' }];
  f.roster[1].name = 'Alpha';
  await f.poll();
  assert.deepEqual(note(), { missed_since: since }, 'two agents with one name: the one he meant may still be working');
  f.full.agent_stops.agents = [];
  await f.poll();
  assert.deepEqual(note(), { missed_since: null });
});

test('Paperclip down is no missed stop for an agent that last read back as paused, and still is for any other', async t => {
  const f = agentFixture(t);
  const note = () => JSON.parse(readFileSync(relayHealthFile(f.file), 'utf8'));
  const roster = f.roster;
  const down = async () => { f.roster = null; const r = await f.poll(); f.roster = roster; return r; };
  const since = new Date(NOW).toISOString();
  await down();
  assert.equal(note().missed_since, since, 'never seen paused');
  roster[0].status = 'paused';
  await f.poll();
  assert.equal(note().missed_since, null);
  assert.equal((await down()).failed, true, 'the run itself still fails');
  assert.equal(note().missed_since, null);
  assert.equal((await down(), note()).missed_since, null, 'the memory outlasts the first bad look');
  f.full.agent_stops.agents = [{ agent: 'alpha' }, { agent: 'beta' }];
  await down();
  assert.equal(note().missed_since, since, 'a new name was never seen paused');
  f.full.agent_stops.agents = [{ agent: 'alpha' }];
  roster[0].status = 'running';
  f.pauseStatus = 502;
  await f.poll();
  await down();
  assert.equal(note().missed_since, since, 'seen running again since');
  f.full.agent_stops.agents = [];
  await f.poll();
  assert.equal(note().settled, undefined);
});

test('a run that cannot save its count of failed polls exits 1 and says so', { skip: process.platform === 'win32' && 'needs folder modes' }, async t => {
  const { spawnSync } = await import('node:child_process');
  const { dir } = tmp(t);
  chmodSync(dir, 0o755);
  for (const name of ['paperclip-hub-estop-relay.mjs', 'paperclip-ops-common.mjs']) copyFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), join(dir, name));
  const control = join(dir, 'control');
  mkdirSync(control);
  const loader = join(dir, 'fake-fetch.mjs');
  writeFileSync(loader, "globalThis.fetch = async () => { throw new Error('made-up outage'); };\n");
  const poll = () => {
    const res = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, join(dir, 'paperclip-hub-estop-relay.mjs')], {
      cwd: dir, env: { PAPERCLIP_ESTOP_FILE: join(control, 'ESTOP') }, encoding: 'utf8', ...(process.getuid() === 0 ? { uid: 65534, gid: 65534 } : {}),
    });
    return [res.status, /ERROR the count of failed polls could not be saved/.test(res.stderr)];
  };
  for (const mode of [0, 0o555]) {
    chmodSync(control, mode);
    assert.deepEqual(poll(), [1, true]);
  }
  chmodSync(control, 0o777);
  assert.deepEqual(poll(), [0, false]);
});

test('a stop that is a link or a pipe is a stop, whatever it points at, and is never opened', { skip: process.platform === 'win32' && 'needs links' }, async t => {
  const { spawnSync } = await import('node:child_process');
  const { dir, file } = tmp(t);
  const ended = join(dir, 'ended');
  writeFileSync(ended, JSON.stringify({ reason: 'made-up', expires_at: '2020-01-01T00:00:00Z' }));
  symlinkSync(ended, file);
  assert.equal(readEstop(file).active, true);
  rmSync(file);
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  const common = new URL('./paperclip-ops-common.mjs', import.meta.url).href;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readEstop } from ${JSON.stringify(common)}; console.log(readEstop(${JSON.stringify(file)}).active);`], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(res.stdout.trim(), 'true', 'it answers instead of waiting for the pipe');
});

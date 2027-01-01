import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  asksForSignIn, FIXED, LOUD_TEST_TEXT, MESSAGES, SERVER_PARTS, serverFaults, SITES, TEST_TEXT, fetchChoices, loudTest, readChoices, SAVED_CHOICES_MAX_AGE_MS, pushoverRoute, renderMessage, runPass, telegramRoute, watcherAddress,
} from './paperclip-alert-routes.mjs';
import { WorkerKeyStore } from './paperclip-ops-common.mjs';

const MIN = 60_000;
const NOON = Date.parse('2026-12-23T04:00:00Z'); // 12:00 AWST
const NIGHT = Date.parse('2026-12-23T15:00:00Z'); // 23:00 AWST
const ENV = { HEALTHCHECKS_ALERT_ROUTES_PING_URL: 'https://hc-ping.com/synthetic-check' };

/** A fake server. Change its fields between passes; `messages` and `pings` record what left it. */
function rig(overrides = {}) {
  const stateFile = path.join(mkdtempSync(path.join(tmpdir(), 'alert-routes-')), 'state.json');
  const w = { data: 9, main: 9, stop: false, telegramUp: true, pushoverUp: true, pingUp: true, down: [], messages: [], tests: [], pings: [], env: ENV, ...overrides };
  const route = (name) => ({
    probe: async () => w[`${name}Up`],
    send: async (text, level) => { if (!w[`${name}Up`] || w[`${name}SendFails`]) return false; w.messages.push({ name, text, level }); return true; },
    silentTest: async () => { w.tests.push(name); return w[`${name}Up`] && !w[`${name}TestFails`] && !w[`${name}SendFails`]; },
  });
  w.pass = (nowMs, extra = {}) => runPass({
    env: w.env, nowMs, stateFile,
    freeGb: async (dir) => { const v = dir === '/' ? w.main : w.data; if (v === null) throw new Error('unreadable'); return v; },
    estop: () => ({ active: w.stop, reason: 'synthetic private reason' }),
    locked: async () => w.signIn ?? true,
    serverParts: async () => w.parts ?? { status: { problems: [], generatedAt: new Date(nowMs).toISOString() }, failedUnits: [] },
    siteUp: async (site) => !w.down.includes(site.id),
    telegram: route('telegram'), pushover: route('pushover'),
    choices: async () => w.choices ?? null,
    workerKeys: new WorkerKeyStore(w.keyFile ?? keyFile([{ id: 'far', agent: '*', expiresAt: '2030-01-01T00:00:00Z' }])),
    ping: async (_address, suffix) => { w.pings.push(suffix); return w.pingUp; },
    log: () => {}, ...extra,
  });
  w.stateFile = stateFile;
  w.take = () => w.messages.splice(0);
  return w;
}

test('a healthy server sends nothing and pings the outside watcher', async () => {
  const w = rig();
  for (let i = 0; i < 5; i++) await w.pass(NOON + i * 5 * MIN);
  assert.deepEqual(w.messages, []);
  assert.deepEqual(w.pings, ['', '', '', '', '']);
  assert.deepEqual(w.tests, ['telegram', 'pushover'], 'one silent test per route per day');
});

test('Telegram down: Pushover carries it on the second failed pass, once, then one fixed message', async () => {
  const w = rig();
  await w.pass(NOON);
  w.telegramUp = false;
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 10 * MIN);
  assert.deepEqual(w.take(), [{ name: 'pushover', text: renderMessage('telegram:1'), level: 'red' }]);
  await w.pass(NOON + 15 * MIN);
  assert.deepEqual(w.take(), []);
  w.telegramUp = true;
  await w.pass(NOON + 20 * MIN);
  assert.deepEqual(w.take(), [], 'one good pass is not yet proof, and "Telegram is down" is not sent to Telegram');
  await w.pass(NOON + 25 * MIN);
  assert.deepEqual(w.take(), [{ name: 'telegram', text: FIXED.telegram, level: 'fixed' }]);
  await w.pass(NOON + 30 * MIN);
  assert.deepEqual(w.take(), []);
  assert.ok(w.pings.every((p) => p === ''), 'one working route is enough for the watcher');
});

test('"fixed" needs two good checks in a row, for a route, a disk and the watcher', async () => {
  const cases = [
    [(w, ok) => { w.telegramUp = ok; }, FIXED.telegram],
    [(w, ok) => { w.pingUp = ok; }, FIXED.watcher],
    [(w, ok) => { w.data = ok ? 9 : null; }, FIXED['disk-check']],
  ];
  for (const [set, fixed] of cases) {
    const w = rig();
    let at = NOON;
    const run = async (...results) => { for (const ok of results) { set(w, ok); at += 5 * MIN; await w.pass(at); } };
    await run(true, false, false, false, true, false, true);
    assert.ok(!w.take().some((m) => m.text === fixed), fixed);
    await run(true, true);
    assert.equal(w.take().filter((m) => m.text === fixed).length, 1, fixed);
  }
});

test('both routes down: the outside watcher is told on the second failed pass', async () => {
  const w = rig({ telegramUp: false, pushoverUp: false });
  await w.pass(NOON);
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.pings, ['', '/fail']);
});

test('the stop: alerts at any hour on both routes, keeps running, and never sends the stop reason', async () => {
  const w = rig({ stop: true });
  await w.pass(NIGHT);
  await w.pass(NIGHT + 5 * MIN);
  const messages = w.take();
  assert.deepEqual(messages.map((m) => [m.name, m.level]), [['telegram', 'now'], ['pushover', 'now']]);
  assert.ok(messages.every((m) => !m.text.includes('private')));
  assert.deepEqual(w.pings, ['', '']);
});

test('data disk: each worse level is told once, and only the last wakes him', async () => {
  const w = rig({ data: 1.9 });
  await w.pass(NIGHT);
  assert.deepEqual(w.take(), [], 'low is held overnight');
  w.data = 0.9;
  await w.pass(NIGHT + 5 * MIN);
  assert.deepEqual(w.take(), [], 'nearly full is held overnight');
  w.data = 0.4;
  await w.pass(NIGHT + 10 * MIN);
  assert.deepEqual(w.take().map((m) => m.text), [renderMessage('data-disk:3'), renderMessage('data-disk:3')]);
  w.data = 0.9;
  await w.pass(NIGHT + 15 * MIN);
  w.data = 0.4;
  await w.pass(NIGHT + 20 * MIN);
  assert.deepEqual(w.take(), [], 'hovering does not repeat');
});

test('data disk: held overnight, sent in the morning, and not "fixed" until it is well clear', async () => {
  const w = rig({ data: 1.9 });
  await w.pass(NIGHT);
  const morning = NIGHT + 8 * 60 * MIN + 5 * MIN;
  await w.pass(morning);
  assert.deepEqual(w.take().map((m) => m.level), ['amber']);
  w.data = 2.1;
  for (let i = 1; i <= 3; i++) await w.pass(morning + i * 5 * MIN);
  assert.deepEqual(w.take(), []);
  w.data = 3;
  await w.pass(morning + 20 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(morning + 25 * MIN);
  assert.deepEqual(w.take().map((m) => m.text), [FIXED['data-disk']]);
});

test('a fault that comes and goes overnight without being told sends no "fixed"', async () => {
  const w = rig({ data: 1.9 });
  await w.pass(NIGHT);
  w.data = 5;
  await w.pass(NIGHT + 5 * MIN);
  await w.pass(NIGHT + 10 * MIN);
  await w.pass(NOON + 24 * 60 * MIN);
  assert.deepEqual(w.messages, []);
});

test('an unreadable disk is never an all-clear', async () => {
  const w = rig({ data: 0.9 });
  await w.pass(NOON);
  w.take();
  w.data = null;
  for (let i = 1; i <= 4; i++) await w.pass(NOON + i * 5 * MIN);
  const texts = w.take().map((m) => m.text);
  assert.ok(!texts.includes(FIXED['data-disk']));
  assert.deepEqual(texts, [renderMessage('disk-check:1'), renderMessage('disk-check:1')]);
});

test('an all-clear held overnight is withdrawn if the disk can no longer be read', async () => {
  const w = rig({ data: 1.9 });
  await w.pass(NOON);
  w.take();
  w.data = 5;
  await w.pass(NIGHT);
  await w.pass(NIGHT + 5 * MIN);
  w.data = null;
  await w.pass(NIGHT + 10 * MIN);
  await w.pass(NIGHT + 15 * MIN);
  const morning = NIGHT + 9 * 60 * MIN;
  await w.pass(morning);
  assert.deepEqual([...new Set(w.take().map((m) => m.text))], [renderMessage('disk-check:1')], 'no all-clear, and no repeat of the old warning');
  w.data = 5;
  await w.pass(morning + 5 * MIN);
  await w.pass(morning + 10 * MIN);
  assert.ok(w.take().some((m) => m.text === FIXED['data-disk']), 'fresh readings confirm it');
});

test('a route that refuses its own "working again" message is not announced by the other route', async () => {
  const w = rig();
  await w.pass(NOON);
  w.telegramUp = false;
  await w.pass(NOON + 5 * MIN);
  await w.pass(NOON + 10 * MIN);
  w.take();
  w.telegramUp = true;
  await w.pass(NOON + 15 * MIN);
  w.telegramSendFails = true;
  await w.pass(NOON + 20 * MIN);
  await w.pass(NOON + 25 * MIN);
  assert.deepEqual(w.take(), []);
  w.telegramSendFails = false;
  await w.pass(NOON + 30 * MIN);
  await w.pass(NOON + 35 * MIN);
  assert.deepEqual(w.take(), [{ name: 'telegram', text: FIXED.telegram, level: 'fixed' }]);
});

test('state that cannot be saved sends no messages and fails the outside check', async () => {
  const w = rig({ stop: true });
  const save = () => { throw new Error('ENOSPC'); };
  for (let i = 0; i < 3; i++) await w.pass(NOON + i * 5 * MIN, { save });
  assert.deepEqual(w.messages, []);
  assert.deepEqual(w.pings, ['/fail', '/fail', '/fail']);
});

test('a route that passes its check but refuses messages: the other route carries them and it is reported', async () => {
  const w = rig();
  await w.pass(NOON);
  w.telegramSendFails = true;
  w.data = 1.9;
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take().map((m) => [m.name, m.text]), [['pushover', renderMessage('data-disk:1')]]);
  await w.pass(NOON + 10 * MIN);
  assert.deepEqual(w.take().map((m) => [m.name, m.text]), [['pushover', renderMessage('telegram:1')]]);
  w.pushoverSendFails = true;
  w.stop = true;
  for (let i = 3; i <= 5; i++) await w.pass(NOON + i * 5 * MIN);
  assert.equal(w.pings.at(-1), '/fail', 'neither route delivers');
  w.telegramSendFails = w.pushoverSendFails = false;
  await w.pass(NOON + 30 * MIN);
  assert.deepEqual(w.take().filter((m) => m.text === renderMessage('stop:1')).map((m) => m.name), ['telegram', 'pushover'], 'the missed alert still arrives');
});

test('a disk that fills part-way through a pass repeats a message at most once', async () => {
  const w = rig();
  await w.pass(NOON);
  w.stop = true;
  for (let pass = 1; pass <= 4; pass++) {
    // The state as it was before each send fits; anything saved after a delivery does not.
    const save = (file, state) => {
      if (Object.values(state.faults).some((f) => Object.keys(f.routes).length)) throw new Error('ENOSPC');
      writeFileSync(file, JSON.stringify(state));
    };
    await w.pass(NOON + pass * 5 * MIN, { save });
  }
  assert.ok(w.messages.filter((m) => m.name === 'telegram').length <= 2, `${w.messages.length} messages`);
  assert.ok(w.pings.slice(1).every((p) => p === '/fail'));
});

test('a missing or refused watcher address is raised, not ignored', async () => {
  const missing = rig();
  await missing.pass(NOON);
  missing.env = {};
  await missing.pass(NOON + 5 * MIN);
  assert.deepEqual(missing.take().map((m) => m.text), [renderMessage('watcher:1')]);
  const wrong = rig({ env: { HEALTHCHECKS_ALERT_ROUTES_PING_URL: 'https://example.com/a' } });
  await wrong.pass(NOON);
  assert.deepEqual(wrong.take().map((m) => m.text), [renderMessage('watcher:1')]);
  const refused = rig({ pingUp: false });
  for (let i = 0; i < 3; i++) await refused.pass(NOON + i * 5 * MIN);
  assert.deepEqual(refused.take().map((m) => m.text), [renderMessage('watcher:1')]);
});

test('Telegram alone is enough: it says what is missing, raises no fault for it, and still carries every alert once', async () => {
  const lines = [];
  const alone = { pushover: undefined, log: (line) => lines.push(line) };
  const w = rig({ env: {} });
  const report = await w.pass(NOON, alone);
  assert.deepEqual([report.ok, report.up, report.pinged, w.pings], [true, { telegram: true, pushover: null }, null, []]);
  assert.match(lines[0], /^Not set up: Pushover\. Alerts go by Telegram only/);
  assert.match(lines[1], /^Not set up: the outside watcher/);
  for (let i = 1; i <= 3; i++) await w.pass(NOON + i * 5 * MIN, alone);
  assert.deepEqual(w.take(), []);
  Object.assign(w, { stop: true, data: 0.9 });
  for (let i = 4; i <= 6; i++) await w.pass(NOON + i * 5 * MIN, alone);
  assert.deepEqual(w.take().map((m) => [m.name, m.text]), [['telegram', renderMessage('data-disk:2')], ['telegram', renderMessage('stop:1')]]);
  assert.equal(JSON.parse(readFileSync(w.stateFile, 'utf8')).faults.stop.sentLevel, 1, 'one route is all there is, so it counts as delivered');
  Object.assign(w, { stop: false, data: 9 });
  for (let i = 7; i <= 9; i++) await w.pass(NOON + i * 5 * MIN, alone);
  assert.deepEqual(new Set(w.take().map((m) => m.text)), new Set([FIXED.stop, FIXED['data-disk']]));
});

test('Pushover that was set up and then loses its settings is a fault, and half a pair is one from the start', async () => {
  const w = rig();
  await w.pass(NOON);
  for (let i = 1; i <= 2; i++) await w.pass(NOON + i * 5 * MIN, { pushover: undefined });
  assert.deepEqual(w.take(), [{ name: 'telegram', text: renderMessage('pushover:1'), level: 'amber' }]);
  const half = rig({ env: { ...ENV, PUSHOVER_APP_TOKEN: 'synthetic' } });
  for (let i = 0; i < 2; i++) await half.pass(NOON + i * 5 * MIN, { pushover: undefined });
  assert.deepEqual(half.take().map((m) => m.text), [renderMessage('pushover:1')]);
});

test('a failed daily test counts as a broken route even when the quiet check passes', async () => {
  const w = rig({ pushoverTestFails: true });
  await w.pass(NOON);
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take(), [{ name: 'telegram', text: renderMessage('pushover:1'), level: 'amber' }]);
});

test('the daily test runs once, after 06:30 in Perth', async () => {
  const w = rig();
  await w.pass(NOON);
  w.tests.splice(0);
  await w.pass(Date.parse('2026-12-23T22:25:00Z')); // 06:25
  assert.deepEqual(w.tests, []);
  await w.pass(Date.parse('2026-12-23T22:30:00Z')); // 06:30
  await w.pass(Date.parse('2026-12-23T22:35:00Z'));
  assert.deepEqual(w.tests, ['telegram', 'pushover']);
});

test('a dry run sends, pings and saves nothing', async () => {
  const w = rig({ stop: true });
  const report = await w.pass(NOON, { dryRun: true });
  assert.deepEqual(report.sent.map((s) => s.route), ['telegram', 'pushover']);
  assert.deepEqual([w.messages, w.pings, w.tests], [[], [], []]);
  await w.pass(NOON);
  assert.equal(w.messages.length, 2, 'the dry run left no memory behind');
});

test('Telegram route: sends to the set chat and removes its silent test', async () => {
  const calls = [];
  const call = async (request) => { calls.push(request); return { ok: true, status: 200, json: { ok: true, result: { message_id: 7 } } }; };
  const route = telegramRoute({ PAPERCLIP_NOTIFY_TELEGRAM_TOKEN: 'synthetic', PAPERCLIP_NOTIFY_TELEGRAM_CHAT: '1' }, call);
  assert.equal(await route.silentTest(), true);
  assert.deepEqual(calls.map((c) => c.reqPath.split('/').pop()), ['sendMessage', 'deleteMessage']);
  assert.equal(calls[0].json.disable_notification, true);
  assert.equal(calls[1].json.message_id, 7);
});

test('Pushover route: only an any-hour alert repeats, and no device means not working', async () => {
  const calls = [];
  let devices = ['iphone'];
  const call = async (request) => { calls.push(request); return { ok: true, status: 200, json: { status: 1, devices } }; };
  const route = pushoverRoute({ PUSHOVER_APP_TOKEN: 'synthetic', PUSHOVER_USER_KEY: 'synthetic' }, call);
  await route.send('x', 'now');
  await route.send('x', 'red');
  await route.silentTest();
  assert.deepEqual(calls.map((c) => c.json.priority), [2, 1, -2]);
  assert.ok(calls[0].json.retry >= 30 && calls[0].json.expire <= 10800);
  assert.equal(await route.probe(), true);
  devices = [];
  assert.equal(await route.probe(), false);
});

test('a route with no settings is broken, and makes no call', async () => {
  const call = async () => assert.fail('no call expected');
  for (const route of [telegramRoute({}, call), pushoverRoute({}, call)]) {
    assert.equal(await route.probe(), false);
    assert.equal(await route.send('x', 'now'), false);
    assert.equal(await route.silentTest(), false);
  }
});

test('the watcher address must be a plain hc-ping.com address', () => {
  assert.deepEqual(watcherAddress('https://hc-ping.com/abc/'), { host: 'hc-ping.com', reqPath: '/abc' });
  for (const bad of [undefined, '', 'http://hc-ping.com/a', 'https://example.com/a', 'https://u:p@hc-ping.com/a']) assert.equal(watcherAddress(bad), null);
});

test('every message is complete, plain and short', () => {
  for (const key of Object.keys(MESSAGES)) {
    const text = renderMessage(key);
    assert.ok(text.length < 600, key);
    for (const part of ['What it means: ', 'You need to: ', 'Next: ']) assert.ok(text.includes(part), key);
    assert.ok(FIXED[key.split(':')[0]], `${key} has a fixed message`);
  }
  assert.ok(TEST_TEXT && LOUD_TEST_TEXT);
});

test('the loud test uses both routes', async () => {
  const seen = [];
  const route = (name) => ({ send: async (text, level) => { seen.push([name, text, level]); return true; } });
  assert.deepEqual(await loudTest({ telegram: route('t'), pushover: route('p') }), { telegram: true, pushover: true });
  assert.deepEqual(seen, [['t', LOUD_TEST_TEXT, 'now'], ['p', LOUD_TEST_TEXT, 'now']]);
  assert.deepEqual(await loudTest({ env: {}, telegram: route('t') }), { telegram: true, pushover: null });
});

test('a damaged state file starts clean', async () => {
  const stateFile = path.join(mkdtempSync(path.join(tmpdir(), 'alert-routes-')), 'state.json');
  writeFileSync(stateFile, '{broken');
  const w = rig();
  await w.pass(NOON, { stateFile });
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).faults);
});

test('the units run every five minutes, as the service account, with a private state folder', () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
  assert.match(read('./paperclip-alert-routes.timer'), /^OnUnitActiveSec=5min$/m);
  const service = read('./paperclip-alert-routes.service');
  for (const line of ['User=paperclip-auto', 'StateDirectory=paperclip-alert-routes', 'ProtectSystem=strict', 'EnvironmentFile=/etc/paperclip/notify.env', 'EnvironmentFile=-/etc/paperclip/alert-routes.env']) {
    assert.ok(service.split(/\r?\n/).includes(line), line);
  }
});

const pick = (alerts, now = NOON) => readChoices({ version: 1, alerts }, now);

test('a silenced alert waits, then is sent when the silence ends if it is still wrong', async () => {
  const w = rig({ main: 1.5, choices: pick({ 'main-disk': { route: 'both', hours: 'day', silencedUntil: NOON + 60 * MIN } }) });
  for (let i = 0; i < 6; i++) await w.pass(NOON + i * 10 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 61 * MIN);
  assert.deepEqual(w.take().map((m) => m.name), ['telegram', 'pushover']);
});

test('no choice can quiet the emergency stop or a data disk that is almost full', async () => {
  const quiet = { route: 'telegram', hours: 'day', silencedUntil: NIGHT + 600 * MIN };
  const w = rig({ stop: true, data: 0.4, choices: { ...pick({ 'data-disk': quiet }, NIGHT), stop: quiet } });
  await w.pass(NIGHT);
  assert.deepEqual(w.take().map((m) => `${m.name}:${m.level}`).sort(), ['pushover:now', 'pushover:now', 'telegram:now', 'telegram:now']);
});

test('the chosen route goes first, and the other still carries an alert it refuses', async () => {
  const w = rig({ main: 0.9, choices: pick({ 'main-disk': { route: 'pushover', hours: 'any', silencedUntil: null } }, NIGHT) });
  await w.pass(NIGHT);
  assert.deepEqual(w.take().map((m) => m.name), ['pushover'], 'at night, because he chose any hour');
  const b = rig({ main: 0.9, pushoverSendFails: true, choices: w.choices });
  await b.pass(NOON);
  assert.deepEqual(b.take().map((m) => m.name), ['telegram']);
});

test('if the hub gives no answer, the last good choices still apply', async () => {
  const w = rig({ choices: pick({ 'main-disk': { silencedUntil: NOON + 60 * MIN } }) });
  await w.pass(NOON);
  Object.assign(w, { choices: null, main: 1.5 });
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 10 * MIN, { choices: async () => { throw new Error('synthetic'); } });
  assert.deepEqual(w.take(), []);
});

test('turning the hub link off drops an old silence at once', async () => {
  const w = rig({ choices: pick({ 'main-disk': { silencedUntil: NOON + 60 * MIN } }) });
  await w.pass(NOON);
  w.main = 0.9;
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 10 * MIN, { choices: undefined }); // the real reader, with no token file set
  assert.equal(w.take().length, 2);
});

test('bad choices fall back to standard behaviour', () => {
  assert.equal(readChoices(null, NOON), null);
  assert.equal(readChoices({ version: 2, alerts: {} }, NOON), null);
  assert.deepEqual(pick({ stop: { silencedUntil: NOON + MIN }, telegram: { route: 'page', hours: 'x', silencedUntil: NOON + 91 * 24 * 60 * MIN } }),
    { telegram: { route: null, hours: null, silencedUntil: null } });
});

test('the hub is asked only when a token file is set', async () => {
  let asked = 0;
  assert.deepEqual(await fetchChoices({}, NOON, async () => { asked++; }), {});
  assert.equal(await fetchChoices({ EDGE_HUB_TOKEN_FILE: '/nonexistent/token' }, NOON, async () => { asked++; }), null);
  assert.equal(asked, 0);
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'alert-token-')), 't');
  writeFileSync(file, 'synthetic\n');
  const calls = [];
  const got = await fetchChoices({ EDGE_HUB_TOKEN_FILE: file }, NOON, async (c) => { calls.push(c); return { ok: true, json: { version: 1, alerts: {} } }; });
  assert.deepEqual(got, {});
  assert.equal(calls[0].host, 'edge.joshsimpson.me');
  assert.equal(calls[0].headers.authorization, 'Bearer synthetic');
  assert.equal(await fetchChoices({ EDGE_HUB_TOKEN_FILE: file }, NOON, async () => ({ ok: false, json: null })), null);
});

const DAY = 24 * 60 * MIN;
const SYNTHETIC_KEY = 'synthetic-worker-key-value';
const iso = (ms) => new Date(ms).toISOString();
function keyFile(keys) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'alert-keys-')), 'worker-keys.json');
  const sha256 = createHash('sha256').update(SYNTHETIC_KEY).digest('hex');
  writeFileSync(file, typeof keys === 'string' ? keys : JSON.stringify({ keys: keys.map((k) => ({ sha256, ...k })) }));
  return file;
}

test('a worker key is warned about once, 14 days ahead, without showing the key or its id', async () => {
  const expiresAt = NOON + 14 * DAY + 5 * MIN;
  const w = rig({ keyFile: keyFile([{ id: 'pc-synthetic', agent: '*', expiresAt: iso(expiresAt) }]) });
  await w.pass(NOON);
  assert.deepEqual(w.take(), [], 'more than 14 days ahead');
  const logs = [];
  await w.pass(NOON + 10 * MIN, { log: (line) => logs.push(line) });
  const messages = w.take();
  assert.deepEqual(messages, [{ name: 'telegram', text: renderMessage('worker-key:1'), level: 'amber' }]);
  await w.pass(NOON + 15 * MIN);
  assert.deepEqual(w.take(), []);
  for (const text of [...logs, messages[0].text]) {
    assert.ok(!/synthetic|[0-9a-f]{64}/.test(text), text);
  }
});

test('the shared worker token expiry is watched too, unless the token is switched off', async () => {
  const env = { ...ENV, PAPERCLIP_WORKER_TOKEN: SYNTHETIC_KEY, PAPERCLIP_WORKER_TOKEN_EXPIRES_AT: iso(NOON + 3 * DAY) };
  const w = rig({ env });
  await w.pass(NOON);
  assert.deepEqual(w.take().map((m) => m.text), [renderMessage('worker-key:1')]);
  const off = rig({ env: { ...env, PAPERCLIP_WORKER_TOKEN_DISABLED: '1' } });
  await off.pass(NOON);
  assert.deepEqual(off.take(), []);
});

test('a replaced or revoked key is not warned about; an expired one with no replacement is', async () => {
  const old = { id: 'old', agent: '*', expiresAt: iso(NOON - DAY) };
  for (const keys of [[old, { id: 'new', agent: '*', expiresAt: iso(NOON + 90 * DAY) }], [{ ...old, revoked: true }]]) {
    const w = rig({ keyFile: keyFile(keys) });
    await w.pass(NOON);
    assert.deepEqual(w.take(), []);
  }
  // A newer cloud-worker key does not replace the PC worker's.
  const w = rig({ keyFile: keyFile([old, { id: 'cloud', agent: '*', profile: 'cloud', expiresAt: iso(NOON + 90 * DAY) }]) });
  await w.pass(NOON);
  assert.equal(w.take().length, 1);
});

test('an unreadable key file is raised on the second pass, never treated as all clear', async () => {
  const w = rig({ keyFile: keyFile('{ not json') });
  await w.pass(NOON);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(w.take().map((m) => m.text), [renderMessage('worker-key-check:1')]);
});

const KEY_DUE = renderMessage('worker-key:1');
const KEY_UNREAD = renderMessage('worker-key-check:1');
const texts = (w) => w.take().map((m) => m.text);

test('an old key that is still listed does not hide the next one to run out', async () => {
  const w = rig({ keyFile: keyFile([
    { id: 'stale', agent: 'gate', expiresAt: iso(NOON - DAY) },
    { id: 'next', agent: 'codex', expiresAt: iso(NOON + 20 * DAY) },
  ]) });
  await w.pass(NOON);
  assert.deepEqual(texts(w), [KEY_DUE]);
  await w.pass(NOON + 2 * DAY);
  assert.deepEqual(texts(w), []);
  await w.pass(NOON + 7 * DAY);
  assert.deepEqual(texts(w), [KEY_DUE]);
  await w.pass(NOON + 7 * DAY + 5 * MIN);
  assert.deepEqual(texts(w), []);
});

test('a key about to run out is still raised when a longer-lived one exists, as it may be in use', async () => {
  const w = rig({ keyFile: keyFile([{ id: 'a', agent: '*', expiresAt: iso(NOON + 5 * DAY) }, { id: 'b', agent: '*', expiresAt: iso(NOON + 90 * DAY) }]) });
  await w.pass(NOON);
  assert.deepEqual(texts(w), [KEY_DUE]);
});

test('a missing or empty key file, or a key without a good date, is raised, not taken as fine', async () => {
  for (const file of [
    '/nonexistent/worker-keys.json', keyFile([]), keyFile('{}'), keyFile('null'),
    keyFile([{ id: 'x', agent: '*' }]), keyFile([{ id: 'x', agent: '*', expiresAt: 'soon' }]),
    keyFile([{ id: 'x', agent: { toString: 1 }, expiresAt: iso(NOON + 90 * DAY) }]),
  ]) {
    const w = rig({ keyFile: file });
    await w.pass(NOON);
    await w.pass(NOON + 5 * MIN);
    assert.deepEqual(texts(w), [KEY_UNREAD]);
  }
  const junk = rig({ env: { ...ENV, PAPERCLIP_WORKER_TOKEN: SYNTHETIC_KEY, PAPERCLIP_WORKER_TOKEN_EXPIRES_AT: 'soon' } });
  await junk.pass(NOON);
  await junk.pass(NOON + 5 * MIN);
  assert.deepEqual(texts(junk), [KEY_UNREAD]);
  // Only the shared token is in use, so an absent key file is expected.
  const shared = rig({ keyFile: '/nonexistent/worker-keys.json', env: { ...ENV, PAPERCLIP_WORKER_TOKEN: SYNTHETIC_KEY, PAPERCLIP_WORKER_TOKEN_EXPIRES_AT: iso(NOON + 90 * DAY) } });
  await shared.pass(NOON);
  await shared.pass(NOON + 5 * MIN);
  assert.deepEqual(texts(shared), []);
});

test('a bad date beside a key that is due hides neither', async () => {
  const w = rig({ keyFile: keyFile([{ id: 'a', agent: 'a' }, { id: 'b', agent: 'b', expiresAt: iso(NOON + DAY) }]) });
  await w.pass(NOON);
  await w.pass(NOON + 5 * MIN);
  assert.deepEqual(texts(w), [KEY_DUE, KEY_UNREAD]);
});

test('key trouble never holds up the emergency stop alert', async () => {
  const w = rig({ stop: true });
  const broken = { get keys() { throw new Error('synthetic'); }, hasKeys() { throw new Error('synthetic'); } };
  await w.pass(NIGHT, { workerKeys: broken });
  assert.deepEqual(texts(w), [renderMessage('stop:1'), renderMessage('stop:1')]);
});

test('renewing the key sends one fixed message, and a waiting key warning is saved apart from the other faults', async () => {
  const w = rig({ keyFile: keyFile([{ id: 'a', agent: '*', expiresAt: iso(NIGHT + DAY) }]) });
  await w.pass(NIGHT);
  assert.deepEqual(texts(w), [], 'held overnight');
  const saved = JSON.parse(readFileSync(w.stateFile, 'utf8'));
  assert.deepEqual(Object.keys(saved.faults), [], 'an older version of this job sees nothing it has no wording for');
  assert.deepEqual(Object.keys(saved.keyFaults), ['worker-key']);
  await w.pass(NIGHT + 9 * 60 * MIN);
  assert.deepEqual(texts(w), [KEY_DUE]);
  w.keyFile = keyFile([{ id: 'b', agent: '*', expiresAt: iso(NIGHT + 90 * DAY) }]);
  for (let i = 0; i < 3; i++) await w.pass(NIGHT + (9 * 60 + 5 * (i + 1)) * MIN);
  assert.deepEqual(texts(w), [FIXED['worker-key']]);
});

test('a date that drops out for a pass and comes back is not sent again', async () => {
  const a = { id: 'a', agent: 'a', expiresAt: iso(NOON + DAY) };
  const b = { id: 'b', agent: 'b', expiresAt: iso(NOON + 2 * DAY) };
  const both = keyFile([a, b]);
  const w = rig({ keyFile: both });
  await w.pass(NOON);
  assert.deepEqual(texts(w), [KEY_DUE]);
  const partly = keyFile([a, { ...b, expiresAt: 'soon' }]);
  const none = keyFile([{ ...a, revoked: true }, { id: 'c', agent: 'c', expiresAt: iso(NOON + 90 * DAY) }]);
  let i = 0;
  for (const file of [partly, both, partly, both, none, both]) {
    w.keyFile = file;
    await w.pass(NOON + 5 * MIN * ++i);
    assert.deepEqual(texts(w), []);
  }
});

test('an expired key is not hidden by one without a date, and a shared token with no date set never runs out', async () => {
  const w = rig({ keyFile: keyFile([{ id: 'a', agent: '*', expiresAt: iso(NOON - DAY) }, { id: 'b', agent: '*' }]) });
  await w.pass(NOON);
  assert.deepEqual(texts(w), [KEY_DUE]);
  const shared = rig({ env: { ...ENV, PAPERCLIP_WORKER_TOKEN: SYNTHETIC_KEY } });
  await shared.pass(NOON);
  await shared.pass(NOON + 5 * MIN);
  assert.deepEqual(texts(shared), []);
});

test('a date held overnight is still told after the warning clears and one pass is unreadable', async () => {
  const at = Date.parse('2026-12-23T12:55:00Z'); // 20:55 AWST
  const a = { id: 'a', agent: 'a', expiresAt: iso(at + DAY) };
  const b = { id: 'b', agent: 'b', expiresAt: iso(at + 14 * DAY + 7 * MIN) };
  const w = rig({ keyFile: keyFile([a, b]) });
  await w.pass(at);
  assert.deepEqual(texts(w), [KEY_DUE]);
  await w.pass(at + 10 * MIN); // b comes due at 21:05 and waits for the morning
  const due = w.keyFile;
  const clean = keyFile([{ id: 'c', agent: 'c', expiresAt: iso(at + 90 * DAY) }]);
  for (const [minute, file] of [[15, clean], [20, clean], [25, '/nonexistent/worker-keys.json'], [30, due]]) {
    w.keyFile = file;
    await w.pass(at + minute * MIN);
  }
  assert.deepEqual(texts(w), []);
  await w.pass(at + 12 * 60 * MIN);
  assert.deepEqual(texts(w), [KEY_DUE]);
});

test('the hub or tool gateway not answering: told on the second miss, once, then one fixed message', async () => {
  for (const [id, routes] of [['hub', ['telegram', 'pushover']], ['tool-gateway', ['telegram']]]) {
    const w = rig();
    let at = NOON;
    const run = async (...results) => { for (const ok of results) { w.down = ok ? [] : [id]; await w.pass(at += 5 * MIN); } };
    await run(true, false, true, false);
    assert.deepEqual(w.take(), [], 'one miss at a time is not an alert');
    await run(false, false);
    assert.deepEqual(w.take().map((m) => [m.name, m.text]), routes.map((name) => [name, renderMessage(`${id}:1`)]));
    await run(true, false, true);
    assert.deepEqual(w.take(), [], 'one good answer is not a fix');
    await run(true);
    assert.deepEqual(w.take().map((m) => m.text), [FIXED[id]]);
  }
});

test('the hub and tool gateway wait for the morning, and a check that throws counts as a miss', async () => {
  const w = rig();
  const siteUp = async () => { throw new Error('synthetic private address'); };
  await w.pass(NIGHT, { siteUp });
  await w.pass(NIGHT + 5 * MIN, { siteUp });
  assert.deepEqual(w.take(), []);
  await w.pass(NIGHT + 8 * 60 * MIN + 5 * MIN, { siteUp });
  assert.deepEqual(new Set(w.take().map((m) => m.text)), new Set([renderMessage('hub:1'), renderMessage('tool-gateway:1')]));
});

test('what counts as a good answer: the hub must know its own stop state, whichever way it is set', () => {
  const [hub, gateway] = SITES;
  assert.ok(hub.good({ stopped: true, corrupt: false }) && hub.good({ stopped: false, corrupt: false }));
  for (const bad of [null, {}, { ok: true }, { stopped: true, corrupt: true }, { stopped: false }]) assert.ok(!hub.good(bad));
  assert.ok(gateway.good({ ok: true }) && !gateway.good(null) && !gateway.good({ ok: false }));
});

test('an open site fault is saved apart, so an older version of this job can still read its state', async () => {
  const w = rig({ down: ['hub'] });
  await w.pass(NOON);
  await w.pass(NOON + 5 * MIN);
  const saved = JSON.parse(readFileSync(w.stateFile, 'utf8'));
  assert.deepEqual([Object.keys(saved.faults), Object.keys(saved.siteFaults)], [[], ['hub']]);
  w.take();
  await w.pass(NOON + 10 * MIN);
  assert.deepEqual(w.take(), [], 'and this version still remembers it was sent');
});

test('a private page: the sign-in page is healthy, an open page is a fault, an error proves nothing', () => {
  const login = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x';
  assert.equal(asksForSignIn({ status: 302, location: login }), true);
  for (const r of [{ status: 200 }, { status: 302, location: '/home' }, { status: 302 }, { status: 302, location: 'https://team.cloudflareaccess.com.evil.example/' }]) assert.equal(asksForSignIn(r), false);
  for (const status of [0, 403, 429, 502, 530]) assert.equal(asksForSignIn({ status }), null);
});

test('a page that opens without sign-in is told at any hour after two passes, and "fixed" needs two sure answers', async () => {
  const w = rig();
  let at = NIGHT;
  const run = async (...answers) => { for (const a of answers) { await w.pass(at += 5 * MIN, { locked: async () => a }); } };
  await run(true, null, null, null, false);
  assert.deepEqual(w.take(), [], 'no answer is never an alarm, and one open answer is checked again');
  await run(false, false);
  assert.deepEqual(w.take().map((m) => [m.name, m.text]), ['telegram', 'pushover'].map((name) => [name, renderMessage('sign-in:1')]));
  at = NOON + 24 * 60 * MIN;
  await run(true, null, true);
  assert.deepEqual(w.take(), []);
  await run(true);
  assert.deepEqual(w.take().map((m) => m.text), [FIXED['sign-in']]);
});

test('single odd answers from a page that is otherwise healthy never add up, even while the other page is silent', async () => {
  const w = rig();
  let at = NIGHT;
  for (const browser of [false, ...Array(20).fill(true), false]) {
    await w.pass(at += 5 * MIN, { locked: async (host) => (host.startsWith('browser') ? browser : null) });
  }
  assert.deepEqual(w.take(), []);
});

test('a server fault is sorted as safety, main part, backup or other job', () => {
  const at = new Date(NOON).toISOString();
  const found = (problems, failedUnits = [], generatedAt = at) => {
    const faults = serverFaults({ status: problems && { problems, generatedAt }, failedUnits }, NOON);
    return SERVER_PARTS.map((id) => faults[id] ?? '?').join('');
  };
  const unit = (name) => [`paperclip-${name}.service loaded failed failed x`];
  assert.equal(found([]), '0000');
  assert.equal(found(['disk / 93%']), '0000', 'disks have their own alert');
  assert.equal(found(['job paperclip-r2-backup last result exit-code', 'last R2 backup 30h ago']), '0010');
  for (const name of ['r2-backup', 'drive-copy', 'cloudflare-export', 'railway-snapshot-pull']) assert.equal(found([], unit(name)), '0010', name);
  assert.equal(found(['job paperclip-trim-90d last result exit-code'], unit('credit-limit')), '0001');
  assert.equal(found(['service paperclip not active']), '0100');
  assert.equal(found(['lease sidecar HTTP 000']), '0100');
  for (const name of ['guard-proxy', 'hub-estop-relay', 'runaway-stop', 'loopback-fw']) assert.equal(found([], unit(name)), '1000', name);
  assert.equal(found(['service paperclip-guard-proxy not active', 'guard/api health HTTP 000'], null), '11??', 'a known fault counts even if the other check fails');
  assert.equal(found([], null), '????');
  assert.equal(found(null, unit('drive-copy')), '??1?');
  assert.equal(found([], [], new Date(NOON - 31 * MIN).toISOString()), '????', 'an old answer proves nothing');
  assert.equal(serverFaults({}, NOON)['server-job'], null);
});

test('server faults are told on the third pass, once each; a backup is not hidden by another failed job', async () => {
  const w = rig();
  let t = NOON;
  const pass = async (problems) => {
    w.parts = problems ? { status: { problems, generatedAt: new Date(t).toISOString() }, failedUnits: [] } : {};
    await w.pass(t); t += 5 * MIN; return w.take();
  };
  const job = 'job synthetic-private-name last result exit-code';
  const backup = 'last R2 backup 30h ago';
  assert.deepEqual(await pass([job]), []);
  assert.deepEqual(await pass([job]), []);
  assert.deepEqual(await pass([job]), [{ name: 'telegram', text: renderMessage('server-job:1'), level: 'amber' }]);
  assert.deepEqual(await pass([job, backup]), []);
  assert.deepEqual(await pass([job, backup]), []);
  assert.deepEqual(await pass([job, backup]), ['telegram', 'pushover'].map((name) => ({ name, text: renderMessage('server-backup:1'), level: 'urgent' })));
  assert.deepEqual(await pass([job, backup]), []);
  assert.deepEqual(await pass([]), []);
  assert.deepEqual(await pass(null), [], 'an unknown answer is not a fix');
  assert.deepEqual(await pass([]), []);
  assert.deepEqual((await pass([])).map((m) => m.text).sort(), [FIXED['server-backup'], FIXED['server-job']].sort());
  const saved = JSON.parse(readFileSync(w.stateFile, 'utf8'));
  assert.ok(!Object.keys(saved.faults).some((id) => id.startsWith('server-')));
});

test('at night a safety service, a main part or a failed backup is told at once on both routes; another job waits for the morning', async () => {
  const w = rig();
  const at = (t, problems) => { w.parts = { status: { problems, generatedAt: new Date(t).toISOString() }, failedUnits: [] }; return w.pass(t); };
  const all = ['service paperclip-guard-proxy not active', 'service paperclip not active', 'last R2 backup 30h ago', 'job paperclip-trim-90d last result exit-code'];
  await at(NIGHT, all); await at(NIGHT + 5 * MIN, all); assert.deepEqual(w.take(), []); await at(NIGHT + 10 * MIN, all);
  assert.deepEqual(w.take().map((m) => `${m.name} ${m.level} ${m.text}`).sort(), ['server-safety:1', 'server-part:1', 'server-backup:1']
    .flatMap((key) => ['telegram', 'pushover'].map((name) => `${name} urgent ${renderMessage(key)}`)).sort());
});

test('a planned restart says nothing, and a server that cannot check itself is raised on the second pass', async () => {
  const w = rig();
  w.parts = { status: { problems: ['service paperclip not active'], generatedAt: new Date(NOON).toISOString() }, failedUnits: [] };
  await w.pass(NOON); w.parts = undefined;
  for (const i of [1, 2, 3]) await w.pass(NOON + i * 5 * MIN);
  assert.deepEqual(w.take(), []);
  w.parts = {};
  await w.pass(NOON + 20 * MIN);
  assert.deepEqual(w.take(), []);
  await w.pass(NOON + 25 * MIN);
  assert.deepEqual(w.take(), [{ name: 'telegram', text: renderMessage('server-part-check:1'), level: 'amber' }]);
  assert.ok(Object.keys(JSON.parse(readFileSync(w.stateFile, 'utf8')).serverFaults).includes('server-part-check'), 'kept where an older version will not look');
});

test('a missing, old, future or damaged choices file means the alert is sent as standard', { skip: process.platform === 'win32' && 'checks Linux file ownership' }, async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'alert-choices-')), 'c.json');
  const alerts = { 'main-disk': { silencedUntil: NOON + 24 * 60 * MIN } };
  const saved = (savedAt) => JSON.stringify({ version: 1, savedAt, alerts });
  const sent = async (content) => {
    if (content !== null) writeFileSync(file, content);
    const w = rig({ main: 0.9 });
    // A silence used on the pass before must not linger either.
    await w.pass(NOON - 5 * MIN, { choices: async () => pick(alerts) });
    assert.deepEqual(w.take(), []);
    await w.pass(NOON, { env: { ...ENV, PAPERCLIP_ALERT_CHOICES_FILE: file }, choices: undefined });
    return w.take().length;
  };
  assert.equal(await sent(null), 2, 'missing');
  assert.equal(await sent(saved(NOON - 30 * MIN)), 0, 'fresh: his silence holds');
  for (const bad of [saved(NOON - SAVED_CHOICES_MAX_AGE_MS - MIN), saved(NOON + 10 * MIN), saved('x'), '{broken', 'null', '{}', JSON.stringify({ version: 2, savedAt: NOON, alerts })]) assert.equal(await sent(bad), 2, bad);
});

test('a choices file can never quiet the stop, a nearly full data disk, sign-in or safety alerts', { skip: process.platform === 'win32' && 'checks Linux file ownership' }, async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'alert-choices-')), 'c.json');
  const quiet = { route: 'telegram', hours: 'day', silencedUntil: NOON + 24 * 60 * MIN };
  const ids = ['stop', 'data-disk', ...new Set(Object.keys(MESSAGES).map((k) => k.split(':')[0]))];
  writeFileSync(file, JSON.stringify({ version: 1, savedAt: NOON, alerts: Object.fromEntries(ids.map((id) => [id, quiet])) }));
  const got = await fetchChoices({ PAPERCLIP_ALERT_CHOICES_FILE: file }, NOON, () => assert.fail('no hub call'));
  assert.deepEqual(Object.keys(got).sort(), ['data-disk', 'disk-check', 'main-disk', 'pushover', 'telegram', 'watcher']);
  const w = rig({ stop: true, data: 0.4 });
  await w.pass(NOON, { env: { ...ENV, PAPERCLIP_ALERT_CHOICES_FILE: file }, choices: undefined });
  assert.equal(w.take().filter((m) => m.level === 'now').length, 4);
});

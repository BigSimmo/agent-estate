import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FIXED, LOUD_TEST_TEXT, MESSAGES, TEST_TEXT, fetchChoices, loudTest, readChoices, pushoverRoute, renderMessage, runPass, telegramRoute, watcherAddress,
} from './paperclip-alert-routes.mjs';

const MIN = 60_000;
const NOON = Date.parse('2026-12-23T04:00:00Z'); // 12:00 AWST
const NIGHT = Date.parse('2026-12-23T15:00:00Z'); // 23:00 AWST
const ENV = { HEALTHCHECKS_ALERT_ROUTES_PING_URL: 'https://hc-ping.com/synthetic-check' };

/** A fake server. Change its fields between passes; `messages` and `pings` record what left it. */
function rig(overrides = {}) {
  const stateFile = path.join(mkdtempSync(path.join(tmpdir(), 'alert-routes-')), 'state.json');
  const w = { data: 9, main: 9, stop: false, telegramUp: true, pushoverUp: true, pingUp: true, messages: [], tests: [], pings: [], env: ENV, ...overrides };
  const route = (name) => ({
    probe: async () => w[`${name}Up`],
    send: async (text, level) => { if (!w[`${name}Up`] || w[`${name}SendFails`]) return false; w.messages.push({ name, text, level }); return true; },
    silentTest: async () => { w.tests.push(name); return w[`${name}Up`] && !w[`${name}TestFails`] && !w[`${name}SendFails`]; },
  });
  w.pass = (nowMs, extra = {}) => runPass({
    env: w.env, nowMs, stateFile,
    freeGb: async (dir) => { const v = dir === '/' ? w.main : w.data; if (v === null) throw new Error('unreadable'); return v; },
    estop: () => ({ active: w.stop, reason: 'synthetic private reason' }),
    telegram: route('telegram'), pushover: route('pushover'),
    choices: async () => w.choices ?? null,
    ping: async (_address, suffix) => { w.pings.push(suffix); return w.pingUp; },
    log: () => {}, ...extra,
  });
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
  const missing = rig({ env: {} });
  await missing.pass(NOON);
  assert.deepEqual(missing.take().map((m) => m.text), [renderMessage('watcher:1')]);
  const refused = rig({ pingUp: false });
  for (let i = 0; i < 3; i++) await refused.pass(NOON + i * 5 * MIN);
  assert.deepEqual(refused.take().map((m) => m.text), [renderMessage('watcher:1')]);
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
  for (const line of ['User=paperclip-auto', 'StateDirectory=paperclip-alert-routes', 'ProtectSystem=strict', 'EnvironmentFile=/etc/paperclip/notify.env', 'EnvironmentFile=/etc/paperclip/alert-routes.env']) {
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

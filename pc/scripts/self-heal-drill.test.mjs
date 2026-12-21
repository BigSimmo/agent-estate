// Tests for the self-healing drills (B8 F46). Fake fetch, fake clock, no network, no disk.
import assert from 'node:assert/strict';
import test from 'node:test';
import { main, selectDrills, loadToken, DRILL_AGENT_ID } from './self-heal-drill.mjs';

const TOKEN = 'real-token-abcdef123456';
const KEY = `checkin:${DRILL_AGENT_ID}`;

/** A tiny fake hub. mode: 'heals' (alerts once, then clears) | 'never-alerts' | 'never-clears' | 'no-repair' (alerts with repair_result null). */
function fakeHub({ mode = 'heals', pc = [], realTokenAfterOk = true, wrongStatus = 401, retireStatus = 200, acceptDrillId = true } = {}) {
  const calls = [];
  let row = null; // current drill check-in
  let looks = 0; // summary reads since a fail was posted
  let t = 0;
  const clock = { now: () => t, sleep: async ms => { t += ms; } };
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const auth = init.headers?.authorization ?? '';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path, auth, body });
    const reply = (status, json) => ({ status, json: async () => json });
    if (auth !== ['Bearer', TOKEN].join(' ')) return reply(path === '/hub-api/summary' ? wrongStatus : 401, { error: 'unauthorized' });
    if (path === '/api/checkin') {
      if (body.status === 'retired') return reply(retireStatus, retireStatus === 200 ? { ok: true } : { error: 'proof_checkin_changed' });
      if (!acceptDrillId) return reply(400, { error: 'invalid_agent' });
      row = { agent: body.agent, observed: body.status, note: body.note, last_seen_at: `ts${t}-${calls.length}` };
      looks = 0;
      return reply(200, { ok: true, agent: body.agent, last_seen_at: row.last_seen_at });
    }
    if (path === '/hub-api/summary') {
      if (!realTokenAfterOk && calls.filter(c => c.path === '/hub-api/summary').length >= 2) return reply(401, {});
      looks += 1;
      const open = [];
      if (row?.observed === 'fail') {
        if (mode !== 'never-alerts') open.push({ key: KEY, state: looks >= 2 ? 'alerted' : 'repairing', repair_result: mode === 'no-repair' ? null : 'no_op' });
        else open.push({ key: KEY, state: 'repairing', repair_result: null });
      }
      if (row?.observed === 'ok' && mode === 'never-clears') open.push({ key: KEY, state: 'alerted', repair_result: null });
      const items = [...pc];
      if (row && !(row.observed === 'ok' && mode !== 'never-clears' && false)) items.push({ agent: row.agent, kind: 'connection', observed: row.observed, note: row.note, host: 'x', age_min: 0, interval_min: 60 });
      return reply(200, { tiles: { agents: { items } }, incidents: { open } });
    }
    return reply(404, {});
  };
  return { fetch, calls, ...clock, get row() { return row; } };
}

const run = async (argv, hub, extra = {}) => {
  const lines = []; const files = {};
  const res = await main(argv, {
    env: { EDGE_HUB_TOKEN: TOKEN, EDGE_HUB_URL: 'https://hub.test', ...extra.env },
    fetch: hub.fetch, sleep: hub.sleep, now: hub.now,
    out: s => lines.push(s), mkdir: () => {}, writeFile: (p, t) => { files[p] = t; },
  });
  return { ...res, lines, files, text: lines.join('\n') };
};

test('dry-run (the default) sends nothing and writes nothing', async () => {
  const hub = fakeHub();
  for (const argv of [[], ['--dry-run'], ['--dry-run', '--run', 'key'].slice(0, 1)]) {
    const r = await run(argv, hub);
    assert.equal(r.exitCode, 0);
    assert.match(r.text, /PLAN ONLY/);
    assert.match(r.text, /Drill: connection/);
    assert.deepEqual(Object.keys(r.files), []);
  }
  assert.equal(hub.calls.length, 0);
});

test('unknown drill and missing token are usage errors (exit 2), nothing sent', async () => {
  const hub = fakeHub();
  assert.equal((await run(['--run', 'nope'], hub)).exitCode, 2);
  const lines = [];
  const r = await main(['--run', 'key'], { env: {}, fetch: hub.fetch, out: s => lines.push(s) });
  assert.equal(r.exitCode, 2);
  assert.equal(hub.calls.length, 0);
  assert.deepEqual(selectDrills('all-safe'), ['pc-asleep', 'key', 'quota', 'connection']);
});

test('token file must be 0600', () => {
  const bad = loadToken({ EDGE_HUB_TOKEN_FILE: '/x' }, { stat: () => ({ mode: 0o644 }), readFile: () => 'tok', platform: 'linux' });
  assert.equal(bad.token, '');
  const good = loadToken({ EDGE_HUB_TOKEN_FILE: '/x' }, { stat: () => ({ mode: 0o600 }), readFile: () => 'tok\n', platform: 'linux' });
  assert.equal(good.token, 'tok');
});

test('connection drill passes: one repair, exactly one alert, clears; cleanup retires the row', async () => {
  const hub = fakeHub();
  const r = await run(['--run', 'connection', '--poll-sec', '30'], hub);
  assert.equal(r.exitCode, 0, r.text);
  assert.equal(r.results[0].result, 'pass');
  assert.deepEqual(r.results[0].evidence.phases_seen.sort(), ['alerted', 'repairing']);
  assert.equal(r.results[0].evidence.one_alert, true);
  const posts = hub.calls.filter(c => c.path === '/api/checkin').map(c => c.body.status);
  assert.deepEqual(posts, ['fail', 'ok', 'ok', 'retired']);
});

test('connection drill fails on timeout and cleanup still runs', async () => {
  const hub = fakeHub({ mode: 'never-alerts' });
  const r = await run(['--run', 'connection', '--timeout-min', '2', '--poll-sec', '30'], hub);
  assert.equal(r.exitCode, 1);
  assert.equal(r.results[0].result, 'fail');
  assert.match(r.results[0].summary, /no alert after 2 min/);
  const posts = hub.calls.filter(c => c.path === '/api/checkin').map(c => c.body.status);
  assert.equal(posts.at(-1), 'retired');
  assert.ok(posts.includes('ok'));
});

test('connection drill fails when the incident never clears, cleanup still runs', async () => {
  const hub = fakeHub({ mode: 'never-clears' });
  const r = await run(['--run', 'connection', '--timeout-min', '2'], hub);
  assert.equal(r.results[0].result, 'fail');
  assert.match(r.results[0].summary, /did not clear/);
  assert.equal(hub.calls.filter(c => c.body?.status === 'retired').length, 1);
});

test('cleanup runs even when the drill throws', async () => {
  const hub = fakeHub();
  let n = 0;
  const crashing = { ...hub, sleep: async () => { if (++n === 1) throw new Error('boom'); }, get calls() { return hub.calls; } };
  const r = await run(['--run', 'connection', '--timeout-min', '1'], crashing);
  assert.equal(r.results[0].result, 'fail');
  assert.match(r.results[0].summary, /crashed/);
  assert.equal(hub.calls.filter(c => c.body?.status === 'retired').length, 1);
});

test('a hub that rejects the drill id reports blocked, not fail, and nothing to clean', async () => {
  const hub = fakeHub({ acceptDrillId: false });
  const r = await run(['--run', 'connection'], hub);
  assert.equal(r.results[0].result, 'blocked');
  assert.equal(r.exitCode, 0);
  assert.equal(hub.calls.filter(c => c.body?.status === 'retired').length, 0);
});

test('failed retire turns a pass into a fail', async () => {
  const hub = fakeHub({ retireStatus: 409 });
  const r = await run(['--run', 'quota'], hub);
  assert.equal(r.results[0].result, 'fail');
  assert.match(r.results[0].summary, /could not retire/);
  assert.equal(r.exitCode, 1);
});

test('key drill passes and never echoes any token', async () => {
  const hub = fakeHub();
  const r = await run(['--run', 'key'], hub);
  assert.equal(r.exitCode, 0);
  const wrong = hub.calls[0].auth.replace('Bearer ', '');
  assert.notEqual(wrong, TOKEN);
  const everything = r.text + Object.values(r.files).join('\n') + JSON.stringify(r.results);
  assert.ok(!everything.includes(TOKEN));
  assert.ok(!everything.includes(wrong));
  assert.ok(!/Bearer\s/.test(everything));
  assert.equal(hub.calls.length, 2); // one wrong, one real read
});

test('key drill fails when the wrong token is accepted or the real token breaks', async () => {
  assert.equal((await run(['--run', 'key'], fakeHub({ wrongStatus: 200 }))).results[0].result, 'fail');
  assert.equal((await run(['--run', 'key'], fakeHub({ realTokenAfterOk: false }))).results[0].result, 'fail');
});

test('pc-asleep: stale shown as stale passes; overdue shown ok fails; none is not-supported', async () => {
  const mk = observed => ({ agent: 'pc-helper', kind: 'agent', host: 'josh-pc', age_min: 500, interval_min: 30, observed });
  assert.equal((await run(['--run', 'pc-asleep'], fakeHub({ pc: [mk('stale')] }))).results[0].result, 'pass');
  assert.equal((await run(['--run', 'pc-asleep'], fakeHub({ pc: [mk('ok')] }))).results[0].result, 'fail');
  assert.equal((await run(['--run', 'pc-asleep'], fakeHub())).results[0].result, 'not-supported');
});

test('quota drill shows warn, opens no incident, then clears and retires', async () => {
  const hub = fakeHub();
  const r = await run(['--run', 'quota'], hub);
  assert.equal(r.results[0].result, 'pass', r.text);
  assert.equal(hub.calls.find(c => c.path === '/api/checkin').body.note, 'drill: quota');
  assert.equal(hub.calls.at(-1).body.status, 'retired');
});

test('result file shape and exit code with all-safe', async () => {
  const hub = fakeHub({ pc: [{ agent: 'p', kind: 'agent', host: 'pc', age_min: 1, interval_min: 30, observed: 'ok' }] });
  const r = await run(['--run', 'all-safe', '--results-dir', '/tmp/x'], hub);
  assert.equal(r.exitCode, 0, r.text);
  const names = Object.keys(r.files);
  assert.equal(names.length, 4);
  for (const n of names) assert.ok(n.startsWith('/tmp/x/'));
  const rec = JSON.parse(r.files[names[0]]);
  for (const k of ['timestamp', 'drill', 'result', 'pass', 'summary', 'evidence', 'cleanup']) assert.ok(k in rec, k);
  assert.match(rec.timestamp, /^\d{4}-\d\d-\d\dT/);
  assert.equal(r.lines.filter(l => /^PASS /.test(l)).length, 4);
  assert.ok(!Object.values(r.files).join('').includes(TOKEN));
});

test('a lost response to the failing check-in still triggers cleanup (the hub may have applied it)', async () => {
  const hub = fakeHub();
  let dropped = false;
  const lossy = { ...hub, fetch: async (url, init = {}) => {
    const res = await hub.fetch(url, init);
    if (!dropped && init.body && JSON.parse(init.body).status === 'fail') { dropped = true; throw new Error('network'); }
    return res;
  } };
  const r = await run(['--run', 'connection'], lossy);
  assert.equal(r.results[0].result, 'blocked');
  assert.equal(hub.calls.filter(c => c.body?.status === 'ok').length, 1);
  assert.equal(hub.calls.filter(c => c.body?.status === 'retired').length, 1);
  assert.equal(hub.row.observed, 'ok');
});

test('connection drill fails when the alert has no recorded repair attempt, and cleanup still runs', async () => {
  const hub = fakeHub({ mode: 'no-repair' });
  const r = await run(['--run', 'connection', '--poll-sec', '30'], hub);
  assert.equal(r.results[0].result, 'fail');
  assert.match(r.results[0].summary, /no repair attempt/);
  assert.notEqual(r.exitCode, 0);
  assert.ok(hub.calls.some(c => c.path === '/api/checkin' && c.body.status === 'retired'), 'cleanup ran');
});

test('a bare --run (missing or empty selector) is a usage error before any request', async () => {
  for (const argv of [['--run'], ['--run', ''], ['--run', '--poll-sec', '30']]) {
    const hub = fakeHub();
    const r = await run(argv, hub);
    assert.equal(r.exitCode, 2, argv.join(' '));
    assert.equal(hub.calls.length, 0, 'no request sent');
    assert.deepEqual(r.results, []);
  }
});

test('a non-https hub URL is refused before the token is sent', async () => {
  const hub = fakeHub();
  const r = await run(['--run', 'key'], hub, { env: { EDGE_HUB_URL: 'http://evil.example' } });
  assert.equal(r.exitCode, 2);
  assert.match(r.text, /must be https/);
  assert.equal(hub.calls.length, 0);
});

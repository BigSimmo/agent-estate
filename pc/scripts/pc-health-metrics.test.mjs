import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBody, buildExecSpec, cpuPercent, diskFromStatfs, driveRoots, gatherMetrics, isSendUrl, main, missingDrives, parsePowercfgRequests, parseVersion, readToken, sendBody, worstDisk,
} from './pc-health-metrics.mjs';

const NONE = (n) => `${n}:\nNone.\n`;
const REQ = (over = {}) => ['DISPLAY', 'SYSTEM', 'AWAYMODE', 'EXECUTION', 'PERFBOOST', 'ACTIVELOCKSCREEN']
  .map((n) => (over[n] ? `${n}:\n${over[n]}\n` : NONE(n))).join('\n');

test('powercfg: none active means sleep_allowed', () => assert.equal(parsePowercfgRequests(REQ()), 'sleep_allowed'));
test('powercfg: SYSTEM or EXECUTION request means sleep_blocked', () => {
  assert.equal(parsePowercfgRequests(REQ({ SYSTEM: '[PROCESS] \\Device\\x\\synthetic.exe' })), 'sleep_blocked');
  assert.equal(parsePowercfgRequests(REQ({ EXECUTION: '[PROCESS] synthetic.exe' })), 'sleep_blocked');
});
test('powercfg: DISPLAY/AWAYMODE requests alone do not block sleep', () => {
  assert.equal(parsePowercfgRequests(REQ({ DISPLAY: '[PROCESS] synthetic.exe', AWAYMODE: '[DRIVER] synthetic' })), 'sleep_allowed');
});
test('powercfg: errors, empty, localised or truncated output are unknown', () => {
  for (const t of ['', '   ', undefined, null, 'An error occurred: You must be an administrator to run this command.', 'DISPLAY:\nNone.\n'])
    assert.equal(parsePowercfgRequests(t), 'unknown');
});

const snap = (...cores) => cores.map(([idle, busy]) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }));
test('cpu: busy share between two samples across cores', () => {
  assert.equal(cpuPercent(snap([100, 0], [100, 0]), snap([175, 25], [150, 50])), 37.5); // idle +125 of total +200 across both cores
  assert.equal(cpuPercent(snap([0, 0]), snap([100, 0])), 0);
  assert.equal(cpuPercent(snap([0, 0]), snap([0, 100])), 100);
  assert.equal(cpuPercent(snap([10, 10]), snap([10, 10])), null); // no time passed
  assert.equal(cpuPercent([], []), null);
  assert.equal(cpuPercent(snap([0, 0]), snap([0, 0], [0, 0])), null);
});

test('version parsing', () => {
  assert.equal(parseVersion('v22.1.0'), '22.1.0');
  assert.equal(parseVersion('git version 2.47.0.windows.1\nmore'), '2.47.0.windows.1');
  assert.equal(parseVersion('1.0.34 (Claude Code)'), '1.0.34');
  assert.equal(parseVersion('no digits here'), null);
  assert.equal(parseVersion('9.' + '1'.repeat(80)).length, 40);
});

test('disk math and worst drive', () => {
  assert.deepEqual(diskFromStatfs({ blocks: 1000, bavail: 250, bsize: 1024 ** 3 / 10 }), { pct: 25, gb: 25 });
  assert.equal(diskFromStatfs({ blocks: 0, bavail: 0, bsize: 4096 }), null);
  assert.deepEqual(worstDisk([{ pct: 40, gb: 400 }, null, { pct: 8, gb: 80 }]), { pct: 8, gb: 80 });
  assert.equal(worstDisk([null]), null);
  assert.deepEqual(driveRoots({ SystemDrive: 'c:' }, (p) => p === 'D:\\', 'win32'), ['C:\\', 'D:\\']);
  assert.deepEqual(driveRoots({}, () => false, 'win32'), ['C:\\']);
  assert.deepEqual(driveRoots({ SystemDrive: 'D:' }, () => true, 'win32'), ['D:\\']);
});

// Stub everything: no real commands, no real disk, no waiting.
function stubDeps(over = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    deps: {
      platform: 'win32', roots: ['C:\\', 'D:\\'], wait: async () => {}, sampleMs: 0,
      statfs: (p) => (p === 'C:\\' ? { blocks: 1000, bavail: 500, bsize: 1024 ** 3 } : { blocks: 1000, bavail: 90, bsize: 1024 ** 3 }),
      cpus: () => (n++ === 0 ? snap([0, 0]) : snap([60, 40])),
      uptime: () => 7200 * 12.5,
      driveSeen: () => true,
      run: (cmd, args) => {
        calls.push([cmd, ...args].join(' '));
        if (cmd === 'powercfg') return { ok: true, stdout: REQ({ SYSTEM: '[PROCESS] synthetic.exe' }) };
        if (cmd === 'codex') return { ok: false, stdout: '' }; // missing helper is omitted
        return { ok: true, stdout: cmd === 'git' ? 'git version 2.47.0.windows.1' : 'v1.2.3' };
      },
      ...over,
    },
  };
}

test('gatherMetrics shape: numbers, enum and helper versions only', async () => {
  const { deps, calls } = stubDeps();
  const m = await gatherMetrics(deps);
  assert.deepEqual(m, {
    disk_free_pct: 9, disk_free_gb: 90, cpu_pct: 40, missing_drives: [], uptime_hours: 25, sleep_state: 'sleep_blocked',
    helpers: { node: '1.2.3', git: '2.47.0.windows.1', claude: '1.2.3', gh: '1.2.3' },
  });
  assert.deepEqual(calls, ['powercfg /requests', 'node --version', 'git --version', 'claude --version', 'codex --version', 'gh --version']);
  const text = JSON.stringify(m);
  assert.ok(!/synthetic|\\\\|[A-Z]:\\/.test(text), 'no process names or paths in the body');
});

test('a missing D: is reported by letter only if it is missing at both looks', async () => {
  const looks = (...seen) => ({ driveSeen: (letter) => { assert.equal(letter, 'D'); return seen.shift(); } });
  const drives = async (over) => (await gatherMetrics(stubDeps(over).deps)).missing_drives;
  assert.deepEqual(await drives(looks(false, false)), ['D']);
  assert.deepEqual(await drives(looks(false, true)), []);
  assert.deepEqual(await drives(looks(true, false)), []);
  assert.deepEqual(await drives(looks(true, true)), []);
  assert.equal(await drives({ platform: 'linux' }), undefined);
  assert.deepEqual(missingDrives(() => false, 'win32', ['D', 'E']), ['D', 'E']);
});

test('gatherMetrics: powercfg failure is unknown; non-Windows is unknown without running powercfg', async () => {
  const a = stubDeps({ run: () => ({ ok: false, stdout: 'An error occurred: You must be an administrator.' }) });
  const m = await gatherMetrics(a.deps);
  assert.equal(m.sleep_state, 'unknown');
  assert.equal(m.helpers, undefined);
  const b = stubDeps({ platform: 'linux' });
  assert.equal((await gatherMetrics(b.deps)).sleep_state, 'unknown');
  assert.ok(!b.calls.some((c) => c.startsWith('powercfg')));
  const c = stubDeps({ statfs: () => { throw new Error('no drive'); } });
  assert.equal((await gatherMetrics(c.deps)).disk_free_pct, undefined);
});

test('buildBody follows the host check-in conventions and passes the hub rules', async () => {
  const body = buildBody(await gatherMetrics(stubDeps().deps));
  assert.equal(body.agent, 'pc-health-metrics');
  assert.match(body.agent, /^[a-z0-9][a-z0-9._-]{0,47}$/);
  assert.equal(body.kind, 'host');
  assert.equal(body.status, 'ok');
  assert.equal(body.lane, 'system');
  assert.equal(body.interval_min, 15);
  assert.match(body.host, /pc/);
  assert.match(body.version, /^[A-Za-z0-9][A-Za-z0-9 ._:+@/-]{0,63}$/);
  assert.deepEqual(Object.keys(body).sort(), ['agent', 'host', 'interval_min', 'kind', 'lane', 'metrics', 'status', 'version']);
  assert.ok(Object.keys(body.metrics.helpers).length <= 20);
  for (const v of Object.values(body.metrics.helpers)) assert.ok(v.length <= 40);
});

test('dry run (the default) sends nothing and prints the body without the token', async () => {
  let fetched = 0; const out = []; const errs = [];
  const code = await main([], { env: { EDGE_HUB_TOKEN: 'synthetic-secret-token' }, deps: stubDeps().deps, fetchImpl: async () => { fetched += 1; return {}; }, out: (s) => out.push(s), err: (s) => errs.push(s) });
  assert.equal(code, 0);
  assert.equal(fetched, 0);
  assert.equal(JSON.parse(out.join('\n')).metrics.sleep_state, 'sleep_blocked');
  assert.ok(![...out, ...errs].join('\n').includes('synthetic-secret-token'));
  const explicit = await main(['--dry-run'], { env: {}, deps: stubDeps().deps, fetchImpl: async () => { fetched += 1; return {}; }, out: () => {}, err: () => {} });
  assert.equal(explicit, 0);
  assert.equal(fetched, 0);
});

test('--send posts the body as JSON with a bearer token and never prints the token', async () => {
  const seen = []; const errs = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, body: null }; };
  const code = await main(['--send'], { env: { EDGE_HUB_TOKEN: 'synthetic-secret-token' }, deps: stubDeps().deps, fetchImpl, out: () => {}, err: (s) => errs.push(s) });
  assert.equal(code, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://edge.joshsimpson.me/api/checkin');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.authorization, 'Bearer synthetic-secret-token');
  assert.equal(JSON.parse(seen[0].init.body).metrics.cpu_pct, 40);
  assert.ok(!errs.join('\n').includes('synthetic-secret-token'));
});

test('--send without a token, with a bad URL, or on an HTTP error fails without throwing', async () => {
  let fetched = 0;
  const f = async () => { fetched += 1; return { ok: false, status: 401, body: null }; };
  const io = { deps: stubDeps().deps, fetchImpl: f, out: () => {}, err: () => {} };
  assert.equal(await main(['--send'], { ...io, env: {} }), 3);
  assert.equal(fetched, 0);
  assert.equal(await main(['--send', '--url', 'http://example.com/x'], { ...io, env: { EDGE_HUB_TOKEN: 't' } }), 3);
  assert.equal(fetched, 0);
  assert.equal(await main(['--send'], { ...io, env: { EDGE_HUB_TOKEN: 't' } }), 3);
  assert.equal(fetched, 1);
  assert.equal(await main(['--bogus'], { ...io, env: {} }), 2);
  const boom = await sendBody('https://x.invalid/', {}, 't', async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }, { retries: 0 });
  assert.deepEqual(boom, { ok: false, status: 0, error: 'TimeoutError' });
});

test('sendBody retries once on transient TimeoutError and 5xx, not on 401', async () => {
  let calls = 0;
  const okAfterTimeout = await sendBody('https://x.invalid/', {}, 't', async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('slow'), { name: 'TimeoutError' });
    return { ok: true, status: 200, body: null };
  }, { retries: 1, backoffMs: 0 });
  assert.deepEqual(okAfterTimeout, { ok: true, status: 200 });
  assert.equal(calls, 2);

  calls = 0;
  const okAfter503 = await sendBody('https://x.invalid/', {}, 't', async () => {
    calls += 1;
    return calls === 1 ? { ok: false, status: 503, body: null } : { ok: true, status: 200, body: null };
  }, { retries: 1, backoffMs: 0 });
  assert.deepEqual(okAfter503, { ok: true, status: 200 });
  assert.equal(calls, 2);

  calls = 0;
  const noRetry401 = await sendBody('https://x.invalid/', {}, 't', async () => {
    calls += 1;
    return { ok: false, status: 401, body: null };
  }, { retries: 2, backoffMs: 0 });
  assert.deepEqual(noRetry401, { ok: false, status: 401 });
  assert.equal(calls, 1);
});

test('buildExecSpec avoids shell:true (fixes Node DEP0190 on Windows)', () => {
  const nodeSpec = buildExecSpec('node', ['--version'], 'win32', {});
  assert.equal(nodeSpec.file, process.execPath);
  assert.deepEqual(nodeSpec.args, ['--version']);
  assert.equal(nodeSpec.options.shell, undefined);

  const claudeSpec = buildExecSpec('claude', ['--version'], 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.equal(claudeSpec.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(claudeSpec.args, ['/d', '/s', '/c', '"claude --version"']);
  assert.equal(claudeSpec.options.windowsVerbatimArguments, true);
  assert.equal(claudeSpec.options.shell, undefined);

  assert.throws(() => buildExecSpec('claude', ['--version & calc'], 'win32', {}));
  const posixSpec = buildExecSpec('claude', ['--version'], 'linux', {});
  assert.equal(posixSpec.file, 'claude');
  assert.deepEqual(posixSpec.args, ['--version']);
});

test('token comes from env or a token file, and the url check allows https or local http only', () => {
  assert.equal(readToken({ EDGE_HUB_TOKEN: ' abc ' }), 'abc');
  assert.equal(readToken({ EDGE_HUB_TOKEN_FILE: 'f' }, () => 'filetok\nsecond line\n'), 'filetok');
  assert.equal(readToken({ EDGE_HUB_TOKEN_FILE: 'f' }, () => { throw new Error('missing'); }), '');
  assert.equal(readToken({}), '');
  assert.ok(isSendUrl('https://edge.joshsimpson.me/api/checkin') && isSendUrl('http://127.0.0.1:8787/x'));
  assert.ok(!isSendUrl('http://edge.joshsimpson.me/x') && !isSendUrl('ftp://x'));
});

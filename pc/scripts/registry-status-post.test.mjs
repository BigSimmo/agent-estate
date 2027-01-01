import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_URL, EXIT_BUILD, EXIT_ESTOP, EXIT_HUB, EXIT_OK, EXIT_TOKEN, EXIT_USAGE, TIMEOUT_MS,
  assertHubContract, buildPayload, estopActive, estopPath, jobRow, main, parseArgs,
  readJobs, withJobs, MAX_BODY_BYTES,
  readToken, sendBody, summariseItems,
} from './registry-status-post.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TOKEN = 'synthetic-secret-token-do-not-print';

const sampleView = (over = {}) => ({
  generatedAt: '2026-12-20',
  counts: { total: 4, expiring30: 2, expiring14: 1, expired: 1, retired: 0, stale: 1 },
  items: [
    { id: 'agents:ok-one', kind: 'agents', owner: 'josh', expectedVersion: '1', expiresOn: null, checkedOn: '2026-12-10', stale: false },
    { id: 'connections:warn-one', kind: 'connections', owner: 'own', expectedVersion: null, expiresOn: '2026-12-25', checkedOn: '2026-12-01', stale: false },
    { id: 'renewals:fail-one', kind: 'renewals', owner: null, expectedVersion: null, expiresOn: '2026-12-01', checkedOn: null, stale: true },
    { id: 'docs:stale-one', kind: 'docs', owner: 'josh', expectedVersion: null, expiresOn: null, checkedOn: null, stale: true },
  ],
  ...over,
});

function capture() {
  const out = []; const errs = [];
  return { out, errs, io: { out: (s) => out.push(String(s)), err: (s) => errs.push(String(s)) } };
}

function stubBuild(view = sampleView()) {
  return async () => view;
}

describe('scheduled jobs', () => {
  const row = (over = {}) => ({ n: 'Example_Copy', l: '2026-12-31T20:30:00Z', c: 0, s: 3, e: true, ...over });
  test('only a finished zero code is ok', () => {
    assert.deepEqual(jobRow(row()), { task: 'Example_Copy', last: '2026-12-31T20:30:00.000Z', result: 'ok', off: false });
    assert.equal(jobRow(row({ c: 1 })).result, 'failed');
    assert.equal(jobRow(row({ c: -2147024894 })).result, 'failed');
    assert.equal(jobRow(row({ c: 267014 })).result, 'failed', 'stopped before it finished');
    assert.equal(jobRow(row({ c: 267009 })).result, 'running');
    assert.equal(jobRow(row({ s: 4, c: 0 })).result, 'running');
    assert.deepEqual(jobRow(row({ c: 267011, l: '1999-11-29T16:00:00Z', e: false })), { task: 'Example_Copy', last: null, result: 'never', off: true });
    for (const bad of [null, {}, row({ n: ' ' }), row({ c: '0' })]) assert.equal(jobRow(bad), null);
  });

  test('a failed or odd read gives nothing, and nothing beyond the four fields is passed on', () => {
    const read = (stdout, ok = true) => readJobs({ platform: 'win32', run: () => ({ ok, stdout }) });
    assert.equal(readJobs({ platform: 'linux', run: () => assert.fail('must not run') }), null);
    for (const r of [read('', false), read('not json'), read('{}'), read('[]')]) assert.equal(r, null);
    assert.deepEqual(Object.keys(read(JSON.stringify([row({ path: 'C:\\\\x', args: 'y' })]))[0]), ['task', 'last', 'result', 'off']);
  });

  test('a list that would not fit is left out', () => {
    const body = buildPayload(sampleView());
    assert.equal(withJobs(body, null), body);
    assert.equal(withJobs(body, [{ task: 'x'.repeat(MAX_BODY_BYTES) }]), body);
    assert.equal(withJobs(body, [jobRow(row())]).jobs.length, 1);
  });

  test('a broken job read never stops the registry post', async () => {
    const c = capture();
    const code = await main([], {
      env: { HERMES_ESTOP_PATH: join(tmpdir(), 'no-such-estop-marker') }, buildStatus: stubBuild(), repoCommit: () => null,
      jobs: () => { throw new Error('boom'); }, ...c.io,
    });
    assert.equal(code, EXIT_OK);
    assert.equal(JSON.parse(c.out[0]).jobs, undefined);
    assert.match(c.errs.join(' '), /sending the registry view only/);
  });

  test('reads the real Task Scheduler', { skip: process.platform !== 'win32' }, () => {
    const jobs = readJobs();
    assert.ok(Array.isArray(jobs) && jobs.length > 0, 'no tasks read');
    for (const j of jobs) assert.match(j.result, /^(ok|failed|running|never)$/);
  });
});

describe('payload', () => {
  test('matches the hub contract and includes counts, generated time, repo commit and ok/warn/fail', () => {
    const body = buildPayload(sampleView(), { repoCommit: 'a'.repeat(40) });
    assertHubContract(body);
    assert.equal(body.generatedAt, '2026-12-20');
    assert.deepEqual(body.counts, sampleView().counts);
    assert.equal(body.items.length, 4);
    assert.equal(body.repoCommit, 'a'.repeat(40));
    assert.deepEqual(body.summary, { ok: 1, warn: 2, fail: 1 });
    assert.ok(Buffer.byteLength(JSON.stringify(body), 'utf8') < 256 * 1024);
    for (const item of body.items) {
      assert.match(item.id, /^[a-z0-9][a-z0-9._:-]{0,99}$/);
      assert.equal(typeof item.stale, 'boolean');
    }
  });

  test('accepts extra top-level keys the same way the hub drops them', () => {
    const body = { ...buildPayload(sampleView(), { repoCommit: 'b'.repeat(40) }), extra: 'drop' };
    assert.equal(assertHubContract(body), true);
  });

  test('summariseItems counts fail before warn', () => {
    assert.deepEqual(summariseItems(sampleView().items, '2026-12-20'), { ok: 1, warn: 2, fail: 1 });
  });

  test('passes through valid optional renewOn counts including 0', () => {
    const view = sampleView({
      counts: { ...sampleView().counts, renewOverdue: 0, renewDue14: 14, renewDue30: 30 },
    });
    const body = buildPayload(view, { repoCommit: 'a'.repeat(40) });
    assert.equal(assertHubContract(body), true);
    assert.deepEqual(body.counts, view.counts);
  });

  test('omits absent or undefined optional renewOn counts', () => {
    const absent = buildPayload(sampleView(), { repoCommit: 'a'.repeat(40) });
    assert.equal(assertHubContract(absent), true);
    for (const k of ['renewOverdue', 'renewDue14', 'renewDue30']) {
      assert.equal(Object.hasOwn(absent.counts, k), false, `absent ${k}`);
    }

    const withUndefined = sampleView({
      counts: { ...sampleView().counts, renewOverdue: undefined, renewDue14: undefined, renewDue30: undefined },
    });
    const body = buildPayload(withUndefined, { repoCommit: 'a'.repeat(40) });
    assert.equal(assertHubContract(withUndefined), true);
    assert.equal(assertHubContract(body), true);
    for (const k of ['renewOverdue', 'renewDue14', 'renewDue30']) {
      assert.equal(Object.hasOwn(body.counts, k), false, `undefined ${k}`);
    }
  });

  test('rejects invalid optional renewOn counts in both buildPayload and assertHubContract', () => {
    const badValues = [-1, 1.5, '3', null, Number.NaN];
    for (const k of ['renewOverdue', 'renewDue14', 'renewDue30']) {
      for (const bad of badValues) {
        const view = sampleView({ counts: { ...sampleView().counts, [k]: bad } });
        assert.throws(() => buildPayload(view, { repoCommit: 'a'.repeat(40) }), new RegExp(`invalid_counts_${k}`), `buildPayload ${k}=${String(bad)}`);
        assert.throws(() => assertHubContract(view), new RegExp(`invalid_counts_${k}`), `assertHubContract ${k}=${String(bad)}`);
      }
    }
  });
});

describe('token lookup', () => {
  test('reads env, then token file, then injected CredMan, and never needs a new secret name', () => {
    assert.equal(readToken({ EDGE_HUB_TOKEN: ' abc ' }), 'abc');
    assert.equal(readToken({ EDGE_HUB_TOKEN_FILE: 'f' }, { read: () => 'filetok\nsecond\n' }), 'filetok');
    assert.equal(readToken({}, { credMan: () => 'credman-tok', platform: 'win32' }), 'credman-tok');
    assert.equal(readToken({}, { credMan: () => '', platform: 'win32' }), '');
  });
});

describe('CLI', () => {
  test('dry run is the default, sends nothing, and prints no token', async () => {
    let fetched = 0;
    const { out, errs, io } = capture();
    const code = await main([], {
      ...io,
      env: { EDGE_HUB_TOKEN: TOKEN, LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
      buildStatus: stubBuild(),
      repoCommit: async () => 'c'.repeat(40),
    });
    assert.equal(code, EXIT_OK);
    assert.equal(fetched, 0);
    const printed = JSON.parse(out.join('\n'));
    assert.equal(printed.generatedAt, '2026-12-20');
    assert.equal(printed.repoCommit, 'c'.repeat(40));
    assert.ok(printed.summary);
    const text = [...out, ...errs].join('\n');
    assert.ok(!text.includes(TOKEN));
    assert.match(errs.join('\n'), /dry run/);
  });

  test('--apply posts JSON with a bearer token to the default edge URL and never prints the token', async () => {
    const seen = [];
    const { out, errs, io } = capture();
    const code = await main(['--apply'], {
      ...io,
      env: { EDGE_HUB_TOKEN: TOKEN, LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl: async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, body: null }; },
      buildStatus: stubBuild(),
      repoCommit: async () => 'd'.repeat(40),
    });
    assert.equal(code, EXIT_OK);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, DEFAULT_URL);
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(seen[0].init.headers.authorization, `Bearer ${TOKEN}`);
    const posted = JSON.parse(seen[0].init.body);
    assertHubContract(posted);
    assert.equal(posted.repoCommit, 'd'.repeat(40));
    assert.ok(![...out, ...errs].join('\n').includes(TOKEN));
  });

  test('token never appears in output when the hub fails or the token is missing', async () => {
    const { out, errs, io } = capture();
    const envBase = { LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) };
    const fail = await main(['--apply'], {
      ...io, env: { ...envBase, EDGE_HUB_TOKEN: TOKEN },
      fetchImpl: async () => ({ ok: false, status: 503, body: null }),
      buildStatus: stubBuild(), repoCommit: async () => 'e'.repeat(40), timeoutMs: 50,
    });
    assert.equal(fail, EXIT_HUB);
    const missing = await main(['--apply'], {
      ...io, env: envBase, fetchImpl: async () => { throw new Error('should not fetch'); },
      buildStatus: stubBuild(), repoCommit: async () => 'e'.repeat(40),
      credMan: () => '',
    });
    assert.equal(missing, EXIT_TOKEN);
    const text = [...out, ...errs].join('\n');
    assert.ok(!text.includes(TOKEN));
    assert.ok(!/Bearer\s+\S+/.test(text));
  });

  test('ESTOP file stops execution before build and before posting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'regstat-estop-'));
    writeFileSync(join(root, 'ESTOP'), 'stop');
    let built = 0; let fetched = 0;
    const { errs, io } = capture();
    const code = await main(['--apply'], {
      ...io,
      env: { HERMES_ESTOP_PATH: join(root, 'ESTOP'), EDGE_HUB_TOKEN: TOKEN },
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
      buildStatus: async () => { built += 1; return sampleView(); },
      repoCommit: async () => 'f'.repeat(40),
    });
    assert.equal(code, EXIT_ESTOP);
    assert.equal(built, 0);
    assert.equal(fetched, 0);
    assert.match(errs.join('\n'), /ESTOP/);
    assert.ok(!errs.join('\n').includes(TOKEN));
  });

  test('LOCALAPPDATA override finds hermes/ESTOP on any platform', async () => {
    const local = mkdtempSync(join(tmpdir(), 'regstat-local-'));
    mkdirSync(join(local, 'hermes'), { recursive: true });
    writeFileSync(join(local, 'hermes', 'ESTOP'), '');
    assert.equal(estopPath({ LOCALAPPDATA: local }), join(local, 'hermes', 'ESTOP'));
    let fetched = 0;
    const code = await main(['--apply'], {
      env: { LOCALAPPDATA: local, EDGE_HUB_TOKEN: TOKEN },
      fetchImpl: async () => { fetched += 1; return {}; },
      buildStatus: stubBuild(),
      out: () => {}, err: () => {},
    });
    assert.equal(code, EXIT_ESTOP);
    assert.equal(fetched, 0);
  });

  test('hub timeout retries once and exits with a clear code, without leaking the token', async () => {
    let calls = 0;
    const { errs, io } = capture();
    const fetchImpl = (_url, init) => new Promise((_, reject) => {
      calls += 1;
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const code = await main(['--apply'], {
      ...io,
      env: { EDGE_HUB_TOKEN: TOKEN, LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl, timeoutMs: 40,
      buildStatus: stubBuild(), repoCommit: async () => '1'.repeat(40),
    });
    assert.equal(code, EXIT_HUB);
    assert.equal(calls, 2);
    assert.match(errs.join('\n'), /attempts 2/);
    assert.ok(!errs.join('\n').includes(TOKEN));
    assert.equal(TIMEOUT_MS, 10_000);
  });

  test('ESTOP raised after the first failed POST skips the retry and exits 4', async () => {
    const root = mkdtempSync(join(tmpdir(), 'regstat-retry-estop-'));
    const marker = join(root, 'ESTOP');
    let calls = 0;
    const { errs, io } = capture();
    const code = await main(['--apply'], {
      ...io,
      env: { HERMES_ESTOP_PATH: marker, EDGE_HUB_TOKEN: TOKEN },
      fetchImpl: async () => {
        calls += 1;
        writeFileSync(marker, 'stop');
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      },
      buildStatus: stubBuild(),
      repoCommit: async () => '4'.repeat(40),
    });
    assert.equal(code, EXIT_ESTOP);
    assert.equal(calls, 1);
    assert.match(errs.join('\n'), /ESTOP/);
    assert.match(errs.join('\n'), /may already have reached the hub/);
    assert.ok(!errs.join('\n').includes(TOKEN));
  });

  test('owner-released ESTOP does not stop; expired and unreadable markers still stop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'regstat-life-'));
    const released = join(root, 'released');
    writeFileSync(released, JSON.stringify({ active: false, reason: 'released' }));
    assert.equal(estopActive({ HERMES_ESTOP_PATH: released }), false);

    const expired = join(root, 'expired');
    writeFileSync(expired, JSON.stringify({ active: true, expires_at: '2020-01-01T00:00:00Z' }));
    assert.equal(estopActive({ HERMES_ESTOP_PATH: expired }), true);

    const unreadable = join(root, 'unreadable');
    mkdirSync(unreadable);
    assert.equal(estopActive({ HERMES_ESTOP_PATH: unreadable }), true);

    let fetched = 0;
    const code = await main(['--apply'], {
      env: { HERMES_ESTOP_PATH: expired, EDGE_HUB_TOKEN: TOKEN },
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
      buildStatus: stubBuild(),
      out: () => {}, err: () => {},
    });
    assert.equal(code, EXIT_ESTOP);
    assert.equal(fetched, 0);
  });

  test('401/403 are not retried; 408/429/5xx are retried once', async () => {
    for (const status of [401, 403]) {
      let calls = 0;
      const denied = await sendBody(DEFAULT_URL, { ok: true }, TOKEN, {
        fetchImpl: async () => { calls += 1; return { ok: false, status, body: null }; },
      });
      assert.equal(denied.attempts, 1, `status ${status}`);
      assert.equal(calls, 1, `status ${status}`);
    }
    for (const status of [408, 429, 503]) {
      let calls = 0;
      const busy = await sendBody(DEFAULT_URL, { ok: true }, TOKEN, {
        fetchImpl: async () => { calls += 1; return { ok: false, status, body: null }; },
      });
      assert.equal(busy.attempts, 2, `status ${status}`);
      assert.equal(calls, 2, `status ${status}`);
    }
  });

  test('permanent fetch errors and failed auth-response cleanup are not retried', async () => {
    for (const failure of ['unexpected redirect', 'invalid headers']) {
      let calls = 0;
      const res = await sendBody(DEFAULT_URL, {}, TOKEN, {
        fetchImpl: async () => {
          calls += 1;
          throw new TypeError('fetch failed', { cause: new Error(failure) });
        },
      });
      assert.equal(res.ok, false);
      assert.equal(calls, 1);
    }

    const res = await sendBody(DEFAULT_URL, {}, TOKEN, {
      fetchImpl: async () => ({
        ok: false, status: 403, body: { cancel() { throw new Error('response closed'); } },
      }),
    });
    assert.equal(res.attempts, 1);
    assert.equal(res.status, 403);
  });

  test('non-approved URL is refused before the bearer is read or attached', async () => {
    let fetched = 0; let cred = 0;
    const { errs, io } = capture();
    const code = await main(['--apply', '--url', 'https://evil.example/api/registry-status'], {
      ...io,
      env: { EDGE_HUB_TOKEN: TOKEN, LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
      credMan: () => { cred += 1; return TOKEN; },
      buildStatus: stubBuild(),
      repoCommit: async () => '5'.repeat(40),
    });
    assert.equal(code, EXIT_USAGE);
    assert.equal(fetched, 0);
    assert.equal(cred, 0);
    assert.ok(!errs.join('\n').includes(TOKEN));
  });

  test('dry run leaves registry/views/status.json unchanged', async () => {
    const repoRoot = join(here, '..', '..');
    const viewPath = join(repoRoot, 'registry', 'views', 'status.json');
    const before = readFileSync(viewPath);
    const beforeStat = statSync(viewPath);
    const code = await main(['--repo', repoRoot], {
      env: { LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl: async () => { throw new Error('dry run must not fetch'); },
      out: () => {}, err: () => {},
    });
    assert.equal(code, EXIT_OK);
    assert.deepEqual(readFileSync(viewPath), before);
    assert.equal(statSync(viewPath).mtimeMs, beforeStat.mtimeMs);
  });

  test('unreachable hub retries once and exits 3', async () => {
    let calls = 0;
    const res = await sendBody('https://edge.joshsimpson.me/api/registry-status', { ok: true }, TOKEN, {
      timeoutMs: 50,
      fetchImpl: async () => { calls += 1; throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); },
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 0);
    assert.equal(res.attempts, 2);
    assert.equal(calls, 2);
    assert.ok(!JSON.stringify(res).includes(TOKEN));
  });

  test('invalid view fails closed without posting', async () => {
    let fetched = 0;
    const code = await main(['--apply'], {
      env: { EDGE_HUB_TOKEN: TOKEN, LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-')) },
      fetchImpl: async () => { fetched += 1; return { ok: true, status: 200 }; },
      buildStatus: async () => ({ generatedAt: 'nope', counts: {}, items: [] }),
      repoCommit: async () => '2'.repeat(40),
      out: () => {}, err: () => {},
    });
    assert.equal(code, EXIT_BUILD);
    assert.equal(fetched, 0);
  });

  test('parseArgs defaults to dry run', () => {
    assert.equal(parseArgs([]).apply, false);
    assert.equal(parseArgs(['--apply']).apply, true);
    assert.equal(parseArgs(['--url', 'https://example.test/x']).url, 'https://example.test/x');
  });
});

describe('live registry build', () => {
  test('real build.py status output becomes a hub-valid compact body under 256 KB', () => {
    const repoRoot = join(here, '..', '..');
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const stdout = execFileSync(py, ['-B', join(repoRoot, 'registry', 'build.py'), 'status'], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60000,
    });
    const view = JSON.parse(stdout);
    const body = buildPayload(view, { repoCommit: '3'.repeat(40) });
    assertHubContract(body);
    assert.equal(typeof body.counts.total, 'number');
    assert.equal(body.summary.ok + body.summary.warn + body.summary.fail, body.items.length);
    assert.ok(Buffer.byteLength(JSON.stringify(body), 'utf8') < 256 * 1024);
    const committed = JSON.parse(readFileSync(join(repoRoot, 'registry', 'views', 'status.json'), 'utf8'));
    assert.deepEqual(Object.keys(committed).sort(), ['counts', 'generatedAt', 'items']);
  });
});

describe('installer script', () => {
  test('registers Estate_Registry_Status_Daily disabled, at 07:40, hidden, IgnoreNew and user-level', () => {
    const src = readFileSync(join(here, 'install-registry-status-task.ps1'), 'utf8');
    assert.match(src, /Estate_Registry_Status_Daily/);
    assert.match(src, /07:40/);
    assert.match(src, /MultipleInstances IgnoreNew/);
    assert.match(src, /-Hidden/);
    assert.match(src, /New-ScheduledTaskPrincipal/);
    assert.match(src, /\[switch\]\$Uninstall/);
    assert.match(src, /\[switch\]\$Apply/);
    assert.match(src, /registry-status-post\.mjs/);
    assert.match(src, /--apply --repo/);
    assert.match(src, /New-ScheduledTaskSettingsSet -Disable/);
    assert.match(src, /-Uninstall -TaskName/);
    assert.doesNotMatch(src, /\b(?:Enable|Disable|Set|Unregister)-ScheduledTask\b/);
    assert.doesNotMatch(src, /CLOUDFLARE_EDGE_HUB_TOKEN\s*=/);
  });

  test('installer stages disabled tasks and checks undo receipts without changing existing tasks', { skip: process.platform !== 'win32' }, () => {
    const fixture = join(here, 'test-registry-status-task-ownership.ps1');
    execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', fixture], {
      env: {
        ...process.env,
        REGISTRY_INSTALLER_FIXTURE: join(here, 'install-registry-status-task.ps1'),
        REGISTRY_REPO_FIXTURE: join(here, '..', '..'),
        REGISTRY_NODE_FIXTURE: process.execPath,
        LOCALAPPDATA: mkdtempSync(join(tmpdir(), 'regstat-scheduler-')),
      },
      stdio: 'pipe',
    });
  });

});

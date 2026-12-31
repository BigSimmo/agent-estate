import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermesArgs, ask } from './cloud-hermes.mjs';
import { CLOUD_AGENTS, cloudStop, createCloudRecipes, startCloudLine } from './cloud-line.mjs';
import { cookieStore, gatewayOrigin, openGateway, pairReason, readCloudDevice, readSecret } from './cloud-openclaw.mjs';
import { REMOTE_COMMAND } from './hermes-cloud-ssh.mjs';
import { pair } from './openclaw-pair.mjs';
import { startGateway } from './test-gateway.mjs';

const skip = process.platform === 'win32' && 'runs on the Linux server only';
const settled = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(20)) if (check()) return;
  assert.fail('timed out');
};

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-line-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Stand-ins for the two real programs. A question may tell them what to do.
function standIns(t) {
  const dir = folder(t);
  writeFileSync(join(dir, 'agent.mjs'), `
    import { appendFileSync } from 'node:fs'
    let q = ''; for await (const c of process.stdin) q += c
    if (q.includes('wait')) {
      process.on('SIGTERM', () => { if (q.includes('stubborn')) return; appendFileSync(process.argv[1] + '.log', 'cancelled'); process.exit(1) })
      appendFileSync(process.argv[1] + '.log', 'pid ' + process.pid + ' '); setInterval(() => {}, 1000)
    } else process.stdout.write(JSON.stringify({ text: q.includes('env') ? Object.keys(process.env).join() : 'four', tools: [] }))`);
  const url = pathToFileURL(join(dir, 'agent.mjs')).href;
  return { programs: { 'hermes-cloud': url, openclaw: url }, log: () => existsSync(join(dir, 'agent.mjs.log')) ? readFileSync(join(dir, 'agent.mjs.log'), 'utf8') : '' };
}

function line(t, { stopped = () => false, programs, readLoad, recipes } = {}) {
  const frames = [];
  const listeners = {};
  const socket = {
    readyState: 1, close() { this.readyState = 3; }, send: text => frames.push(JSON.parse(text)),
    addEventListener(name, handler) { listeners[name] = handler; },
  };
  let total = 0;
  const running = startCloudLine({
    env: {}, dial: async () => socket, stopped,
    ...recipes ?? createCloudRecipes({ PATH: process.env.PATH, ANTHROPIC_API_KEY: 'no', OPENCLAW_CLOUD_TOKEN_FILE: '/x' }, undefined, programs),
    readLoad: readLoad ?? (() => ({ total: total += 100, idle: total * 0.9, cores: 2, free: 4 * 2 ** 30 })),
  });
  t.after(() => running.close());
  return {
    frames, running,
    ask(agent, text = 'Synthetic: two plus two?') {
      const id = randomUUID();
      listeners.message({ data: JSON.stringify({ id, agent, text }) });
      return { id, end: async () => { await settled(() => frames.some(f => f.id === id && f.status !== 'started')); return frames.find(f => f.id === id && f.status !== 'started'); } };
    },
  };
}
const ready = () => delay(2200); // Two calm one-second readings, as on the PC.

test('answers for the three cloud agents together, and for no other', { skip }, async t => {
  const { programs } = standIns(t);
  const { ask, frames } = line(t, { programs });
  await ready();
  const [hermes, openclaw] = await Promise.all([ask('hermes-cloud').end(), ask('openclaw-cloud').end()]);
  assert.match(hermes.text, /^\[Hermes Cloud, .*\] four$/);
  assert.equal(openclaw.text, 'four');
  assert.match((await ask('openclaw-local').end()).text, /^\[OpenClaw Local, answered by OpenClaw Cloud, text only\] four$/);
  // The programs get only the settings they use.
  assert.doesNotMatch((await ask('openclaw-cloud', 'env').end()).text, /ANTHROPIC/);
  const before = frames.length;
  for (const agent of ['hermes-local', 'codex', 'dot', 'claude-cli', 'pc']) ask(agent);
  await delay(200);
  assert.equal(frames.length, before);
});

test('refuses a second OpenClaw answer before it starts, so the PC may take it', { skip }, async t => {
  const { programs, log } = standIns(t);
  const { ask } = line(t, { programs });
  await ready();
  ask('openclaw-cloud', 'wait');
  await settled(() => log());
  assert.equal((await ask('openclaw-local').end()).reason, 'did not start');
  assert.match((await ask('hermes-cloud').end()).text, /four/);
});

test('a stop refuses new questions, and cancels a running one within two seconds, even one that ignores it', { skip }, async t => {
  for (const question of ['wait', 'wait stubborn']) {
    let stop = false;
    const { programs, log } = standIns(t);
    const { ask } = line(t, { programs, stopped: () => stop });
    await ready();
    const run = ask('openclaw-cloud', question);
    await settled(() => log());
    stop = true;
    assert.deepEqual(await run.end(), { id: run.id, status: 'cancelled', reason: 'stopped' });
    const pid = Number(log().match(/pid (\d+)/)[1]);
    await settled(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 2500);
    assert.equal(log().includes('cancelled'), question === 'wait');
    assert.equal((await ask('openclaw-cloud').end()).reason, 'stopped');
  }
});

test('a busy or unreadable server refuses as full', { skip }, async t => {
  const { programs } = standIns(t);
  for (const readLoad of [() => null, () => ({ total: 1, idle: 1, cores: 2, free: 2 ** 29 })]) {
    const { ask } = line(t, { programs, readLoad });
    await ready();
    assert.equal((await ask('hermes-cloud').end()).reason, 'host full');
  }
});

test('the server emergency stop covers all three, and anything unclear means stopped', t => {
  const dir = folder(t);
  const file = join(dir, 'ESTOP');
  const stopped = cloudStop(file);
  for (const agent of CLOUD_AGENTS) assert.equal(stopped(agent), false);
  assert.equal(stopped('hermes-local'), true);
  for (const marker of ['', 'stop', '{"reason":"test"}', '{broken', JSON.stringify({ expires_at: new Date(Date.now() + 60_000).toISOString() })]) {
    writeFileSync(file, marker);
    for (const agent of CLOUD_AGENTS) assert.equal(stopped(agent), true, marker);
  }
  rmSync(file);
  mkdirSync(file);
  assert.equal(stopped('hermes-cloud'), true);
  assert.equal(cloudStop(join(dir, 'missing', 'ESTOP'))('hermes-cloud'), true);
});

test('opens the gateway through the hosting page, pairs its own device and keeps it private', { skip }, async t => {
  const dir = folder(t);
  const gateway = await startGateway(() => ({ payload: {} }), {
    auth: ({ role, scopes, auth }) => ({ role, scopes, ...(auth.bootstrapToken && { deviceToken: 'device-token' }) }),
  });
  t.after(() => gateway.close());
  const calls = [];
  const get = async (url, options) => {
    calls.push([options.method ?? 'GET', url, options.headers?.Cookie, options.redirect]);
    return new Response(null, { status: 302, headers: [['set-cookie', calls.length % 2 ? 'page=one; Path=/; HttpOnly' : 'ok=two; Path=/']] });
  };
  const origin = gateway.url.replace(/^ws/, 'http');
  const open = openGateway({ origin, token: 'a/b', get });
  const file = join(dir, 'openclaw-device.json');
  const code = Buffer.from(JSON.stringify({ bootstrapToken: 'x'.repeat(32) })).toString('base64url');
  await pair(code, file, { url: gateway.url, connect: open });
  assert.deepEqual(calls.slice(0, 2), [
    ['GET', `${origin}/?token=a%2Fb`, undefined, 'manual'], ['POST', `${origin}/confirm-no-model-keys`, 'page=one', 'manual'],
  ]);
  assert.equal(gateway.upgrades[0].cookie, 'page=one; ok=two');
  assert.equal(gateway.upgrades[0].origin, origin);
  assert.deepEqual(gateway.connects[1].auth, { token: 'device-token' });
  assert.equal(calls.length, 2); // One visit to the slow page serves both sign-ins.
  assert.equal(readCloudDevice(file, origin).token, 'device-token');
  assert.throws(() => readCloudDevice(file, 'https://elsewhere.example'), /Invalid device/);
  chmodSync(file, 0o640);
  assert.throws(() => readSecret(file), /Unsafe secret file/);
  await assert.rejects(openGateway({ origin, token: 'x', get: async () => new Response(null, { status: 401 }) })({}), /page refused/);
});

test('keeps the page cookie between answers, and gets a new one only when the kept one no longer works', { skip }, async t => {
  const dir = folder(t);
  const gateway = await startGateway(() => ({ payload: {} }), { auth: ({ role, scopes }) => ({ role, scopes }) });
  t.after(() => gateway.close());
  const origin = gateway.url.replace(/^ws/, 'http');
  let visits = 0;
  const get = async () => new Response(null, { status: 302, headers: { 'set-cookie': `page=${++visits}` } });
  const { privateKey } = generateKeyPairSync('ed25519');
  // Each answer is a new program, so each one opens the store again.
  const answer = async url => (await openGateway({ origin, token: 'x', get, store: cookieStore(dir) })({ url, privateKey, token: 'device' })).stop();
  await answer(gateway.url);
  await answer(gateway.url);
  assert.equal(visits, 2); // The two steps of one visit.
  assert.equal(gateway.upgrades[1].cookie, 'page=2');
  assert.equal(statSync(join(dir, 'page-cookie.json')).mode & 0o777, 0o600);
  await assert.rejects(answer('ws://127.0.0.1:1'), /Gateway closed/); // Tried again once with a new cookie, then given up.
  assert.equal(visits, 4);
  await answer(gateway.url);
  assert.equal(gateway.upgrades[2].cookie, 'page=4');
  writeFileSync(join(dir, 'page-cookie.json'), JSON.stringify({ origin: 'https://elsewhere.example', cookie: 'other' }), { mode: 0o600 });
  await answer(gateway.url);
  assert.equal(visits, 6);
});

test('uses only a plain gateway host name', t => {
  assert.equal(gatewayOrigin({ OPENCLAW_UPSTREAM_HOST: 'Claw.Example.net' }), 'https://claw.example.net');
  const file = join(folder(t), 'c.json');
  writeFileSync(file, '{"upstream_host":"claw.example.net"}');
  assert.equal(gatewayOrigin({ OPENCLAW_CLOUD_CONFIG: file }), 'https://claw.example.net');
  for (const host of ['localhost', 'a@b.example', 'a.example/x', 'a.example:80', '127.0.0.1', 'a..example']) {
    assert.throws(() => gatewayOrigin({ OPENCLAW_UPSTREAM_HOST: host }), /Invalid gateway host/);
  }
});

test('Hermes Cloud is asked over the server\'s own pinned login, with no text on the command line', async t => {
  const env = { HERMES_CLOUD_SSH_HOST: 'hermes.example', HERMES_CLOUD_SSH_USER: 'svc', HERMES_CLOUD_SSH_KNOWN_HOSTS: '/etc/known', PATH: process.env.PATH };
  const args = hermesArgs(env);
  assert.deepEqual(args.slice(-2), ['svc@hermes.example', REMOTE_COMMAND]);
  assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('ForwardAgent=no'));
  assert.throws(() => hermesArgs({ ...env, HERMES_CLOUD_SSH_KNOWN_HOSTS: '' }), /Unexpected SSH settings/);
  assert.throws(() => hermesArgs({ ...env, HERMES_CLOUD_SSH_HOST: '-oProxyCommand=x' }), /Unexpected SSH settings/);
  assert.ok(args.includes('PubkeyAuthentication=no'));
  assert.deepEqual(hermesArgs({ ...env, HERMES_CLOUD_SSH_KEY_FILE: '/run/key' }).slice(-4, -2), ['-i', '/run/key']);
  if (!skip) assert.equal(spawnSync('ssh', ['-G', ...args], { encoding: 'utf8' }).status ?? 0, 0);
  if (skip) return;
  const dir = folder(t);
  const exe = join(dir, 'ssh');
  for (const [exit, expected] of [[0, 0], [75, 75], [77, 1], [255, 1]]) {
    writeFileSync(exe, `#!/bin/sh\ncat > ${dir}/in\nexit ${exit}\n`, { mode: 0o755 });
    assert.equal(await ask('synthetic question', { ...env, HERMES_CLOUD_SSH_EXE: exe }), expected);
    assert.equal(JSON.parse(readFileSync(join(dir, 'in'), 'utf8')).prompt, 'synthetic question');
  }
});

// The real programs, with a made-up gateway in place of the internet address.
async function realOpenClaw(t, answer) {
  const dir = folder(t);
  const gateway = await startGateway((method, params) => ({
    'config.get': { payload: { config: { agents: { defaults: { model: { primary: 'openai/gpt-6.2-sol' } } } } } },
    'agents.list': { payload: { defaultId: 'main' } },
    'models.authStatus': { payload: { providers: [{ provider: 'openai', profiles: [{ type: 'oauth' }] }] } },
  })[method] ?? answer(method, params));
  t.after(() => gateway.close());
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(dir, 'openclaw-device.json'), JSON.stringify({
    url: 'wss://claw.example.net', token: 'device', privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }), { mode: 0o600 });
  writeFileSync(join(dir, 'page.token'), 'page\n', { mode: 0o600 });
  writeFileSync(join(dir, 'internet.mjs'), `
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { 'set-cookie': 'a=1' } })
    const Real = WebSocket
    globalThis.WebSocket = class extends Real { constructor(url, options) { super(url === 'wss://claw.example.net' ? '${gateway.url}' : 'ws://0.0.0.0:1', options) } }`);
  const env = {
    PATH: process.env.PATH, SWITCHBOARD_STATE: dir, OPENCLAW_UPSTREAM_HOST: 'claw.example.net', OPENCLAW_CLOUD_TOKEN_FILE: join(dir, 'page.token'),
  };
  const launch = (file, args, options) => spawn(file, ['--import', pathToFileURL(join(dir, 'internet.mjs')).href, ...args], options);
  return { ...createCloudRecipes(env, launch), held: () => existsSync(join(dir, 'switchboard', 'openclaw-run.json')) };
}
const answered = text => ({ payload: { status: 'ok', result: {
  payloads: [{ text }], meta: { systemPromptReport: { tools: { entries: [] } }, agentMeta: { provider: 'openai', model: 'gpt-6.2-sol' } },
} } });

test('the real OpenClaw program answers, and leaves no record behind', { skip }, async t => {
  const { held, ...recipes } = await realOpenClaw(t, () => answered('from OpenClaw Cloud'));
  const { ask } = line(t, { recipes });
  await ready();
  assert.equal((await ask('openclaw-cloud').end()).text, 'from OpenClaw Cloud');
  assert.equal(held(), false);
});

test('a stop cancels OpenClaw\'s run on its own server, and an unconfirmed one blocks the next until it has ended', { skip }, async t => {
  const calls = [];
  let aborts = false, ended = false;
  const { held, ...recipes } = await realOpenClaw(t, (method, params) => {
    calls.push(method);
    if (method === 'agent') return calls.filter(name => name === 'agent').length < 3 ? undefined : answered('after');
    if (method === 'chat.abort') return { payload: aborts ? { aborted: true, runIds: [params.runId] } : { aborted: false } };
    return { payload: ended ? { runId: params.runId, status: 'ok' } : { runId: params.runId, status: 'timeout' } };
  });
  let stop = false;
  const { ask } = line(t, { recipes, stopped: () => stop });
  await ready();
  const count = name => calls.filter(call => call === name).length;
  const stopRun = async nth => {
    const run = ask('openclaw-cloud');
    await settled(() => count('agent') === nth);
    stop = true;
    assert.equal((await run.end()).status, 'cancelled');
    await delay(1700);
    stop = false;
  };
  aborts = true;
  await stopRun(1);
  assert.equal(held(), false); // The gateway confirmed it.
  aborts = false;
  await stopRun(2);
  assert.equal(held(), true);
  assert.equal((await ask('openclaw-cloud').end()).reason, 'host unavailable');
  assert.equal(count('agent'), 2); // Nothing new was started.
  ended = true;
  assert.equal((await ask('openclaw-cloud').end()).text, 'after');
  assert.equal(held(), false);
});

test('the installed files are enough to start, and a missing or shared key stops it', { skip }, t => {
  const root = folder(t);
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const files = readFileSync(new URL('./cloud-line-files.txt', import.meta.url), 'utf8').trim().split('\n');
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(repo, file), join(root, file));
  }
  for (const file of files.filter(name => name.endsWith('.mjs'))) {
    for (const [, target] of readFileSync(join(repo, file), 'utf8').matchAll(/ from '(\.\.?\/[^']+)'/g)) {
      assert.ok(existsSync(join(root, dirname(file), target)), `${file} needs ${target}`);
    }
  }
  const run = env => spawnSync(process.execPath, [join(root, 'vm/switchboard/cloud-line.mjs')], { env, encoding: 'utf8', timeout: 10_000 });
  const key = join(root, 'line.key');
  assert.equal(run({ SWITCHBOARD_STATE: root, SWITCHBOARD_KEY_FILE: key }).status, 1);
  writeFileSync(key, 'synthetic', { mode: 0o644 });
  chmodSync(key, 0o644); // Restrictive umasks must not turn this shared-key fixture into a private one.
  const shared = run({ SWITCHBOARD_STATE: root, SWITCHBOARD_KEY_FILE: key });
  assert.deepEqual([shared.status, shared.stdout, shared.stderr], [1, '', 'Cloud line could not start.\n']);
  // Past the imports and the settings: the loaded programs refuse only what they are given.
  for (const [name, ...args] of [['cloud-openclaw.mjs', 'other'], ['cloud-hermes.mjs']]) {
    const child = spawnSync(process.execPath, [join(root, 'vm/switchboard', name), ...args], { env: {}, input: '', encoding: 'utf8' });
    assert.deepEqual([child.status, child.stderr], [1, '']);
  }
});

test('an exhausted pairing budget stops the cloud handshake after page sign-in', async () => {
  const waitAbort = signal => new Promise(resolve => {
    if (signal.aborted) return resolve();
    const keep = setTimeout(() => {}, 5_000);
    signal.addEventListener('abort', () => { clearTimeout(keep); resolve(); }, { once: true });
  });
  let visits = 0;
  const open = openGateway({ origin: 'https://example.test', token: 'fake', get: async (_, { signal }) => {
    visits++;
    await waitAbort(signal);
    return new Response(null, { headers: { 'set-cookie': 'test=yes' } });
  } });
  await assert.rejects(open({ bootstrapToken: 'fake' }, { deadline: Date.now() + 10 }), /^Error: Gateway timeout$/);
  assert.equal(visits, 1, 'an already-timed-out sign-in does not start the second page step');
  await assert.rejects(open({ bootstrapToken: 'fake' }, { deadline: Date.now() - 1 }), /^Error: Gateway timeout$/);
  assert.equal(visits, 1);

  // A signal-aware fetch abort also becomes Gateway timeout, and a network error never quotes the token URL.
  const aborting = openGateway({ origin: 'https://example.test', token: 'page-secret-999', get: async (_, { signal }) => {
    await waitAbort(signal);
    throw signal.reason;
  } });
  await assert.rejects(aborting({ bootstrapToken: 'fake' }, { deadline: Date.now() + 10 }), /^Error: Gateway timeout$/);
  const broken = openGateway({ origin: 'https://example.test', token: 'page-secret-999', get: async url => { throw new TypeError(`fetch failed for ${url}`); } });
  await assert.rejects(broken({ bootstrapToken: 'fake' }), /^Error: Gateway unavailable$/);
  const cancelAbort = openGateway({ origin: 'https://example.test', token: 'page-secret-999', get: async (_, { signal }) => ({
    status: 302,
    headers: { getSetCookie: () => ['test=yes'] },
    body: { async cancel() { await waitAbort(signal); throw signal.reason; } },
  }) });
  await assert.rejects(cancelAbort({ bootstrapToken: 'fake' }, { deadline: Date.now() + 10 }), /^Error: Gateway timeout$/);
});

test('cloud pairing only prints fixed reason codes or texts, and recovers if the page cookie expires mid-wait', { skip }, async t => {
  assert.equal(pairReason({ details: { code: 'AUTH_BOOTSTRAP_TOKEN_INVALID' } }), 'AUTH_BOOTSTRAP_TOKEN_INVALID');
  assert.equal(pairReason(new Error('Gateway page refused')), 'Gateway page refused');
  assert.equal(pairReason({ details: { code: 'LOOKS_LIKE_A_CODE_BUT_ISNT' } }), 'unexpected error');
  assert.equal(pairReason({ details: { code: 'synthetic-one-time-code-000' }, message: 'Unexpected token in "https://example.test/?token=secret"' }), 'unexpected error');

  const dir = folder(t);
  let phase = 0;
  const gateway = await startGateway(() => ({ payload: {} }), {
    refuse: () => phase === 1 ? { error: { code: 'NOT_PAIRED', details: { code: 'PAIRING_REQUIRED' } } } : undefined,
    auth: ({ role, scopes, auth }) => ({ role, scopes, ...(auth.bootstrapToken && { deviceToken: 'device-token' }) }),
  });
  t.after(() => gateway.close());
  const origin = gateway.url.replace(/^ws/, 'http');
  let signIns = 0;
  const get = async (_, options) => {
    if ((options.method ?? 'GET') === 'GET') signIns += 1;
    return new Response(null, { status: 302, headers: { 'set-cookie': `page=s${signIns}` } });
  };
  const open = openGateway({ origin, token: 'page-secret', get });
  const file = join(dir, 'openclaw-device.json');
  const bootstrapToken = 'synthetic-one-time-code-000';
  const code = Buffer.from(JSON.stringify({ bootstrapToken })).toString('base64url');
  const connect = async (device, options) => {
    phase += 1;
    // Simulate the hosting page cookie expiring after the first PAIRING_REQUIRED wait.
    if (phase === 2) return open({ ...device, url: 'ws://127.0.0.1:1' }, options);
    return open(device, options);
  };
  const id = await pair(code, file, { url: gateway.url, connect, everyMs: 5, waitMs: 5_000 });
  assert.equal(signIns, 2, 'a dropped connection while waiting fetches a fresh page cookie');
  assert.equal(gateway.upgrades.at(-1).cookie, 'page=s2');
  assert.equal(readCloudDevice(file, origin).token, 'device-token');
  assert.ok(gateway.connects.every(({ device }) => device.id === id));

  // Refreshing a stale cookie from disk also respects the pairing deadline.
  const waitAbort = signal => new Promise(resolve => {
    if (signal.aborted) return resolve();
    const keep = setTimeout(() => {}, 5_000);
    signal.addEventListener('abort', () => { clearTimeout(keep); resolve(); }, { once: true });
  });
  const rejector = await startGateway(() => ({ payload: {} }));
  rejector.close();
  let refreshCalls = 0;
  const staleStore = { read: () => 'stale=1', save() {} };
  const refreshOpen = openGateway({ origin, token: 'page-secret', store: staleStore, get: async (_, { signal }) => {
    refreshCalls += 1;
    await waitAbort(signal);
    throw signal.reason;
  } });
  const { privateKey } = generateKeyPairSync('ed25519');
  await assert.rejects(refreshOpen({ url: rejector.url, privateKey, token: 'device' }, { deadline: Date.now() + 500 }), /^Error: Gateway timeout$/);
  assert.equal(refreshCalls, 1);

  // CLI pair failure never leaks a reflected token or malformed gateway text to stderr.
  const cliDir = folder(t);
  const badGateway = await startGateway(() => ({ payload: {} }), {
    refuse: () => ({ error: { code: 'NOT_PAIRED', details: { code: bootstrapToken } } }),
  });
  t.after(() => badGateway.close());
  writeFileSync(join(cliDir, 'page.token'), 'page-secret-value\n', { mode: 0o600 });
  writeFileSync(join(cliDir, 'fake-net.mjs'), `
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { 'set-cookie': 'a=1' } })
    const Real = WebSocket
    globalThis.WebSocket = class extends Real { constructor(url, options) { super(url === 'wss://claw.example.net' ? '${badGateway.url}' : 'ws://0.0.0.0:1', options) } }`);
  writeFileSync(join(cliDir, 'bad-json-net.mjs'), `
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { 'set-cookie': 'a=1' } })
    globalThis.WebSocket = class extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('message'), { data: 'SECRET_MALFORMED_FRAME_PAYLOAD' }))); }
      close() {}
    }`);
  const cli = fileURLToPath(new URL('./cloud-openclaw.mjs', import.meta.url));
  const env = { PATH: process.env.PATH, SWITCHBOARD_STATE: cliDir, OPENCLAW_UPSTREAM_HOST: 'claw.example.net', OPENCLAW_CLOUD_TOKEN_FILE: join(cliDir, 'page.token') };
  const runCli = (args, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args, cli, 'pair'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', reject);
    child.once('close', status => resolve([status, Buffer.concat(out).toString('utf8'), Buffer.concat(err).toString('utf8')]));
    child.stdin.end(input);
  });
  assert.deepEqual(await runCli(['--import', pathToFileURL(join(cliDir, 'fake-net.mjs')).href], code), [1, '', 'Not paired: Gateway refused\n']);
  assert.deepEqual(await runCli([], 'raw-secret-input-not-json'), [1, '', 'Not paired: Invalid code\n']);
  assert.deepEqual(await runCli(['--import', pathToFileURL(join(cliDir, 'bad-json-net.mjs')).href], code), [1, '', 'Not paired: unexpected error\n']);
});

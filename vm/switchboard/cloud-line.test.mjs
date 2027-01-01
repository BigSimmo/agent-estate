import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILT_IN } from './claude-answer.mjs';
import { hermesArgs, ask } from './cloud-hermes.mjs';
import { CLOUD_AGENTS, cloudStop, createCloudRecipes, full, readLimits, startCloudLine } from './cloud-line.mjs';
import { hasPolicy } from './cloud-plans.mjs';
import { cookieStore, gatewayOrigin, openGateway, readCloudDevice, readSecret } from './cloud-openclaw.mjs';
import { REMOTE_COMMAND } from './hermes-cloud-ssh.mjs';
import { pair } from './openclaw-pair.mjs';
import { createPressure } from './pc-line.mjs';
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
    } else process.stdout.write(JSON.stringify({ text: q.includes('who') ? process.argv.slice(2).join() : q.includes('env') ? Object.keys(process.env).join() : 'four', tools: [] }))`);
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

test('answers for the cloud agents together, and for no other', { skip }, async t => {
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
  for (const agent of ['dot', 'pc']) ask(agent);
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

test('every agent and the board can answer at once', { skip }, async t => {
  const { programs, log } = standIns(t);
  const root = folder(t);
  for (const name of ['hermes', 'hermes-grok']) mkdirSync(join(root, 'chatgpt', name), { recursive: true });
  for (const name of ['ready', 'hermes/auth.json', 'hermes-grok/auth.json']) writeFileSync(join(root, 'chatgpt', name), '');
  const all = { ...programs, paperclip: programs.openclaw, hermes: programs.openclaw, grok: programs.openclaw };
  const { ask } = line(t, { recipes: createCloudRecipes({ PATH: process.env.PATH, SWITCHBOARD_PLANS: root, SWITCHBOARD_STATE: root }, undefined, all) });
  await ready();
  assert.equal((await ask('codex').end()).text, '[Codex, answered by the Hermes model, text only] four');
  assert.equal((await ask('hermes-local', 'who').end()).text, 'hermes-local');
  assert.match((await ask('grok-bot', 'who').end()).text, /^\[Grok Bot, .*\] grok-bot$/);
  for (const agent of ['codex', 'grok-bot', 'hermes-local', 'hermes-cloud', 'openclaw-cloud']) ask(agent, 'wait');
  await settled(() => log().match(/pid/g)?.length === 5);
  assert.match((await ask('paperclip').end()).text, /four/);
  assert.equal((await ask('codex').end()).reason, 'did not start');
});

test('Claude and Antigravity are left to the PC until this server has a login for them, then answer here', { skip }, async t => {
  const { programs } = standIns(t);
  const plans = folder(t);
  const all = { ...programs, claude: programs.openclaw, antigravity: programs.openclaw };
  const state = folder(t);
  let cut;
  // A copy of a login left by a run that was cut off goes when the line starts, and when a run ends.
  const left = pid => { const dir = join(state, 'claude', 'runs', `${pid}-x`); mkdirSync(dir, { recursive: true }); return dir; };
  const old = left(1);
  const { ask } = line(t, { recipes: createCloudRecipes({ PATH: process.env.PATH, SWITCHBOARD_PLANS: plans, SWITCHBOARD_STATE: state },
    (...args) => { const child = spawn(...args); cut = left(child.pid); return child; }, all) });
  assert.equal(existsSync(old), false);
  await ready();
  for (const [agent, name, login] of [['claude-cli', 'claude', 'claude-login'], ['antigravity', 'antigravity', 'antigravity-oauth-token-unified']]) {
    mkdirSync(join(plans, name));
    writeFileSync(join(plans, name, name), '');
    assert.equal((await ask(agent).end()).reason, 'did not start');
    writeFileSync(join(plans, name, login), 'made up');
    assert.match((await ask(agent, 'who').end()).text, new RegExp(`${agent}$`));
    if (name === 'claude') await settled(() => !existsSync(cut));
    rmSync(join(plans, name, login));
    assert.equal((await ask(agent).end()).reason, 'did not start');
  }
});

test('the real Claude program file answers with this server\'s login only, leaves nothing behind, and says when it is signed out', { skip }, async t => {
  const root = folder(t);
  mkdirSync(join(root, 'claude'));
  writeFileSync(join(root, 'claude', 'claude'), `#!${process.execPath}
    const say = event => console.log(JSON.stringify(event));
    if (process.env.SECRET || !process.env.CLAUDE_CODE_OAUTH_TOKEN) process.exit(9);
    say({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], skills: [], slash_commands: [], plugins: ${JSON.stringify(BUILT_IN.map(source => ({ source })))} });
    if (require('node:fs').existsSync(process.argv[1] + '-limited')) { say({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your weekly limit · resets in 2 hours" }); process.exit(1); }
    say({ type: 'assistant', message: { content: [{ type: 'text', text: 'four' }] } });
    say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, permission_denials: [], result: 'four' });`, { mode: 0o755 });
  const run = agent => spawnSync(process.execPath, [fileURLToPath(new URL('./cloud-plans.mjs', import.meta.url)), agent],
    { env: { SWITCHBOARD_PLANS: root, SWITCHBOARD_STATE: root, SECRET: 'x' }, input: 'two plus two?', encoding: 'utf8' });
  assert.equal(run('claude-cli').status, 77);
  writeFileSync(join(root, 'claude', 'claude-login'), `sk-ant-oat01-${'synthetic-'.repeat(10)}`);
  assert.deepEqual(JSON.parse(run('claude-cli').stdout), { text: 'four', tools: [] });
  assert.deepEqual(readdirSync(join(root, 'claude', 'runs')), []);
  writeFileSync(join(root, 'claude', 'claude-limited'), '');
  const limited = run('claude-cli');
  assert.equal(limited.status, 75);
  assert.deepEqual(Object.keys(JSON.parse(limited.stdout)), ['until']);
  assert.ok(Math.abs(JSON.parse(limited.stdout).until - Date.now() - 7_200_000) < 30_000);
  assert.equal(run('antigravity').status, 77);
  assert.equal(run('hermes-cloud').status, 1);
  assert.equal(hasPolicy(file => file === '/etc/claude-code/managed-settings.json'), true);
  assert.equal(hasPolicy(() => false), false);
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

test("a server short of memory, or one that can't be read, refuses as full", { skip }, async t => {
  const { programs } = standIns(t);
  for (const readLoad of [() => null, () => ({ total: 1, idle: 1, cores: 2, free: 2 ** 29 })]) {
    const { ask } = line(t, { programs, readLoad });
    await ready();
    assert.equal((await ask('hermes-cloud').end()).reason, 'host full');
  }
});

test('a busy processor never refuses, but low memory and an unreadable or old load do', () => {
  let time = 0, total = 0;
  const pressure = createPressure(() => time);
  const after = (next = {}) => {
    time += 1000; total += 200;
    pressure.sample(next && { total, idle: 0, cores: 2, free: 4 * 2 ** 30, ...next });
    return full(pressure);
  };
  assert.equal(full(pressure), true);
  assert.equal(after(), true); // Nothing to compare with yet.
  for (let i = 0; i < 90; i++) assert.equal(after(), false);
  assert.equal(after({ free: 2 ** 30 }), true);
  assert.equal(after(), false);
  assert.equal(after(null), true);
  after();
  assert.equal(after(), false);
  time += 3001;
  assert.equal(full(pressure), true);
});

test('the server record says who is out of credit, and an old, missing or odd one says nothing', t => {
  const file = join(folder(t), 'status.json');
  const now = 1_800_000_000_000;
  const agent = (name, availability) => ({ name, availability });
  const save = (checkedAt, agents) => writeFileSync(file, JSON.stringify({ checkedAt, agents }));
  const agents = [
    agent('grokbot', { blocked: true, reason: 'no_credit', until: null }), agent('codex', { blocked: false, reason: 'low', until: now + 9 }),
    agent('hermes-cloud', { blocked: true, reason: 'plan_limit', until: now + 5000 }), agent('claude-cli', { blocked: true, reason: 'plan_limit' }), agent('antigravity', { blocked: true, reason: 'no_credit', until: now - 1 }),
    agent('hermes-local', { blocked: true, reason: 'rate_limited', until: now + 5000 }), agent('someone-else', { blocked: true, reason: 'no_credit' }),
  ];
  save(now - 60_000, agents);
  assert.deepEqual(readLimits(file, now), { limits: [{ name: 'grok-bot' }, { name: 'hermes-cloud', until: now + 5000 }] });
  save(now, []);
  assert.deepEqual(readLimits(file, now), { limits: [] });
  for (const at of [now - 46 * 60_000, now + 46 * 60_000, undefined]) {
    save(at, agents);
    assert.equal(readLimits(file, now), null);
  }
  writeFileSync(file, '{');
  assert.equal(readLimits(file, now), null);
  assert.equal(readLimits(join(folder(t), 'none'), now), null);
});

test('the server emergency stop covers every agent here, and anything unclear means stopped', t => {
  const dir = folder(t);
  const file = join(dir, 'ESTOP');
  const stopped = cloudStop(file);
  for (const agent of CLOUD_AGENTS) assert.equal(stopped(agent), false);
  assert.equal(stopped('dot'), true);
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
async function realOpenClaw(t, answer, { page = 302, now } = {}) {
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
    globalThis.fetch = async () => new Response(null, { status: ${page}, headers: ${page === 302} ? { 'set-cookie': 'a=1' } : {} })
    const Real = WebSocket
    globalThis.WebSocket = class extends Real { constructor(url, options) { super(url === 'wss://claw.example.net' ? '${gateway.url}' : 'ws://0.0.0.0:1', options) } }`);
  const env = {
    PATH: process.env.PATH, SWITCHBOARD_STATE: dir, OPENCLAW_UPSTREAM_HOST: 'claw.example.net', OPENCLAW_CLOUD_TOKEN_FILE: join(dir, 'page.token'),
  };
  const launch = (file, args, options) => spawn(file, ['--import', pathToFileURL(join(dir, 'internet.mjs')).href, ...args], options);
  return { ...createCloudRecipes(env, launch, undefined, now), held: () => existsSync(join(dir, 'switchboard', 'openclaw-run.json')) };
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

test('a hosting page that turns the server away leaves OpenClaw to the PC for half an hour, then is tried again', { skip }, async t => {
  for (const [page, next] of [[403, 'did not start'], [503, 'host unavailable']]) {
    let time = 0;
    const { held, ...recipes } = await realOpenClaw(t, () => assert.fail('nothing may be asked'), { page, now: () => time });
    const { ask } = line(t, { recipes });
    await ready();
    assert.equal((await ask('openclaw-cloud').end()).reason, 'host unavailable');
    assert.equal(held(), false);
    // The exchange hands only 'did not start' to the PC.
    for (const agent of ['openclaw-cloud', 'openclaw-local']) assert.equal((await ask(agent).end()).reason, next);
    time = 30 * 60_000;
    assert.equal((await ask('openclaw-cloud').end()).reason, 'host unavailable');
  }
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
  const shared = run({ SWITCHBOARD_STATE: root, SWITCHBOARD_KEY_FILE: key });
  assert.deepEqual([shared.status, shared.stdout, shared.stderr], [1, '', 'Cloud line could not start.\n']);
  // Past the imports and the settings: the loaded programs refuse only what they are given.
  for (const [name, ...args] of [['cloud-openclaw.mjs', 'other'], ['cloud-hermes.mjs']]) {
    const child = spawnSync(process.execPath, [join(root, 'vm/switchboard', name), ...args], { env: {}, input: '', encoding: 'utf8' });
    assert.deepEqual([child.status, child.stderr], [1, '']);
  }
});

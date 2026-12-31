import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEstop } from '../services/paperclip-ops-common.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'ensure-mcp-operator-patch.mjs');
// Cut-down copies of the upstream files, with the exact lines the patch changes.
const ORIGINAL = `import { expandedMcpCapabilities } from "./expanded-capabilities.js";
import { McpApiError, McpCapabilityError } from "./contracts.js";
export { McpApiError, McpCapabilityError };
const fileTransferCapabilities = [];
export const publicMcpCapabilities = [
    ...expandedMcpCapabilities, ...fileTransferCapabilities,
];
publicMcpCapabilities.push({
    name: "paperclip_search_api",
    run: async (_p, a) => ({ operations: publicMcpCapabilities.filter(c => !["paperclip_search_api", "paperclip_call_api"].includes(c.name)).map(c => c.name) }),
});
export function createPublicMcpExecutor(receipts, principal, api) {
    return async (name, input) => {
        if (name === "paperclip_call_api") {
            name = input.operationId;
            input = input.arguments;
        }
        const capability = publicMcpCapabilities.find((c) => c.name === name);
        if (!capability)
            throw new McpCapabilityError("Unknown Paperclip operation.");
        if (receipts.has(input.requestId))
            return receipts.get(input.requestId);
        const result = await capability.run(principal, input, api);
        receipts.set(input.requestId, result);
        return result;
    };
}
`;
const ROUTES = `import { publicMcpCapabilities } from "../services/public-mcp/capabilities.js";
export const listTools = (agentConnection, principal) => [...(agentConnection ? [] : publicMcpCapabilities).map((c) => ({ name: c.name }))];
`;
// Small stand-ins for zod and contracts.js, so the test needs no install.
const ZOD = `const s = () => new Proxy(function () {}, { get: (_t, k) => k === 'then' ? undefined : s(), apply: () => s() }); export const z = s();`;
const CONTRACTS = `import { z } from "zod";
export class McpCapabilityError extends Error {}
export class McpApiError extends Error { constructor(status, details = {}) { super("api"); this.status = status; this.details = details; } }
export const company = { companyId: z.uuid() }; export const requestId = z.uuid(); export const boundedLimit = z.number();
export const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
export const pick = (v, keys) => Object.fromEntries(keys.filter((k) => k in object(v)).map((k) => [k, object(v)[k]]));
export const rows = (v) => Array.isArray(v) ? v : [];
export const pathId = (id) => encodeURIComponent(String(id));`;
const OLD_RESULT = { agent: { id: 'old' } };

function fixture(t, original = ORIGINAL, contracts = CONTRACTS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-operator-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = path.join(root, 'node_modules/@paperclipai/server');
  const dir = path.join(server, 'dist/services/public-mcp');
  const zod = path.join(root, 'node_modules/zod');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(zod, { recursive: true });
  fs.writeFileSync(path.join(server, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(zod, 'package.json'), '{"name":"zod","type":"module","exports":"./index.js"}');
  fs.writeFileSync(path.join(zod, 'index.js'), ZOD);
  fs.writeFileSync(path.join(dir, 'contracts.js'), contracts);
  fs.writeFileSync(path.join(dir, 'expanded-capabilities.js'), 'export const expandedMcpCapabilities = [];');
  fs.writeFileSync(path.join(dir, 'capabilities.js'), original);
  const routes = path.join(server, 'dist/routes/public-mcp.js');
  fs.mkdirSync(path.dirname(routes));
  fs.writeFileSync(routes, ROUTES);
  fs.writeFileSync(path.join(server, 'dist/app.js'), 'import "./routes/public-mcp.js";');
  fs.chmodSync(root, 0o755); // The load check runs as the files' owner.
  const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: root, PAPERCLIP_PATCH_BACKUP_DIR: path.join(root, 'backup') };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
  return { root, dir, routes, run, target: path.join(dir, 'capabilities.js') };
}

const files = (root) => fs.readdirSync(root, { recursive: true }).filter((f) => !f.startsWith('backup')).sort();

test('apply, check, repeat and undo restore the originals byte for byte', (t) => {
  const f = fixture(t);
  const before = files(f.root);
  assert.equal(f.run('--check').status, 1);
  const first = f.run();
  assert.match(first.stdout, /: applied/, first.stderr);
  assert.equal(f.run('--check').status, 0);
  assert.match(f.run().stdout, /already applied/);
  const [stamp] = fs.readdirSync(path.join(f.root, 'backup'));
  assert.equal(fs.readFileSync(path.join(f.root, 'backup', stamp, 'services/public-mcp/capabilities.js'), 'utf8'), ORIGINAL);
  assert.equal(fs.readFileSync(path.join(f.root, 'backup', stamp, 'routes/public-mcp.js'), 'utf8'), ROUTES);
  assert.match(f.run('--undo').stdout, /removed/);
  assert.equal(fs.readFileSync(f.target, 'utf8'), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, 'utf8'), ROUTES);
  assert.deepEqual(files(f.root), before);
});

test('an unfamiliar Paperclip version, or one that would not load, is left alone', (t) => {
  for (const f of [
    fixture(t, 'export const publicMcpCapabilities = [];\n'),
    fixture(t, ORIGINAL, CONTRACTS.replace('export const pathId', 'const pathId')), // passes a syntax check, fails to load
  ]) {
    const before = files(f.root);
    const original = fs.readFileSync(f.target, 'utf8');
    assert.equal(f.run().status, 1);
    assert.equal(fs.readFileSync(f.target, 'utf8'), original);
    assert.equal(fs.readFileSync(f.routes, 'utf8'), ROUTES);
    assert.deepEqual(files(f.root), before);
  }
});

test('--check fails when the installed server no longer loads', (t) => {
  const f = fixture(t);
  f.run();
  fs.writeFileSync(path.join(f.dir, 'contracts.js'), CONTRACTS.replace('export const pathId', 'const pathId'));
  assert.equal(f.run('--check').status, 1);
});

test('tools: admission, ESTOP, company, state and hold checks', async (t) => {
  const f = fixture(t);
  f.run();
  const { createPublicMcpExecutor } = await import(pathToFileURL(f.target));
  const { listTools } = await import(pathToFileURL(f.routes));
  const { operatorSettings, operatorMcpCapabilities } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const names = operatorMcpCapabilities.map((c) => c.name);
  const allow = path.join(f.root, 'allow');
  const stop = path.join(f.root, 'ESTOP');
  Object.assign(operatorSettings, { allowFile: allow, allowFileOwner: process.getuid?.() ?? 0, estopFile: stop });
  const setAllow = (text, fileMode = 0o644) => { fs.writeFileSync(allow, text); fs.chmodSync(allow, fileMode); };
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));

  const calls = [];
  let agent = { companyId: 'c', id: 'a', status: 'paused', pauseReason: 'manual', lifecycleHolds: ['manual'], secret: 'x' };
  let run = { companyId: 'c', id: 'r', status: 'running', errorReason: 'free text' };
  let task = { companyId: 'c' };
  let beforeWrite = () => {};
  const api = async (_p, method, url) => {
    calls.push(`${method} ${url}`);
    if (url.startsWith('/issues/')) { beforeWrite(); return task; }
    return url.includes('heartbeat-runs/') ? run : agent;
  };
  const receipts = new Map([['old', OLD_RESULT]]);
  const person = { actor: { type: 'board' }, grant: { id: 'conn-1' } };
  let n = 0;
  const use = (name, args = {}, who = person, wrapped = false) => {
    const input = { companyId: 'c', agentId: 'a', runId: 'r', recordTaskId: 't', requestId: `q${n += 1}`, limit: 5, ...args };
    const execute = createPublicMcpExecutor(receipts, who, api);
    return wrapped ? execute('paperclip_call_api', { operationId: name, arguments: input }) : execute(name, input);
  };
  const seen = async (who = person) => [
    listTools(false, who).map((c) => c.name).filter((x) => names.includes(x)),
    (await use('paperclip_search_api', {}, who)).operations.filter((x) => names.includes(x)),
  ];
  const isOff = async (why, tools = names, who = person) => {
    for (const name of tools) for (const wrapped of [false, true]) {
      await assert.rejects(use(name, {}, who, wrapped), /Unknown Paperclip operation/, `${why}: ${name}`);
      await assert.rejects(use(name, { requestId: 'old' }, who, wrapped), /Unknown Paperclip operation/, `${why}: replay ${name}`);
    }
  };

  await isOff('no file');
  setAllow('# conn-1\nconn-10\n\n'); await isOff('comment or near match');
  setAllow('conn-1 everything\n'); await isOff('unknown word');
  if (process.platform !== 'win32') { setAllow('conn-1 resume\n', 0o666); await isOff('others can write the file'); }
  setAllow('conn-1 resume\n');
  operatorSettings.allowFileOwner += 1; await isOff('wrong owner'); operatorSettings.allowFileOwner -= 1;
  await isOff('agent connection', names, { actor: { type: 'agent' }, grant: { id: 'conn-1' } });
  assert.deepEqual(await seen({ actor: { type: 'board' }, grant: { id: 'conn-2' } }), [[], []]);
  assert.deepEqual(calls, []);

  const legacy = names.filter(x => !x.startsWith("paperclip_worker_"));
  for (const role of ["read", "action"]) {
    setAllow("conn-1 " + role);
    const permitted = names.filter(x => ["paperclip_worker_state", "paperclip_list_runs", "paperclip_service_status"].includes(x)
      || (role === "action" && x === "paperclip_worker_job"));
    assert.deepEqual(await seen(), [permitted, permitted]);
    await isOff(role, names.filter(x => !permitted.includes(x)));
    await isOff("agent", names, { actor: { type: "agent" }, grant: { id: "conn-1" } });
  }
  setAllow('conn-1 resume-limited # Existing operator\nconn-1 resume\n');
  const limited = [
    'paperclip_list_runs',
    'paperclip_cancel_run',
    'paperclip_pause_agent',
    'paperclip_resume_agent',
    'paperclip_clear_agent_error',
  ];
  assert.deepEqual(await seen(), [limited, limited]);
  await isOff('limited resume', names.filter((name) => !limited.includes(name)));
  await isOff('limited resume for agents', names, { actor: { type: 'agent' }, grant: { id: 'conn-1' } });
  await assert.rejects(use('paperclip_cancel_run', { companyId: 'other' }), /not in the authorized company/);
  beforeWrite = () => setAllow('conn-1 read\n');
  await assert.rejects(use('paperclip_cancel_run'), /switched off/);
  beforeWrite = () => {};
  assert.ok(!calls.some((call) => call.startsWith('POST')));
  setAllow('conn-1 resume-limited misspelled\nconn-1 resume\n');
  await isOff('invalid limited role fails closed');

  // Legacy grants never inherit deployment access.
  setAllow('conn-1 # Claude\n');
  await isOff('resume not switched on', ['paperclip_resume_agent']);
  const basic = legacy.filter((x) => x !== 'paperclip_resume_agent');
  assert.deepEqual(await seen(), [basic, basic]);

  setAllow('conn-1 resume # Claude\n');
  assert.deepEqual(await seen(), [legacy, legacy]);
  assert.equal((await use('paperclip_resume_agent')).agent.secret, undefined);
  assert.equal(calls.at(-1), 'POST /agents/a/resume');
  assert.deepEqual(lines.map((l) => l.split(' ')[1]), ['attempt', 'done']);
  assert.match(lines[0], /resume_agent a connection=conn-1 request=\S+ record=t$/);

  const writes = () => calls.filter((c) => c.startsWith('POST')).length;
  const before = writes();
  await assert.rejects(use('paperclip_resume_agent', { companyId: 'other' }), /not in the authorized company/);
  await assert.rejects(use('paperclip_pause_agent'), /already paused/);
  await assert.rejects(use('paperclip_clear_agent_error'), /not in an error state/);
  for (const held of [
    { pauseReason: 'budget', lifecycleHolds: ['budget'] }, { lifecycleHolds: ['manual', 'budget'] }, { lifecycleHolds: ['manual', 'setup'] },
    { lifecycleHolds: ['manual', 'something new'] }, { pauseReason: null, lifecycleHolds: undefined },
  ]) {
    const plain = agent;
    agent = { ...agent, ...held };
    await assert.rejects(use('paperclip_resume_agent'), /not by an ordinary pause/, JSON.stringify(held));
    agent = plain;
  }
  task = { companyId: 'other' };
  await assert.rejects(use('paperclip_resume_agent'), /record task is not/);
  task = { companyId: 'c' };

  // ESTOP or a switch-off that lands after admission still stops the change.
  beforeWrite = () => fs.writeFileSync(stop, '');
  await assert.rejects(use('paperclip_resume_agent'), /emergency stop/);
  beforeWrite = () => {};
  for (const text of ['not json', 'null', '{}', '{"expires_at":"nonsense"}', '{"expires_at":"2020"}', '{"expires_at":1577836800000}',
    '{"expires_at":"2020-01-01T00:00:00"}', '{"expires_at":"2020-02-30T00:00:00Z"}', '{"expires_at":"2020-01-01T00:00:00+08:00"}', '{"expires_at":"2999-01-01T00:00:00Z"}']) {
    fs.writeFileSync(stop, text);
    await assert.rejects(use('paperclip_cancel_run'), /emergency stop/, text);
  }
  fs.rmSync(stop);
  operatorSettings.estopFile = path.join(allow, 'x'); // cannot be checked
  await assert.rejects(use('paperclip_cancel_run'), /emergency stop/);
  operatorSettings.estopFile = stop;
  beforeWrite = () => fs.rmSync(allow);
  await assert.rejects(use('paperclip_resume_agent'), /switched off/);
  beforeWrite = () => {};
  setAllow('conn-1 resume\n');

  agent = { ...agent, status: 'idle' };
  await assert.rejects(use('paperclip_resume_agent'), /not paused/);
  await assert.rejects(use('paperclip_cancel_run', { companyId: 'other' }), /not in the authorized company/);
  run = { ...run, status: 'succeeded' };
  await assert.rejects(use('paperclip_cancel_run'), /already ended/);
  assert.equal(writes(), before);

  fs.writeFileSync(stop, '{"expires_at":"2020-01-01T00:00:00Z"}'); // an expired stop is over
  run = { ...run, status: 'queued' };
  assert.equal((await use('paperclip_cancel_run')).run.errorReason, undefined);
  assert.equal(calls.at(-1), 'POST /heartbeat-runs/r/cancel');
  await use('paperclip_pause_agent');
  assert.equal(calls.at(-1), 'POST /agents/a/pause');
  agent = { ...agent, status: 'error' };
  await use('paperclip_clear_agent_error');
  assert.equal(calls.at(-1), 'POST /agents/a/clear-error');
  fs.rmSync(allow);
  await isOff('switched off again, no restart');
});

test('ESTOP: never over here while the shared reader says it is active', async (t) => {
  const f = fixture(t);
  f.run();
  const { operatorSettings, estopActive } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const stop = path.join(f.root, 'ESTOP');
  operatorSettings.estopFile = stop;
  assert.equal(readEstop(stop).active, false);
  assert.equal(estopActive(), false);

  const past = '2020-01-01T00:00:00Z';
  const reasons = [undefined, 'maintenance', '', null, 0, 7, false, [], {}, { toString: null, valueOf: null }, [{ toString: 1, valueOf: 1 }]];
  const expiries = [undefined, null, past, '2020-01-01T00:00:00.123Z', '2020-01-01T08:00:00+08:00', '2020-02-30T00:00:00Z',
    '2020-01-01T24:00:00Z', '2020-01-01', '2020', 1577836800000, '2999-01-01T00:00:00Z', [past], { a: past }];
  const texts = ['', ' ', 'stop', 'null', '[]', '{', `"${past}"`, `[{"expires_at":"${past}"}]`, `\uFEFF{"expires_at":"${past}"}`,
    `{"expires_at":"2999-01-01T00:00:00Z","expires_at":"${past}"}`, `{"__proto__":{"expires_at":"${past}"}}`,
    ...reasons.flatMap((reason) => expiries.map((expires_at) => JSON.stringify({ reason, since: past, expires_at })))];
  for (const text of texts) {
    fs.writeFileSync(stop, text);
    if (readEstop(stop).active) assert.equal(estopActive(), true, text);
  }

  // The case the review found: the shared reader keeps this stop, so this one must too.
  fs.writeFileSync(stop, JSON.stringify({ reason: { toString: null, valueOf: null }, expires_at: past }));
  assert.equal(readEstop(stop).active, true);
  assert.equal(estopActive(), true);
  // A normal expired stop is over in both.
  fs.writeFileSync(stop, JSON.stringify({ reason: 'maintenance', expires_at: past }));
  assert.equal(readEstop(stop).active, false);
  assert.equal(estopActive(), false);
});

test('ESTOP: a broken link counts as a stop, for the marker and for one being lifted', async (t) => {
  const f = fixture(t);
  f.run();
  const { operatorSettings, estopActive } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const stop = path.join(f.root, 'ESTOP');
  operatorSettings.estopFile = stop;
  for (const marker of [stop, `${stop}.releasing`]) {
    assert.equal(estopActive(), false);
    try {
      fs.symlinkSync(path.join(f.root, 'gone'), marker);
    } catch (error) {
      if (error.code === 'EPERM') return t.skip('this account cannot create links');
      throw error;
    }
    assert.equal(estopActive(), true, path.basename(marker));
    fs.unlinkSync(marker);
  }
  assert.equal(estopActive(), false);
});

test('service status and logs: listed services, line cap, filtering, and nothing without the filter', async (t) => {
  const f = fixture(t);
  f.run();
  const { operatorSettings, operatorMcpCapabilities } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const tool = (name) => operatorMcpCapabilities.find((c) => c.name === name);
  const status = tool('paperclip_service_status');
  const logs = tool('paperclip_service_logs');
  for (const c of [status, logs]) assert.ok(c.admitted && !c.configure && !c.destructive, c.name);
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const commands = [];
  let output = { stdout: '', stderr: '' };
  operatorSettings.run = async (file, args) => { commands.push([file, ...args]); return output; };
  const realFilter = path.join(here, '../services/paperclip-phi.mjs');
  operatorSettings.filterFile = realFilter;
  const person = { actor: { type: 'board' }, grant: { id: 'conn-1' } };
  const api = async () => ({});
  const read = (args = {}) => logs.run(person, { companyId: 'c', service: 'paperclip-sweeper', ...args }, api);

  // Synthetic lines only.
  const secret = `token=${'Ab3dEf9h'.repeat(3)}`;
  output = { stdout: ['2026-12-22 sweep finished', `2026-12-22 ${secret}`, '2026-12-22 header Bearer abcdefgh12345678',
    `2026-12-22 ${'x '.repeat(400)}`, ''].join('\n'), stderr: '' };
  let got = await read();
  assert.equal(commands.at(-1).join(' '), '/usr/bin/journalctl --unit=paperclip-sweeper.service --lines=40 --no-pager --output=short-iso');
  assert.deepEqual(got.lines.slice(0, 3), ['2026-12-22 sweep finished', '[line withheld]', '[line withheld]']);
  assert.equal(got.lines[3].length, 500);
  // A made-up name and number, together or apart.
  for (const stdout of ['patient: Testy Example UMRN A0000000', 'ok\npatient: Testy Example\nok\nUMRN A0000000']) {
    output = { stdout, stderr: '' };
    const text = (await read()).lines.join('\n');
    assert.ok(!(text.includes('Testy') && text.includes('A0000000')), text);
    assert.ok(!text.includes('Testy Example UMRN'), text);
  }
  output = { stdout: 'ok\n-----BEGIN PRIVATE KEY-----\nabc', stderr: '' };
  assert.deepEqual((await read()).lines, Array(3).fill('[line withheld]'));

  // Never more than asked for, whatever the command prints.
  output = { stdout: Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'), stderr: '' };
  assert.deepEqual((await read({ lines: 2 })).lines, ['line 298', 'line 299']);
  const before = commands.length;
  for (const count of [0, 101, 1.5, '5']) await assert.rejects(read({ lines: count }), /1 to 100 lines/, String(count));
  for (const name of ['sshd', 'paperclip-sweeper.service', '--since=today', '*', undefined]) {
    await assert.rejects(read({ service: name }), /not on the list/, String(name));
    if (name !== undefined) await assert.rejects(status.run(person, { companyId: 'c', service: name }, api), /not on the list/);
  }
  await assert.rejects(logs.run(person, { companyId: 'c', service: 'paperclip' }, async () => { throw new Error('no access'); }), /no access/);
  assert.equal(commands.length, before);

  output = { stdout: '', stderr: 'Hint: You are currently not seeing messages from other users and the system.\n' };
  await assert.rejects(read(), /not allowed to read/);
  operatorSettings.run = async () => { throw new Error(secret); };
  await assert.rejects(read(), (error) => /could not be read/.test(error.message) && !error.message.includes(secret));

  operatorSettings.run = async (file, args) => { commands.push([file, ...args]); return { stdout: 'ActiveState=active\nSubState=running\nEnvironment=SECRET\nResult=success\n', stderr: '' }; };
  const all = await status.run(person, { companyId: 'c' }, api);
  assert.ok(all.services.length > 5);
  assert.deepEqual(all.services[0], { service: 'paperclip', ActiveState: 'active', SubState: 'running', Result: 'success' });
  const verbs = new Set(commands.filter(([file]) => file === '/usr/bin/systemctl').map(([, verb]) => verb));
  assert.deepEqual([...verbs], ['show']);
  assert.ok(lines.some((line) => line === '[mcp-operator] read service_status all connection=conn-1'));

  // Filter missing, unloadable, incomplete or failing: nothing is read or shown.
  const broken = (name, text) => { const file = path.join(f.root, name); if (text !== null) fs.writeFileSync(file, text); return file; };
  const count = commands.length;
  for (const file of [broken('absent.mjs', null), broken('throws.mjs', 'throw new Error("x");'), broken('partial.mjs', 'export const checkSecrets = () => ({ blocked: false });')]) {
    operatorSettings.filterFile = file;
    await assert.rejects(read(), /could not load/);
    await assert.rejects(status.run(person, { companyId: 'c' }, api), /could not load/);
  }
  assert.equal(commands.length, count);
  operatorSettings.filterFile = broken('failing.mjs', 'const f = () => { throw new Error("x"); }; export { f as checkSecrets, f as checkPaperclipPhi, f as checkStoreSendEgress };');
  await assert.rejects(read(), /filter failed/);
});

test('cancel task: stops its runs first, then closes it, and never hides a half-finished cancel', async (t) => {
  const f = fixture(t);
  f.run();
  const { createPublicMcpExecutor, McpApiError } = await import(pathToFileURL(f.target));
  const { operatorSettings, cancelTaskTiming } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const allow = path.join(f.root, 'allow');
  const stop = path.join(f.root, 'ESTOP');
  fs.writeFileSync(allow, 'conn-1\n', { mode: 0o644 });
  Object.assign(operatorSettings, { allowFile: allow, allowFileOwner: process.getuid?.() ?? 0, estopFile: stop });
  cancelTaskTiming.waitMs = 0;
  t.mock.method(console, 'log', () => {});

  // A small Paperclip: it refuses the close while any run of the task is active, as the real one does.
  let n = 0;
  const cancel = async (setup = {}) => {
    const w = { task: { id: 'task', companyId: 'c', identifier: 'JOSA-1', status: 'in_progress', assigneeAgentId: 'agent' }, runs: {}, hidden: [], calls: [], hook: () => {}, ...setup };
    const active = (id) => ['queued', 'running', 'scheduled_retry'].includes(w.runs[id].status);
    const api = async (_p, method, url, body) => {
      w.calls.push(`${method} ${url}`);
      w.hook(method, url, w);
      if (url === '/issues/record') return { id: 'record', companyId: 'c' };
      if (url === '/issues/TASK') return { ...w.task };
      if (method === 'GET' && /^\/issues\/(task|JOSA-1)\?view=core$/.test(url)) return { ...w.task };
      if (url === '/issues/task/live-runs') return Object.keys(w.runs).filter((id) => active(id) && !w.hidden.includes(id)).map((id) => ({ id }));
      if (url === '/issues/task/runs') return Object.entries(w.runs).map(([runId, run]) => ({ runId, status: run.status }));
      const [, id, action] = url.match(/^\/heartbeat-runs\/(\w+)(\/cancel)?$/) || [];
      if (id && action) { w.runs[id].status = 'cancelled'; w.after?.(id, w); return {}; }
      if (id) return { id, companyId: 'c', issueId: 'task', ...w.runs[id] };
      assert.equal(`${method} ${url}`, 'PATCH /issues/task');
      if (Object.keys(w.runs).some(active)) throw new McpApiError(409, { code: 'MCP_ACTIVE_EXECUTION' });
      Object.assign(w.task, body);
      return w.task;
    };
    const input = { companyId: 'c', taskId: 'JOSA-1', recordTaskId: 'record', requestId: `t${n += 1}`, ...setup.args };
    const execute = createPublicMcpExecutor(new Map(), { actor: { type: 'board' }, grant: { id: 'conn-1' } }, api);
    try { w.result = await execute('paperclip_cancel_task', input); } catch (error) { w.error = error; }
    w.writes = w.calls.filter((c) => !c.startsWith('GET'));
    return w;
  };

  // Busy: running and queued work is stopped before the one closing update.
  let w = await cancel({ runs: { r1: { status: 'running' }, r2: { status: 'queued' }, old: { status: 'succeeded' } } });
  assert.deepEqual(w.writes, ['POST /heartbeat-runs/r1/cancel', 'POST /heartbeat-runs/r2/cancel', 'PATCH /issues/task']);
  assert.deepEqual([w.task.status, w.task.assigneeAgentId, w.result.closed], ['cancelled', null, true]);
  assert.deepEqual(w.result.stoppedRuns, ['r1', 'r2']);
  assert.deepEqual([w.result.task.previousStatus, w.result.task.previousAssigneeAgentId], ['in_progress', 'agent']);

  // Idle: just the close. A waiting retry that the live list leaves out is found after the refusal.
  assert.deepEqual((await cancel()).writes, ['PATCH /issues/task']);
  w = await cancel({ runs: { retry: { status: 'scheduled_retry' } }, hidden: ['retry'] });
  assert.deepEqual([w.result.closed, w.result.stoppedRuns], [true, ['retry']]);

  // A new run that starts in between is stopped too.
  let started = false;
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (m, _u, x) => { if (m === 'PATCH' && !started) { started = true; x.runs.r9 = { status: 'queued' }; } } });
  assert.deepEqual([w.result.closed, w.result.stoppedRuns], [true, ['r1', 'r9']]);

  // Paperclip answering "too busy" is retried, on reads and on the close. A stop still being carried out is waited for.
  for (const [where, error] of [[/view=core/, [429]], [/live-runs/, [429]], [/^PATCH/, [429]], [/r1\/cancel/, [409, { code: 'native_stop_pending' }]]]) {
    let left = 2;
    w = await cancel({ runs: { r1: { status: 'running' } }, hook: (m, u) => { if (where.test(m === 'PATCH' ? m : u) && left-- > 0) throw new McpApiError(...error); } });
    assert.equal(w.result?.closed, true, String(where));
  }
  // It gives up in the end, and says what it had already stopped.
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (m) => { if (m === 'PATCH') throw new McpApiError(429); } });
  assert.deepEqual([w.result.closed, w.result.stoppedRuns, w.writes.filter((c) => c.startsWith('PATCH')).length], [false, ['r1'], cancelTaskTiming.rounds]);
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (m) => { if (m === 'PATCH') throw new Error('lost'); } });
  assert.deepEqual([w.result.closed, w.result.stoppedRuns], [null, ['r1']]);

  // A stop that took effect but answered with a server error is named, not reported as a plain refusal.
  const boom = () => { throw new McpApiError(502); };
  w = await cancel({ runs: { r1: { status: 'running' } }, after: boom });
  assert.equal(w.error, undefined);
  assert.deepEqual([w.result.closed, w.result.stoppedRuns, w.result.unconfirmedRuns], [false, [], ['r1']]);
  // Lost before anything was sent: a plain error, because nothing changed.
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u) => { if (u.endsWith('live-runs')) boom(); } });
  assert.equal(w.error.status, 502);
  // A stop that stays pending is never reported as nothing done. One that finishes meanwhile counts as stopped.
  const pending = new McpApiError(409, { code: 'native_stop_pending' });
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u) => { if (u.endsWith('r1/cancel')) throw pending; } });
  assert.deepEqual([w.result.closed, w.result.unconfirmedRuns], [false, ['r1']]);
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u, x) => { if (u.endsWith('r1/cancel')) { x.runs.r1.status = 'cancelled'; throw pending; } } });
  assert.deepEqual([w.result.closed, w.result.stoppedRuns, w.result.unconfirmedRuns], [true, ['r1'], []]);
  // Someone else closes it after a run was stopped: the answer gives the real status, not "still open".
  for (const [status, closed] of [['cancelled', true], ['done', false]]) {
    w = await cancel({ runs: { r1: { status: 'running' } }, after: (_id, x) => { x.task.status = status; } });
    assert.deepEqual([w.result.closed, w.result.stoppedRuns], [closed, ['r1']]);
    assert.match(w.result.message, new RegExp(status));
  }
  // The known gap: the run moves its task to review as it is being stopped. The review stays, and the answer says so.
  w = await cancel({ runs: { r1: { status: 'running' } }, after: (_id, x) => { x.task.status = 'in_review'; } });
  assert.deepEqual([w.task.status, w.result.closed, w.result.taskStatus, w.result.stoppedRuns], ['in_review', false, 'in_review', ['r1']]);
  assert.match(w.result.message, /waiting for a review/);
  // The close itself without a clear answer: cancelled if it can be seen, otherwise unknown.
  w = await cancel({ hook: (m, _u, x) => { if (m === 'PATCH') { x.task.status = 'cancelled'; boom(); } } });
  assert.equal(w.result.closed, true);
  w = await cancel({ hook: (m) => { if (m === 'PATCH') boom(); } });
  assert.deepEqual([w.error, w.result.closed, w.result.taskStatus], [undefined, null, w.task.status]);
  assert.match(w.result.message, new RegExp(`status was ${w.task.status} just afterwards`));
  // Both replies lost: the status is unknown, not guessed.
  let lost = false;
  w = await cancel({ hook: (m) => { if (m === 'PATCH') lost = true; if (lost) boom(); } });
  assert.deepEqual([w.error, w.result.closed, w.result.taskStatus], [undefined, null, null]);
  assert.match(w.result.message, /could not be read/);

  // Refused with nothing changed.
  for (const [why, setup] of [
    [/waiting for a review/, { task: { id: 'task', companyId: 'c', status: 'in_review' } }],
    [/waiting for a review/, { task: { id: 'task', companyId: 'c', status: 'in_progress', executionState: { status: 'pending' } } }],
    [/already done/, { task: { id: 'task', companyId: 'c', status: 'done' } }],
    [/already cancelled/, { task: { id: 'task', companyId: 'c', status: 'cancelled' } }],
    [/authorized company/, { task: { id: 'task', companyId: 'other', status: 'todo' } }],
    [/different task/, { args: { recordTaskId: 'task' } }],
    [/different task/, { args: { recordTaskId: 'TASK' } }],
    [/names another task/, { runs: { r1: { status: 'running', issueId: 'another' } } }],
    [/names another task/, { runs: { r1: { status: 'running', nativeIssueId: 'another' } } }],
    [/names another task/, { runs: { r1: { status: 'running', issueId: 'another', contextSnapshot: { issueId: 'task' } } } }],
    [/names another task/, { runs: { r1: { status: 'running', issueId: null } } }],
    [/names another task/, { runs: { r1: { status: 'running', contextSnapshot: { taskId: 'another' } } } }],
    [/names another task/, { runs: { r1: { status: 'running', issueId: null, contextSnapshot: { issueId: 'task', taskId: 'another' } } } }],
    [/names another task/, { runs: { r1: { status: 'running', context_snapshot: { taskId: 'another' } } } }],
  ]) {
    w = await cancel({ runs: { r1: { status: 'running' } }, ...setup });
    assert.match(w.error?.message ?? '', why);
    assert.deepEqual(w.writes, [], String(why));
  }

  // A run that names its task only through contextSnapshot.taskId is this task's run, so it is stopped.
  w = await cancel({ runs: { r1: { status: 'running', issueId: null, contextSnapshot: { taskId: 'task' } } } });
  assert.deepEqual([w.writes, w.result.closed, w.result.stoppedRuns], [['POST /heartbeat-runs/r1/cancel', 'PATCH /issues/task'], true, ['r1']]);

  // A task that goes to review after the first read is left alone: before a run is stopped, and before the close.
  const toReview = (x) => { x.task.status = 'in_review'; };
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u, x) => { if (u === '/issues/record') toReview(x); } });
  assert.match(w.error.message, /waiting for a review/);
  assert.deepEqual(w.writes, []);
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u, x) => { if (u.endsWith('r1/cancel')) toReview(x); } });
  assert.deepEqual([w.writes, w.result.closed, w.task.status], [['POST /heartbeat-runs/r1/cancel'], false, 'in_review']);
  // A run that ends, or moves to another task, just before its stop is not stopped.
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u, x) => { if (u === '/issues/record') x.runs.r1.status = 'succeeded'; } });
  assert.deepEqual([w.writes, w.result.stoppedRuns], [['PATCH /issues/task'], []]);
  w = await cancel({ runs: { r1: { status: 'running' } }, hook: (_m, u, x) => { if (u === '/issues/record') x.runs.r1.issueId = 'another'; } });
  assert.match(w.error.message, /names another task/);
  assert.deepEqual(w.writes, []);

  // The emergency stop wins, before the first change and between two.
  fs.writeFileSync(stop, '');
  w = await cancel({ runs: { r1: { status: 'running' } } });
  assert.match(w.error.message, /emergency stop/);
  assert.deepEqual(w.writes, []);
  fs.rmSync(stop);
  w = await cancel({ runs: { r1: { status: 'running' }, r2: { status: 'running' } }, hook: (_m, u) => { if (u.endsWith('r1/cancel')) fs.writeFileSync(stop, ''); } });
  assert.deepEqual([w.writes, w.result.closed, w.result.stoppedRuns], [['POST /heartbeat-runs/r1/cancel'], false, ['r1']]);
  assert.match(w.result.message, /not cancelled.*emergency stop/);
});

test('worker job requires a matching short-lived host ticket and an action grant', async t => {
  const f = fixture(t);
  f.run();
  const { createPublicMcpExecutor } = await import(pathToFileURL(f.target));
  const { operatorSettings: settings } = await import(pathToFileURL(path.join(f.dir, 'operator-capabilities.js')));
  const commands = [];
  Object.assign(settings, {
    allowFile: path.join(f.root, 'access'), allowFileOwner: process.getuid?.() ?? 0,
    jobFile: path.join(f.root, 'ticket'), workerFile: path.join(f.root, 'worker'), estopFile: path.join(f.root, 'stop'),
    run: async (...args) => { commands.push(args); return { stdout: '' }; },
  });
  const p = { actor: { type: 'board' }, grant: { id: 'conn' } };
  const a = { requestId: 'abcd1234-ffff-4444-8888-111111111111', companyId: 'company', operation: 'deploy',
    recordTaskId: 'abcd1234-ffff-4444-8888-222222222222', commit: 'a'.repeat(40) };
  const record = { id: a.recordTaskId, companyId: a.companyId };
  const exec = createPublicMcpExecutor(new Map(), p, async () => record);
  const job = () => exec('paperclip_worker_job', a);
  const now = Date.now();
  const ticket = extra => fs.writeFileSync(settings.jobFile, JSON.stringify({
    ...a, connectionId: 'conn', from: now - 1000, until: now + 60000, ...extra,
  }), { mode: 0o600 });
  fs.writeFileSync(settings.workerFile, 'worker');
  fs.writeFileSync(settings.allowFile, 'conn read');
  ticket();
  const state = await exec('paperclip_worker_state', {companyId: a.companyId});
  assert.match(state.installedFileSha256, /^[0-9a-f]{64}$/);
  assert.equal(state.approvedJob, null);
  await assert.rejects(job(), /Unknown/);
  fs.writeFileSync(settings.allowFile, 'conn action');
  for (const bad of [{operation: 'rollback'}, {companyId: 'x'}, {connectionId:'other'}, {commit:'b'.repeat(40)},
    {until: now - 1}, {from: now + 50000}, {until: now + 1000000}, {requestId:'bad'}, {recordTaskId:'bad'}]) {
    ticket(bad);
    await assert.rejects(job(), /approval/);
  }
  fs.unlinkSync(settings.jobFile);
  await assert.rejects(job(), /approval/);
  ticket();
  record.companyId = 'other';
  await assert.rejects(job(), /record/);
  record.companyId = a.companyId;
  fs.writeFileSync(settings.estopFile, '{}');
  await assert.rejects(job(), /stop/);
  fs.unlinkSync(settings.estopFile);
  assert.deepEqual(commands, []);
  assert.equal((await job()).submitted, true);
  assert.equal((await job()).submitted, true);
  assert.deepEqual(commands, [['/usr/bin/systemctl', ['--no-ask-password', '--no-block', 'start',
    'paperclip-worker-deploy-' + a.commit + '-' + a.requestId + '.service']]]);
  settings.run = async () => ({stdout: "active\n"});
  const current = await exec('paperclip_worker_state', {companyId: a.companyId, requestId: 'fresh'});
  assert.equal(current.jobState, 'active');
  assert.equal(current.approvedJob.commit, a.commit);
  assert.equal(current.approvedJob.connectionId, undefined);
  fs.writeFileSync(settings.allowFile, 'conn read');
  await assert.rejects(job(), /Unknown/);
});

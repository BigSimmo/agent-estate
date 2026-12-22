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
export class McpApiError extends Error { constructor(status) { super("api"); this.status = status; } }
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

  // Listed without "resume": everything but resume.
  setAllow('conn-1 # Claude\n');
  await isOff('resume not switched on', ['paperclip_resume_agent']);
  const basic = names.filter((x) => x !== 'paperclip_resume_agent');
  assert.deepEqual(await seen(), [basic, basic]);

  setAllow('conn-1 resume # Claude\n');
  assert.deepEqual(await seen(), [names, names]);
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

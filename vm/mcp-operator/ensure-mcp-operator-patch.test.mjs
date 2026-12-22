import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'ensure-mcp-operator-patch.mjs');
const ORIGINAL = `import { expandedMcpCapabilities } from "./expanded-capabilities.js";
const fileTransferCapabilities = [];
export const publicMcpCapabilities = [
    ...expandedMcpCapabilities, ...fileTransferCapabilities,
];
`;
// Small stand-ins for zod and contracts.js, so the test needs no install.
const ZOD = `const s = () => new Proxy(function () {}, { get: (_t, k) => k === 'then' ? undefined : s(), apply: () => s() }); export const z = s();`;
const CONTRACTS = `import { z } from "zod";
export class McpCapabilityError extends Error {}
export const company = { companyId: z.uuid() }; export const requestId = z.uuid(); export const boundedLimit = z.number();
export const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
export const pick = (v, keys) => Object.fromEntries(keys.filter((k) => k in object(v)).map((k) => [k, object(v)[k]]));
export const rows = (v) => Array.isArray(v) ? v : [];
export const pathId = (id) => encodeURIComponent(String(id));`;

function fixture(t, original = ORIGINAL) {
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
  fs.writeFileSync(path.join(dir, 'contracts.js'), CONTRACTS);
  fs.writeFileSync(path.join(dir, 'expanded-capabilities.js'), 'export const expandedMcpCapabilities = [];');
  fs.writeFileSync(path.join(dir, 'capabilities.js'), original);
  const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: root, PAPERCLIP_PATCH_BACKUP_DIR: path.join(root, 'backup') };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
  return { root, dir, run, target: path.join(dir, 'capabilities.js') };
}

test('apply, check, repeat and undo restore the original byte for byte', (t) => {
  const f = fixture(t);
  assert.equal(f.run('--check').status, 1);
  assert.match(f.run().stdout, /: applied/);
  assert.equal(f.run('--check').status, 0);
  assert.match(f.run().stdout, /already applied/);
  assert.equal(fs.readFileSync(path.join(f.root, 'backup', fs.readdirSync(path.join(f.root, 'backup'))[0]), 'utf8'), ORIGINAL);
  assert.match(f.run('--undo').stdout, /removed/);
  assert.equal(fs.readFileSync(f.target, 'utf8'), ORIGINAL);
  assert.equal(fs.existsSync(path.join(f.dir, 'operator-capabilities.js')), false);
});

test('an unfamiliar Paperclip version is left alone', (t) => {
  const f = fixture(t, 'export const publicMcpCapabilities = [];\n');
  assert.equal(f.run().status, 1);
  assert.equal(fs.readFileSync(f.target, 'utf8'), 'export const publicMcpCapabilities = [];\n');
  assert.equal(fs.existsSync(path.join(f.dir, 'operator-capabilities.js')), false);
});

test('tools: allow-list, company, state and budget checks', async (t) => {
  const f = fixture(t);
  f.run();
  const { publicMcpCapabilities: tools } = await import(pathToFileURL(f.target));
  const allow = path.join(f.root, 'allow');
  process.env.PAPERCLIP_MCP_OPERATOR_FILE = allow;
  t.after(() => { delete process.env.PAPERCLIP_MCP_OPERATOR_FILE; });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));

  const calls = [];
  let agent = { companyId: 'c', id: 'a', status: 'paused', pauseReason: 'manual', secret: 'x' };
  let run = { companyId: 'c', id: 'r', status: 'running' };
  const api = async (_p, method, url) => { calls.push(`${method} ${url}`); return url.includes('heartbeat-runs/') ? run : agent; };
  const person = { actor: { type: 'board' }, grant: { id: 'conn-1' } };
  const use = (name, args = {}, who = person) =>
    tools.find((x) => x.name === name).run(who, { companyId: 'c', agentId: 'a', runId: 'r', requestId: 'q', reason: 'josh\nasked', ...args }, api);
  const off = /switched off/;

  for (const { name } of tools) await assert.rejects(use(name), off, name); // no file
  fs.writeFileSync(allow, '# conn-1\nconn-10\n\n');
  for (const { name } of tools) await assert.rejects(use(name), off, name); // comment, near match
  fs.writeFileSync(allow, 'conn-1 # Claude\n');
  await assert.rejects(use('paperclip_resume_agent', {}, { actor: { type: 'agent' }, grant: { id: 'conn-1' } }), off);
  assert.deepEqual(calls, []);

  assert.equal((await use('paperclip_resume_agent')).agent.secret, undefined);
  assert.equal(calls.at(-1), 'POST /agents/a/resume');
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'));

  const writes = () => calls.filter((c) => c.startsWith('POST')).length;
  const before = writes();
  await assert.rejects(use('paperclip_resume_agent', { companyId: 'other' }), /not in the authorized company/);
  await assert.rejects(use('paperclip_pause_agent'), /already paused/);
  await assert.rejects(use('paperclip_clear_agent_error'), /not in an error state/);
  agent = { ...agent, pauseReason: 'budget' };
  await assert.rejects(use('paperclip_resume_agent'), /budget/);
  agent = { ...agent, status: 'idle' };
  await assert.rejects(use('paperclip_resume_agent'), /not paused/);
  await assert.rejects(use('paperclip_cancel_run', { companyId: 'other' }), /not in the authorized company/);
  run = { ...run, status: 'succeeded' };
  await assert.rejects(use('paperclip_cancel_run'), /already ended/);
  assert.equal(writes(), before);

  run = { ...run, status: 'queued' };
  await use('paperclip_cancel_run');
  assert.equal(calls.at(-1), 'POST /heartbeat-runs/r/cancel');
  await use('paperclip_pause_agent');
  assert.equal(calls.at(-1), 'POST /agents/a/pause');
  agent = { ...agent, status: 'error' };
  await use('paperclip_clear_agent_error');
  assert.equal(calls.at(-1), 'POST /agents/a/clear-error');
  fs.rmSync(allow);
  await assert.rejects(use('paperclip_pause_agent'), off); // switched off again, no restart
});

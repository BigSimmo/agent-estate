// Made-up data and a stand-in plugin only: no network, no Supermemory, no OpenClaw.
//   PATIENT_FILTER_DIR=<folder with ai-rules patient-filter.mjs and sensitive-patterns.json> \
//     node --test openclaw/supermemory-guard/supermemory-guard.test.mjs
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from './apply.mjs';
import { isProbeTurn } from './supermemory-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILTER_DIR = process.env.PATIENT_FILTER_DIR;
const NAME = ['Jane', 'Citizen'].join(' ');
const NUMBER = ['A', '76', '54321'].join('');
const CARD = ['2', '123', '45670', '1'].join('');
const TFN = ['123', '456', '782'].join(' ');
const SECRET = `password: ${['Walrus', 'Teapot', '5513'].join('-')}`;
const CLEAN = 'Josh prefers the morning summary at half past seven.';

// Same shape as the parts of the real bundle that the guard touches.
const PLUGIN = `export const sent = [];
function parseConfig(raw) { return { autoCapture: raw?.autoCapture ?? true, autoRecall: true }; }
var SupermemoryClient = class {
  async addMemory(content, metadata, customId, containerTag, entityContext) { sent.push(["add", content, metadata, entityContext]); return { id: "made-up" }; }
  async search(query, limit = 5) { sent.push(["search", query, limit]); return [{ id: "made-up" }]; }
  async getProfile(query) { sent.push(["profile"]); return { static: ["kept"], searchResults: query ? await this.search(query, 10) : [] }; }
  async forgetByQuery(query) { return (await this.search(query, 5)).length; }
};
function buildCaptureHandler(client, cfg) {
  return async (event) => client.addMemory(event.messages.map((m) => m.content).join("\\n"), {});
}
var index_default = { register(raw) {
  const cfg = parseConfig(raw);
  const client = new SupermemoryClient();
  return { cfg, client, onEnd: cfg.autoCapture ? buildCaptureHandler(client, cfg) : null };
} };
export {
  index_default as default
};
`;

const root = mkdtempSync(path.join(tmpdir(), 'memory-guard-'));
after(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
function setUp({ plugin = PLUGIN, autosave = { autoCapture: true }, change, apply = true } = {}) {
  const base = path.join(root, String(count += 1));
  const paths = { base, plugin: path.join(base, 'plugin'), guard: path.join(base, 'guard'), backup: path.join(base, 'backup') };
  mkdirSync(path.join(paths.plugin, 'dist'), { recursive: true });
  mkdirSync(paths.guard);
  paths.target = path.join(paths.plugin, 'dist', 'index.js');
  writeFileSync(path.join(paths.plugin, 'package.json'), '{"type":"module"}');
  writeFileSync(paths.target, plugin);
  copyFileSync(path.join(HERE, 'supermemory-guard.mjs'), path.join(paths.guard, 'supermemory-guard.mjs'));
  for (const name of ['patient-filter.mjs', 'sensitive-patterns.json']) copyFileSync(path.join(FILTER_DIR, name), path.join(paths.guard, name));
  if (autosave !== undefined) writeFileSync(path.join(paths.guard, 'autosave.json'), JSON.stringify(autosave));
  if (apply) assert.deepEqual(run(['apply', '--plugin', paths.plugin, '--guard', paths.guard, '--backup', paths.backup]), [0, 'applied']);
  change?.(paths);
  return paths;
}
async function load(paths, t) {
  const warnings = [];
  const original = console.warn;
  console.warn = (m) => warnings.push(String(m));
  t.after(() => { console.warn = original; });
  const mod = await import(pathToFileURL(paths.target).href);
  return { ...mod.default.register({ autoCapture: false }), sent: mod.sent, warnings };
}
async function assertAllRefused({ client, sent }, value) {
  await assert.rejects(client.addMemory(value, {}), (e) => /^Not saved: /.test(e.message) && !e.message.includes(value));
  assert.deepEqual(await client.search(value), []);
  assert.equal(await client.forgetByQuery(value), 0);
  assert.deepEqual(await client.getProfile(value), { static: ['kept'], searchResults: [] });
  assert.deepEqual(sent, [['profile']]);
}
const turn = (user, assistant) => ({ messages: [{ role: 'user', content: user }, { role: 'assistant', content: assistant }] });

test('ordinary text is sent unchanged, and saving is on through the guard switch only', async (t) => {
  const p = await load(setUp(), t);
  assert.equal(p.cfg.autoCapture, true);
  await p.client.addMemory(CLEAN, { source: 'openclaw', timestamp: '2026-12-22T11:01:12.000Z' }, 'session_1', undefined, 'ctx');
  assert.deepEqual(await p.client.search(CLEAN), [{ id: 'made-up' }]);
  await p.onEnd(turn(CLEAN, 'Noted.'));
  assert.deepEqual(p.sent.map((s) => s[0]), ['add', 'search', 'add']);
  assert.equal(p.sent[0][1], CLEAN);
});

test('flagged text is never sent', async (t) => {
  for (const [label, value] of Object.entries({
    'name and hospital number': `Seen today: ${NAME}, UMRN ${NUMBER}, for review.`,
    'Medicare in JSON': JSON.stringify({ medicareNumber: CARD }),
    'Medicare in escaped JSON': JSON.stringify({ tool: JSON.stringify({ medicare: CARD }) }),
    'tax file number in JSON': JSON.stringify({ tfn: TFN }),
    password: SECRET,
  })) {
    await t.test(label, async (t2) => {
      const p = await load(setUp(), t2);
      await assertAllRefused(p, value);
      assert.ok(p.warnings.length && !p.warnings.join(' ').includes(value));
      await assert.rejects(p.onEnd(turn(value, 'Noted.')));
      await assert.rejects(p.client.addMemory(CLEAN, { medicare: CARD }));
      await assert.rejects(p.client.addMemory(CLEAN, {}, 'id', undefined, `${NAME} UMRN ${NUMBER}`));
      assert.deepEqual(p.sent, [['profile']]);
    });
  }
});

test('a missing, broken or useless filter sends nothing and keeps saving off', async (t) => {
  for (const [label, change] of Object.entries({
    'missing filter': (p) => unlinkSync(path.join(p.guard, 'patient-filter.mjs')),
    'broken filter': (p) => writeFileSync(path.join(p.guard, 'patient-filter.mjs'), 'export const = ;'),
    'missing patterns': (p) => unlinkSync(path.join(p.guard, 'sensitive-patterns.json')),
    'broken patterns': (p) => writeFileSync(path.join(p.guard, 'sensitive-patterns.json'), '{}'),
    'filter that lets everything through': (p) => writeFileSync(path.join(p.guard, 'patient-filter.mjs'),
      'export const CORE_FILTER_TIER = "x"; export const loadPatientSpec = () => ({ degraded: false }); export const checkObjectPatientData = () => ({ blocked: false });'),
  })) {
    await t.test(label, async (t2) => {
      const p = await load(setUp({ change }), t2);
      assert.equal(p.cfg.autoCapture, false);
      assert.equal(p.onEnd, null);
      await assertAllRefused(p, CLEAN);
    });
  }
});

test('saving stays off without the guard switch', async (t) => {
  for (const autosave of [undefined, {}, { autoCapture: false }, { autoCapture: 'true' }]) {
    const paths = setUp({ autosave: autosave ?? {} });
    if (autosave === undefined) unlinkSync(path.join(paths.guard, 'autosave.json'));
    assert.equal((await load(paths, t)).cfg.autoCapture, false);
  }
});

test('a missing guard file or an unknown plugin shape stops the plugin from loading', async (t) => {
  await assert.rejects(load(setUp({ change: (p) => unlinkSync(path.join(p.guard, 'supermemory-guard.mjs')) }), t));
  await assert.rejects(load(setUp({ plugin: PLUGIN.replace('async forgetByQuery', 'async uploadBatch') }), t));
  await assert.rejects(load(setUp({ plugin: PLUGIN.replace('async addMemory', 'async other') }), t));
});

test('an update that drops the block leaves saving off, and check reports it', async (t) => {
  const paths = setUp();
  writeFileSync(paths.target, PLUGIN);
  assert.equal((await load(paths, t)).cfg.autoCapture, false);
  assert.deepEqual(run(['check', '--plugin', paths.plugin, '--guard', paths.guard]), [1, 'NOT INSTALLED OR CHANGED']);
});

test('apply keeps a backup, runs twice safely, and remove restores the exact file', () => {
  const paths = setUp();
  const once = readFileSync(paths.target, 'utf8');
  const args = ['--plugin', paths.plugin, '--guard', paths.guard];
  assert.equal(readFileSync(path.join(paths.backup, 'index.js'), 'utf8'), PLUGIN);
  assert.deepEqual(run(['check', ...args]), [0, 'installed']);
  run(['apply', ...args, '--backup', `${paths.backup}-2`]);
  assert.equal(readFileSync(paths.target, 'utf8'), once);
  assert.throws(() => run(['apply', ...args, '--backup', paths.backup]));
  assert.deepEqual(run(['remove', '--plugin', paths.plugin]), [0, 'removed']);
  assert.equal(readFileSync(paths.target, 'utf8'), PLUGIN);
  assert.deepEqual(run(['remove', '--plugin', paths.plugin]), [0, 'not installed']);
  unlinkSync(path.join(paths.guard, 'sensitive-patterns.json'));
  assert.throws(() => run(['apply', ...args, '--backup', `${paths.backup}-3`]), /missing/);
});

test('only health probes are skipped', async (t) => {
  for (const [user, reply] of [['Reply with exactly OK', 'OK'], ['GATE check: respond GATE-OK if you can read this', 'GATE-OK'], ['ping', 'pong'], ['Health check', '**OK**.']]) {
    assert.equal(isProbeTurn(turn(user, reply).messages), true, user);
  }
  for (const [user, reply] of [
    ['Remember that the roster moved to Tuesday', 'OK'],
    ['Reply with OK, then tell me the roster day', 'OK. It is Tuesday.'],
    ['Is the backup ok?', 'Yes, it finished at noon.'],
  ]) assert.equal(isProbeTurn(turn(user, reply).messages), false, user);
  assert.equal(isProbeTurn(undefined), false);
  const p = await load(setUp(), t);
  await p.onEnd(turn('Reply with exactly OK', 'OK'));
  assert.deepEqual(p.sent, []);
});

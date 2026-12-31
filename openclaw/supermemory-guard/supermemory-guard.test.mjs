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
import { DEAD_URL, isProbeTurn, REAL_URL } from './supermemory-guard.mjs';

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
export const bases = [];
function parseConfig(raw) { return { autoCapture: raw?.autoCapture ?? true, autoRecall: true, baseUrl: raw?.baseUrl ?? "https://api.supermemory.ai", debug: raw?.debug ?? false }; }
var SupermemoryClient = class {
  constructor(apiKey, containerTag, baseUrl) { this.base = baseUrl; }
  getContainerTag() { return "made_up"; }
  async addMemory(raw, metadata, customId, containerTag, entityContext) { const content = raw.replace(/[\\x00-\\x08\\x0E-\\x1F]|\\uFEFF/g, ""); bases.push(this.base); sent.push(["add", content, metadata, entityContext]); return { id: "made-up" }; }
  async search(query, limit = 5) { bases.push(this.base); sent.push(["search", query, limit]); return [{ id: "made-up" }]; }
  async getProfile(query) { bases.push(this.base); sent.push(["profile"]); return { static: ["kept"], searchResults: query ? await this.search(query, 10) : [] }; }
  async deleteMemory(id, containerTag) { bases.push(this.base); sent.push(["forget", id, containerTag]); }
  async forgetByQuery(query) { return (await this.search(query, 5)).length; }
};
function buildCaptureHandler(client, cfg) {
  return async (event) => client.addMemory(event.messages.map((m) => m.content).join("\\n"), {});
}
var index_default = { register(raw) {
  const cfg = parseConfig(raw);
  const client = new SupermemoryClient("made-up", "made_up", cfg.baseUrl);
  return { cfg, client, onEnd: cfg.autoCapture ? buildCaptureHandler(client, cfg) : null };
} };
export {
  index_default as default
};
`;

const root = mkdtempSync(path.join(tmpdir(), 'memory-guard-'));
after(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
const writeConfig = (file, config) => writeFileSync(file, JSON.stringify({ plugins: { entries: { 'openclaw-supermemory': { config } } } }));
function setUp({ plugin = PLUGIN, autosave = { autoCapture: true }, change, apply = true } = {}) {
  const base = path.join(root, String(count += 1));
  const paths = { base, plugin: path.join(base, 'plugin'), guard: path.join(base, 'guard'), backup: path.join(base, 'backup') };
  mkdirSync(path.join(paths.plugin, 'dist'), { recursive: true });
  mkdirSync(paths.guard);
  paths.target = path.join(paths.plugin, 'dist', 'index.js');
  writeFileSync(path.join(paths.plugin, 'package.json'), '{"type":"module"}');
  writeFileSync(paths.target, plugin);
  copyFileSync(path.join(HERE, 'supermemory-guard.mjs'), path.join(paths.guard, 'supermemory-guard.mjs'));
  copyFileSync(path.join(HERE, 'filter-switches.mjs'), path.join(paths.guard, 'filter-switches.mjs'));
  for (const name of ['patient-filter.mjs', 'sensitive-patterns.json']) copyFileSync(path.join(FILTER_DIR, name), path.join(paths.guard, name));
  if (autosave !== undefined) writeFileSync(path.join(paths.guard, 'autosave.json'), JSON.stringify(autosave));
  paths.config = path.join(base, 'openclaw.json');
  writeConfig(paths.config, { baseUrl: DEAD_URL });
  paths.args = ['--plugin', paths.plugin, '--guard', paths.guard, '--config', paths.config];
  if (apply) assert.deepEqual(run(['apply', ...paths.args, '--backup', paths.backup]), [0, 'applied']);
  change?.(paths);
  return paths;
}
async function load(paths, t, config = { baseUrl: DEAD_URL }, again = '') {
  const warnings = [];
  const original = console.warn;
  console.warn = (m) => warnings.push(String(m));
  t.after(() => { console.warn = original; });
  const mod = await import(pathToFileURL(paths.target).href + again);
  return { ...mod.default.register({ autoCapture: false, ...config }), sent: mod.sent, bases: mod.bases, warnings };
}
// Every call an agent can ask for is refused before the client does anything.
async function assertNothingSent({ client, sent }) {
  await assert.rejects(client.addMemory(CLEAN, {}), /^Error: Not saved: /);
  assert.deepEqual(await client.search(CLEAN), []);
  for (const call of [() => client.getProfile(), () => client.getProfile(CLEAN), () => client.forgetByQuery(CLEAN), () => client.deleteMemory('mem_1')]) {
    await assert.rejects(async () => call(), /^Error: Not sent: /);
  }
  assert.equal(client.getContainerTag(), 'made_up');
  assert.deepEqual(sent, []);
}
async function assertAllRefused({ client, sent }, value) {
  await assert.rejects(client.addMemory(value, {}), (e) => /^Not saved: /.test(e.message) && !e.message.includes(value));
  assert.deepEqual(await client.search(value), []);
  for (const call of [() => client.forgetByQuery(value), () => client.deleteMemory(value), () => client.deleteMemory('id', value), () => client.getProfile(undefined, value)]) {
    await assert.rejects(async () => call(), (e) => /^Not sent: /.test(e.message) && !e.message.includes(value));
  }
  assert.deepEqual(await client.getProfile(value), { static: ['kept'], searchResults: [] });
  assert.deepEqual(sent, [['profile']]);
}
const nested = (depth, value) => (depth ? nested(depth - 1, { o: JSON.stringify(value) }) : JSON.stringify(value));
const turn = (user, assistant) => ({ messages: [{ role: 'user', content: user }, { role: 'assistant', content: assistant }] });

test('ordinary text is sent unchanged, and saving is on through the guard switch only', async (t) => {
  const p = await load(setUp(), t);
  assert.equal(p.cfg.autoCapture, true);
  await p.client.addMemory(CLEAN, { source: 'openclaw', timestamp: '2026-12-22T11:01:12.000Z' }, 'session_1', undefined, 'ctx');
  assert.deepEqual(await p.client.search(CLEAN), [{ id: 'made-up' }]);
  await p.onEnd(turn(CLEAN, 'Noted.'));
  assert.deepEqual(p.sent.map((s) => s[0]), ['add', 'search', 'add']);
  assert.equal(p.sent[0][1], CLEAN);
  assert.ok(p.bases.every((base) => base === REAL_URL));
});

test('flagged text is never sent', async (t) => {
  for (const [label, value] of Object.entries({
    'name and hospital number': `Seen today: ${NAME}, UMRN ${NUMBER}, for review.`,
    'name and Medicare in JSON': JSON.stringify({ patient_name: NAME, medicareNumber: CARD }),
    'name and Medicare in escaped JSON': JSON.stringify({ tool: JSON.stringify({ patient_name: NAME, medicare: CARD }) }),
    password: SECRET,
    'password label split by an invisible character': SECRET.replace('word', '\uFEFFword'),
    'name and Medicare in JSON four deep': nested(4, { patient_name: NAME, medicareNumber: CARD }),
    'password in JSON four deep': nested(4, { password: SECRET.split(': ')[1] }),
    'labelled number on its own line, three deep': nested(3, `Seen today.\nMRN: ${NUMBER.slice(1)}`),
    'hospital number with no name, as in the turn after the name': `Number is ${NUMBER}`,
    'labelled number in a list, as JSON text': JSON.stringify({ umrn: [Number(NUMBER.slice(1))] }),
    'labelled number in brackets': `MRN (${NUMBER.slice(1)})`,
    'hospital number in a file name': `scan_${NUMBER}.pdf`,
    'hospital number split by a tag character': `Number is ${NUMBER.slice(0, 3)}\u{E0020}${NUMBER.slice(3)}`,
    'Health WA address': `Reply to ${['made.up', 'health.wa.gov.au'].join('@')}`,
    'labelled hospital number with no name': `MRN ${NUMBER.slice(1)}`,
  })) {
    await t.test(label, async (t2) => {
      const p = await load(setUp(), t2);
      await assertAllRefused(p, value);
      assert.ok(p.warnings.length && !p.warnings.join(' ').includes(value));
      await assert.rejects(p.onEnd(turn(value, 'Noted.')));
      await assert.rejects(p.client.addMemory(CLEAN, { patient_name: NAME, medicare: CARD }));
      await assert.rejects(p.client.addMemory(CLEAN, JSON.parse(`{"__proto__":{"patient_name":"${NAME}","medicare":"${CARD}"}}`)));
      await assert.rejects(p.client.addMemory(CLEAN, { [`${NAME} UMRN ${NUMBER}`]: true }));
      await assert.rejects(p.client.addMemory(CLEAN, { umrn: Number(NUMBER.slice(1)) }));
      await assert.rejects(p.client.addMemory(CLEAN, { umrn: [Number(NUMBER.slice(1))] }));
      await assert.rejects(p.client.addMemory(CLEAN, { umrn: [['x', NUMBER.slice(1)]] }));
      await assert.rejects(p.client.addMemory(CLEAN, {}, 'id', undefined, `${NAME} UMRN ${NUMBER}`));
      assert.deepEqual(p.sent, [['profile']]);
    });
  }
});

test('the guard loads with the current filter, and a lone Medicare number goes through', async (t) => {
  // 30 Dec 2026: a lone Medicare number is a notice only. A self-test that expects it to block stops all memory.
  const paths = setUp();
  const { loadCheck } = await import('./supermemory-guard.mjs');
  assert.equal(loadCheck(paths.guard).reason, '');
  const p = await load(paths, t);
  await p.client.addMemory(JSON.stringify({ medicareNumber: CARD }), {});
  assert.equal(p.sent.length, 1);
  await assert.rejects(p.client.addMemory(JSON.stringify({ patient_name: NAME, medicareNumber: CARD }), {}));
  assert.equal(p.sent.length, 1);
});

test('ordinary technical text passes', async (t) => {
  const p = await load(setUp(), t);
  const texts = ['Commit A1234567b and build 20261222 passed; the URN list has 12 items.', 'id 3f2504e0-4f89-11d3-9a0c-0305e82c3301, then return 1234567 rows.',
    JSON.stringify({ path: 'C:\\new\\table', ok: true, n: 3, none: null }), nested(4, { note: CLEAN })];
  for (const text of texts) await p.client.addMemory(text, {});
  await p.client.deleteMemory('mem_1', 'openclaw_josh');
  assert.equal(p.sent.length, texts.length + 1);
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
      await assertNothingSent(p);
    });
  }
});

test('saving follows the shared default unless the guard switch says off', async (t) => {
  // No filter-switches.json: a missing or unreadable autosave.json means the shared default, memory_auto_capture on
  // (Josh #31, 23 Dec 2026). An explicit off still counts.
  for (const [autosave, want] of [[undefined, true], [{}, true], [{ autoCapture: 'true' }, true], [{ autoCapture: false }, false]]) {
    const paths = setUp({ autosave: autosave ?? {} });
    if (autosave === undefined) unlinkSync(path.join(paths.guard, 'autosave.json'));
    assert.equal((await load(paths, t)).cfg.autoCapture, want, JSON.stringify(autosave));
  }
});

test('the inline switch reader (no filter-switches.mjs beside the guard) uses the shared defaults', async (t) => {
  const prev = process.env.JOSH_FILTER_SWITCHES_PATH;
  t.after(() => {
    if (prev === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH;
    else process.env.JOSH_FILTER_SWITCHES_PATH = prev;
  });
  const paths = setUp({ autosave: { autoCapture: false }, change: (p) => unlinkSync(path.join(p.guard, 'filter-switches.mjs')) });
  const file = path.join(paths.base, 'filter-switches.json');
  process.env.JOSH_FILTER_SWITCHES_PATH = file;
  writeFileSync(file, '{not json');
  assert.equal((await load(paths, t, undefined, '?malformed')).cfg.autoCapture, true, 'a malformed switch file means the defaults');
  writeFileSync(file, JSON.stringify({ memory_auto_capture: false }));
  const p = await load(setUp({ change: (q) => unlinkSync(path.join(q.guard, 'filter-switches.mjs')) }), t, undefined, '?off');
  assert.equal(p.cfg.autoCapture, false, 'the switch file wins over autosave.json');
});

test('a missing guard file or an unknown plugin shape stops the plugin from loading', async (t) => {
  await assert.rejects(load(setUp({ change: (p) => unlinkSync(path.join(p.guard, 'supermemory-guard.mjs')) }), t));
  await assert.rejects(load(setUp({ plugin: PLUGIN.replace('async forgetByQuery', 'async uploadBatch') }), t));
  await assert.rejects(load(setUp({ plugin: PLUGIN.replace('async addMemory', 'async other') }), t));
});

test('an update that drops the block sends add, search, profile and forget to the dead address only', async (t) => {
  const paths = setUp();
  writeFileSync(paths.target, PLUGIN);
  const p = await load(paths, t);
  await p.client.addMemory(CLEAN, {});
  await p.client.search(CLEAN);
  await p.client.getProfile();
  await p.client.deleteMemory('mem_1');
  await p.client.forgetByQuery(CLEAN);
  assert.ok(p.bases.length >= 5 && p.bases.every((base) => base === DEAD_URL));
  assert.deepEqual(run(['check', ...paths.args]), [1, 'NOT INSTALLED OR CHANGED']);
});

test('a clean manual save works with automatic saving off, and capture stays off', async (t) => {
  const p = await load(setUp({ autosave: { autoCapture: false } }), t);
  assert.equal(p.onEnd, null);
  await p.client.addMemory(CLEAN, {});
  assert.deepEqual(p.sent.map((s) => s[0]), ['add']);
  assert.deepEqual(p.bases, [REAL_URL]);
});

test('without the dead address in the setting nothing is sent', async (t) => {
  for (const baseUrl of [undefined, REAL_URL, `${DEAD_URL}/`, 'http://localhost:8000', '${SOME_ADDRESS}']) {
    const p = await load(setUp(), t, { baseUrl, autoCapture: true });
    assert.equal(p.cfg.autoCapture, false);
    assert.equal(p.cfg.baseUrl, DEAD_URL);
    await assertNothingSent(p);
    assert.ok(p.warnings.some((w) => w.includes(DEAD_URL)));
  }
});

test('a session that used work mail or patient tools is not saved', async (t) => {
  for (const [label, tool] of Object.entries({
    'tool call block': { role: 'assistant', content: [{ type: 'toolCall', name: 'josh-mail__mail_search', arguments: {} }] },
    'tool result': { role: 'toolResult', toolName: 'mcp_josh_mail_mail_read', content: [{ type: 'text', text: CLEAN }] },
    'local Outlook': { role: 'assistant', content: [{ type: 'tool_use', name: 'outlook-local__outlook_read', input: {} }] },
    'search that returns mail': { role: 'assistant', content: [{ type: 'toolCall', name: 'mcp__search-everywhere__search_everywhere', arguments: {} }] },
  })) {
    await t.test(label, async (t2) => {
      const p = await load(setUp(), t2);
      await p.onEnd({ messages: [tool, ...turn(CLEAN, 'Noted.').messages] });
      assert.deepEqual(p.sent, []);
    });
  }
  const p = await load(setUp(), t);
  await p.onEnd({ messages: [{ role: 'assistant', content: [{ type: 'toolCall', name: 'gmail__search', arguments: {} }] }, ...turn('Please check why mail_search is slow.', 'Noted.').messages] });
  assert.equal(p.sent.length, 1);
});

test('a work mail mark outlasts a restart and compaction', async (t) => {
  const box = setUp();
  const first = await load(box, t);
  const mail = [{ role: 'assistant', content: [{ type: 'toolCall', name: 'mail_read', arguments: {} }] }, ...turn(CLEAN, 'Noted.').messages];
  await first.onEnd({ messages: mail }, { sessionId: 'made-up-1' });
  assert.deepEqual(first.sent, []);
  const second = await load(box, t, undefined, '?restarted'); // loaded again: the tool call is gone from the chat
  await second.onEnd(turn(CLEAN, 'Noted.'), { sessionId: 'made-up-1' });
  assert.deepEqual(second.sent, []);
  await second.onEnd(turn(CLEAN, 'Noted.'), { sessionId: 'made-up-2' });
  assert.equal(second.sent.length, 1);
});

test('a folder that cannot hold marks turns automatic saving off', async (t) => {
  const box = setUp();
  writeFileSync(path.join(box.guard, 'mail-sessions'), 'a file, not a folder');
  assert.equal((await load(box, t)).onEnd, null);
});

test('debug is forced off', async (t) => {
  assert.equal((await load(setUp(), t, { baseUrl: DEAD_URL, debug: true })).cfg.debug, false);
});

test('apply and check refuse without the dead address in the OpenClaw config, and never change that file', () => {
  const paths = setUp({ apply: false });
  const args = ['apply', ...paths.args, '--backup', paths.backup];
  for (const config of [{}, { baseUrl: REAL_URL }]) {
    writeConfig(paths.config, config);
    assert.throws(() => run(args), /Set this first/);
    assert.equal(readFileSync(paths.target, 'utf8'), PLUGIN);
  }
  writeFileSync(paths.config, `{ // ${SECRET}\n }`);
  assert.throws(() => run(args), (e) => /plain JSON/.test(e.message) && !e.message.includes(SECRET));
  assert.throws(() => run(['apply', '--plugin', paths.plugin, '--guard', paths.guard, '--backup', paths.backup]), /--config/);
  writeConfig(paths.config, { baseUrl: DEAD_URL });
  const before = readFileSync(paths.config, 'utf8');
  assert.deepEqual(run(args), [0, 'applied']);
  assert.equal(readFileSync(paths.config, 'utf8'), before);
  writeConfig(paths.config, {});
  assert.equal(run(['check', ...paths.args])[0], 1);
});

test('apply keeps a backup, runs twice safely, and remove restores the exact file', () => {
  const paths = setUp();
  const once = readFileSync(paths.target, 'utf8');
  const { args } = paths;
  assert.equal(readFileSync(path.join(paths.backup, 'index.js'), 'utf8'), PLUGIN);
  assert.deepEqual(run(['check', ...args]), [0, 'installed']);
  run(['apply', ...args, '--backup', `${paths.backup}-2`]);
  assert.equal(readFileSync(paths.target, 'utf8'), once);
  assert.throws(() => run(['apply', ...args, '--backup', paths.backup]));
  const [code, said] = run(['remove', '--plugin', paths.plugin, '--config', paths.config]);
  assert.equal(code, 0);
  assert.match(said, /^removed; nothing at all will be sent/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(paths.guard, 'autosave.json'), 'utf8')), { autoCapture: false });
  assert.equal(readFileSync(paths.target, 'utf8'), PLUGIN);
  // An update dropped the block while saving was on: remove with --guard still turns the switch off.
  writeFileSync(path.join(paths.guard, 'autosave.json'), '{"autoCapture":true}');
  assert.match(run(['remove', '--plugin', paths.plugin])[1], /^not installed; add --guard/);
  assert.match(run(['remove', '--plugin', paths.plugin, '--guard', paths.guard])[1], /switch is off/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(paths.guard, 'autosave.json'), 'utf8')), { autoCapture: false });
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
    ['Remember I prefer morning meetings. Just reply OK', 'OK'],
    ['Is the backup ok?', 'Yes, it finished at noon.'],
  ]) assert.equal(isProbeTurn(turn(user, reply).messages), false, user);
  assert.equal(isProbeTurn(undefined), false);
  const p = await load(setUp(), t);
  await p.onEnd(turn('Reply with exactly OK', 'OK'));
  assert.deepEqual(p.sent, []);
});

// The published bundle itself, in a temporary copy, with stand-ins for its two SDKs and for fetch. Nothing connects.
//   OPENCLAW_PLUGIN_DIR=<unpacked @supermemory/openclaw-supermemory 2.1.19>
const REAL_DIR = process.env.OPENCLAW_PLUGIN_DIR;
const SDK = `const hit = async (base, op, out) => { await fetch(base + "/" + op); return out; };
export class Supermemory {
  constructor(o) { const b = o.baseUrl;
    this.add = () => hit(b, "v5/add", { id: "made-up", status: "done" });
    this.search = () => hit(b, "v5/search", { results: [] });
    this.profile = () => hit(b, "v5/profile", { profile: {} });
    this.memories = { forget: () => hit(b, "v5/forget", { count: 1, errors: [], matches: [{ id: "mem_1", memory: "" }] }) };
  }
}
export default class {
  constructor(o) { const b = o.baseURL;
    this.add = () => hit(b, "legacy/add", { id: "made-up", status: "queued" });
    this.search = { memories: () => hit(b, "legacy/search", { results: [] }) };
    this.profile = () => hit(b, "legacy/profile", {});
    this.memories = { forget: () => hit(b, "legacy/forget", { id: "mem_1", forgotten: true }) };
  }
}
`;
async function useReal(paths, t, config) {
  for (const name of ['supermemory', 'supermemory-legacy']) {
    const dir = path.join(paths.plugin, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module","exports":"./index.js"}');
    writeFileSync(path.join(dir, 'index.js'), SDK);
  }
  const urls = [];
  const { fetch } = globalThis;
  const { warn } = console;
  const { OPENCLAW_STATE_DIR, SUPERMEMORY_BASE_URL } = process.env;
  globalThis.fetch = async (url) => { urls.push(String(url)); return { ok: false }; };
  console.warn = () => {};
  process.env.OPENCLAW_STATE_DIR = path.join(paths.base, 'state');
  process.env.SUPERMEMORY_BASE_URL = 'http://made-up.invalid';
  t.after(() => {
    globalThis.fetch = fetch;
    console.warn = warn;
    for (const [key, value] of Object.entries({ OPENCLAW_STATE_DIR, SUPERMEMORY_BASE_URL })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const tools = {};
  const hooks = {};
  const logged = [];
  const log = (m) => logged.push(String(m));
  const api = {
    pluginConfig: { apiKey: ['sm', 'x'.repeat(30)].join('_'), containerTag: 'made_up', ...config },
    logger: { info: log, warn: log, error: log, debug: log },
    on: (name, handler) => { hooks[name] = handler; },
    registerTool: (tool) => { tools[tool.name] = tool; },
    registerCommand: (command) => { tools[command.name] = command; },
    registerCli() {}, registerService() {}, registerMemoryCapability() {},
  };
  (await import(pathToFileURL(paths.target).href)).default.register(api);
  const ctx = { trigger: 'user', messageProvider: 'made-up', sessionId: 'made-up-1' };
  const each = [
    () => tools['supermemory-save'].execute('1', { text: CLEAN }),
    () => tools['supermemory-search'].execute('2', { query: CLEAN }),
    () => tools['supermemory-profile'].execute('3', { query: CLEAN }),
    () => tools['supermemory-forget'].execute('4', { memoryId: 'mem_1' }),
    () => tools.remember.handler({ args: CLEAN }),
    () => tools.recall.handler({ args: CLEAN }),
    () => hooks.before_prompt_build({ prompt: CLEAN, messages: [] }, ctx),
    async () => hooks.agent_end?.({ success: true, ...turn(CLEAN, 'Noted, thank you.') }, ctx),
  ];
  for (const call of each) await call().catch(() => {});
  return { urls, hooks, logged, ctx };
}

test('the published bundle', { skip: !REAL_DIR && 'OPENCLAW_PLUGIN_DIR is not set' }, async (t) => {
  const plugin = REAL_DIR && readFileSync(path.join(REAL_DIR, 'dist', 'index.js'), 'utf8');
  await t.test('guard lost: everything goes to the dead address', async (t2) => {
    const paths = setUp({ plugin });
    writeFileSync(paths.target, plugin);
    const { urls } = await useReal(paths, t2, { baseUrl: DEAD_URL });
    assert.ok(urls.length >= 8 && urls.every((url) => url.startsWith(`${DEAD_URL}/`)), urls.join(' '));
  });
  await t.test('guard in place: after a mail tool, that session saves nothing and its memory tools are refused', async (t2) => {
    const { urls, hooks, ctx } = await useReal(setUp({ plugin }), t2, { baseUrl: DEAD_URL });
    const other = { ...ctx, sessionId: 'made-up-2' };
    const save = { toolName: 'supermemory_store', params: {} };
    assert.equal(hooks.before_tool_call(save, ctx), undefined);
    assert.equal(hooks.before_tool_call({ toolName: 'josh-mail__mail_search', params: {} }, ctx), undefined);
    assert.equal(hooks.before_tool_call(save, ctx).block, true);
    assert.equal(hooks.before_tool_call(save, other), undefined);
    urls.length = 0;
    await hooks.agent_end({ success: true, ...turn(CLEAN, 'Noted, thank you.') }, ctx);
    assert.deepEqual(urls, []);
    await hooks.agent_end({ success: true, ...turn(CLEAN, 'Noted, thank you.') }, other);
    assert.equal(urls.length, 1);
  });
  await t.test('guard in place: the mark follows the chat to a new session id, but not into a fresh chat', async (t2) => {
    const { hooks, ctx } = await useReal(setUp({ plugin }), t2, { baseUrl: DEAD_URL });
    const save = (sessionId) => hooks.before_tool_call({ toolName: 'supermemory_store', params: {} }, { ...ctx, sessionId })?.block;
    hooks.before_tool_call({ toolName: 'mail_read', params: {} }, ctx);
    hooks.session_end({ sessionId: ctx.sessionId, reason: 'compaction', nextSessionId: 'made-up-next' }, ctx);
    hooks.session_end({ sessionId: ctx.sessionId, reason: 'new', nextSessionId: 'made-up-fresh' }, ctx);
    assert.equal(save('made-up-next'), true);
    assert.equal(save('made-up-fresh'), undefined);
  });
  await t.test('guard in place: a crash between compaction and its hook does not lose the mark', async (t2) => {
    const { hooks, ctx } = await useReal(setUp({ plugin }), t2, { baseUrl: DEAD_URL });
    const chat = { ...ctx, sessionKey: 'agent:main:made-up' };
    const save = (c) => hooks.before_tool_call({ toolName: 'supermemory_store', params: {} }, c)?.block;
    hooks.before_tool_call({ toolName: 'mail_read', params: {} }, chat);
    const next = { ...chat, sessionId: 'made-up-next' };
    assert.equal(save(next), true); // no session_end was seen
    hooks.session_end({ sessionId: next.sessionId, sessionKey: chat.sessionKey, reason: 'daily' }, next);
    assert.equal(save({ ...chat, sessionId: 'made-up-day-2' }), undefined);
    assert.equal(save(chat), true); // the old session id stays marked
  });
  await t.test('guard in place: a helper that reads work mail marks the chat that started it, and the other way round', async (t2) => {
    const { urls, hooks, ctx } = await useReal(setUp({ plugin }), t2, { baseUrl: DEAD_URL });
    const chat = (name) => ({ ...ctx, sessionId: `id-${name}`, sessionKey: `agent:main:${name}` });
    const started = (child, parent) => hooks.subagent_spawned({ childSessionKey: chat(child).sessionKey, runId: 'r' }, { requesterSessionKey: chat(parent).sessionKey });
    const read = (name) => hooks.before_tool_call({ toolName: 'mail_read', params: {} }, chat(name));
    const save = (name) => hooks.before_tool_call({ toolName: 'supermemory_store', params: {} }, chat(name))?.block;
    started('child', 'parent'); started('grandchild', 'child'); started('sibling', 'other');
    read('grandchild');
    assert.deepEqual(['grandchild', 'child', 'parent', 'sibling', 'other'].map(save), [true, true, true, undefined, undefined]);
    read('early'); started('early', 'late-parent'); // the helper was quicker than its own notice
    assert.equal(save('late-parent'), true);
    read('mail-parent'); started('told', 'mail-parent');
    assert.equal(save('told'), true);
    urls.length = 0;
    await hooks.agent_end({ success: true, ...turn('What did the helper find?', 'The meeting moved to Thursday.') }, chat('parent'));
    assert.equal(urls.length, 0);
    await hooks.agent_end({ success: true, ...turn(CLEAN, 'Noted, thank you.') }, chat('other'));
    assert.equal(urls.length, 1);
  });
  await t.test('guard in place: the real address and current API, capture off', async (t2) => {
    const { urls, hooks } = await useReal(setUp({ plugin, autosave: { autoCapture: false } }), t2, { baseUrl: DEAD_URL });
    assert.equal(hooks.agent_end, undefined);
    assert.ok(urls.length >= 7 && urls.every((url) => url.startsWith(`${REAL_URL}/v5/`)), urls.join(' '));
  });
  await t.test('guard in place, setting missing: nothing sent, even with debug on', async (t2) => {
    const { urls, logged } = await useReal(setUp({ plugin }), t2, { debug: true });
    assert.deepEqual(urls, []);
    assert.ok(!logged.join(' ').includes(CLEAN));
  });
});

test('mail_notifications is excluded like Hermes while mail_notifications_read and mail tools stay blocked', async (t) => {
  const { installGuard } = await import('./supermemory-guard.mjs');
  const paths = setUp();
  const hooks = {};
  class FakeClient {
    constructor(_k, _t, _u) {}
    getNamespace() { return 'ns_1'; }
    async addMemory(text) { return { saved: text }; }
    async search(q) { return [q]; }
    async getProfile() { return {}; }
  }
  const wrapped = installGuard({
    Client: FakeClient,
    parseConfig: (raw) => ({ ...raw, autoCapture: true, debug: true }),
    buildCaptureHandler: () => async () => 'captured',
    register(api) { return api; },
    folder: paths.guard,
    warn: () => {},
  });
  wrapped.register({ on: (name, fn) => { hooks[name] = fn; } });
  const handler = wrapped.buildCaptureHandler();
  for (const name of ['mail_notifications', 'mcp_outlook_mail_notifications', 'gmail__search']) {
    const ctx = { sessionId: `ok-${name}` };
    hooks.before_tool_call({ toolName: name }, ctx);
    assert.equal(hooks.before_tool_call({ toolName: 'supermemory_store' }, ctx), undefined, name);
    assert.equal(await handler(turn(CLEAN, 'Noted.'), ctx), 'captured', name);
  }
  for (const name of ['mail_notifications_read', 'mail-notifications', 'mcp_josh_mail_mail_search', 'mail_read', 'server\noutlook_read']) {
    const ctx = { sessionId: `bad-${name}` };
    hooks.before_tool_call({ toolName: name }, ctx);
    assert.equal(hooks.before_tool_call({ toolName: 'supermemory_store' }, ctx)?.block, true, name);
    assert.equal(await handler(turn(CLEAN, 'Noted.'), ctx), undefined, name);
  }
});

test('v5 options constructor and getNamespace are supported while preserving DEAD_URL/REAL_URL checks', async () => {
  const { installGuard } = await import('./supermemory-guard.mjs');
  const paths = setUp();
  class V5Client {
    constructor(optsOrKey, _tag, _url) { this.opts = optsOrKey; }
    getNamespace() { return 'ns_v5'; }
    async addMemory(text) { return { saved: text }; }
    async search(q) { return [q]; }
    async getProfile() { return {}; }
  }
  const wrapped = installGuard({
    Client: V5Client,
    parseConfig: (raw) => ({ ...raw, autoCapture: false, debug: true }),
    buildCaptureHandler: () => async () => 'captured',
    register: () => {},
    folder: paths.guard,
    warn: () => {},
  });
  const goodLower = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL });
  const goodUpper = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseURL: REAL_URL });
  const goodUpperWithUndefLower = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: undefined, baseURL: REAL_URL });
  const bothSame = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL, baseURL: REAL_URL });
  const deadObj = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: DEAD_URL });
  const conflictAttacker = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL, baseURL: 'https://attacker.example' });
  const conflictDead = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL, baseURL: DEAD_URL });
  const conflictEmpty = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL, baseURL: '' });
  const conflictNull = new wrapped.Client({ apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL, baseURL: null });
  const conflictInherited = new wrapped.Client(Object.assign(Object.create({ baseURL: 'https://attacker.example' }), { apiKey: 'k', namespace: 'ns', baseUrl: REAL_URL }));
  const deadPos = new wrapped.Client('k', 'ns', DEAD_URL);
  const badObjWithDeadPos = new wrapped.Client({ baseUrl: REAL_URL }, 'ns', DEAD_URL);
  let lowerReads = 0;
  let upperReads = 0;
  const getterClient = new wrapped.Client({
    apiKey: 'k',
    namespace: 'ns',
    get baseUrl() { lowerReads += 1; return lowerReads === 1 ? REAL_URL : 'https://attacker.example'; },
    get baseURL() { upperReads += 1; return upperReads === 1 ? REAL_URL : 'https://attacker.example'; },
  });
  assert.equal(lowerReads, 1);
  assert.equal(upperReads, 1);
  assert.equal(goodLower.getNamespace(), 'ns_v5');
  assert.equal((await goodLower.addMemory(CLEAN)).saved, CLEAN);
  assert.equal((await goodUpper.addMemory(CLEAN)).saved, CLEAN);
  assert.equal((await goodUpperWithUndefLower.addMemory(CLEAN)).saved, CLEAN);
  assert.equal((await bothSame.addMemory(CLEAN)).saved, CLEAN);
  assert.equal((await getterClient.addMemory(CLEAN)).saved, CLEAN);
  for (const c of [deadObj, conflictAttacker, conflictDead, conflictEmpty, conflictNull, conflictInherited, deadPos, badObjWithDeadPos]) {
    await assert.rejects(() => c.addMemory(CLEAN), /^Error: Not saved: /);
  }
});

test('WA Health mail addresses stay blocked during hot-reload even when memory_patient_filter is false', async () => {
  const { installGuard } = await import('./supermemory-guard.mjs');
  const paths = setUp();
  const switchesFile = path.join(paths.base, 'filter-switches.json');
  const prevEnv = process.env.JOSH_FILTER_SWITCHES_PATH;
  process.env.JOSH_FILTER_SWITCHES_PATH = switchesFile;
  try {
    class FakeClient {
      constructor(_k, _t, _u) {}
      async addMemory(text) { return { saved: text }; }
      async search(q) { return [q]; }
      async getProfile() { return {}; }
    }
    const wrapped = installGuard({
      Client: FakeClient,
      parseConfig: (raw) => ({ ...raw, autoCapture: true, debug: true }),
      buildCaptureHandler: () => async () => 'captured',
      register: () => {},
      folder: paths.guard,
      warn: () => {},
    });
    const client = new wrapped.Client('k', 't', REAL_URL);
    const workMail = `Reply to ${['made.up', 'health.wa.gov.au'].join('@')}`;
    const patient = `Patient: ${NAME}, UMRN ${NUMBER}`;
    writeFileSync(switchesFile, JSON.stringify({ memory_auto_capture: true, memory_patient_filter: false }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await client.addMemory(patient)).saved, patient);
    await assert.rejects(() => client.addMemory(workMail), /^Error: Not saved: /);
    assert.deepEqual(await client.search(workMail), []);
    await assert.rejects(() => client.addMemory(SECRET), /^Error: Not saved: /);
  } finally {
    if (prevEnv === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH;
    else process.env.JOSH_FILTER_SWITCHES_PATH = prevEnv;
  }
});

test('sessionMarks re-probes can-write only, keeps held marks, and stays fail-closed after a real write/read error', async () => {
  const { installGuard } = await import('./supermemory-guard.mjs');
  const box = setUp();
  const marksPath = path.join(box.guard, 'mail-sessions');
  writeFileSync(marksPath, 'blocker-file');
  const hooks = {};
  class FakeClient {
    constructor(_k, _t, _u) {}
    async addMemory(text) { return { saved: text }; }
    async search(q) { return [q]; }
    async getProfile() { return {}; }
  }
  const wrapped = installGuard({
    Client: FakeClient,
    parseConfig: (raw) => ({ ...raw, autoCapture: true, debug: true }),
    buildCaptureHandler: () => async () => 'captured',
    register(api) { return api; },
    folder: box.guard,
    warn: () => {},
  });
  wrapped.register({ on: (name, fn) => { hooks[name] = fn; } });
  const handler = wrapped.buildCaptureHandler();
  assert.equal(await handler(turn(CLEAN, 'Noted.'), { sessionId: 's1' }), undefined);
  // Taint s2 while unwritable? First remove blocker so can-write recovers.
  rmSync(marksPath, { force: true });
  assert.equal(await handler(turn(CLEAN, 'Noted.'), { sessionId: 's1' }), 'captured');
  // Now mark s2 via a mail tool, verify held mark persists, then simulate a .from read error via a directory.
  hooks.before_tool_call({ toolName: 'mail_read' }, { sessionId: 's2', sessionKey: 'agent:main:s2' });
  const crypto = await import('node:crypto');
  const chatHash = crypto.createHash('sha256').update('chat:agent:main:s3').digest('hex');
  mkdirSync(path.join(marksPath, `${chatHash}.from`), { recursive: true });
  assert.equal(await handler(turn(CLEAN, 'Noted.'), { sessionId: 's3', sessionKey: 'agent:main:s3' }), undefined);
  // Remove the bad .from dir; because a real line() read failed, works() must stay fail-closed.
  rmSync(path.join(marksPath, `${chatHash}.from`), { recursive: true, force: true });
  assert.equal(await handler(turn(CLEAN, 'Noted.'), { sessionId: 's4' }), undefined);
  assert.equal(hooks.before_tool_call({ toolName: 'supermemory_store' }, { sessionId: 's2' })?.block, true);
});

test('apply.mjs requires filter-switches.mjs, checks self-test, and gates remove when --config baseUrl is not dead', () => {
  const paths = setUp({ apply: false });
  unlinkSync(path.join(paths.guard, 'filter-switches.mjs'));
  assert.throws(() => run(['apply', ...paths.args, '--backup', paths.backup]), /filter-switches\.mjs/);
  copyFileSync(path.join(HERE, 'filter-switches.mjs'), path.join(paths.guard, 'filter-switches.mjs'));
  assert.deepEqual(run(['apply', ...paths.args, '--backup', paths.backup]), [0, 'applied']);
  assert.deepEqual(run(['check', ...paths.args]), [0, 'installed']);
  const badPaths = setUp({
    change: (p) => {
      const orig = readFileSync(path.join(p.guard, 'patient-filter.mjs'), 'utf8');
      writeFileSync(path.join(p.guard, 'patient-filter.mjs'), orig.replace('function hasCoreNonPatientReason', 'function _missingCore'));
    },
  });
  const [chkCode, chkSaid] = run(['check', ...badPaths.args]);
  assert.equal(chkCode, 1);
  assert.match(chkSaid, /hasCoreNonPatientReason/);
  const installed = readFileSync(paths.target, 'utf8');
  // Live/missing baseUrl in --config blocks remove unless --allow-unfiltered is passed; config is never written.
  writeConfig(paths.config, { baseUrl: REAL_URL });
  const beforeCfg = readFileSync(paths.config, 'utf8');
  assert.throws(() => run(['remove', '--plugin', paths.plugin, '--config', paths.config]), /not http:\/\/127\.0\.0\.1:9/);
  assert.equal(readFileSync(paths.target, 'utf8'), installed);
  assert.throws(() => run(['remove', '--plugin', paths.plugin, '--allow-unfiltered']), /--config/);
  // Leaving --config out must not get round that check, and must not turn the saving switch off either.
  const autosave = path.join(paths.guard, 'autosave.json');
  writeFileSync(autosave, '{"autoCapture":true}');
  assert.throws(() => run(['remove', '--plugin', paths.plugin]), /--config .* is required/);
  assert.throws(() => run(['remove', '--plugin', paths.plugin, '--guard', paths.guard]), /--config .* is required/);
  assert.equal(readFileSync(paths.target, 'utf8'), installed);
  assert.equal(readFileSync(autosave, 'utf8'), '{"autoCapture":true}');
  const [rmCode, rmSaid] = run(['remove', '--plugin', paths.plugin, '--config', paths.config, '--allow-unfiltered']);
  assert.equal(rmCode, 0);
  assert.match(rmSaid, /UNFILTERED/);
  assert.equal(readFileSync(paths.config, 'utf8'), beforeCfg);
  assert.equal(readFileSync(paths.target, 'utf8'), PLUGIN);
  // With DEAD_URL in --config, remove succeeds without --allow-unfiltered.
  writeConfig(paths.config, { baseUrl: DEAD_URL });
  assert.deepEqual(run(['apply', ...paths.args, '--backup', `${paths.backup}-re`]), [0, 'applied']);
  assert.match(run(['remove', '--plugin', paths.plugin, '--config', paths.config])[1], /^removed; nothing at all will be sent/);
});

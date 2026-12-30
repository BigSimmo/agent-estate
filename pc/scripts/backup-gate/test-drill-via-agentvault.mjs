import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configProblems, runMonthly } from './drill-via-agentvault.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const example = () => JSON.parse(fs.readFileSync(path.join(HERE, 'monthly-drill.example.json'), 'utf8'));
const mk = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-test-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const NAMES = { hermes: 'hermes-daily-20260102T000000Z.enc', browsernode: 'OpenClaw-BrowserNode-20260102-000000.ocbackup', wardflow: 'ward-flow-dedicated-2026-01-02.bundle' };

function setup(t) {
  const root = mk(t), c = { ...example(), workRoot: path.join(root, 'work'), sources: {} };
  for (const [k, n] of Object.entries(NAMES)) { const d = path.join(root, k); fs.mkdirSync(d); fs.writeFileSync(path.join(d, n), k); c.sources[k] = { type: 'folder', dir: d, offPc: k !== 'browsernode' }; }
  return { root, c };
}
const outOf = (s) => /'--out',? '([^']+)'/.exec(s)?.[1] ?? /'--out' '([^']+)'/.exec(s)[1];
const write = (out, r) => fs.writeFileSync(out, JSON.stringify({ kinds: [{ kind: 'x', ok: true, skipped: true }, r] }));

test('example config is synthetic and, on Windows paths, complete', () => {
  const c = example(); c.workRoot = os.tmpdir();
  assert.deepEqual(configProblems(c), []);
  assert.deepEqual(configProblems(c, { post: true }), ['keys.EDGE_HUB_TOKEN is required with --post']);
  for (const v of Object.values({ ...c.keys, ...c.r2Env })) assert.match(v.item, /^example-/);
});

test('config problems are listed without repeating config values', () => {
  const c = example(); c.workRoot = 'relative'; c.keys.DRILL_AGE_IDENTITY = {}; c.sources.secretkind = {}; delete c.r2Env.R2_ENDPOINT_URL;
  const p = configProblems(c).join('|');
  assert.match(p, /workRoot/); assert.match(p, /DRILL_AGE_IDENTITY/); assert.match(p, /R2_ENDPOINT_URL/); assert.doesNotMatch(p, /secretkind|example-/);
  assert.deepEqual(configProblems([]), ['config must be a JSON object']);
  const cFull = example(); cFull.workRoot = os.tmpdir();
  cFull.sources['hermes-full'] = { type: 'r2', bucket: 'b', prefix: 'hermes-full/', offPc: true };
  assert.deepEqual(configProblems(cFull), ['sources has an unknown kind']);
});

test('one vault call per keyed kind with only its own key, none for Ward Flow; everything cleaned up', async (t) => {
  const { c } = setup(t), calls = [], direct = [];
  const r = await runMonthly(c, { deps: {
    vault: async (_v, a) => { calls.push(a); write(outOf(a.command), { ok: true, files: 3 }); return 0; },
    direct: async (a) => { direct.push(a); write(a[a.indexOf('--out') + 1], { ok: true, files: 5 }); return 0; } } });
  assert.equal(r.ok, true); assert.equal(r.cleanupComplete, true);
  assert.deepEqual(calls.map((x) => Object.keys(x.env)), [['DRILL_OCENC_PRIVATE_KEY'], ['DRILL_BROWSERNODE_PASSPHRASE']]);
  for (const x of calls) assert.doesNotMatch(x.command, /example-/); // item names never reach a command line
  assert.equal(direct.length, 1);
  assert.deepEqual(r.kinds.map((k) => [k.kind, k.files, k.offPc]), [['hermes', 3, true], ['browsernode', 3, false], ['wardflow-bundle', 5, true]]);
  assert.deepEqual(fs.readdirSync(c.workRoot), []);
  for (const [k, n] of Object.entries(NAMES)) assert.ok(fs.existsSync(path.join(c.sources[k].dir, n)));
});

test('a vault timeout fails that kind once, and the others still run', async (t) => {
  const { c } = setup(t); let hermes = 0;
  const r = await runMonthly(c, { deps: {
    vault: async (_v, a) => { if (a.env.DRILL_OCENC_PRIVATE_KEY) { hermes++; throw new Error('vault timeout'); } write(outOf(a.command), { ok: true, files: 1 }); return 0; },
    direct: async () => { throw new Error('some internal detail'); } } });
  assert.equal(hermes, 1); assert.equal(r.ok, false); assert.equal(r.failed, 2);
  assert.deepEqual(r.kinds.map((k) => k.reason), ['vault timeout', undefined, 'fetch or restore failed']);
  assert.deepEqual(fs.readdirSync(c.workRoot), []);
});

test('a child that leaves files in the temp folder: they are kept, reported, and the run is not ok', async (t) => {
  const { c } = setup(t); delete c.sources.hermes; delete c.sources.browsernode;
  const r = await runMonthly(c, { deps: { direct: async (a) => { const out = a[a.indexOf('--out') + 1]; write(out, { ok: true, files: 1 }); fs.mkdirSync(path.join(path.dirname(out), '..', 'tmp', 'clone', '.git'), { recursive: true }); } } });
  assert.equal(r.kinds[0].ok, true); assert.equal(r.ok, false); assert.equal(r.cleanupComplete, false);
  assert.ok(fs.existsSync(path.join(r.leftIn, 'tmp', 'clone', '.git')));
});

for (const [kind, key] of [['hermes', 'DRILL_OCENC_PRIVATE_KEY'], ['browsernode', 'DRILL_BROWSERNODE_PASSPHRASE']])
test(kind + ' r2 kinds: fetch and restore are separate vault calls, and a failed fetch is not restored', async (t) => {
  const { c } = setup(t); c.sources = { [kind]: { type: 'r2', bucket: 'b', prefix: 'p/', offPc: true } };
  const envs = [];
  const r = await runMonthly(c, { deps: { vault: async (_v, a) => {
    envs.push(Object.keys(a.env).sort());
    const m = /'--child-fetch-r2' '(\w+)' 'b' 'p\/' '([^']+)' '([^']+)'/.exec(a.command);
    if (m) { assert.equal(m[1], kind); fs.writeFileSync(path.join(m[2], NAMES[kind]), 'x'); fs.writeFileSync(m[3], JSON.stringify({ name: NAMES[kind], sha256: 'match' })); } else write(outOf(a.command), { ok: true, files: 1 });
    return 0; } } });
  assert.deepEqual([r.ok, r.kinds[0].source, r.kinds[0].sha256], [true, 'r2', 'match']);
  assert.deepEqual(envs, [['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'R2_ENDPOINT_URL'], [key]]);
  assert.equal(r.kinds[0].offPc, true);
  let n = 0;
  const bad = await runMonthly(c, { deps: { now: new Date(Date.now() + 5000), vault: async () => { n++; return 1; } } });
  assert.deepEqual([bad.ok, bad.kinds[0].reason, n], [false, 'fetch failed', 1]);
});

test('bad arguments and an unusable config exit 2', () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(HERE, 'drill-via-agentvault.mjs'), ...a], { encoding: 'utf8' });
  assert.equal(run().status, 2);
  assert.equal(run('--config', 'missing.json', '--out', 'x.json').status, 2);
  assert.equal(run('--config', 'a', '--out', 'b', '--post', 'http://example.com').status, 2);
});

test('monthly failure alert is on by default, generic and preserves task exit status', (t) => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  if (spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).error?.code === 'ENOENT') return t.skip('requires PowerShell');
  const root = mk(t), dir = path.join(root, 'pc', 'scripts', 'backup-gate');
  fs.mkdirSync(dir, { recursive: true });
  const wrapper = path.join(dir, 'monthly-drill-wrapper.ps1');
  fs.copyFileSync(path.join(HERE, 'monthly-drill-wrapper.ps1'), wrapper);
  const note = path.join(root, 'note.txt');
  // Only the installed notifier knows the current ward, clinic or off mode. The checkout's own copy must not be used.
  const local = path.join(root, 'local'), installed = path.join(local, 'hermes', 'pc-control');
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(path.join(installed, 'notify-josh.ps1'), 'param([string]$Note)\n[IO.File]::AppendAllText($env:TEST_NOTE,$Note)\nexit 1');
  fs.writeFileSync(path.join(dir, '..', 'notify-josh.ps1'), '[IO.File]::AppendAllText($env:TEST_NOTE,"checkout copy")');
  // flag: none (the installed task as registered on 20 Dec), the old opt-in switch, or the new opt-out.
  for (const [code, flag] of [[127, null], [0, null], [1, '-NoAlert'], [1, null], [1, '-AlertOnFailure'], [2, null], [3, null]]) {
    const enabled = flag !== '-NoAlert';
    if (code !== 127) fs.writeFileSync(path.join(dir, 'drill-via-agentvault.mjs'), 'process.exit(' + code + ')');
    const result = spawnSync(shell, ['-NoProfile', '-File', wrapper, '-RepoPath', root, '-ConfigPath', 'private', '-ReceiptDir', root,
      ...(flag ? [flag] : [])], { env: { ...process.env, LOCALAPPDATA: local, TEST_NOTE: note }, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr);
    if (code && enabled) {
      assert.equal(fs.readFileSync(note, 'utf8'), 'RED Monthly real restore drill failed (exit ' + code + '). Check the task and local receipt.');
      assert.match(result.stderr, /Monthly restore drill alert failed\./);
      fs.unlinkSync(note);
    } else assert.equal(fs.existsSync(note), false);
  }
  // A notifier that succeeds: the alert is sent and no failure is reported.
  fs.writeFileSync(path.join(installed, 'notify-josh.ps1'), 'param([string]$Note)\n[IO.File]::AppendAllText($env:TEST_NOTE,$Note)\nexit 0');
  fs.writeFileSync(path.join(dir, 'drill-via-agentvault.mjs'), 'process.exit(1)');
  const ok = spawnSync(shell, ['-NoProfile', '-File', wrapper, '-RepoPath', root, '-ConfigPath', 'private', '-ReceiptDir', root],
    { env: { ...process.env, LOCALAPPDATA: local, TEST_NOTE: note }, encoding: 'utf8' });
  assert.equal(ok.status, 1, ok.stderr);
  assert.equal(fs.existsSync(note), true);
  assert.doesNotMatch(ok.stderr, /alert failed/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, readKey } from './paperclip-cloudflare-export.mjs';

const KEY = 'made-up-export-key-value';
const SIGN_IN = 'made-up-sign-in-value';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-export-'));
  fs.writeFileSync(path.join(dir, 'op-token'), `${SIGN_IN}\n`);
  const root = path.join(dir, 'out');
  return { root, env: { PATH: process.env.PATH, HOME: dir, CREDENTIALS_DIRECTORY: dir, CLOUDFLARE_EXPORT_DIR: root } };
}
function writeExport(out, { leak = '', empty = '' } = {}) {
  fs.mkdirSync(path.join(out, 'workers'), { recursive: true });
  fs.mkdirSync(path.join(out, 'd1'), { recursive: true });
  for (const n of ['access', 'accounts', 'dns', 'pages', 'r2', 'zones']) fs.writeFileSync(path.join(out, `${n}.json`), n === empty ? '[]' : '[{"name":"x"}]');
  fs.writeFileSync(path.join(out, 'workers.json'), '[{"name":"w"}]');
  fs.mkdirSync(path.join(out, 'workers', 'acct'));
  fs.writeFileSync(path.join(out, 'workers', 'acct', 'w.js'), `export default {} // ${leak}`);
  fs.writeFileSync(path.join(out, 'd1', 'db.sql'), 'CREATE TABLE t (id)');
}
const good = (opts) => {
  const calls = [];
  const spawn = (_exe, args, options) => { calls.push({ args, options }); writeExport(args[args.indexOf('--out-dir') + 1], opts); return { status: 0, stderr: '' }; };
  return { spawn, calls };
};
const exec = () => KEY;
const dated = (root) => fs.readdirSync(root).filter((n) => /^\d{8}-\d{4}$/.test(n));

test('a good run is kept, and the exporter gets only the Cloudflare key', async () => {
  const { root, env } = setup(); const { spawn, calls } = good(); const lines = [];
  assert.equal(await main({ env, exec, spawn, log: (l) => lines.push(l), waitMs: 1 }), 0);
  assert.equal(dated(root).length, 1);
  assert.equal(calls[0].options.env.CLOUDFLARE_API_TOKEN, KEY);
  assert.ok(!JSON.stringify(calls).includes(SIGN_IN));
  assert.ok(!calls[0].args.join(' ').includes(KEY));
  assert.ok(!lines.join('\n').includes(KEY) && !lines.join('\n').includes(SIGN_IN));
});
test('only the newest 8 copies stay after a good run', async () => {
  const { root, env } = setup();
  for (let i = 1; i <= 9; i += 1) writeExport(path.join(root, `2020010${i}-1000`));
  assert.equal(await main({ env, exec, spawn: good().spawn, log() {}, waitMs: 1 }), 0);
  assert.equal(dated(root).length, 8);
  assert.ok(!fs.existsSync(path.join(root, '20200101-1000')));
});
test('a failed, leaking or empty export fails and prunes nothing', async () => {
  const failing = () => ({ status: 1, stderr: `boom ${KEY}` });
  for (const spawn of [failing, good({ leak: KEY }).spawn, good({ leak: SIGN_IN }).spawn, good({ empty: 'dns' }).spawn]) {
    const { root, env } = setup(); const lines = [];
    for (let i = 1; i <= 9; i += 1) writeExport(path.join(root, `2020010${i}-1000`));
    assert.equal(await main({ env, exec, spawn, log: (l) => lines.push(l), waitMs: 1 }), 1);
    assert.equal(dated(root).length, 9);
    assert.match(lines.at(-1), /^FAIL/);
    assert.ok(!lines.join('\n').includes(KEY) && !lines.join('\n').includes(SIGN_IN));
  }
});
test('a second try that works leaves no half-finished folder', async () => {
  const { root, env } = setup(); const { spawn: ok } = good(); let n = 0;
  const spawn = (...a) => { if (++n === 1) { fs.mkdirSync(a[1][a[1].indexOf('--out-dir') + 1]); return { status: 1, stderr: 'slow' }; } return ok(...a); };
  assert.equal(await main({ env, exec, spawn, log() {}, waitMs: 1 }), 0);
  assert.deepEqual(fs.readdirSync(root), dated(root));
});
test('a 1Password failure never shows its output', () => {
  const { env } = setup();
  assert.throws(() => readKey({ env, exec: () => { throw new Error(`denied ${SIGN_IN}`); } }), (e) => /could not read/.test(e.message) && !e.message.includes(SIGN_IN));
});
test('1Password is told which user it runs as, or it refuses to start', () => {
  const { env } = setup();
  let given;
  readKey({ env: { ...env, USER: 'exporter' }, exec: (_cmd, _args, options) => { given = options.env; return 'key'; } });
  assert.equal(given.USER, 'exporter');
});
test('the service runs as its own user, away from the other keys', () => {
  const unit = fs.readFileSync(new URL('./paperclip-cloudflare-export.service', import.meta.url), 'utf8');
  for (const line of ['DynamicUser=true', 'NoNewPrivileges=true', 'ProtectSystem=strict', 'ProtectHome=true', 'InaccessiblePaths=-/run/paperclip-secrets', 'OnFailure=paperclip-alert@%n.service']) assert.ok(unit.split('\n').includes(line), line);
});

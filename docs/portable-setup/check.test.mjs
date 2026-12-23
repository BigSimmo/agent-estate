// JOSA-1123: the synthetic setup must rebuild from the manifest's files alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'portable-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const copy = t => {
  const dir = scratch(t);
  cpSync(here, dir, { recursive: true });
  return dir;
};
const manifestOf = dir => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const save = (dir, manifest) => writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
// Change a setup file and re-record its hash, so only the dependency checks can object.
const rewrite = (dir, path, text) => {
  writeFileSync(join(dir, path), text);
  const manifest = manifestOf(dir);
  manifest.files.find(f => f.path === path).sha256 = createHash('sha256').update(text).digest('hex');
  save(dir, manifest);
};
const fails = (dir, pattern) => assert.match(check(dir).join('\n'), pattern);

test('the committed setup rebuilds and starts in a clean directory', () => {
  assert.deepEqual(check(here), []);
});

test('the listed files and the manifest are enough on their own', t => {
  const dir = scratch(t);
  for (const path of ['manifest.json', ...manifestOf(here).files.map(f => f.path)]) {
    cpSync(join(here, path), join(dir, path));
  }
  assert.deepEqual(check(dir), []);
});

test('a missing required file fails and is named', t => {
  for (const { path } of manifestOf(here).files) {
    const dir = copy(t);
    rmSync(join(dir, path));
    fails(dir, new RegExp(`missing file: ${path}`));
  }
});

test('an altered file fails and is named', t => {
  const dir = copy(t);
  appendFileSync(join(dir, 'files/settings.json'), ' ');
  fails(dir, /altered file: files\/settings\.json/);
});

test('a file the setup needs but the manifest leaves out fails', t => {
  const dir = copy(t);
  const manifest = manifestOf(dir);
  manifest.files = manifest.files.filter(f => f.path !== 'files/settings.json');
  save(dir, manifest);
  fails(dir, /did not start/);
});

test('undeclared machine-local dependencies fail', t => {
  const start = readFileSync(join(here, 'files/start.mjs'), 'utf8');
  for (const [line, pattern] of [
    ["const a = '/home/example/tool.json';", /machine path/],
    ["const a = 'C:\\\\Users\\\\example\\\\tool.json';", /machine path/],
    ["const a = '%APPDATA%/tool.json';", /machine path/],
    ['const a = process.env.EXAMPLE_UNDECLARED;', /undeclared environment variable: EXAMPLE_UNDECLARED/],
    ["const a = () => import('example-package');", /undeclared import: example-package/],
    ["const a = () => import('./other.mjs');", /undeclared import: \.\/other\.mjs/],
  ]) {
    const dir = copy(t);
    rewrite(dir, 'files/start.mjs', `${start}\n${line}\n`);
    fails(dir, pattern);
  }
});

test('a read outside the rebuilt directory fails even when the path is built at run time', t => {
  const outside = join(scratch(t), 'local.txt');
  writeFileSync(outside, 'made up');
  const encoded = Buffer.from(outside).toString('base64');
  const dir = copy(t);
  rewrite(dir, 'files/start.mjs',
    `import { readFileSync } from 'node:fs';\nreadFileSync(Buffer.from('${encoded}', 'base64').toString());\nconsole.log('READY');\n`);
  fails(dir, /did not start[\s\S]*ERR_ACCESS_DENIED/);
});

// A local server in its own process, because check() blocks this one while the probe runs.
const serve = async t => {
  const server = spawn(process.execPath, ['-e', `
    const s = require('node:http').createServer((q, r) => r.end('ok'));
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const port = await new Promise((done, fail) => {
    server.stdout.once('data', chunk => done(Number(String(chunk).trim())));
    server.once('error', fail);
    server.once('exit', code => fail(new Error(`test server exited early (${code})`)));
  });
  return port;
};

test('a setup that needs the network fails, so a files-only pass is real', async t => {
  const port = await serve(t);
  for (const body of [
    `const text = await (await fetch('http://127.0.0.1:${port}/')).text();\nif (text === 'ok') console.log('READY');\n`,
    `import { get } from 'node:http';\nget('http://127.0.0.1:${port}/', r => { r.on('data', () => {}); r.on('end', () => console.log('READY')); });\n`,
    `import { connect } from 'node:net';\nconst s = connect(${port}, '127.0.0.1', () => { console.log('READY'); s.end(); });\n`,
    `import { Socket } from 'node:net';\nconst s = new Socket();\ns.connect(${port}, '127.0.0.1', () => { console.log('READY'); s.end(); });\n`,
    `import { promises } from 'node:dns';\nawait promises.lookup('example.com');\nconsole.log('READY');\n`,
    `import { lookup } from 'node:dns';\nlookup('example.com', () => console.log('READY'));\n`,
    `import { createSocket } from 'node:dgram';\nconst s = createSocket('udp4');\ns.send('x', ${port}, '127.0.0.1', () => { console.log('READY'); s.close(); });\n`,
    `import { Socket } from 'node:dgram';\nconst s = new Socket('udp4');\ns.send('x', ${port}, '127.0.0.1', () => { console.log('READY'); s.close(); });\n`,
    `import { Resolver } from 'node:dns';\nnew Resolver().resolve4('example.com', () => console.log('READY'));\n`,
    `import { Resolver } from 'node:dns/promises';\nawait new Resolver().resolve4('localhost').catch(() => {});\nconsole.log('READY');\n`,
  ]) {
    const dir = copy(t);
    rewrite(dir, 'files/start.mjs', body);
    fails(dir, /did not start[\s\S]*network access is not allowed/);
  }
});

test('a setup that only listens on a port still passes', t => {
  for (const host of ["'127.0.0.1'", "'localhost'", '']) {
    const dir = copy(t);
    const at = host ? `0, ${host}` : '0';
    rewrite(dir, 'files/start.mjs',
      `import { createServer } from 'node:http';\nconst s = createServer();\ns.listen(${at}, () => { console.log('READY'); s.close(); });\n`);
    assert.deepEqual(check(dir), [], host || 'no host');
  }
});

test('manifest paths may not leave the setup folder', t => {
  for (const path of ['../outside.txt', '/etc/hostname', 'C:/x.txt', 'files\\start.mjs']) {
    const dir = copy(t);
    const manifest = manifestOf(dir);
    manifest.files.push({ path, sha256: '0'.repeat(64) });
    save(dir, manifest);
    fails(dir, /unsafe path/);
  }
});

test('a listed file that is a link to somewhere else fails', { skip: process.platform === 'win32' }, t => {
  const target = join(scratch(t), 'settings.json');
  const dir = copy(t);
  cpSync(join(dir, 'files/settings.json'), target);
  rmSync(join(dir, 'files/settings.json'));
  symlinkSync(target, join(dir, 'files/settings.json'));
  fails(dir, /not a plain file: files\/settings\.json/);
});

test('the command exits 1 with a reason on failure and 0 when it passes', t => {
  const run = dir => spawnSync(process.execPath, [join(here, 'check.mjs'), dir], { encoding: 'utf8' });
  const good = run(here);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /^PASS /);
  const dir = copy(t);
  rmSync(join(dir, 'files/settings.json'));
  const bad = run(dir);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /FAIL[\s\S]*missing file: files\/settings\.json/);
  assert.ok(existsSync(join(here, 'files/settings.json')));
});

test('the recovery runbook points at this check', () => {
  assert.match(readFileSync(join(here, '..', 'recovery-runbook.md'), 'utf8'), /\]\(portable-setup\/manifest\.json\)/);
});

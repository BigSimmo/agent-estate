import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsPromises, { chmod, mkdtemp, mkdir, writeFile, readFile, access, readdir, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hashFileStream, main, publishTempNoOverwrite } from './exit-copy.mjs';

const execFileAsync = promisify(execFile);

const sha = buf => createHash('sha256').update(buf).digest('hex');
const exists = p => access(p).then(() => true, () => false);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'exit-copy-'));
  const src = join(root, 'src');
  await mkdir(join(src, 'folder', 'sub'), { recursive: true });
  await writeFile(join(src, 'note.txt'), 'fake note\n');
  await writeFile(join(src, 'folder', 'a.txt'), 'alpha');
  await writeFile(join(src, 'folder', 'sub', 'b.bin'), Buffer.from([0, 1, 2, 3, 255]));
  const drive = join(root, 'drive');
  await mkdir(drive);
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'My Notes', kind: 'file', path: join(src, 'note.txt') },
    { name: 'docs/folder', kind: 'folder', path: join(src, 'folder') },
    { name: 'export one', kind: 'command', command: [process.execPath, '-e', 'process.stdout.write("exported-data")'] },
  ] }));
  return { root, src, drive, config };
}

async function run(args, env = {}) {
  let out = '';
  const code = await main(args, env, s => { out += s; });
  return { code, json: JSON.parse(out) };
}

test('dry run is the default, prints a plan and writes nothing', async () => {
  const f = await fixture();
  const { code, json } = await run(['--config', f.config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(code, 0);
  assert.equal(json.mode, 'dry-run');
  assert.equal(json.year, 2026);
  assert.equal(json.items.length, 3);
  const [file, folder, cmd] = json.items;
  assert.equal(file.destination, join(f.drive, 'Exit copies', '2026', 'My_Notes', 'note.txt'));
  assert.equal(file.bytes, 10);
  assert.equal(folder.bytes, 5 + 5);
  assert.match(folder.destination, /docs_folder/);
  assert.equal(cmd.bytes, null);
  assert.ok(cmd.destination.endsWith('export_one.export'));
  assert.ok(json.items.every(i => i.exists === false));
  assert.equal(await exists(join(f.drive, 'Exit copies')), false);
  assert.deepEqual(await readdir(f.drive), []);
});

test('--apply copies files, folders recursively and exports; hashes match', async () => {
  const f = await fixture();
  const { code, json } = await run(['--config', f.config, '--apply', '--year', '2026'], { EXIT_COPY_DRIVE_ROOT: f.drive });
  assert.equal(code, 0);
  assert.equal(json.mode, 'apply');
  assert.equal(json.ok, true);
  assert.ok(json.items.every(i => i.ok));
  const base = join(f.drive, 'Exit copies', '2026');
  for (const [rel, srcPath] of [
    ['My_Notes/note.txt', join(f.src, 'note.txt')],
    ['docs_folder/a.txt', join(f.src, 'folder', 'a.txt')],
    ['docs_folder/sub/b.bin', join(f.src, 'folder', 'sub', 'b.bin')],
  ]) {
    assert.equal(sha(await readFile(join(base, rel))), sha(await readFile(srcPath)), rel);
  }
  assert.equal(await readFile(join(base, 'export_one', 'export_one.export'), 'utf8'), 'exported-data');
  assert.equal(json.items[1].files, 2);
});

test('an existing different destination is left byte-identical and the new version is saved beside it', async () => {
  const f = await fixture();
  const dest = join(f.drive, 'Exit copies', '2026', 'My_Notes');
  await mkdir(dest, { recursive: true });
  await writeFile(join(dest, 'note.txt'), 'PRECIOUS OLD CONTENT');
  const before = await readFile(join(dest, 'note.txt'));
  const plan = await run(['--config', f.config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(plan.json.items[0].exists, true);
  const { code, json } = await run(['--config', f.config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 0);
  const saved = join(dest, `note.changed-${sha(Buffer.from('fake note\n')).slice(0, 12)}.txt`);
  assert.deepEqual(json.items[0].savedUnderNewName, [{ destination: join(dest, 'note.txt'), savedAs: saved }]);
  assert.equal(await readFile(saved, 'utf8'), 'fake note\n');
  assert.equal(json.items[1].ok, true);
  assert.deepEqual(await readFile(join(dest, 'note.txt')), before);
});

test('source never deletes user files, never uses rename, and uses temp-only unlink with atomic no-overwrite link', async () => {
  const text = await readFile(fileURLToPath(new URL('./exit-copy.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(text, /\b(rm|rmSync|unlinkSync|rmdir|rmdirSync|rename|renameSync)\s*\(/);
  assert.doesNotMatch(text, /\b(rm|rmSync|unlinkSync|rmdir|rmdirSync|rename|renameSync)\b\s*[,}]/);
  assert.doesNotMatch(text, /\bexecFile\b|\bmaxBuffer\b/);
  assert.match(text, /O_EXCL/);
  // unlink( must appear only inside removeTempFile(tempPath)
  const unlinkMatches = [...text.matchAll(/\bunlink\s*\(([^)]*)\)/g)];
  assert.equal(unlinkMatches.length, 1);
  assert.equal(unlinkMatches[0][1].trim(), 'tempPath');
  // link( must appear only inside publishTempNoOverwrite(tempPath, target)
  const linkMatches = [...text.matchAll(/\blink\s*\(([^)]*)\)/g)];
  assert.equal(linkMatches.length, 1);
  assert.equal(linkMatches[0][1].trim(), 'tempPath, target');
  // readFile( may only load the JSON config file
  const readFileMatches = [...text.matchAll(/\breadFile\s*\(([^)]*)\)/g)];
  assert.equal(readFileMatches.length, 1);
  assert.match(readFileMatches[0][1], /opts\.config/);
});

test('missing drive root or config is a usage error, not a write', async () => {
  const f = await fixture();
  const r = await run(['--config', f.config]);
  assert.equal(r.code, 2);
  assert.ok(r.json.error);
});

test('a service named "." or ".." cannot escape its service folder', async () => {
  const f = await fixture();
  const config = join(f.root, 'dots.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: '..', kind: 'file', path: join(f.src, 'note.txt') },
    { name: '.', kind: 'file', path: join(f.src, 'folder', 'a.txt') },
  ] }));
  const { json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(json.ok, true);
  const year = join(f.drive, 'Exit copies', '2026');
  assert.equal(await exists(join(year, '_', 'note.txt')), true);
  assert.equal(await exists(join(year, '_', 'a.txt')), true);
  assert.equal(await exists(join(f.drive, 'Exit copies', 'note.txt')), false);
  assert.equal(await exists(join(year, 'a.txt')), false);
});

test('a hung export command is killed after --export-timeout-ms and its args never appear in output', async () => {
  const f = await fixture();
  const config = join(f.root, 'hang.json');
  const secretArg = ['tok', 'en-', 'shh123'].join('');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'hang', kind: 'command', command: [process.execPath, '-e', `setTimeout(() => {}, 60000) // ${secretArg}`] },
  ] }));
  const dry = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
  assert.ok(!JSON.stringify(dry.json).includes(secretArg));
  assert.ok(!JSON.stringify(dry.json).includes('setTimeout'));
  const started = Date.now();
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply', '--export-timeout-ms', '300']);
  assert.ok(Date.now() - started < 10000);
  assert.equal(code, 1);
  assert.equal(json.items[0].ok, false);
  assert.equal(json.items[0].reason, 'export timed out');
  assert.ok(!JSON.stringify(json).includes(secretArg));
  assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'hang', 'hang.export')), false);
});

function winLong(p) {
  const abs = resolve(p);
  if (abs.startsWith('\\\\?\\')) return abs;
  if (abs.startsWith('\\\\')) return '\\\\?\\UNC\\' + abs.slice(2);
  return '\\\\?\\' + abs;
}

async function makeDeepChain(root, depth) {
  // Windows MAX_PATH and Linux PATH_MAX both reject a 5,000-level absolute path.
  // Build with relative chdir on POSIX, and with \\?\ long paths on Windows.
  if (process.platform === 'win32') {
    await mkdir(winLong(root), { recursive: true });
    let cur = winLong(root);
    for (let i = 0; i < depth; i++) {
      cur = join(cur, 'd');
      await mkdir(cur);
    }
    await writeFile(join(cur, 'leaf.txt'), 'deep-leaf');
    return;
  }
  const script = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    mkdirSync(process.argv[1], { recursive: true });
    process.chdir(process.argv[1]);
    const depth = Number(process.argv[2]);
    for (let i = 0; i < depth; i++) {
      mkdirSync('d');
      process.chdir('d');
    }
    writeFileSync('leaf.txt', 'deep-leaf');
  `;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', script, root, String(depth)]);
}

async function makeDirLink(target, path) {
  try {
    await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    await symlink(target, path, 'dir');
  }
}

test('folder walk is iterative and has no recursive directory calls', async () => {
  const text = await readFile(fileURLToPath(new URL('./exit-copy.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(text, /files\.push\(\.\.\.await listFiles/);
  assert.match(text, /while \(stack\.length\)/);
  // Reject standalone/path-following stat() calls; descriptor srcHandle.stat() on an O_NOFOLLOW handle is allowed.
  assert.doesNotMatch(text, /(?<!\.)\bstat\s*\(/);
  assert.doesNotMatch(text, /\bfs(?:Promises)?\.stat\s*\(/);
});

test('a 5,000-level-deep folder is walked without overflowing the call stack', { timeout: 120000 }, async () => {
  const f = await fixture();
  const deep = join(f.src, 'deep');
  await makeDeepChain(deep, 5000);
  const config = join(f.root, 'deep.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'deep', kind: 'folder', path: deep },
  ] }));
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(code, 0);
  assert.equal(json.mode, 'dry-run');
  assert.equal(json.items[0].error, undefined);
  assert.equal(json.items[0].bytes, 9);
  assert.equal(json.items[0].excludedBytes, 0);
  assert.deepEqual(json.items[0].unsupported, []);
  assert.equal(await exists(join(f.drive, 'Exit copies')), false);
});

test('symlink loops are not followed and are recorded as unsupported', { timeout: 15000 }, async () => {
  const f = await fixture();
  const src = join(f.src, 'links');
  await mkdir(src);
  await writeFile(join(src, 'keep.txt'), 'keep-me');
  await makeDirLink(src, join(src, 'loop'));
  const config = join(f.root, 'links.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'links', kind: 'folder', path: src },
  ] }));
  const dry = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(dry.code, 0);
  assert.equal(dry.json.items[0].bytes, 7);
  assert.ok(dry.json.items[0].unsupported.includes('loop'));
  const applied = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(applied.code, 1);
  assert.equal(applied.json.items[0].ok, false);
  assert.match(applied.json.items[0].reason, /unsupported/);
  assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'links', 'keep.txt')), false);
});

test('a linked destination ancestor is refused for files and command exports', async () => {
  const f = await fixture();
  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await makeDirLink(outside, join(f.drive, 'Exit copies'));
  const args = ['--config', f.config, '--drive-root', f.drive, '--year', '2026'];
  const dry = await run(args);
  assert.equal(dry.json.mode, 'dry-run');
  assert.ok(dry.json.items.every(item => item.error === 'destination unreadable: ELOOP'));
  const applied = await run([...args, '--apply']);
  assert.equal(applied.code, 1);
  assert.ok(applied.json.items.every(item => !item.ok && item.files === 0));
  assert.deepEqual(await readdir(outside), []);
});

test('literal and subtree exclusions skip a link before it can block apply', async () => {
  const f = await fixture();
  const src = join(f.src, 'links-excluded');
  await mkdir(src);
  await writeFile(join(src, 'keep.txt'), 'keep-me');
  await makeDirLink(src, join(src, 'loop'));
  const config = join(f.root, 'links-excluded.json');
  for (const pattern of ['loop', 'loop/**', '**/loop/**']) {
    await writeFile(config, JSON.stringify({ sources: [
      { name: 'links-excluded', kind: 'folder', path: src, exclude: [pattern] },
    ] }));
    const dry = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
    assert.equal(dry.code, 0);
    assert.equal(dry.json.items[0].bytes, 7);
    assert.deepEqual(dry.json.items[0].unsupported, [], pattern);
  }
  const applied = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(applied.code, 0);
  assert.equal(applied.json.items[0].ok, true);
  assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'links-excluded', 'keep.txt')), true);
  assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'links-excluded', 'loop')), false);
});

test('an unreadable excluded subtree leaves copy usable and marks byte accounting incomplete', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  const f = await fixture();
  const src = join(f.src, 'folder');
  const excluded = join(src, 'sub');
  const config = join(f.root, 'unreadable-exclude.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'folder', kind: 'folder', path: src, exclude: ['sub/**'] },
  ] }));
  const args = ['--config', config, '--drive-root', f.drive, '--year', '2026'];
  await chmod(excluded, 0o000);
  try {
    const dry = await run(args);
    assert.equal(dry.json.items[0].error, undefined);
    assert.equal(dry.json.items[0].bytes, 5);
    assert.equal(dry.json.items[0].excludedBytesComplete, false);
    const applied = await run([...args, '--apply']);
    assert.equal(applied.code, 0);
    const destination = join(f.drive, 'Exit copies', '2026', 'folder');
    assert.equal(await readFile(join(destination, 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await exists(join(destination, 'sub')), false);
  } finally {
    await chmod(excluded, 0o700);
  }
});

async function listenUnix(path) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return server;
}

test('a unix socket is listed as unsupported, and **/*.sock can exclude it', { timeout: 15000 }, async t => {
  const f = await fixture();
  const src = join(f.src, 'socks');
  await mkdir(src);
  await writeFile(join(src, 'keep.txt'), 'keep-me');
  const sock = join(src, 'agent.sock');
  let server;
  try {
    server = await listenUnix(sock);
  } catch (err) {
    t.skip('unix sockets are not available: ' + (err.code ?? err.message));
    return;
  }
  try {
    const blocked = join(f.root, 'socks.json');
    await writeFile(blocked, JSON.stringify({ sources: [
      { name: 'socks', kind: 'folder', path: src },
    ] }));
    const dry = await run(['--config', blocked, '--drive-root', f.drive, '--year', '2026']);
    assert.equal(dry.code, 0);
    assert.equal(dry.json.items[0].error, undefined);
    assert.equal(dry.json.items[0].bytes, 7);
    assert.ok(dry.json.items[0].unsupported.includes('agent.sock'));
    const refused = await run(['--config', blocked, '--drive-root', f.drive, '--year', '2026', '--apply']);
    assert.equal(refused.code, 1);
    assert.match(refused.json.items[0].reason, /unsupported/);

    const skipped = join(f.root, 'socks-exclude.json');
    await writeFile(skipped, JSON.stringify({ sources: [
      { name: 'socks', kind: 'folder', path: src, exclude: ['**/*.sock'] },
    ] }));
    const drySkip = await run(['--config', skipped, '--drive-root', f.drive, '--year', '2026']);
    assert.deepEqual(drySkip.json.items[0].unsupported, []);
    const applied = await run(['--config', skipped, '--drive-root', f.drive, '--year', '2026', '--apply']);
    assert.equal(applied.code, 0);
    assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'socks', 'keep.txt')), true);
    assert.equal(await exists(join(f.drive, 'Exit copies', '2026', 'socks', 'agent.sock')), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('failed stat of a regular file needs a filename exclusion, not a subtree exclusion', async t => {
  const f = await fixture();
  const src = join(f.src, 'folder');
  const lstat = fsPromises.lstat;
  const stat = t.mock.method(fsPromises, 'lstat', async (path, ...args) => {
    if (basename(path) === 'b.bin') throw Object.assign(new Error('fixture stat failure'), { code: 'EACCES' });
    return lstat(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const config = join(f.root, 'regular-stat-failure.json');
    const args = ['--config', config, '--drive-root', f.drive, '--year', '2026'];
    const destination = join(f.drive, 'Exit copies', '2026', 'folder');
    await writeFile(config, JSON.stringify({ sources: [
      { name: 'folder', kind: 'folder', path: src, exclude: ['sub/b.bin/**'] },
    ] }));
    const dry = await run(args);
    assert.deepEqual(dry.json.items[0].unsupported, ['sub/b.bin']);
    const applied = await run([...args, '--apply']);
    assert.equal(applied.code, 1);
    assert.equal(await exists(destination), false);

    await writeFile(config, JSON.stringify({ sources: [
      { name: 'folder', kind: 'folder', path: src, exclude: ['sub/b.bin'] },
    ] }));
    const explicit = await run(args);
    assert.deepEqual(explicit.json.items[0].unsupported, []);
    assert.equal(explicit.json.items[0].excludedBytesComplete, false);
    assert.equal((await run([...args, '--apply'])).code, 0);
    assert.equal(await readFile(join(destination, 'a.txt'), 'utf8'), 'alpha');
    assert.equal(await exists(join(destination, 'sub', 'b.bin')), false);
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('exclude globs skip matching files and dry-run reports excluded bytes per source', async () => {
  const f = await fixture();
  const src = join(f.src, 'bulk');
  await mkdir(join(src, '_restic-historical'), { recursive: true });
  await mkdir(join(src, 'keep', 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(src, 'keep', 'src'), { recursive: true });
  await writeFile(join(src, '_restic-historical', 'old.bin'), Buffer.alloc(11, 1));
  await writeFile(join(src, 'ward-flow-notes.zip'), Buffer.alloc(13, 2));
  await writeFile(join(src, 'keep', 'node_modules', 'pkg', 'index.js'), Buffer.alloc(17, 3));
  await writeFile(join(src, 'keep', 'src', 'ok.txt'), 'hello');
  const other = join(f.src, 'other');
  await mkdir(other);
  await writeFile(join(other, 'ward-flow-old.zip'), Buffer.alloc(19, 4));
  await writeFile(join(other, 'stay.txt'), 'stay');
  const config = join(f.root, 'exclude.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'bulk', kind: 'folder', path: src, exclude: ['_restic-historical/**', 'ward-flow-*.zip', '**/node_modules/**'] },
    { name: 'other', kind: 'folder', path: other, exclude: ['ward-flow-*.zip'] },
  ] }));
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(code, 0);
  assert.equal(json.items[0].bytes, 5);
  assert.equal(json.items[0].excludedBytes, 11 + 13 + 17);
  assert.equal(json.items[1].bytes, 4);
  assert.equal(json.items[1].excludedBytes, 19);
  const applied = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(applied.code, 0);
  const base = join(f.drive, 'Exit copies', '2026');
  assert.equal(await exists(join(base, 'bulk', 'keep', 'src', 'ok.txt')), true);
  assert.equal(await exists(join(base, 'bulk', '_restic-historical', 'old.bin')), false);
  assert.equal(await exists(join(base, 'bulk', 'ward-flow-notes.zip')), false);
  assert.equal(await exists(join(base, 'bulk', 'keep', 'node_modules', 'pkg', 'index.js')), false);
  assert.equal(await exists(join(base, 'other', 'stay.txt')), true);
  assert.equal(await exists(join(base, 'other', 'ward-flow-old.zip')), false);
});

test('--skip-excluded-walk prunes excluded directories without descending and marks excludedBytesComplete false', async t => {
  const f = await fixture();
  const src = join(f.src, 'bulk-fast');
  await mkdir(join(src, '_restic-historical', 'deep'), { recursive: true });
  await mkdir(join(src, 'keep', 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(src, 'keep', 'src'), { recursive: true });
  await writeFile(join(src, '_restic-historical', 'deep', 'old.bin'), Buffer.alloc(11, 1));
  await writeFile(join(src, 'ward-flow-notes.zip'), Buffer.alloc(13, 2));
  await writeFile(join(src, 'keep', 'node_modules', 'pkg', 'index.js'), Buffer.alloc(17, 3));
  await writeFile(join(src, 'keep', 'src', 'ok.txt'), 'hello');
  const config = join(f.root, 'exclude-fast.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'bulk-fast', kind: 'folder', path: src, exclude: ['_restic-historical/**', 'ward-flow-*.zip', '**/node_modules/**'] },
  ] }));

  const origReaddir = fsPromises.readdir;
  let readdirCalls = 0;
  const readdirMock = t.mock.method(fsPromises, 'readdir', async (...args) => {
    readdirCalls++;
    return origReaddir(...args);
  });
  syncBuiltinESMExports();
  try {
    const fast = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--skip-excluded-walk']);
    const fastReaddirCalls = readdirCalls;
    assert.equal(fast.code, 0);
    assert.equal(fast.json.items[0].bytes, 5);
    assert.equal(fast.json.items[0].excludedBytes, 13);
    assert.equal(fast.json.items[0].excludedBytesComplete, false);
    assert.deepEqual(fast.json.items[0].unsupported, []);
    assert.equal(fastReaddirCalls, 3);

    readdirCalls = 0;
    const full = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
    assert.equal(full.code, 0);
    assert.equal(full.json.items[0].bytes, 5);
    assert.equal(full.json.items[0].excludedBytes, 11 + 13 + 17);
    assert.equal(full.json.items[0].excludedBytesComplete, undefined);
    assert.ok(readdirCalls > fastReaddirCalls);
  } finally {
    readdirMock.mock.restore();
    syncBuiltinESMExports();
  }

  const applied = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--skip-excluded-walk', '--apply']);
  assert.equal(applied.code, 0);
  const base = join(f.drive, 'Exit copies', '2026', 'bulk-fast');
  assert.equal(await exists(join(base, 'keep', 'src', 'ok.txt')), true);
  assert.equal(await exists(join(base, '_restic-historical')), false);
  assert.equal(await exists(join(base, 'ward-flow-notes.zip')), false);
  assert.equal(await exists(join(base, 'keep', 'node_modules')), false);
});

test('a wide folder does not keep one open handle per pending child', { timeout: 30000, skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  const src = join(f.src, 'wide');
  await mkdir(src);
  for (let i = 0; i < 80; i++) {
    const child = join(src, 'd' + String(i).padStart(2, '0'));
    await mkdir(child);
    await writeFile(join(child, 'f.txt'), 'x');
  }
  const config = join(f.root, 'wide.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'wide', kind: 'folder', path: src },
  ] }));
  const { stdout } = await execFileAsync('bash', ['-lc', `ulimit -n 48; node pc/scripts/exit-copy.mjs --config ${JSON.stringify(config)} --drive-root ${JSON.stringify(f.drive)} --year 2026`], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
  });
  const json = JSON.parse(stdout);
  assert.equal(json.mode, 'dry-run');
  assert.equal(json.items[0].error, undefined);
  assert.equal(json.items[0].bytes, 80);
});

test('streaming copy handles multi-megabyte files and commands with no leftover temp files', { timeout: 30000 }, async () => {
  const f = await fixture();
  const largeSrc = join(f.src, 'large.bin');
  const chunk = Buffer.alloc(1024 * 1024, 0x5a);
  const expectedHash = createHash('sha256');
  const fh = await fsPromises.open(largeSrc, 'w');
  try {
    for (let i = 0; i < 6; i++) {
      chunk[0] = i;
      expectedHash.update(chunk);
      await fh.write(chunk);
    }
  } finally {
    await fh.close();
  }
  const wantFileSha = expectedHash.digest('hex');

  const exportBytes = 3 * 1024 * 1024;
  const config = join(f.root, 'stream.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'large-file', kind: 'file', path: largeSrc },
    {
      name: 'large-export',
      kind: 'command',
      command: [
        process.execPath,
        '-e',
        `const b = Buffer.alloc(65536, 0x41); for (let i = 0; i < ${exportBytes / 65536}; i++) process.stdout.write(b);`,
      ],
    },
  ] }));

  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 0);
  assert.equal(json.ok, true);

  const fileDir = join(f.drive, 'Exit copies', '2026', 'large-file');
  const fileDest = join(fileDir, 'large.bin');
  const streamedFile = await hashFileStream(fileDest);
  assert.equal(streamedFile.bytes, 6 * 1024 * 1024);
  assert.equal(streamedFile.sha256, wantFileSha);
  assert.deepEqual(await readdir(fileDir), ['large.bin']);

  const exportDir = join(f.drive, 'Exit copies', '2026', 'large-export');
  const exportDest = join(exportDir, 'large-export.export');
  const streamedExport = await hashFileStream(exportDest);
  assert.equal(streamedExport.bytes, exportBytes);
  assert.equal(streamedExport.sha256, sha(Buffer.alloc(exportBytes, 0x41)));
  assert.deepEqual(await readdir(exportDir), ['large-export.export']);
});

test('partial command output is cleaned up on non-zero exit and timeout', { timeout: 30000 }, async () => {
  const f = await fixture();
  const failCfg = join(f.root, 'partial-fail.json');
  await writeFile(failCfg, JSON.stringify({ sources: [
    {
      name: 'fail-partial',
      kind: 'command',
      command: [process.execPath, '-e', 'process.stdout.write("partial-bytes", () => process.exit(7))'],
    },
  ] }));
  const failRun = await run(['--config', failCfg, '--drive-root', f.drive, '--year', '2026', '--apply', '--export-timeout-ms', '10000']);
  assert.equal(failRun.code, 1);
  assert.equal(failRun.json.ok, false);
  assert.equal(failRun.json.items[0].ok, false);
  assert.match(failRun.json.items[0].reason, /exited with code 7/);

  const timeoutCfg = join(f.root, 'partial-timeout.json');
  await writeFile(timeoutCfg, JSON.stringify({ sources: [
    {
      name: 'timeout-partial',
      kind: 'command',
      command: [process.execPath, '-e', 'process.stdout.write("partial-timeout"); setTimeout(() => {}, 60000);'],
    },
  ] }));
  const timeoutRun = await run(['--config', timeoutCfg, '--drive-root', f.drive, '--year', '2026', '--apply', '--export-timeout-ms', '500']);
  assert.equal(timeoutRun.code, 1);
  assert.equal(timeoutRun.json.ok, false);
  assert.equal(timeoutRun.json.items[0].ok, false);
  assert.equal(timeoutRun.json.items[0].reason, 'export timed out');

  for (const name of ['fail-partial', 'timeout-partial']) {
    const dir = join(f.drive, 'Exit copies', '2026', name);
    assert.deepEqual(await readdir(dir), [], `expected no leftover target or .tmp in ${name}`);
  }
});

test('publishTempNoOverwrite refuses existing targets and handles unsupported hard links safely per platform', async t => {
  const f = await fixture();
  const dir = join(f.drive, 'publish-test');
  await mkdir(dir, { recursive: true });
  const tmp1 = join(dir, '.ec-one.tmp');
  const dest = join(dir, 'target.txt');
  await writeFile(tmp1, 'new-content');
  await writeFile(dest, 'existing-content');

  // Direct hardlink EEXIST refuses overwrite.
  await assert.rejects(() => publishTempNoOverwrite(tmp1, dest), { code: 'EEXIST' });
  assert.equal(await readFile(dest, 'utf8'), 'existing-content');

  // Simulate filesystem without hardlink support (ENOTSUP):
  // - On Windows (e.g. FAT32 / DriveFS), falls back to atomic no-overwrite File.Move.
  // - On POSIX, fails closed without calling rename.
  const linkMock = t.mock.method(fsPromises, 'link', async () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
  });
  syncBuiltinESMExports();
  try {
    if (process.platform === 'win32') {
      await assert.rejects(() => publishTempNoOverwrite(tmp1, dest), { code: 'EEXIST' });
      assert.equal(await readFile(dest, 'utf8'), 'existing-content');

      const dest2 = join(dir, 'target2.txt');
      const res = await publishTempNoOverwrite(tmp1, dest2);
      assert.equal(res.published, true);
      assert.equal(await readFile(dest2, 'utf8'), 'new-content');
      assert.equal(await exists(tmp1), false);
    } else {
      await assert.rejects(() => publishTempNoOverwrite(tmp1, dest), { code: 'ENOTSUP' });
      assert.equal(await readFile(dest, 'utf8'), 'existing-content');

      const dest2 = join(dir, 'target2.txt');
      await assert.rejects(() => publishTempNoOverwrite(tmp1, dest2), { code: 'ENOTSUP' });
      assert.equal(await exists(dest2), false);
    }
  } finally {
    linkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('post-publish temp cleanup failure does not mark published target as failed', async t => {
  const f = await fixture();
  const dir = join(f.drive, 'cleanup-warn');
  await mkdir(dir, { recursive: true });
  const tmp1 = join(dir, '.ec-warn.tmp');
  const dest = join(dir, 'published.txt');
  await writeFile(tmp1, 'durable-data');

  const unlinkMock = t.mock.method(fsPromises, 'unlink', async () => {
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  try {
    const res = await publishTempNoOverwrite(tmp1, dest);
    assert.equal(res.published, true);
    assert.equal(res.tempRemoved, false);
    assert.equal(res.cleanupWarning, 'EBUSY');
    assert.equal(await readFile(dest, 'utf8'), 'durable-data');
  } finally {
    unlinkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('file copy preserves POSIX source permission bits', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  const scriptSrc = join(f.src, 'run.sh');
  await writeFile(scriptSrc, '#!/bin/sh\necho ok\n');
  await chmod(scriptSrc, 0o755);
  const config = join(f.root, 'mode.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'script', kind: 'file', path: scriptSrc },
  ] }));
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 0);
  assert.equal(json.ok, true);
  const dest = join(f.drive, 'Exit copies', '2026', 'script', 'run.sh');
  const st = await fsPromises.lstat(dest);
  assert.equal(st.mode & 0o777, 0o755);
});

test('nonexistent export executable returns item failure, cleans up temp file, and continues other sources', { timeout: 15000 }, async () => {
  const f = await fixture();
  const config = join(f.root, 'missing-exe.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'missing-cmd', kind: 'command', command: ['exit-copy-no-such-binary-20261222'] },
    { name: 'ok-note', kind: 'file', path: join(f.src, 'note.txt') },
  ] }));
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 1);
  assert.equal(json.ok, false);
  assert.equal(json.items[0].ok, false);
  assert.match(json.items[0].reason, /ENOENT/);
  assert.deepEqual(await readdir(join(f.drive, 'Exit copies', '2026', 'missing-cmd')), []);
  assert.equal(json.items[1].ok, true);
  assert.equal(await readFile(join(f.drive, 'Exit copies', '2026', 'ok-note', 'note.txt'), 'utf8'), 'fake note\n');
});

test('export whose descendant keeps stderr open still times out promptly and cleans up', { timeout: 15000 }, async () => {
  const f = await fixture();
  const pidFile = join(f.root, 'grandchild.pid');
  const childScript = [
    'const fs = require("node:fs");',
    'const { spawn } = require("node:child_process");',
    'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "ignore", "inherit"], detached: true });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
    'gc.unref();',
    'process.stdout.write("partial-before-exit", () => process.exit(0));',
  ].join(' ');
  const config = join(f.root, 'inherit-stderr.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'stderr-holder', kind: 'command', command: [process.execPath, '-e', childScript] },
  ] }));
  const started = Date.now();
  try {
    const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply', '--export-timeout-ms', '400']);
    assert.ok(Date.now() - started < 10000, 'timeout must not hang waiting on inherited stderr');
    assert.equal(code, 1);
    assert.equal(json.items[0].ok, false);
    assert.equal(json.items[0].reason, 'export timed out');
    assert.deepEqual(await readdir(join(f.drive, 'Exit copies', '2026', 'stderr-holder')), []);
  } finally {
    try {
      const gcPid = Number((await readFile(pidFile, 'utf8')).trim());
      if (Number.isInteger(gcPid) && gcPid > 0) process.kill(gcPid, 'SIGKILL');
    } catch { /* already exited */ }
  }
});

test('an interrupted copy resumes: matching files are kept, missing ones copied, changed ones never replaced', async () => {
  const f = await fixture();
  const args = ['--config', f.config, '--drive-root', f.drive, '--year', '2026', '--apply'];
  const base = join(f.drive, 'Exit copies', '2026');
  await mkdir(join(base, 'docs_folder'), { recursive: true });
  await writeFile(join(base, 'docs_folder', 'a.txt'), 'alpha');
  const resumed = await run(args);
  assert.equal(resumed.code, 0);
  assert.equal(resumed.json.items[1].ok, true);
  assert.equal(resumed.json.items[1].alreadyCopied, 1);
  assert.equal(resumed.json.items[1].files, 1);
  assert.deepEqual(await readFile(join(base, 'docs_folder', 'sub', 'b.bin')), Buffer.from([0, 1, 2, 3, 255]));

  // A second run copies nothing and says the export was kept without comparing it.
  const again = await run(args);
  assert.equal(again.code, 0);
  assert.deepEqual(again.json.items.map(i => [i.files, i.alreadyCopied, i.notCompared]), [[0, 1, 0], [0, 2, 0], [0, 0, 1]]);

  // Same size, different content: the old copy is untouched, the new version is saved once under a new name.
  await writeFile(join(f.src, 'folder', 'a.txt'), 'ALPHA');
  await writeFile(join(f.src, 'folder', 'z.txt'), 'new');
  const changed = await run(args);
  assert.equal(changed.code, 0);
  assert.equal(changed.json.uploadConfirmed, false);
  assert.equal(changed.json.items[1].files, 2);
  assert.equal(changed.json.items[1].expectedBytes, 5 + 5 + 3);
  const [{ savedAs }] = changed.json.items[1].savedUnderNewName;
  assert.equal(await readFile(savedAs, 'utf8'), 'ALPHA');
  const repeat = await run(args);
  assert.deepEqual([repeat.json.items[1].files, repeat.json.items[1].alreadyCopied], [0, 3]);
  assert.deepEqual(repeat.json.items[1].savedUnderNewName, changed.json.items[1].savedUnderNewName);
  assert.equal(await readFile(join(base, 'docs_folder', 'a.txt'), 'utf8'), 'alpha');
  assert.equal(await readFile(join(base, 'docs_folder', 'z.txt'), 'utf8'), 'new');
});

test('an empty export, or a folder or link in a file\'s place, is not accepted as already copied', async () => {
  const f = await fixture();
  const base = join(f.drive, 'Exit copies', '2026');
  await mkdir(join(base, 'export_one'), { recursive: true });
  await writeFile(join(base, 'export_one', 'export_one.export'), '');
  await mkdir(join(base, 'My_Notes', 'note.txt'), { recursive: true });
  await mkdir(join(base, 'docs_folder'));
  await makeDirLink(join(f.src, 'folder'), join(base, 'docs_folder', 'a.txt'));
  const { code, json } = await run(['--config', f.config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 1);
  assert.deepEqual(json.items.map(i => i.reason), [undefined, undefined, 'exists']);
  assert.deepEqual(json.items.map(i => i.savedUnderNewName?.length), [1, 1, undefined]);
  assert.equal(json.items[1].files, 2);
});

for (const [errorCode, copied] of [['EBUSY', 1], ['ENOSPC', 0]]) {
  test(`${errorCode} on one file: ${copied ? 'the rest are still copied' : 'the copy stops'}, and it is reported`, async t => {
    const f = await fixture();
    const src = join(f.src, 'pair');
    await mkdir(src);
    await writeFile(join(src, '1'), 'one');
    await writeFile(join(src, '2'), 'two');
    const config = join(f.root, 'pair.json');
    await writeFile(config, JSON.stringify({ sources: [{ name: 'pair', kind: 'folder', path: src }] }));
    const args = ['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply'];
    const link = fsPromises.link;
    let calls = 0;
    const mock = t.mock.method(fsPromises, 'link', async (...a) => {
      if (++calls === 1) throw Object.assign(new Error('fixture failure'), { code: errorCode });
      return link(...a);
    });
    syncBuiltinESMExports();
    try {
      const { code, json } = await run(args);
      assert.equal(code, 1);
      assert.equal(json.items[0].files, copied);
      assert.equal(json.items[0].failed.length, 1);
      assert.equal(json.items[0].reason, 'error: ' + errorCode);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await run(args)).code, 0);
    assert.deepEqual((await readdir(join(f.drive, 'Exit copies', '2026', 'pair'))).sort(), ['1', '2']);
  });
}

test('a hard link refused with EISDIR (FAT-type disk) uses the no-overwrite fallback', async t => {
  const f = await fixture();
  const temp = join(f.drive, '.ec-fat.tmp');
  const target = join(f.drive, 'fat.txt');
  await writeFile(temp, 'content');
  const mock = t.mock.method(fsPromises, 'link', async () => {
    throw Object.assign(new Error('illegal operation on a directory'), { code: 'EISDIR' });
  });
  syncBuiltinESMExports();
  try {
    if (process.platform === 'win32') {
      assert.equal((await publishTempNoOverwrite(temp, target)).published, true);
      assert.equal(await readFile(target, 'utf8'), 'content');
    } else {
      await assert.rejects(() => publishTempNoOverwrite(temp, target), { code: 'EISDIR', message: /unsupported/ });
      assert.equal(await exists(target), false);
    }
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a dry run fails when a source cannot be read, and still lists the others', async () => {
  const f = await fixture();
  const config = join(f.root, 'gone.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'gone', kind: 'folder', path: join(f.src, 'no-such-folder') },
    { name: 'note', kind: 'file', path: join(f.src, 'note.txt') },
  ] }));
  const { code, json } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026']);
  assert.equal(code, 1);
  assert.equal(json.ok, false);
  assert.equal(json.items[0].error, 'source unreadable: ENOENT');
  assert.equal(json.items[1].bytes, 10);
});

test('a missing drive root is refused and not created; so is an empty source list', async () => {
  const f = await fixture();
  const missing = join(f.root, 'typo-drive');
  for (const mode of [[], ['--apply']]) {
    const r = await run(['--config', f.config, '--drive-root', missing, '--year', '2026', ...mode]);
    assert.equal(r.code, 2);
    assert.match(r.json.error, /drive root/);
    assert.equal(await exists(missing), false);
  }
  const empty = join(f.root, 'empty.json');
  await writeFile(empty, '{"sources":[]}');
  assert.equal((await run(['--config', empty, '--drive-root', f.drive, '--year', '2026', '--apply'])).code, 2);
});

test('exclusions ignore upper and lower case', async () => {
  const f = await fixture();
  const src = join(f.src, 'case');
  await mkdir(join(src, 'Node_Modules'), { recursive: true });
  await writeFile(join(src, '.ENV'), 'made-up');
  await writeFile(join(src, 'Node_Modules', 'x.js'), 'x');
  await writeFile(join(src, 'keep.txt'), 'keep');
  const config = join(f.root, 'case.json');
  await writeFile(config, JSON.stringify({ sources: [
    { name: 'case', kind: 'folder', path: src, exclude: ['**/.env', '**/node_modules/**'] },
  ] }));
  const { code } = await run(['--config', config, '--drive-root', f.drive, '--year', '2026', '--apply']);
  assert.equal(code, 0);
  assert.deepEqual(await readdir(join(f.drive, 'Exit copies', '2026', 'case')), ['keep.txt']);
});

test('low disk space pauses the copy, resumes when space returns, and stops everything if it never does', async t => {
  const f = await fixture();
  const args = ['--config', f.config, '--drive-root', f.drive, '--year', '2026', '--apply', '--space-path', f.root, '--min-free-gb', '1'];
  const gb = 1024 ** 3;
  let free = [0.5 * gb, 2 * gb];
  const mock = t.mock.method(fsPromises, 'statfs', async () => ({ bsize: 1, bavail: free.length > 1 ? free.shift() : free[0] }));
  syncBuiltinESMExports();
  try {
    // 0.001 minutes: one short pause, then space is back.
    const resumed = await run([...args, '--space-wait-min', '0.001']);
    assert.equal(resumed.code, 0);
    assert.ok(mock.mock.callCount() > 4);

    const other = await fixture();
    free = [gb + 5];
    const stopped = await run(['--config', other.config, '--drive-root', other.drive, '--year', '2026', '--apply',
      '--space-path', other.root, '--min-free-gb', '1', '--space-wait-min', '0']);
    assert.equal(stopped.code, 1);
    assert.equal(stopped.json.ok, false);
    assert.equal(stopped.json.items.length, 1);
    assert.equal(stopped.json.items[0].reason, 'error: LOW_SPACE');
    assert.equal(await exists(join(other.drive, 'Exit copies')), false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

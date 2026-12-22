import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditMarker } from './marker-audit.mjs';

const marker = 'switchboard-t22-aabb1122ccdd3344';
const script = fileURLToPath(new URL('./marker-audit.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'switchboard-t22-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('counts matching files in UTF-8 and both UTF-16 byte orders across a read boundary', async t => {
  const root = await fixture(t);
  const dir = join(root, 'inputs');
  await mkdir(dir);
  for (const [name, encoded] of [
    ['utf8', Buffer.from(marker, 'utf8')], ['utf16le', Buffer.from(marker, 'utf16le')],
    ['utf16be', Buffer.from(marker, 'utf16le').swap16()],
  ]) {
    await writeFile(join(dir, name), Buffer.concat([Buffer.alloc(65535), encoded]));
  }
  await writeFile(join(dir, 'absent'), 'unrelated synthetic fixture');
  assert.deepEqual(await auditMarker(root, ['inputs', 'inputs/utf8'], marker), { files: 4, matchedFiles: 3, errors: 0 });
});

test('refuses absent paths, traversal, symlinked ancestors and hard links', async t => {
  const root = await fixture(t);
  const other = await fixture(t);
  await writeFile(join(other, 'private-fixture'), marker);
  await symlink(other, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(join(other, 'private-fixture'), join(root, 'linked'));
  for (const path of ['missing', '../', other, 'alias', 'alias/private-fixture', 'linked']) {
    await assert.rejects(auditMarker(root, [path], marker));
  }
});

test('refuses a fixture the process cannot read', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const root = await fixture(t);
  const path = join(root, 'unreadable');
  await writeFile(path, marker);
  await chmod(path, 0);
  try { await assert.rejects(auditMarker(root, ['unreadable'], marker)); }
  finally { await chmod(path, 0o600); }
});

test('CLI consumes a synthetic marker through stdin and reports only counts', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'one'), marker);
  const run = (path, input) => spawnSync(process.execPath, [script, root, path], { input, encoding: 'utf8', timeout: 5000 });
  const success = run('one', marker + '\r\n');
  assert.equal(success.status, 0);
  assert.equal(success.stderr, '');
  assert.deepEqual(JSON.parse(success.stdout), { files: 1, matchedFiles: 1, errors: 0 });
  for (const failure of [run('missing', marker), run('one', 'not synthetic')]) {
    assert.equal(failure.status, 2);
    assert.equal(failure.stderr, '');
    assert.deepEqual(JSON.parse(failure.stdout), { files: 0, matchedFiles: 0, errors: 1 });
  }
});

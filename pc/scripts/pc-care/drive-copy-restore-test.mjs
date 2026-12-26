#!/usr/bin/env node
// Test restore of the weekly code copy in Drive (Estate Backups\<yyyy-mm-dd>\*.bundle).
// Clones each bundle of the newest dated folder into a throwaway folder and checks it with git fsck.
// Reads the backup only. Writes only under the temp folder, and removes what it made.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

async function sha256(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

const git = (cwd, args, env) => spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });

export async function newestDatedFolder(root) {
  const names = (await readdir(root, { withFileTypes: true }))
    .filter(e => e.isDirectory() && /^\d{4}-?\d{2}-?\d{2}/.test(e.name)).map(e => e.name)
    .sort((a, b) => a.replaceAll('-', '').localeCompare(b.replaceAll('-', '')));
  return names.length ? path.join(root, names.at(-1)) : null;
}

async function testBundle(file, work) {
  // A checksum file beside the bundle must match. Without one, git's own checks are the proof.
  let checksum = 'none';
  try {
    const want = (await readFile(file + '.sha256', 'utf8')).trim().split(/\s+/)[0].toLowerCase();
    checksum = (await sha256(file)) === want ? 'match' : 'MISMATCH';
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (checksum === 'MISMATCH') return { ok: false, checksum, reason: 'checksum does not match' };
  const dest = path.join(work, 'clone.git');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(work, 'no-config'), GIT_TERMINAL_PROMPT: '0' };
  const clone = git(work, ['clone', '--quiet', '--mirror', file, dest], env);
  if (clone.status !== 0) {
    return { ok: false, checksum, reason: /prerequisite/i.test(clone.stderr) ? 'needs an earlier copy (not a full bundle)' : 'does not clone' };
  }
  const fsck = git(dest, ['fsck', '--full', '--no-dangling'], env);
  if (fsck.status !== 0) return { ok: false, checksum, reason: 'git fsck failed' };
  const refs = git(dest, ['for-each-ref', '--format=%(refname)'], env).stdout.split('\n').filter(Boolean).length;
  if (!refs) return { ok: false, checksum, reason: 'no branches inside' };
  return { ok: true, checksum, refs };
}

export async function run(root, { folder } = {}) {
  const dir = folder ?? await newestDatedFolder(root);
  if (!dir) return { ok: false, reason: 'no dated folder found', bundles: [] };
  const all = (await readdir(dir, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name);
  const names = all.filter(n => n.toLowerCase().endsWith('.bundle')).sort();
  const bundles = [];
  for (const name of names) {
    const work = await mkdtemp(path.join(tmpdir(), 'drive-copy-test-'));
    try {
      bundles.push({ name, ...await testBundle(path.resolve(dir, name), work) });
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
  const untested = all.filter(n => !/\.bundle(\.sha256)?$/i.test(n)).length;
  return { ok: bundles.length > 0 && bundles.every(b => b.ok), folder: path.basename(dir), bundles, untestedFiles: untested,
    ...(!bundles.length && { reason: 'no bundle files in the folder' }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, ...rest] = process.argv.slice(2);
  if (!root || (rest.length && rest[0] !== '--folder')) {
    console.error('usage: node drive-copy-restore-test.mjs <Estate Backups folder> [--folder <one dated folder>]');
    process.exit(2);
  }
  const result = await run(root, { folder: rest[1] });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

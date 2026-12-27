#!/usr/bin/env node
// Test restore of the weekly code copy in Drive (Estate Backups\<yyyy-mm-dd>\*.bundle).
// Clones each bundle of the newest dated folder into a throwaway folder and checks it with git fsck.
// Reads the backup only. Writes only under the temp folder, and removes what it made.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DATE_RE = /^(\d{4})(?:-(\d{2})-(\d{2})|(\d{2})(\d{2}))(?:$|[^0-9])/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

async function sha256(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

function parseDatePrefix(name) {
  const m = DATE_RE.exec(name);
  if (!m) return null;
  const day = `${m[1]}-${m[2] ?? m[4]}-${m[3] ?? m[5]}`;
  const stamp = Date.parse(day);
  if (!Number.isFinite(stamp) || !new Date(stamp).toISOString().startsWith(day)) return null;
  return { day, compact: day.replaceAll('-', ''), stamp };
}

function gitEnv(work) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith('GIT_')) env[k] = v;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(work, 'no-config');
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

const git = (cwd, work, args, env) => spawnSync('git', [
  '-c', `core.hooksPath=${path.join(work, 'no-hooks')}`,
  '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=always',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=false',
  ...args,
], { cwd, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });

export async function newestDatedFolder(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  const dated = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const parsed = parseDatePrefix(e.name);
    if (parsed) dated.push({ name: e.name, compact: parsed.compact });
  }
  dated.sort((a, b) => (a.compact < b.compact ? -1 : a.compact > b.compact ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return dated.length ? path.join(root, dated.at(-1).name) : null;
}

async function testBundle(file, work) {
  // A checksum file beside the bundle must be a regular file and match. Without one, git's own checks are the proof.
  let checksum = 'none';
  const sumFile = file + '.sha256';
  let sumStat = null;
  try {
    sumStat = await lstat(sumFile);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (sumStat) {
    if (!sumStat.isFile() || sumStat.size > 4096) {
      return { ok: false, checksum: 'MISMATCH', reason: 'checksum file invalid' };
    }
    const lines = (await readFile(sumFile, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length !== 1) {
      checksum = 'MISMATCH';
    } else {
      const m = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(lines[0]);
      if (!m) {
        checksum = 'MISMATCH';
      } else {
        const want = m[1].toLowerCase();
        const listedName = m[2]?.trim();
        const nameOk = !listedName || path.win32.basename(listedName) === path.basename(file);
        checksum = SHA256_HEX.test(want) && nameOk && (await sha256(file)) === want ? 'match' : 'MISMATCH';
      }
    }
  }
  if (checksum === 'MISMATCH') return { ok: false, checksum, reason: 'checksum does not match' };
  const dest = path.join(work, 'clone.git');
  const env = gitEnv(work);
  const clone = git(work, work, ['clone', '--quiet', '--mirror', '--template=', '--', file, dest], env);
  if (clone.error || clone.status !== 0) {
    return { ok: false, checksum, reason: /prerequisite/i.test(String(clone.stderr ?? '')) ? 'needs an earlier copy (not a full bundle)' : 'does not clone' };
  }
  const fsck = git(dest, work, ['fsck', '--full', '--no-dangling'], env);
  if (fsck.error || fsck.status !== 0) return { ok: false, checksum, reason: 'git fsck failed' };
  const refsRes = git(dest, work, ['for-each-ref', '--format=%(refname)'], env);
  if (refsRes.error || refsRes.status !== 0) return { ok: false, checksum, reason: 'could not list refs' };
  const refs = String(refsRes.stdout ?? '').split('\n').filter(Boolean).length;
  if (!refs) return { ok: false, checksum, reason: 'no branches inside' };
  return { ok: true, checksum, refs };
}

export async function run(root, { folder, expected, now = new Date() } = {}) {
  let dir = null;
  if (folder) {
    if (path.isAbsolute(folder) || /[\\/]/.test(folder)) {
      dir = folder;
    } else if (folder === '.' || folder === '..') {
      return { ok: false, reason: 'backup folder invalid', bundles: [] };
    } else {
      dir = root ? path.join(root, folder) : folder;
    }
  } else {
    dir = await newestDatedFolder(root);
  }
  if (!dir) return { ok: false, reason: 'no dated folder found', bundles: [] };
  let dirStat;
  try {
    dirStat = await lstat(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { ok: false, reason: 'backup folder not found', bundles: [] };
    throw err;
  }
  if (!dirStat.isDirectory()) return { ok: false, reason: 'backup folder is not a regular directory', bundles: [] };
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.bundle')).map(e => e.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const validSidecars = new Set(names.map(n => `${n}.sha256`));
  // Weekly exports use a local calendar date, so count days on the local calendar. Allow one day of scheduling drift.
  const parsed = parseDatePrefix(path.basename(dir));
  const ageDays = parsed ? (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - parsed.stamp) / 86400000 : null;
  const recent = parsed !== null && ageDays >= 0 && ageDays <= 8;
  const listed = Array.isArray(expected) && expected.length > 0 && expected.every(
    n => typeof n === 'string' && path.basename(n) === n && !/[\\/\0]/.test(n) && /^.+\.bundle$/i.test(n) && n.toLowerCase() !== '.bundle'
  );
  const missing = listed ? [...new Set(expected.filter(n => !names.includes(n)))] : [];
  const bundles = [];
  for (const name of names) {
    const work = await mkdtemp(path.join(tmpdir(), 'drive-copy-test-'));
    try {
      bundles.push({ name, ...await testBundle(path.resolve(dir, name), work) });
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
  const untested = entries.filter(e => !(e.isFile() && (names.includes(e.name) || validSidecars.has(e.name)))).length;
  const reason = !listed ? 'expected bundle inventory missing or invalid'
    : !recent ? 'backup date invalid, future or more than eight days old'
    : missing.length ? 'expected bundles missing'
    : !bundles.every(b => b.ok) ? 'bundle verification failed' : null;
  return { ok: !reason, reason, missing, ageDays, folder: path.basename(dir), bundles, untestedFiles: untested };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const usage = () => {
    console.error('usage: node drive-copy-restore.mjs <Estate Backups folder> --expected <inventory.json> [--folder <one dated folder>]');
    process.exit(2);
  };
  const [root, ...rest] = process.argv.slice(2);
  if (!root || root.startsWith('--')) usage();
  let expectedPath, folder;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === '--expected' && !expectedPath && rest[i + 1] && !rest[i + 1].startsWith('--')) {
      expectedPath = rest[++i];
    } else if (flag === '--folder' && !folder && rest[i + 1] && !rest[i + 1].startsWith('--')) {
      folder = rest[++i];
    } else {
      usage();
    }
  }
  if (!expectedPath) usage();
  let expected;
  try {
    expected = JSON.parse((await readFile(expectedPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error(`could not read expected inventory JSON: ${err.message}`);
    process.exit(2);
  }
  const result = await run(root, { expected, folder });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

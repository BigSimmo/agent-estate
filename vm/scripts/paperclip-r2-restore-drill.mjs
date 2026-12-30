#!/usr/bin/env node
// Monthly Paperclip restore drill. Fetches the latest encrypted backup from R2, decrypts it in an
// ephemeral folder, checks integrity and row counts, and reports pass/fail to Edge Hub.
// Dry-run is the default. Never prints secrets or keys. Never writes to the live database.
//
//   node paperclip-r2-restore-drill.mjs [--apply] [--post URL]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REMOTE = 'r2:paperclip-backups/daily';
export const KIND = 'real-paperclip-r2';
// Recovery runbook isolated cluster. Never fall back to live PGHOST/PGPORT/PGUSER.
export const DRILL_PGHOST = '127.0.0.1';
export const DRILL_PGPORT = '55432';
export const DRILL_PGUSER = 'drill';

const redact = (text) => String(text ?? '')
  .replace(/AGE-SECRET-KEY-[A-Z0-9-]+/gi, '<redacted-key>')
  .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '<redacted-pem>')
  .slice(0, 200);

function run(bin, args, { timeout = 120_000, input, env } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout, input, env: env ?? process.env, maxBuffer: 20_000_000 });
  if (r.error?.code === 'ENOENT') throw Object.assign(new Error(`${bin} is not installed`), { missing: true });
  if (r.error || r.signal) throw new Error(`${bin} did not finish`);
  return r;
}

export function newestAgeName(listing) {
  const names = String(listing ?? '').split('\n').map((l) => l.trim()).filter((n) => n.endsWith('.tar.gz.age'));
  names.sort();
  return names.at(-1) ?? null;
}

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function isSafeTarMember(entry) {
  const name = String(entry || '').trim();
  if (!name || name.includes('\0') || name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) return false;
  return !name.replace(/\\/g, '/').split('/').some((p) => p === '..');
}

function readIdentity(env = process.env) {
  const file = env.PAPERCLIP_BACKUP_AGE_IDENTITY_FILE;
  if (file) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('AGE-SECRET-KEY-')) throw new Error('identity file is not an age identity');
    return text;
  }
  if (env.DRILL_AGE_IDENTITY) return env.DRILL_AGE_IDENTITY;
  throw new Error('no age identity configured');
}

export function drillPgEnv(env = process.env) {
  const host = String(env.PAPERCLIP_DRILL_PGHOST ?? '').trim();
  const port = String(env.PAPERCLIP_DRILL_PGPORT ?? '').trim();
  const user = String(env.PAPERCLIP_DRILL_PGUSER ?? '').trim();
  if (host !== DRILL_PGHOST || port !== DRILL_PGPORT || user !== DRILL_PGUSER) {
    throw new Error('drill_cluster_required');
  }
  return { PATH: env.PATH, PGHOST: host, PGPORT: port, PGUSER: user };
}

function countDumpRows(listText) {
  const rows = {};
  for (const line of String(listText).split('\n')) {
    const m = /TABLE DATA public (\w+)/.exec(line);
    if (m) rows[m[1]] = (rows[m[1]] ?? 0) + 1;
  }
  return rows;
}

export async function runDrill({
  apply = false,
  remote = process.env.PAPERCLIP_R2_BACKUP_REMOTE || DEFAULT_REMOTE,
  workRoot = os.tmpdir(),
  env = process.env,
  rclone = 'rclone',
  age = 'age',
  tar = 'tar',
  pgRestore = 'pg_restore',
  createdb = 'createdb',
  dropdb = 'dropdb',
  psql = 'psql',
} = {}) {
  const checkedAt = new Date().toISOString();
  const result = { checkedAt, ok: false, kind: KIND, apply, files: 0, rows: {}, reason: null };
  if (!apply) {
    try {
      const listed = run(rclone, ['lsf', remote], { timeout: 60_000, env });
      if (listed.status !== 0) { result.reason = 'r2_list_failed'; return result; }
      result.newest = newestAgeName(listed.stdout);
      result.ok = Boolean(result.newest);
      if (!result.ok) result.reason = 'no_backup';
    } catch (err) {
      result.reason = err.missing ? 'rclone_missing' : 'r2_list_failed';
    }
    return result;
  }

  try {
    drillPgEnv(env);
  } catch (err) {
    result.reason = redact(err?.message ?? err);
    return result;
  }

  const work = fs.mkdtempSync(path.join(workRoot, 'paperclip-r2-drill-'));
  try {
    const listed = run(rclone, ['lsf', remote], { timeout: 60_000, env });
    if (listed.status !== 0) throw new Error('r2_list_failed');
    const newest = newestAgeName(listed.stdout);
    if (!newest) throw new Error('no_backup');
    result.newest = newest;
    const enc = path.join(work, 'backup.tar.gz.age');
    const copied = run(rclone, ['copyto', `${remote.replace(/\/$/, '')}/${newest}`, enc], { timeout: 300_000, env });
    if (copied.status !== 0 || !fs.existsSync(enc)) throw new Error('r2_fetch_failed');
    const header = fs.readFileSync(enc).subarray(0, 21).toString('utf8');
    if (header !== 'age-encryption.org/v1') throw new Error('not_age');
    result.sha256 = sha256File(enc);
    result.bytes = fs.statSync(enc).size;

    const identity = readIdentity(env);
    const tarGz = path.join(work, 'backup.tar.gz');
    const dec = run(age, ['-d', '-i', '-', '-o', tarGz, enc], { timeout: 120_000, input: identity, env: { PATH: env.PATH } });
    if (dec.status !== 0) throw new Error('decrypt_failed');

    const listing = run(tar, ['-tzf', tarGz], { timeout: 60_000 });
    if (listing.status !== 0) throw new Error('tar_list_failed');
    const members = listing.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!members.length || members.some((m) => !isSafeTarMember(m))) throw new Error('unsafe_archive');
    const extract = path.join(work, 'extract');
    fs.mkdirSync(extract);
    const unpacked = run(tar, ['-xzf', tarGz, '-C', extract], { timeout: 120_000 });
    if (unpacked.status !== 0) throw new Error('extract_failed');

    const files = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isDirectory()) walk(full);
        else if (st.isFile()) files.push(full);
        else throw new Error('unexpected_entry');
      }
    };
    walk(extract);
    result.files = files.length;
    const dump = files.find((f) => f.endsWith('paperclip.pgdump'));
    if (!dump) throw new Error('dump_missing');
    const toc = run(pgRestore, ['--list', dump], { timeout: 60_000 });
    if (toc.status !== 0) throw new Error('dump_unreadable');
    result.tocEntries = toc.stdout.split('\n').filter((l) => l && !l.startsWith(';')).length;
    if (result.tocEntries < 1) throw new Error('dump_empty');
    // Isolated restore: --list only reads the table of contents, so damaged row data would still look fine.
    const pgEnv = drillPgEnv(env);
    const db = `drill_${process.pid}_${Date.now()}`;
    const created = run(createdb, [db], { timeout: 30_000, env: pgEnv });
    if (created.status !== 0) throw new Error('createdb_failed');
    try {
      const restored = run(pgRestore, ['--exit-on-error', '--no-owner', '--no-privileges', '-d', db, dump], { timeout: 300_000, env: pgEnv });
      if (restored.status !== 0) throw new Error('restore_failed');
      const counts = {};
      for (const table of ['issues', 'agents', 'projects']) {
        const q = run(psql, ['-d', db, '-At', '-c', `SELECT count(*) FROM ${table}`], { timeout: 30_000, env: pgEnv });
        if (q.status !== 0) throw new Error('row_count_failed');
        const n = Number(String(q.stdout).trim());
        if (!Number.isInteger(n) || n < 0) throw new Error('row_count_unreadable');
        counts[table] = n;
      }
      result.rows = counts;
    } finally {
      run(dropdb, ['--if-exists', db], { timeout: 30_000, env: pgEnv });
    }
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.reason = redact(err?.message ?? err);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return result;
}

export async function postHub(report, { url = process.env.PAPERCLIP_BACKUP_GATE_URL || 'https://edge.joshsimpson.me/api/backup-gate', token = process.env.EDGE_HUB_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) return { ok: false, error: 'hub_token_unset' };
  const body = {
    checkedAt: report.checkedAt, ok: report.ok, passed: report.ok ? 1 : 0, failed: report.ok ? 0 : 1, skipped: 0,
    kinds: [{ kind: KIND, ok: report.ok, files: report.files, msElapsed: 0, reason: report.reason || undefined }],
  };
  try {
    const r = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: e.name };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes('--apply');
  const post = process.argv.includes('--post');
  const report = await runDrill({ apply });
  if (post && apply) report.hub = await postHub(report);
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}

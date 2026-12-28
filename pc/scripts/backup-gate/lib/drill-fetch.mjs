// Picks and copies the single newest backup per kind for the monthly real drill.
// Newest means the newest timestamp IN THE FILE NAME: copying (and Google Drive) resets modified times.
// Sources are only ever listed by name and read. Nothing here writes to, moves or deletes a source.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// One capture group per pattern: the timestamp. Anchored, so .sha256/.metadata companions never match.
export const NAME_PATTERNS = {
  paperclip: /^paperclip-cloud-(\d{8}-\d{6})\.tar\.gz\.age$/,
  hermes: /^hermes-daily-(\d{8}T\d{6}Z)\.enc$/,
  'hermes-full': /^hermes-(?:monthly|full|weekly)-(\d{8}T\d{6}Z)\.enc$/,
  openclaw: /^openclaw-cloud-(\d{8}T\d{6}Z)\.enc$/,
  browsernode: /^OpenClaw-BrowserNode-(\d{8}-\d{6})\.ocbackup$/,
  wardflow: /^ward-flow-dedicated-(\d{4}-\d{2}-\d{2}(?:T\d{6}Z)?)(?:-[A-Za-z0-9_-]{8})?\.bundle$/,
};
// Fetch-only kinds stay in NAME_PATTERNS for filename discovery until real-drill.mjs and KEY_VAR wire restoration.
const FETCH_ONLY_KINDS = new Set(['hermes-full']);
export const DRILL_KINDS = Object.keys(NAME_PATTERNS).filter((k) => !FETCH_ONLY_KINDS.has(k));

// Sortable 14-digit stamp, or undefined if the name is not a backup of this kind. Date-only names sort first in their day.
export function stampOf(kind, name) {
  const m = NAME_PATTERNS[kind]?.exec(name);
  return m ? m[1].replace(/\D/g, '').padEnd(14, '0') : undefined;
}

export function newestByName(kind, names) {
  let best;
  for (const name of names) {
    const stamp = stampOf(kind, name);
    if (stamp && (!best || stamp > best.stamp)) best = { name, stamp };
  }
  return best;
}

const DATED = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATED_FOLDERS = 6; // the mount is slow; a new archive always lands in a recent dated folder

// `folder`: the backups sit directly in dir. `dated-folders`: in dir/<YYYY-MM-DD>/. Lists names only, never recurses.
export function findNewest(kind, { type, dir }, readdir = fs.readdirSync) {
  if (type === 'folder') {
    const names = readdir(dir), best = newestByName(kind, names);
    return best && { ...best, dir, hasSha: names.includes(`${best.name}.sha256`) };
  }
  if (type !== 'dated-folders') throw new Error('unknown source type');
  let best;
  for (const day of readdir(dir).filter((n) => DATED.test(n)).sort().reverse().slice(0, MAX_DATED_FOLDERS)) {
    const sub = path.join(dir, day), names = readdir(sub), hit = newestByName(kind, names);
    if (hit && (!best || hit.stamp > best.stamp)) best = { ...hit, dir: sub, hasSha: names.includes(`${hit.name}.sha256`) };
  }
  return best;
}

// Newest object from `aws s3 ls` output ("date time size name").
export function newestFromListing(kind, text) {
  const sizes = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\S+\s+\S+\s+(\d+)\s+(\S+)$/.exec(line.trim());
    if (m) sizes.set(m[2], Number(m[1]));
  }
  const best = newestByName(kind, sizes.keys());
  return best && { ...best, bytes: sizes.get(best.name), hasSha: sizes.has(`${best.name}.sha256`) };
}

export const parseSha = (text) => /^\s*\\?([0-9a-f]{64})\b/i.exec(text)?.[1].toLowerCase();

export async function sha256File(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

// Google Drive's mount is about 8 times faster with large reads (measured 1 MB/s at the 64 KB default, 8-9 MB/s at 8 MB).
const COPY_CHUNK = 8 * 1024 * 1024;

// Copies one file, refusing to overwrite, and returns its sha256. `created` records what this tool made, for cleanup.
export async function copyOne(src, dst, created, timeoutMs) {
  const h = crypto.createHash('sha256');
  const tap = new Transform({ transform(chunk, _enc, cb) { h.update(chunk); cb(null, chunk); } });
  const fd = fs.openSync(dst, 'wx');
  created.push(dst);
  await pipeline(fs.createReadStream(src, { highWaterMark: COPY_CHUNK }), tap, fs.createWriteStream(dst, { fd }), { signal: AbortSignal.timeout(timeoutMs) });
  return h.digest('hex');
}

// Copies the newest backup (and its .sha256 when there is one) into destDir.
export async function fetchLocal(kind, source, destDir, created, timeoutMs) {
  const best = findNewest(kind, source);
  if (!best) throw new Error('no backup found');
  const file = path.join(destDir, best.name);
  const actual = await copyOne(path.join(best.dir, best.name), file, created, timeoutMs);
  if (!best.hasSha) return { name: best.name, sha256: 'none' };
  await copyOne(path.join(best.dir, `${best.name}.sha256`), `${file}.sha256`, created, timeoutMs);
  if (parseSha(fs.readFileSync(`${file}.sha256`, 'utf8')) !== actual) throw new Error('checksum mismatch');
  return { name: best.name, sha256: 'match' };
}

// Deletes exactly the files in `created`, then removes `dirs` only if they are empty. Never recursive, so anything
// unexpected (such as a git checkout) is left alone and reported. Returns true when everything is gone.
export function cleanUp(created, dirs) {
  for (const f of created) { try { fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* reported below */ } }
  for (const d of dirs) { try { fs.rmdirSync(d); } catch { /* reported below */ } }
  return ![...created, ...dirs].some((p) => fs.existsSync(p));
}

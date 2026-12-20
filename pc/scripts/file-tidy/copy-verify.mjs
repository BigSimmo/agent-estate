// B13 K3 + B16 L2 (F181): compare a local folder with a cloud listing by path, size and md5.
// A file counts as copied only when size AND md5 match; a name match alone is never enough.
// Deletes nothing and changes nothing. stdout carries counts only; per-file results (names)
// go to --names-out, a private local file.
// Usage: node copy-verify.mjs (--local-dir D | --local-json F) --remote-json F [--bidirectional] [--names-out F]
// Remote listing: JSON array of {path|name, size, md5|md5Checksum} (e.g. a Drive files.list export).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { arg, keyOf, md5File, walk, writePrivate } from './listing.mjs';

const norm = r => ({ path: r.path ?? r.name, size: Number(r.size), md5: (r.md5 ?? r.md5Checksum ?? null)?.toLowerCase() ?? null, mtimeMs: r.mtimeMs ?? null });

export function compare(local, remote, { bidirectional = false } = {}) {
  const rmap = new Map(remote.map(norm).map(r => [keyOf(r.path), r]));
  const seen = new Set();
  const rows = local.map(norm).map(l => {
    const k = keyOf(l.path); const r = rmap.get(k); seen.add(k);
    let status;
    if (!r) status = 'missing';
    else if (r.size !== l.size) status = 'mismatch-size';
    else if (!l.md5 || !r.md5) status = 'unverified-no-md5';
    else status = l.md5 === r.md5 ? 'verified' : 'mismatch-md5';
    return { path: l.path, size: l.size, mtimeMs: l.mtimeMs, status };
  });
  if (bidirectional) for (const [k, r] of rmap) if (!seen.has(k)) rows.push({ path: r.path, size: r.size, mtimeMs: null, status: 'remote-only' });
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const gaps = rows.filter(r => r.status !== 'verified' && r.status !== 'remote-only').length;
  return { counts, gaps, total: rows.length, rows };
}

export async function localListing(dir) {
  const files = walk(dir);
  for (const f of files) f.md5 = await md5File(join(dir, f.path));
  return files;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const a = process.argv.slice(2);
  const dir = arg(a, '--local-dir'); const lj = arg(a, '--local-json'); const rj = arg(a, '--remote-json');
  if ((!dir && !lj) || !rj) { console.error('usage: --local-dir D | --local-json F, --remote-json F'); process.exit(2); }
  const local = dir ? await localListing(dir) : JSON.parse(readFileSync(lj, 'utf8'));
  const out = compare(local, JSON.parse(readFileSync(rj, 'utf8')), { bidirectional: a.includes('--bidirectional') });
  const namesOut = arg(a, '--names-out');
  if (namesOut) writePrivate(namesOut, out.rows);
  console.log(JSON.stringify({ counts: out.counts, gaps: out.gaps, total: out.total, namesWrittenTo: namesOut ? 'private file' : null }, null, 2));
  process.exit(out.gaps === 0 ? 0 : 1);
}

// B13 K3 + B16 L2 (F181): compare a local folder with a cloud listing by path, size and md5.
// A file counts as copied only when size AND md5 match; a name match alone is never enough.
// Deletes nothing and changes nothing. stdout carries counts only; per-file results (names)
// go to --names-out, a private local file. Errors print a code only, never a path.
// Usage: node copy-verify.mjs (--local-dir D | --local-json F) --remote-json F [--bidirectional] [--names-out F]
// Remote listing: JSON array of {path|name, size, md5|md5Checksum} (e.g. a Drive files.list export).
// Exit: 0 no gaps, 1 gaps, 2 usage or empty input, 3 error.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { arg, keyOf, md5File, runCli, strictSize, walk, writePrivate } from './listing.mjs';

const norm = r => ({ path: String(r.path ?? r.name ?? ''), size: strictSize(r.size), md5: (r.md5 ?? r.md5Checksum ?? null)?.toLowerCase() ?? null, mtimeMs: r.mtimeMs ?? null });
const group = rows => { const m = new Map(); for (const r of rows) { const k = keyOf(r.path); (m.get(k) ?? m.set(k, []).get(k)).push(r); } return m; };

export function compare(local, remote, { bidirectional = false } = {}) {
  const lmap = group(local.map(norm));
  const rmap = group(remote.map(norm));
  const rows = [];
  for (const [k, ls] of lmap) {
    const rs = rmap.get(k) ?? [];
    for (const l of ls) {
      let status;
      if (ls.length > 1 || rs.length > 1) status = 'ambiguous-path';
      else if (rs.length === 0) status = 'missing';
      else if (l.size === null || rs[0].size === null || rs[0].size !== l.size) status = 'mismatch-size';
      else if (!l.md5 || !rs[0].md5) status = 'unverified-no-md5';
      else status = l.md5 === rs[0].md5 ? 'verified' : 'mismatch-md5';
      rows.push({ path: l.path, size: l.size, mtimeMs: l.mtimeMs, status });
    }
  }
  if (bidirectional) for (const [k, rs] of rmap) if (!lmap.has(k)) for (const r of rs) rows.push({ path: r.path, size: r.size, mtimeMs: null, status: 'remote-only' });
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
  runCli(async () => {
    const a = process.argv.slice(2);
    const dir = arg(a, '--local-dir'); const lj = arg(a, '--local-json'); const rj = arg(a, '--remote-json');
    if ((!dir && !lj) || !rj) { console.error('usage: --local-dir D | --local-json F, --remote-json F'); return 2; }
    const local = dir ? await localListing(dir) : JSON.parse(readFileSync(lj, 'utf8'));
    const remote = JSON.parse(readFileSync(rj, 'utf8'));
    if (!Array.isArray(local) || !Array.isArray(remote)) { console.error('input must be JSON arrays'); return 2; }
    if (local.length === 0) { console.error('local listing is empty: check the folder; nothing verified'); return 2; }
    if (remote.length === 0) { console.error('remote listing is empty while local is not; nothing verified'); return 2; }
    const out = compare(local, remote, { bidirectional: a.includes('--bidirectional') });
    const namesOut = arg(a, '--names-out');
    if (namesOut) writePrivate(namesOut, out.rows);
    console.log(JSON.stringify({ counts: out.counts, gaps: out.gaps, total: out.total, namesWrittenTo: namesOut ? 'private file' : null }, null, 2));
    return out.gaps === 0 ? 0 : 1;
  });
}

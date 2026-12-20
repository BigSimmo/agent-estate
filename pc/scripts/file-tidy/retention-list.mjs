// B13 K5 (F221): LIST ONLY. From copy-verify per-file results, list local files older than N months
// that already have a verified cloud copy and have not changed since verification (re-checked with
// lstat against --local-dir). This tool has no delete path by design (a test enforces it);
// removing anything needs the owner's typed words and a separate step.
// Usage: node retention-list.mjs --verify-json F --local-dir D [--months 12] --out F
// Exit: 0 ok, 2 usage, 3 error (code only, never a path).
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { arg, runCli, writePrivate } from './listing.mjs';

export function cutoffMs(now, months) {
  const d = new Date(now);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.getTime();
}

// statOf(path) -> {size, mtimeMs} or null when gone; injected for tests.
export function candidates(rows, { months = 12, now = Date.now(), statOf = null } = {}) {
  if (!Number.isInteger(months) || months < 0) throw Object.assign(new Error('bad months'), { code: 'BAD_MONTHS' });
  const cut = cutoffMs(now, months);
  return rows.filter(r => {
    if (r.status !== 'verified' || typeof r.mtimeMs !== 'number' || r.mtimeMs >= cut) return false;
    if (!statOf) return true;
    const s = statOf(r.path);
    return !!s && s.size === r.size && s.mtimeMs === r.mtimeMs;
  }).map(r => ({ path: r.path, size: r.size, modified: new Date(r.mtimeMs).toISOString() }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(() => {
    const a = process.argv.slice(2);
    const vj = arg(a, '--verify-json'); const out = arg(a, '--out'); const dir = arg(a, '--local-dir');
    const rawMonths = arg(a, '--months', '12');
    if (!vj || !out || !dir) { console.error('usage: --verify-json F --local-dir D --out F [--months 12]'); return 2; }
    if (!/^\d+$/.test(rawMonths)) { console.error('--months must be a whole number, 0 or more'); return 2; }
    const months = Number(rawMonths);
    const statOf = p => { try { const s = lstatSync(join(dir, p)); return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null; } catch { return null; } };
    const list = candidates(JSON.parse(readFileSync(vj, 'utf8')), { months, statOf });
    writePrivate(out, list);
    console.log(JSON.stringify({ candidates: list.length, bytes: list.reduce((s, r) => s + r.size, 0), listWrittenTo: 'private file', deleted: 0 }));
    return 0;
  });
}

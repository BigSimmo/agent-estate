// B13 K5 (F221): LIST ONLY. From copy-verify per-file results, list local files older than N months
// that already have a verified cloud copy. This tool has no delete path by design (a test enforces it);
// removing anything needs the owner's typed words and a separate step.
// Usage: node retention-list.mjs --verify-json F [--months 12] --out F
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { arg, writePrivate } from './listing.mjs';

export function candidates(rows, { months = 12, now = Date.now() } = {}) {
  const cutoff = new Date(now); cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  return rows.filter(r => r.status === 'verified' && typeof r.mtimeMs === 'number' && r.mtimeMs < cutoff.getTime())
    .map(r => ({ path: r.path, size: r.size, modified: new Date(r.mtimeMs).toISOString() }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const a = process.argv.slice(2);
  const vj = arg(a, '--verify-json'); const out = arg(a, '--out');
  if (!vj || !out) { console.error('usage: --verify-json F --out F [--months 12]'); process.exit(2); }
  const list = candidates(JSON.parse(readFileSync(vj, 'utf8')), { months: Number(arg(a, '--months', 12)) });
  writePrivate(out, list);
  console.log(JSON.stringify({ candidates: list.length, bytes: list.reduce((s, r) => s + r.size, 0), listWrittenTo: 'private file', deleted: 0 }));
}

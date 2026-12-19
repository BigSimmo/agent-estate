// Read-only dry run of docs/backup-retention.md. Prints what the policy would remove; deletes nothing.
// Input: JSON array of {name, createdAt, sha256?, drillPassed?}. Usage: node backup-retention-dryrun.mjs list.json [--keep 7,4,3]
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const day = d => d.toISOString().slice(0, 10);
const week = d => { const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); const w = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - w + 3); const y = t.getUTCFullYear(); const j = new Date(Date.UTC(y, 0, 4)); return `${y}-W${String(1 + Math.round((t - j) / 6048e5 + ((j.getUTCDay() + 6) % 7 - 3) / 7)).padStart(2, '0')}`; };
const month = d => d.toISOString().slice(0, 7);

export function plan(items, { daily = 7, weekly = 4, monthly = 3, now = Date.now() } = {}) {
  const rows = items.map(i => ({ ...i, t: new Date(i.createdAt) })).sort((a, b) => b.t - a.t);
  const keep = new Map(); // name -> reason
  const mark = (r, why) => { if (!keep.has(r.name)) keep.set(r.name, why); };
  for (const [fn, n, tag] of [[day, daily, 'daily'], [week, weekly, 'weekly'], [month, monthly, 'monthly']]) {
    const seen = new Set();
    for (const r of rows) { const k = fn(r.t); if (!seen.has(k) && seen.size < n) { seen.add(k); mark(r, tag); } }
  }
  const drilled = rows.find(r => r.drillPassed); if (drilled) mark(drilled, 'newest drill-passed');
  if (rows[0]) mark(rows[0], 'newest');
  // Rule 2: exact duplicates (same sha256 and size) keep only the oldest upload.
  const byHash = new Map();
  for (const r of rows) if (r.sha256) (byHash.get(`${r.sha256}:${r.size ?? ''}`) ?? byHash.set(`${r.sha256}:${r.size ?? ''}`, []).get(`${r.sha256}:${r.size ?? ''}`)).push(r);
  const dupes = new Set();
  for (const g of byHash.values()) if (g.length > 1) { const oldest = g[g.length - 1]; for (const r of g) if (r !== oldest) dupes.add(r.name); mark(oldest, keep.get(oldest.name) ?? 'oldest duplicate'); }
  const remove = rows.filter(r => (dupes.has(r.name) && !r.drillPassed) || !keep.has(r.name))
    .map(r => ({ name: r.name, createdAt: r.createdAt, sha256: r.sha256 ?? null, rule: dupes.has(r.name) ? 'rule 2: exact duplicate' : 'outside 7/4/3' }));
  return { keep: rows.filter(r => !remove.some(x => x.name === r.name)).map(r => ({ name: r.name, why: keep.get(r.name) ?? 'kept' })), remove };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = plan(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  console.log(JSON.stringify(out, null, 2));
}

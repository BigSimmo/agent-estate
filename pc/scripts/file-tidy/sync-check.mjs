// B16 L2 (F181): weekly two-way check of PC copies against cloud copies.
// For each pair in a local config (outside git) it compares the PC folder with the cloud copy by path,
// size AND md5, in both directions (copy-verify's bidirectional compare), and writes one counts-only
// JSON report per run. It never modifies, moves or deletes any compared file. stdout is counts only;
// pair labels are chosen by the owner, file names never appear anywhere. Errors print a code only.
// Config: {"pairs":[{"name":"label","pc":"<folder>","cloud":"<folder, or JSON listing file>"}]}
//   default: %LOCALAPPDATA%\file-tidy\sync-check.json (Windows) or ~/.config/file-tidy/sync-check.json
//   `cloud` is a folder (e.g. a synced cloud-drive folder) or a JSON array of {path|name,size,md5|md5Checksum}.
// Usage: node sync-check.mjs [--config F] [--reports-dir D]
// Exit: 0 no differences, 1 differences found, 2 bad or missing config, 3 error.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { arg, runCli } from './listing.mjs';
import { compare, localListing } from './copy-verify.mjs';

export function defaultConfigPath(env = process.env, platform = process.platform, home = homedir()) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'file-tidy', 'sync-check.json');
  return join(home, '.config', 'file-tidy', 'sync-check.json');
}

export function loadPairs(file) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const pairs = cfg?.pairs;
  if (!Array.isArray(pairs) || pairs.length === 0) throw Object.assign(new Error('no pairs'), { code: 'BAD_CONFIG' });
  const names = new Set();
  for (const p of pairs) {
    if (!p || ![p.name, p.pc, p.cloud].every(v => typeof v === 'string' && v.trim()) || names.has(p.name)) {
      throw Object.assign(new Error('bad pair'), { code: 'BAD_CONFIG' });
    }
    names.add(p.name);
  }
  return pairs;
}

async function cloudListing(cloud) {
  if (statSync(cloud).isDirectory()) return localListing(cloud);
  const rows = JSON.parse(readFileSync(cloud, 'utf8'));
  if (!Array.isArray(rows)) throw Object.assign(new Error('not an array'), { code: 'BAD_LISTING' });
  return rows;
}

export async function checkPair(pair) {
  try {
    const pc = await localListing(pair.pc);
    const cloud = await cloudListing(pair.cloud);
    if (pc.length === 0 || cloud.length === 0) return { name: pair.name, status: 'empty-input', counts: {}, gaps: 0, remoteOnly: 0, total: 0 };
    const out = compare(pc, cloud, { bidirectional: true });
    const remoteOnly = out.counts['remote-only'] ?? 0;
    return { name: pair.name, status: out.gaps === 0 && remoteOnly === 0 ? 'in-sync' : 'differences', counts: out.counts, gaps: out.gaps, remoteOnly, total: out.total };
  } catch (e) {
    return { name: pair.name, status: 'error', error: String(e?.code ?? e?.name ?? 'unknown'), counts: {}, gaps: 0, remoteOnly: 0, total: 0 };
  }
}

export async function runSyncCheck(pairs, { reportsDir, now = new Date() } = {}) {
  const results = [];
  for (const p of pairs) results.push(await checkPair(p));
  const bad = results.some(r => r.status === 'differences');
  const err = results.some(r => r.status === 'error' || r.status === 'empty-input');
  const report = { check: 'sync-check', ranAt: now.toISOString(), status: bad ? 'DIFFERENCES' : err ? 'ERROR' : 'IN-SYNC', pairs: results };
  let reportFile = null;
  if (reportsDir) {
    // Reports never go inside a compared folder (resolved paths), and never overwrite an existing file.
    const realOf = p => { let cur = resolve(p); const tail = []; while (!existsSync(cur)) { const up = dirname(cur); if (up === cur) break; tail.unshift(cur.slice(up.length).replace(/^[\\/]/, '')); cur = up; } return join(realpathSync(cur), ...tail); };
    // Component-wise: a child folder named "..x" is still inside. Windows paths compare case-insensitively.
    const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p);
    const within = (root, p) => { const rel = relative(norm(root), norm(p)); return rel === '' || (rel.split(/[\\/]/)[0] !== '..' && !isAbsolute(rel)); };
    const target = realOf(reportsDir);
    for (const p of pairs) for (const root of [p.pc, p.cloud]) {
      // Missing roots are checked too (by their nearest existing ancestor), so a report can never create one.
      if (typeof root === 'string' && root.trim() && within(realOf(root), target)) throw new Error('reports-dir-inside-compared-folder');
    }
    mkdirSync(reportsDir, { recursive: true });
    reportFile = join(reportsDir, `sync-check-${now.toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(reportFile, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
    try { chmodSync(reportFile, 0o600); } catch { /* Windows: profile ACLs apply */ }
  }
  return { report, reportFile, exitCode: bad ? 1 : err ? 3 : 0 };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(async () => {
    const a = process.argv.slice(2);
    const config = arg(a, '--config', defaultConfigPath());
    if (!existsSync(config)) { console.error('no config file: create one from sync-check.example.json'); return 2; }
    let pairs;
    try { pairs = loadPairs(config); } catch { console.error('bad config: expected {"pairs":[{"name","pc","cloud"}]}'); return 2; }
    const reportsDir = arg(a, '--reports-dir', join(dirname(config), 'reports'));
    const { report, exitCode } = await runSyncCheck(pairs, { reportsDir });
    console.log(JSON.stringify({ status: report.status, pairs: report.pairs.map(({ name, status, gaps, remoteOnly, total }) => ({ name, status, gaps, remoteOnly, total })), reportsDir: 'private folder' }, null, 2));
    return exitCode;
  });
}

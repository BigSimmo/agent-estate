#!/usr/bin/env node
// Backup gate runner: proves each backup FORMAT can be restored and opened, using made-up data only.
//
// Kind interface (one file per kind in ./kinds/<name>.mjs; files named test-*.mjs are ignored):
//   export async function check({ tmpDir })
//     -> { kind, ok, files, msElapsed, skipped?, reason? }
//   - tmpDir is a fresh empty directory the runner deletes afterwards; build everything (keys, fake data) there.
//   - Never throw for "tool missing": return { ok: true, skipped: true, reason }.
//   - Never read real backups, real keys, secrets or the network.
//   - Running a kind file directly prints its JSON result.
// The runner turns a throw into { kind:<file basename>, ok:false, reason } and enforces a per-kind timeout.
//
// Usage: node run.mjs [--only a,b] [--out FILE] [--strict] [--timeout-ms N] [--kinds-dir DIR]
// Prints one JSON line {checkedAt, ok, passed, failed, skipped, kinds}; exit 0 if ok else 1.
// ok = no failures (and, with --strict, no skipped kinds).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function runGate({ kindsDir = path.join(HERE, 'kinds'), only, strict = false, timeoutMs = 120000 } = {}) {
  let names = fs.readdirSync(kindsDir).filter((f) => f.endsWith('.mjs') && !f.startsWith('test-')).map((f) => f.slice(0, -4)).sort();
  if (only?.length) names = names.filter((n) => only.includes(n));
  const kinds = [];
  for (const name of names) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `backup-gate-${name}-`));
    const t0 = Date.now();
    let timer;
    try {
      const { check } = await import(pathToFileURL(path.join(kindsDir, name + '.mjs')).href);
      const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs); });
      const r = await Promise.race([check({ tmpDir }), timeout]);
      kinds.push({ ...r, kind: r.kind || name });
    } catch (e) {
      kinds.push({ kind: name, ok: false, files: 0, msElapsed: Date.now() - t0, reason: String(e?.message ?? e) });
    } finally {
      clearTimeout(timer);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  const skipped = kinds.filter((k) => k.skipped).length;
  const failed = kinds.filter((k) => !k.ok && !k.skipped).length;
  return {
    checkedAt: new Date().toISOString(),
    ok: failed === 0 && !(strict && skipped > 0),
    passed: kinds.length - failed - skipped, failed, skipped, kinds,
  };
}

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--strict') o.strict = true;
    else if (a[i] === '--only') o.only = a[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a[i] === '--out') o.out = a[++i];
    else if (a[i] === '--timeout-ms') o.timeoutMs = Number(a[++i]);
    else if (a[i] === '--kinds-dir') o.kindsDir = path.resolve(a[++i]);
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { out, ...opts } = parseArgs(process.argv.slice(2));
  const report = await runGate(opts);
  const json = JSON.stringify(report);
  if (out) fs.writeFileSync(out, json + '\n');
  console.log(json);
  process.exit(report.ok ? 0 : 1);
}

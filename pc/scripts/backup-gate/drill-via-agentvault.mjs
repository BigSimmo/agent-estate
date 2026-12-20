#!/usr/bin/env node
// Monthly real drill: fetch the newest backup of each kind, restore it with real-drill.mjs, write one receipt, clean up.
//
//   node drill-via-agentvault.mjs --config FILE --out RECEIPT [--only a,b] [--post https://URL]
//
// Everything specific to the PC (vault items, launcher, folders) comes from --config, which lives OUTSIDE this repo.
// See monthly-drill.example.json. Keys are injected by agentvault into one child process per kind; this process never
// holds them. Results are read from each child's --out file, never from its output.
// Exit: 0 ok, 1 a kind failed or clean-up is incomplete, 2 bad arguments or config, 3 the post to the hub failed.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DRILL_KINDS, cleanUp, fetchLocal, newestFromListing, parseSha, sha256File } from './lib/drill-fetch.mjs';
import { vaultRun } from './lib/vault-run.mjs';
import { postJson, isPostUrl } from './lib/post.mjs';
import { realHubBody } from './real-drill.mjs';

const SELF = fileURLToPath(import.meta.url);
const REAL_DRILL = path.join(path.dirname(SELF), 'real-drill.mjs');
const KEY_VAR = { paperclip: 'DRILL_AGE_IDENTITY', hermes: 'DRILL_OCENC_PRIVATE_KEY', openclaw: 'DRILL_OCENC_PRIVATE_KEY', browsernode: 'DRILL_BROWSERNODE_PASSPHRASE' };
const REPORT_NAME = { wardflow: 'wardflow-bundle' }; // same names real-drill.mjs reports
const RESTORE_MS = 540000; // below agentvault's 600 s cap, so real-drill.mjs times out and wipes its own temp folder first
const COPY_MS = 900000;
const R2_VARS = ['R2_ENDPOINT_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isRef = (v) => isObj(v) && typeof v.item === 'string' && !!v.item;

// Returns a list of problems; empty means usable. Never repeats config values (they name vault items).
export function configProblems(c, { post = false } = {}) {
  if (!isObj(c)) return ['config must be a JSON object'];
  const p = [];
  if (!isObj(c.vault) || typeof c.vault.launcher !== 'string' || !isObj(c.vault.launcherEnv)) p.push('vault.launcher and vault.launcherEnv are required');
  if (typeof c.workRoot !== 'string' || !path.isAbsolute(c.workRoot)) p.push('workRoot must be an absolute folder');
  if (!isObj(c.sources) || !Object.keys(c.sources).length) return [...p, 'sources is required'];
  for (const [kind, s] of Object.entries(c.sources)) {
    if (!DRILL_KINDS.includes(kind)) { p.push('sources has an unknown kind'); continue; }
    if (s?.type === 'r2') {
      if (typeof s.bucket !== 'string' || typeof s.prefix !== 'string') p.push(`sources.${kind} needs bucket and prefix`);
      for (const v of R2_VARS) if (!isRef(c.r2Env?.[v])) p.push(`r2Env.${v} is required`);
    } else if (!['folder', 'dated-folders'].includes(s?.type) || typeof s.dir !== 'string') p.push(`sources.${kind} needs a type and dir`);
    if (KEY_VAR[kind] && !isRef(c.keys?.[KEY_VAR[kind]])) p.push(`keys.${KEY_VAR[kind]} is required`);
  }
  if (post && !isRef(c.keys?.EDGE_HUB_TOKEN)) p.push('keys.EDGE_HUB_TOKEN is required with --post');
  return [...new Set(p)];
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell literal
const nodeCommand = (args, tmp) => `$env:TEMP=${q(tmp)}; $env:TMP=${q(tmp)}; & ${[process.execPath, ...args].map(q).join(' ')} | Out-Null; exit $LASTEXITCODE`;
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return undefined; } };

// Ward Flow needs no key, so it runs directly with the same limit.
function runDirect(args, tmp) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, TEMP: tmp, TMP: tmp }, stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, RESTORE_MS + 60000);
    child.on('error', () => { clearTimeout(timer); reject(new Error('restore failed')); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
}

export async function runMonthly(config, { only, log = () => {}, deps = {} } = {}) {
  const { vault = vaultRun, direct = runDirect, now = new Date() } = deps;
  const wanted = DRILL_KINDS.filter((k) => config.sources[k] && (!only || only.includes(k)));
  const root = path.join(config.workRoot, `monthly-${now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}Z`);
  const offpc = path.join(root, 'offpc'), tmp = path.join(root, 'tmp'), outDir = path.join(root, 'out');
  fs.mkdirSync(config.workRoot, { recursive: true });
  fs.mkdirSync(root); // must be new: everything inside is this run's own
  for (const d of [offpc, tmp, outDir]) fs.mkdirSync(d);
  const created = [], kindDirs = [], kinds = [];
  for (const kind of wanted) {
    const t0 = Date.now(), source = config.sources[kind], dir = path.join(offpc, kind);
    const entry = { kind: REPORT_NAME[kind] ?? kind, ok: false, files: 0, offPc: source.offPc === true, source: source.type === 'r2' ? 'r2' : 'folder' };
    fs.mkdirSync(dir); kindDirs.push(dir);
    const before = created.length;
    try {
      let got;
      if (source.type === 'r2') {
        const out = path.join(outDir, `${kind}-fetch.json`); created.push(out);
        const code = await vault(config.vault, { command: nodeCommand([SELF, '--child-fetch-r2', kind, source.bucket, source.prefix, dir, out], tmp), env: config.r2Env });
        // Anything in the folder was made by that child: it was new and empty a moment ago.
        for (const f of fs.readdirSync(dir)) created.push(path.join(dir, f));
        got = readJson(out);
        if (code !== 0 || !got?.name) throw new Error(got?.reason ?? 'fetch failed');
      } else got = await fetchLocal(kind, source, dir, created, COPY_MS);
      Object.assign(entry, { backup: got.name, sha256: got.sha256 });
      log(`${kind}: fetched`);
      const out = path.join(outDir, `${kind}.json`); created.push(out);
      const args = [REAL_DRILL, `--${kind}`, dir, '--apply', '--out', out, '--timeout-ms', String(RESTORE_MS)];
      if (KEY_VAR[kind]) await vault(config.vault, { command: nodeCommand(args, tmp), env: { [KEY_VAR[kind]]: config.keys[KEY_VAR[kind]] } });
      else await direct(args, tmp);
      const r = readJson(out)?.kinds?.find((k) => !k.skipped);
      if (!r) throw new Error('no result written');
      Object.assign(entry, { ok: r.ok === true, files: r.files, ...(r.reason && { reason: r.reason }) });
    } catch (e) {
      // A failed fetch may have left a partial file behind.
      for (const f of fs.readdirSync(dir)) if (!created.includes(path.join(dir, f))) created.push(path.join(dir, f));
      entry.reason = /^(timeout|vault |no backup found|checksum mismatch|fetch failed|no result written|restore failed)/.test(e?.message) ? e.message : 'fetch or restore failed';
    }
    entry.msElapsed = Date.now() - t0;
    kinds.push(entry);
    log(`${kind}: ${entry.ok ? 'ok' : 'FAILED ' + entry.reason}`);
    cleanUp(created.slice(before), [dir]); // free the space before the next kind; checked again at the end
  }
  const cleanupComplete = cleanUp(created, [...kindDirs, offpc, tmp, outDir, root]);
  const failed = kinds.filter((k) => !k.ok).length;
  return { checkedAt: new Date().toISOString(), ok: failed === 0 && kinds.length > 0 && cleanupComplete, passed: kinds.length - failed, failed, skipped: 0, cleanupComplete, ...(!cleanupComplete && { leftIn: root }), kinds };
}

// ---- child modes: run by agentvault with credentials in the environment ----
async function childFetchR2([kind, bucket, prefix, dir, out]) {
  const endpoint = /^https:\/\//.test(process.env.R2_ENDPOINT_URL ?? '') ? process.env.R2_ENDPOINT_URL : `https://${process.env.R2_ENDPOINT_URL}`;
  const env = { ...process.env, AWS_DEFAULT_REGION: 'auto', AWS_EC2_METADATA_DISABLED: 'true' };
  const aws = (...a) => {
    const r = spawnSync('aws', ['s3', ...a, '--endpoint-url', endpoint], { env, encoding: 'utf8', timeout: 480000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (r.error || r.status !== 0) throw new Error(`fetch failed (${a[0]})`); // never the CLI's own text
    return r.stdout;
  };
  let result;
  try {
    const best = newestFromListing(kind, aws('ls', `s3://${bucket}/${prefix}`));
    if (!best) throw new Error('no backup found');
    const file = path.join(dir, best.name);
    aws('cp', `s3://${bucket}/${prefix}${best.name}`, file, '--only-show-errors');
    if (fs.statSync(file).size !== best.bytes) throw new Error('fetch failed (size)');
    result = { name: best.name, sha256: 'none' };
    if (best.hasSha) {
      aws('cp', `s3://${bucket}/${prefix}${best.name}.sha256`, `${file}.sha256`, '--only-show-errors');
      if (parseSha(fs.readFileSync(`${file}.sha256`, 'utf8')) !== await sha256File(file)) throw new Error('checksum mismatch');
      result.sha256 = 'match';
    }
  } catch (e) { result = { reason: /^(no backup found|checksum mismatch|fetch failed)/.test(e.message) ? e.message : 'fetch failed' }; }
  fs.writeFileSync(out, JSON.stringify(result));
  return result.name ? 0 : 1;
}

async function childPost([url, receipt]) {
  return (await postJson(url, realHubBody(JSON.parse(fs.readFileSync(receipt, 'utf8'))))).ok ? 0 : 3;
}

function usage(msg) { console.error('drill-via-agentvault.mjs: ' + msg); process.exit(2); }

async function main(argv) {
  if (argv[0] === '--child-fetch-r2') return childFetchR2(argv.slice(1));
  if (argv[0] === '--child-post') return childPost(argv.slice(1));
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i], v = argv[i + 1];
    if (!['--config', '--out', '--only', '--post'].includes(k)) usage(`unknown argument ${k}`);
    if (v === undefined || v.startsWith('--')) usage(`${k} needs a value`);
    o[k.slice(2)] = v;
  }
  if (!o.config || !o.out) usage('--config and --out are required');
  if (o.post && !isPostUrl(o.post)) usage('--post needs an https URL');
  const only = o.only?.split(',');
  if (only?.some((k) => !DRILL_KINDS.includes(k))) usage('--only has an unknown kind');
  const config = readJson(o.config);
  const problems = configProblems(config, { post: !!o.post });
  if (problems.length) usage(`cannot use --config: ${problems.join('; ')}`);
  const out = path.resolve(o.out);
  const report = await runMonthly(config, { only, log: (s) => console.error(s) });
  fs.writeFileSync(out, JSON.stringify(report) + '\n');
  console.log(JSON.stringify(report));
  if (o.post) {
    let code; try { code = await vaultRun(config.vault, { command: nodeCommand([SELF, '--child-post', o.post, out], path.dirname(out)), env: { EDGE_HUB_TOKEN: config.keys.EDGE_HUB_TOKEN }, timeoutSec: 60 }); } catch { code = 3; }
    console.error(`post ${code === 0 ? 'stored' : 'FAILED'}`);
    if (code !== 0) return 3;
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exit(await main(process.argv.slice(2)));

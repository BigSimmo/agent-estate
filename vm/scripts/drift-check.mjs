#!/usr/bin/env node
// drift-check.mjs — Deterministic estate manifest generator, live-vs-manifest drift detector,
// and secret-free Edge Hub check-in reporter. Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node vm/scripts/drift-check.mjs --generate-manifest [--root <repoRoot>] [--out <file>]
//   node vm/scripts/drift-check.mjs --check --manifest <file> --live-root <dir>
//     [--fail-on-drift] [--json] [--report-hub] [--hub-url <url>] [--hub-key-file <file>] [--interval-min <n>]

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MANIFEST_SCHEMA = 'agent-estate-drift-manifest/v1';
export const CHECKIN_AGENT = 'paperclip-vm-drift';
export const DEFAULT_CHECKIN_KEY_FILE = '/run/paperclip-secrets/edge-hub-checkin.key';
const HUB_TIMEOUT_MS = 5000;
const DEFAULT_INTERVAL_MIN = 1440;

const LIVE_UNIT_DIR = 'etc/systemd/system';
const UNIT_RE = /^[^/]+\.(?:service|timer|socket)$/;
const DROPIN_RE = /^[^/]+\.(?:service|timer|socket)\.d\/[^/]+\.conf$/;
// Live units and drop-ins to watch. A bare service.d/ applies to every service. A whole *.d can be a symlink.
const LIVE_UNIT_RE = /^(?:paperclip[^/]*\.(?:service|timer|socket)|cloudflared\.service)(?:\.d(?:\/[^/]+\.conf)?)?$/;
const LIVE_TYPE_DROPIN_RE = /^(?:service|timer|socket)\.d(?:\/[^/]+\.conf)?$/;
const PATIENT_FILTER_FILES = ['patient-filter.mjs', 'sensitive-patterns.json'];

const isProgram = (name) => /^[^/]+\.mjs$/.test(name) && !name.endsWith('.test.mjs');
const isUnit = (name) => UNIT_RE.test(name) || DROPIN_RE.test(name);
const never = () => false;

// `copy` scopes are second or vendored copies that deploy-and-record.sh does not install. They are listed
// apart from `entries`, which it does read.
const SCOPES = [
  { repoDir: 'vm/services', liveDir: 'opt/paperclip/services', include: isProgram },
  { repoDir: 'vm/worker', liveDir: 'opt/paperclip/worker', include: isProgram },
  {
    repoDir: 'vm/systemd',
    liveDir: LIVE_UNIT_DIR,
    includeRepo: () => true,
    includeLive: (name) => LIVE_UNIT_RE.test(name) || LIVE_TYPE_DROPIN_RE.test(name),
  },
  { repoDir: 'vm/services', liveDir: LIVE_UNIT_DIR, includeRepo: isUnit, includeLive: never },
  { repoDir: 'vm/worker/systemd', liveDir: LIVE_UNIT_DIR, includeRepo: isUnit, includeLive: never },
  { repoDir: 'vm/scripts', liveDir: LIVE_UNIT_DIR, includeRepo: isUnit, includeLive: never },
  {
    repoDir: 'pc/worker/vendor',
    liveDir: 'opt/paperclip/services/vendor',
    include: (name) => PATIENT_FILTER_FILES.includes(name),
    copy: true,
  },
  {
    repoDir: 'vm/services',
    liveDir: 'opt/paperclip/worker',
    includeRepo: (name) => name === 'paperclip-lease-client.mjs',
    includeLive: never,
    copy: true,
  },
];

/** Sorted names in a directory, with the files inside each *.d drop-in directory as `name.d/file`. */
function listNames(absDir) {
  return fs.readdirSync(absDir)
    .flatMap((name) => {
      const abs = path.join(absDir, name);
      return name.endsWith('.d') && isRegularDir(abs) ? fs.readdirSync(abs).map((child) => `${name}/${child}`) : [name];
    })
    .sort();
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function isRegularDir(dirPath) {
  const st = lstatOrNull(dirPath);
  return Boolean(st && st.isDirectory());
}

/** Generate a deterministic, sorted SHA-256 manifest of the VM programs, units, drop-ins and patient filter. */
export function generateManifest(repoRoot) {
  const root = path.resolve(repoRoot);
  const entries = [];
  const copies = [];

  for (const scope of SCOPES) {
    const absDir = path.join(root, ...scope.repoDir.split('/'));
    if (!isRegularDir(absDir)) continue;
    const matcher = scope.includeRepo ?? scope.include;
    const names = listNames(absDir);
    for (const name of names) {
      if (!matcher(name)) continue;
      const absFile = path.join(absDir, name);
      const st = lstatOrNull(absFile);
      if (!st || !st.isFile()) continue;
      (scope.copy ? copies : entries).push({
        repoPath: path.posix.join(scope.repoDir, name),
        livePath: path.posix.join(scope.liveDir, name),
        sha256: sha256File(absFile),
      });
    }
  }

  for (const list of [entries, copies]) list.sort((a, b) => (a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0));
  return {
    schema: MANIFEST_SCHEMA,
    excludes: ['*.test.mjs'],
    entries,
    copies,
  };
}

function assertSafeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || relPath.includes('\\')) {
    throw new Error(`Invalid relative path in manifest: ${String(relPath)}`);
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe relative path in manifest: ${relPath}`);
  }
  return parts;
}

/** Compare live files under liveRoot against a manifest object. */
export function checkDrift({ manifest, liveRoot }) {
  if (!manifest || !Array.isArray(manifest.entries)) {
    throw new Error('Manifest is missing an entries array');
  }
  if (manifest.entries.length === 0) {
    throw new Error('Manifest is empty, so nothing would be checked');
  }
  const root = path.resolve(liveRoot);
  const knownLivePaths = new Set();
  const items = [];

  for (const entry of [...manifest.entries, ...(manifest.copies ?? [])]) {
    const liveParts = assertSafeRelPath(entry.livePath);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error(`Invalid sha256 for ${entry.livePath}`);
    }
    knownLivePaths.add(entry.livePath);
    const absLive = path.join(root, ...liveParts);
    const st = lstatOrNull(absLive);
    if (!st) {
      items.push({
        status: 'missing_live',
        repoPath: entry.repoPath ?? null,
        livePath: entry.livePath,
        expectedSha256: entry.sha256,
        actualSha256: null,
      });
      continue;
    }
    if (!st.isFile()) {
      items.push({
        status: 'drifted',
        repoPath: entry.repoPath ?? null,
        livePath: entry.livePath,
        expectedSha256: entry.sha256,
        actualSha256: null,
        reason: st.isSymbolicLink() ? 'symlink' : 'not_regular_file',
      });
      continue;
    }
    const actualSha256 = sha256File(absLive);
    items.push({
      status: actualSha256 === entry.sha256 ? 'identical' : 'drifted',
      repoPath: entry.repoPath ?? null,
      livePath: entry.livePath,
      expectedSha256: entry.sha256,
      actualSha256,
    });
  }

  for (const scope of SCOPES) {
    const absLiveDir = path.join(root, ...scope.liveDir.split('/'));
    if (!isRegularDir(absLiveDir)) continue;
    const matcher = scope.includeLive ?? scope.include;
    const names = listNames(absLiveDir);
    for (const name of names) {
      if (!matcher(name)) continue;
      const livePath = path.posix.join(scope.liveDir, name);
      if (knownLivePaths.has(livePath)) continue;
      const absLive = path.join(absLiveDir, name);
      const st = lstatOrNull(absLive);
      if (!st || st.isDirectory()) continue;
      items.push({
        status: 'live_only',
        repoPath: null,
        livePath,
        expectedSha256: null,
        actualSha256: st.isFile() ? sha256File(absLive) : null,
        ...(st.isFile() ? {} : { reason: st.isSymbolicLink() ? 'symlink' : 'not_regular_file' }),
      });
    }
  }

  items.sort((a, b) => (a.livePath < b.livePath ? -1 : a.livePath > b.livePath ? 1 : 0));

  const counts = { identical: 0, drifted: 0, live_only: 0, missing_live: 0 };
  for (const item of items) counts[item.status] += 1;
  const hasDrift = counts.drifted > 0 || counts.live_only > 0 || counts.missing_live > 0;

  return {
    schema: MANIFEST_SCHEMA,
    ok: !hasDrift,
    counts,
    items,
  };
}

function readKeyFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

/** Build a secret-free Edge Hub /api/checkin payload matching vm/worker/hub-checkin.mjs. */
export function buildHubCheckinPayload(result, { intervalMin = DEFAULT_INTERVAL_MIN, nowMs = Date.now(), hostname = os.hostname() } = {}) {
  const c = result.counts;
  const hasDrift = !result.ok;
  const clampedInterval = Math.min(1440, Math.max(1, Math.round(Number(intervalMin) || DEFAULT_INTERVAL_MIN)));
  const safeHost = String(hostname || 'unknown').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63) || 'unknown';
  const note = `checked=${new Date(nowMs).toISOString()} ok=${c.identical} drifted=${c.drifted} live_only=${c.live_only} missing=${c.missing_live}`.slice(0, 200);
  return {
    agent: CHECKIN_AGENT,
    kind: 'service',
    status: hasDrift ? 'warn' : 'ok',
    interval_min: clampedInterval,
    lane: 'system',
    host: safeHost,
    note,
  };
}

function errorClassOf(err) {
  if (!err) return 'UNKNOWN';
  return err.name === 'TimeoutError' || err.name === 'AbortError' ? 'TIMEOUT' : 'EXCEPTION';
}

/** POST secret-free drift summary to Edge Hub /api/checkin (5s timeout, redirect: "error"). */
export async function postHubCheckin(result, {
  url,
  env = process.env,
  keyFile,
  intervalMin = DEFAULT_INTERVAL_MIN,
  fetchFn = globalThis.fetch,
  nowMs = Date.now(),
} = {}) {
  const targetUrl = String(url || env.EDGE_HUB_CHECKIN_URL || '').trim();
  const key = String(
    env.EDGE_HUB_CHECKIN_KEY ||
    env.EDGE_HUB_TOKEN ||
    readKeyFile(keyFile || env.EDGE_HUB_CHECKIN_KEY_FILE || DEFAULT_CHECKIN_KEY_FILE),
  ).trim();

  if (!targetUrl || !key) {
    return { sent: false, reason: 'missing_config' };
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { sent: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { sent: false, reason: 'invalid_protocol' };
  }

  const payload = buildHubCheckinPayload(result, { intervalMin, nowMs });
  try {
    const res = await fetchFn(parsed.href, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    await res.body?.cancel?.();
    if (!res.ok) return { sent: false, statusCode: res.status, errorClass: `HTTP_${res.status}` };
    return { sent: true, statusCode: res.status, status: payload.status };
  } catch (err) {
    return { sent: false, errorClass: errorClassOf(err) };
  }
}

function parseArgs(argv) {
  const opts = {
    generateManifest: false,
    check: false,
    root: '.',
    out: null,
    manifest: null,
    liveRoot: '/',
    failOnDrift: false,
    json: false,
    reportHub: false,
    hubUrl: null,
    hubKeyFile: null,
    intervalMin: DEFAULT_INTERVAL_MIN,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--generate-manifest': opts.generateManifest = true; break;
      case '--check': opts.check = true; break;
      case '--root': opts.root = next(); break;
      case '--out': opts.out = next(); break;
      case '--manifest': opts.manifest = next(); break;
      case '--live-root': opts.liveRoot = next(); break;
      case '--fail-on-drift': opts.failOnDrift = true; break;
      case '--json': opts.json = true; break;
      case '--report-hub': opts.reportHub = true; break;
      case '--hub-url': opts.hubUrl = next(); break;
      case '--hub-key-file': opts.hubKeyFile = next(); break;
      case '--interval-min': opts.intervalMin = Number(next()); break;
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function formatHuman(result, hubReport) {
  const lines = [];
  for (const item of result.items) {
    if (item.status === 'identical') continue;
    lines.push(`${item.status.toUpperCase()} ${item.livePath}`);
  }
  const c = result.counts;
  lines.push(
    `SUMMARY ok=${result.ok} identical=${c.identical} drifted=${c.drifted} live_only=${c.live_only} missing_live=${c.missing_live}`,
  );
  if (hubReport) {
    if (hubReport.sent) {
      lines.push(`HUB_CHECKIN sent=true status=${hubReport.status} http=${hubReport.statusCode}`);
    } else {
      lines.push(`HUB_CHECKIN sent=false reason=${hubReport.reason || hubReport.errorClass || 'unknown'}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`STOP: ${err.message}`);
    process.exit(2);
  }

  if (opts.generateManifest === opts.check) {
    console.error('STOP: specify exactly one of --generate-manifest or --check');
    process.exit(2);
  }

  if (opts.generateManifest) {
    const manifest = generateManifest(opts.root);
    if (manifest.entries.length === 0) {
      console.error(`STOP: no estate files found under ${opts.root}; refusing to write an empty manifest`);
      process.exit(2);
    }
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, json, 'utf8');
      console.log(`WROTE ${opts.out} (${manifest.entries.length} entries)`);
    } else {
      process.stdout.write(json);
    }
    return;
  }

  if (!opts.manifest) {
    console.error('STOP: --check requires --manifest <file>');
    process.exit(2);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
  } catch (err) {
    console.error(`STOP: failed to read manifest ${opts.manifest}: ${err.message}`);
    process.exit(2);
  }

  let result;
  try {
    result = checkDrift({ manifest, liveRoot: opts.liveRoot });
  } catch (err) {
    console.error(`STOP: drift check failed: ${err.message}`);
    process.exit(2);
  }

  let hubReport = null;
  if (opts.reportHub) {
    hubReport = await postHubCheckin(result, {
      url: opts.hubUrl,
      keyFile: opts.hubKeyFile,
      intervalMin: opts.intervalMin,
    });
    if (!hubReport.sent) {
      console.error(`WARN: Edge Hub check-in not sent (${hubReport.reason || hubReport.errorClass || 'unknown'})`);
    }
  }

  if (opts.json) {
    const payload = hubReport ? { ...result, hubReport } : result;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(formatHuman(result, hubReport));
  }

  if (!result.ok && opts.failOnDrift) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

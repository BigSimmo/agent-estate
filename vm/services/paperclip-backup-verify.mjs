#!/usr/bin/env node
// Multi-target backup freshness and SHA-256 sidecar verifier (F9).
// Checks R2, Google Drive, and PC mirror targets from fixture directories, a JSON manifest, or env defaults.
// Zero external dependencies; optional --report-hub posts a secret-free summary to Edge Hub /api/checkin.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAX_AGE_HOURS = 26;
export const DEFAULT_MIN_BYTES = 1;
export const DEFAULT_CHECKIN_KEY_FILE = '/run/paperclip-secrets/edge-hub-checkin.key';
export const HUB_AGENT_ID = 'paperclip-backup-verify';
const HUB_TIMEOUT_MS = 5000;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const DEFAULT_ARTIFACT_PATTERN = /\.(?:age|enc|tar\.gz|zip|pgdump|bak)$/i;
const SIDECAR_SUFFIX = /\.(?:sha256|sha256sum)$/i;

class InputError extends Error {}

function readKeyFile(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function safeHost() {
  return os.hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63) || 'unknown';
}

function errorClassOf(err) {
  if (!err) return 'ERROR';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'TIMEOUT';
  return 'EXCEPTION';
}

/** Parse standard `<hex>  <filename>` / `<hex> *<filename>` / bare `<hex>` sidecar text. */
export function parseSha256Sidecar(text) {
  const firstLine = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!firstLine) return null;
  const full = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(firstLine);
  if (full) return { hash: full[1].toLowerCase(), filename: full[2].trim() };
  if (/^[0-9a-fA-F]{64}$/.test(firstLine)) return { hash: firstLine.toLowerCase(), filename: null };
  return null;
}

function hashesEqual(a, b) {
  if (!HEX_SHA256.test(a) || !HEX_SHA256.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function compilePattern(pattern) {
  if (!pattern) return DEFAULT_ARTIFACT_PATTERN;
  if (pattern instanceof RegExp) return pattern;
  if (typeof pattern !== 'string') throw new InputError('target pattern must be a string');
  return new RegExp(pattern, 'i');
}

function pickNewestFromDir(dir, pattern) {
  if (!dir || !existsSync(dir)) return { missingDir: true, candidate: null };
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { missingDir: true, candidate: null };
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.startsWith('.') || SIDECAR_SUFFIX.test(name) || name.endsWith('.tmp')) continue;
    if (!pattern.test(name)) continue;
    const filePath = path.join(dir, name);
    let st;
    try { st = statSync(filePath); } catch { continue; }
    candidates.push({ name, filePath, sizeBytes: st.size, mtimeMs: st.mtimeMs });
  }
  if (!candidates.length) return { missingDir: false, candidate: null };
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  return { missingDir: false, candidate: candidates[0] };
}

function pickNewestFromManifestArtifacts(artifacts, baseDir) {
  if (!Array.isArray(artifacts) || !artifacts.length) return null;
  const resolved = artifacts.map((item) => {
    const rawPath = item.path ? (path.isAbsolute(item.path) ? item.path : path.resolve(baseDir, item.path)) : null;
    const name = item.name || (rawPath ? path.basename(rawPath) : 'artifact');
    let sizeBytes = Number.isFinite(item.sizeBytes) ? item.sizeBytes : (Number.isFinite(item.size) ? item.size : null);
    let mtimeMs = Number.isFinite(item.mtimeMs) ? item.mtimeMs : (typeof item.mtime === 'string' ? Date.parse(item.mtime) : NaN);
    if (rawPath && existsSync(rawPath)) {
      const st = statSync(rawPath);
      if (sizeBytes === null) sizeBytes = st.size;
      if (!Number.isFinite(mtimeMs)) mtimeMs = st.mtimeMs;
    }
    const sidecarPath = item.sidecarPath
      ? (path.isAbsolute(item.sidecarPath) ? item.sidecarPath : path.resolve(baseDir, item.sidecarPath))
      : (rawPath ? `${rawPath}.sha256` : null);
    return { name, filePath: rawPath, sizeBytes, mtimeMs, sha256: item.sha256 ?? null, sidecarPath, sidecarText: item.sidecarText ?? null };
  }).filter((item) => Number.isFinite(item.mtimeMs) || item.filePath || item.sizeBytes !== null);
  if (!resolved.length) return null;
  resolved.sort((a, b) => ((b.mtimeMs || 0) - (a.mtimeMs || 0)) || b.name.localeCompare(a.name));
  return resolved[0];
}

export async function verifyTarget(target, { nowMs = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS, minBytes = DEFAULT_MIN_BYTES, baseDir = process.cwd() } = {}) {
  const name = String(target.name || 'unnamed');
  const required = target.required !== false;
  const targetMaxAgeHours = Number.isFinite(target.maxAgeHours) && target.maxAgeHours > 0 ? target.maxAgeHours : maxAgeHours;
  const targetMinBytes = Number.isInteger(target.minBytes) && target.minBytes >= 1 ? target.minBytes : minBytes;
  const maxAgeMs = targetMaxAgeHours * 3600_000;

  let candidate = null;
  if (Array.isArray(target.artifacts)) {
    candidate = pickNewestFromManifestArtifacts(target.artifacts, baseDir);
  } else {
    const dir = target.dir ? (path.isAbsolute(target.dir) ? target.dir : path.resolve(baseDir, target.dir)) : null;
    const pattern = compilePattern(target.pattern);
    candidate = pickNewestFromDir(dir, pattern).candidate;
  }

  const base = { name, required, status: 'missing', artifact: null, sizeBytes: null, minBytes: targetMinBytes,
    ageHours: null, maxAgeHours: targetMaxAgeHours, sidecarPresent: false, hashMatch: null };

  if (!candidate) return base;

  const sizeBytes = Number.isFinite(candidate.sizeBytes) ? candidate.sizeBytes : null;
  const mtimeMs = Number.isFinite(candidate.mtimeMs) ? candidate.mtimeMs : NaN;
  const ageHours = Number.isFinite(mtimeMs) ? Math.max(0, (nowMs - mtimeMs) / 3600_000) : null;
  const out = {
    ...base,
    artifact: candidate.name,
    sizeBytes,
    ageHours: ageHours === null ? null : Number(ageHours.toFixed(2)),
  };

  if (sizeBytes === null || sizeBytes < targetMinBytes) {
    return { ...out, status: 'too_small' };
  }

  // Sidecar inspection still runs when stale so diagnostics capture full state.
  let sidecarText = candidate.sidecarText ?? null;
  if (sidecarText === null) {
    const sidecarPath = candidate.sidecarPath || (candidate.filePath ? `${candidate.filePath}.sha256` : null);
    if (sidecarPath && existsSync(sidecarPath)) {
      try { sidecarText = readFileSync(sidecarPath, 'utf8'); } catch { sidecarText = null; }
    }
  }
  out.sidecarPresent = sidecarText !== null;

  const isStale = !Number.isFinite(mtimeMs) || (nowMs - mtimeMs) > maxAgeMs;
  if (isStale) {
    return { ...out, status: 'stale' };
  }
  if (!out.sidecarPresent) {
    return { ...out, status: 'missing_sidecar' };
  }

  const parsed = parseSha256Sidecar(sidecarText);
  if (!parsed) {
    return { ...out, status: 'hash_mismatch', hashMatch: false };
  }
  if (parsed.filename !== null && path.basename(parsed.filename) !== candidate.name) {
    return { ...out, status: 'hash_mismatch', hashMatch: false };
  }

  let actualHash = null;
  if (candidate.filePath) {
    if (existsSync(candidate.filePath)) {
      try { actualHash = await sha256File(candidate.filePath); } catch { actualHash = null; }
    }
  } else if (typeof candidate.sha256 === 'string') {
    actualHash = candidate.sha256.trim().toLowerCase();
  }
  if (!actualHash || !hashesEqual(actualHash, parsed.hash)) {
    return { ...out, status: 'hash_mismatch', hashMatch: false };
  }

  return { ...out, status: 'ok', hashMatch: true };
}

export async function verifyBackups({ targets, nowMs = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS, minBytes = DEFAULT_MIN_BYTES, baseDir = process.cwd() }) {
  const results = [];
  for (const target of targets) {
    results.push(await verifyTarget(target, { nowMs, maxAgeHours, minBytes, baseDir }));
  }
  const ok = results.length > 0 && results.every((r) => !r.required || r.status === 'ok');
  return {
    ok,
    checkedAt: new Date(nowMs).toISOString(),
    maxAgeHours,
    minBytes,
    targets: results,
  };
}

export function buildHubNote(report) {
  const parts = report.targets.map((t) => `${t.name}=${t.status}`);
  return `${parts.join(' ')} maxAgeH=${report.maxAgeHours}`.slice(0, 200);
}

export async function reportHub(report, { env = process.env, fetchFn = globalThis.fetch, keyFile } = {}) {
  const url = String(env.EDGE_HUB_CHECKIN_URL || '').trim();
  const key = String(env.EDGE_HUB_CHECKIN_KEY || readKeyFile(keyFile ?? env.EDGE_HUB_CHECKIN_KEY_FILE ?? DEFAULT_CHECKIN_KEY_FILE)).trim();
  if (!url || !key) return { sent: false, reason: 'unconfigured' };
  const payload = {
    agent: HUB_AGENT_ID,
    kind: 'service',
    status: report.ok ? 'ok' : 'fail',
    lane: 'system',
    interval_min: 1440,
    host: safeHost(),
    note: buildHubNote(report),
  };
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    await res.body?.cancel?.();
    if (!res.ok) return { sent: false, reason: `HTTP_${res.status}` };
    return { sent: true, status: res.status };
  } catch (err) {
    return { sent: false, reason: errorClassOf(err) };
  }
}

export function defaultTargetsFromEnv(env = process.env) {
  return [
    { name: 'r2', dir: env.BACKUP_VERIFY_R2_DIR || '/var/backups/paperclip/r2/daily', required: true },
    { name: 'drive', dir: env.BACKUP_VERIFY_DRIVE_DIR || '/var/backups/paperclip/drive', required: true },
    { name: 'pc_mirror', dir: env.BACKUP_VERIFY_PC_MIRROR_DIR || '/var/backups/paperclip/pc-mirror/daily', required: true },
  ];
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    manifest: null,
    r2Dir: null,
    driveDir: null,
    pcMirrorDir: null,
    optionalPcMirror: false,
    maxAgeHours: env.BACKUP_VERIFY_MAX_AGE_HOURS ? Number(env.BACKUP_VERIFY_MAX_AGE_HOURS) : DEFAULT_MAX_AGE_HOURS,
    minBytes: env.BACKUP_VERIFY_MIN_BYTES ? Number(env.BACKUP_VERIFY_MIN_BYTES) : DEFAULT_MIN_BYTES,
    reportHub: false,
  };
  const valued = {
    '--manifest': 'manifest',
    '--r2-dir': 'r2Dir',
    '--drive-dir': 'driveDir',
    '--pc-mirror-dir': 'pcMirrorDir',
    '--max-age-hours': 'maxAgeHours',
    '--min-bytes': 'minBytes',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--report-hub') { opts.reportHub = true; continue; }
    if (a === '--optional-pc-mirror') { opts.optionalPcMirror = true; continue; }
    if (a === '--json') continue;
    const key = valued[a];
    if (!key) throw new InputError(`unknown argument: ${a}`);
    const val = argv[++i];
    if (val === undefined || val === '') throw new InputError(`${a} needs a value`);
    opts[key] = (key === 'maxAgeHours' || key === 'minBytes') ? Number(val) : val;
  }
  if (!Number.isFinite(opts.maxAgeHours) || opts.maxAgeHours <= 0) {
    throw new InputError('--max-age-hours must be a positive number');
  }
  if (!Number.isInteger(opts.minBytes) || opts.minBytes < 1) {
    throw new InputError('--min-bytes must be an integer >= 1');
  }
  return opts;
}

export function resolveTargets(opts, env = process.env) {
  if (opts.manifest) {
    const raw = JSON.parse(readFileSync(opts.manifest, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(raw?.targets) || raw.targets.length === 0) {
      throw new InputError('manifest must contain a non-empty targets array');
    }
    return { targets: raw.targets, baseDir: path.dirname(path.resolve(opts.manifest)) };
  }
  const explicit = [];
  if (opts.r2Dir) explicit.push({ name: 'r2', dir: opts.r2Dir, required: true });
  if (opts.driveDir) explicit.push({ name: 'drive', dir: opts.driveDir, required: true });
  if (opts.pcMirrorDir) explicit.push({ name: 'pc_mirror', dir: opts.pcMirrorDir, required: !opts.optionalPcMirror });
  if (explicit.length > 0) return { targets: explicit, baseDir: process.cwd() };
  const defaults = defaultTargetsFromEnv(env);
  if (opts.optionalPcMirror) {
    for (const t of defaults) {
      if (t.name === 'pc_mirror') t.required = false;
    }
  }
  return { targets: defaults, baseDir: process.cwd() };
}

async function main() {
  let opts;
  let targetSpec;
  try {
    opts = parseArgs(process.argv.slice(2));
    targetSpec = resolveTargets(opts);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const report = await verifyBackups({
    targets: targetSpec.targets,
    maxAgeHours: opts.maxAgeHours,
    minBytes: opts.minBytes,
    baseDir: targetSpec.baseDir,
  });
  if (opts.reportHub) {
    report.hubCheckin = await reportHub(report);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

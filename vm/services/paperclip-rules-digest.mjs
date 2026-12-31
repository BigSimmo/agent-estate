#!/usr/bin/env node
// Keeps the Paperclip document `shared-rules` current with the rules the cloud pull installed
// (ai-rules core.md), so agents that cannot load the ai-rules repo can read the rules each run.
// Reads only the pull's receipt and core.md. Writes one issue document. No secrets in output.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC_KEY = 'shared-rules';
export const DEFAULT_RULES_DIR = '/opt/ai-rules';
export const DEFAULT_RECEIPT = '/var/lib/ai-rules-cloud/receipt.json';
const MARKER = /<!-- rules-sha256: ([0-9a-f]{64}) -->/;
const CHECKED = /, checked (\d{4}-\d\d-\d\dT[\d:]+Z)\./;
export const DEFAULT_MAX_CHECK_AGE_MIN = 120;
export const REFRESH_AFTER_MS = 12 * 3600_000;
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

class Refusal extends Error {}

// Receipt fields come from ai-rules scripts/cloud-rules-pull.sh: status, commit, installed_utc, checked_utc,
// files[] ({path, dest, sha256}; core.md has path "core.md").
export function readReceipt(file, read = readFileSync) {
  let r;
  try { r = JSON.parse(read(file, 'utf8')); } catch { throw new Refusal('receipt is missing or unparsable'); }
  if (!r || typeof r !== 'object' || !['installed', 'unchanged'].includes(r.status)) {
    throw new Refusal('receipt is not a successful install');
  }
  if (typeof r.commit !== 'string' || !/^[0-9a-f]{40}$/.test(r.commit)) throw new Refusal('receipt has no valid commit');
  for (const k of ['installed_utc', 'checked_utc']) {
    if (typeof r[k] !== 'string' || !Number.isFinite(Date.parse(r[k]))) throw new Refusal(`receipt has no valid ${k}`);
  }
  const entry = Array.isArray(r.files) ? r.files.find((f) => f && f.path === 'core.md') : null;
  if (!entry || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
    throw new Refusal('receipt has no sha256 for core.md');
  }
  return { commit: r.commit, installedUtc: r.installed_utc, checkedUtc: r.checked_utc, coreSha256: entry.sha256 };
}

export function buildBody({ commit, installedUtc, checkedUtc, coreSha256 }, core) {
  return `Shared rules for every agent. Source: ai-rules ${commit.slice(0, 7)}, installed ${iso(installedUtc)}, checked ${iso(checkedUtc)}. ` +
    "Read this at the start of every run and follow it. If the 'checked' time is more than 1 day old, say so in your report.\n\n" +
    `<!-- rules-sha256: ${coreSha256} -->\n\n${core.trimEnd()}\n`;
}

// Same rules, but rewrite when the stored header's checked time has fallen well behind the receipt's.
const isCurrent = (doc, receipt) => {
  if (doc?.body?.match(MARKER)?.[1] !== receipt.coreSha256) return false;
  const stored = Date.parse(doc.body.match(CHECKED)?.[1] ?? '');
  return Number.isFinite(stored) && Date.parse(receipt.checkedUtc) - stored <= REFRESH_AFTER_MS;
};

// A new rules version waiting out its trial is normal: nothing is installed yet, so there is nothing to publish.
// Only while the pull is still checking. An overdue wait has its own status and is refused like any other.
function waitingForTrial(file, read, maxMin, nowMs) {
  let r;
  try { r = JSON.parse(read(file, 'utf8')); } catch { return false; }
  const checked = r?.status === 'waiting-canary' && typeof r.checked_utc === 'string' ? Date.parse(r.checked_utc) : NaN;
  return nowMs - checked <= maxMin * 60_000;
}

export async function run({ env = process.env, fetcher = fetch, read = readFileSync, log = console.log, dryRun = false, now = Date.now } = {}) {
  const issueId = env.PAPERCLIP_RULES_ISSUE_ID;
  const key = env.PAPERCLIP_RULES_WRITER_KEY || env.PAPERCLIP_SWEEPER_WRITER_KEY;
  if (!issueId) throw new Refusal('PAPERCLIP_RULES_ISSUE_ID is required');
  if (!key && !dryRun) throw new Refusal('no writer key (PAPERCLIP_RULES_WRITER_KEY or PAPERCLIP_SWEEPER_WRITER_KEY)');
  const receiptFile = env.RULES_RECEIPT || DEFAULT_RECEIPT;
  const maxMin = Number(env.RULES_MAX_CHECK_AGE_MIN) > 0 ? Number(env.RULES_MAX_CHECK_AGE_MIN) : DEFAULT_MAX_CHECK_AGE_MIN;
  if (waitingForTrial(receiptFile, read, maxMin, now())) { log('waiting for the rules trial; nothing published'); return 'waiting'; }
  const receipt = readReceipt(receiptFile, read);
  let core;
  try { core = read(join(env.RULES_DIR || DEFAULT_RULES_DIR, 'core.md'), 'utf8'); } catch { core = ''; }
  if (!core.trim()) throw new Refusal('core.md is missing or empty');
  if (sha256(core) !== receipt.coreSha256) {
    throw new Refusal('core.md does not match the receipt (install in progress or rolled back); not publishing');
  }
  if (now() - Date.parse(receipt.checkedUtc) > maxMin * 60_000) {
    throw new Refusal(`receipt was last checked ${iso(receipt.checkedUtc)}, more than ${maxMin} minutes ago; the rules pull may have stopped`);
  }
  const body = buildBody(receipt, core);
  if (dryRun) { log(body); return 'dry-run'; }

  const base = (env.PAPERCLIP_RULES_BASE_URL || 'http://127.0.0.1:3101').replace(/\/+$/, '');
  const url = `${base}/api/issues/${encodeURIComponent(issueId)}/documents/${DOC_KEY}`;
  const call = (method, payload) => fetcher(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${key}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const marked = (doc) => doc?.body?.match(MARKER)?.[1];

  const got = await call('GET');
  let baseRevisionId = null;
  if (got.status === 404) {
    // create: baseRevisionId stays null
  } else if (got.status === 200) {
    const doc = await got.json();
    if (isCurrent(doc, receipt)) { log('unchanged'); return 'unchanged'; }
    baseRevisionId = doc.latestRevisionId;
    if (!baseRevisionId) throw new Error('current document has no revision id');
  } else {
    throw new Error(`read failed (HTTP ${got.status})`);
  }
  const put = await call('PUT', { title: 'Shared rules', format: 'markdown', body,
    baseRevisionId });
  if (!put.ok) throw new Error(`write failed (HTTP ${put.status})`);
  const check = await call('GET');
  const saved = check.status === 200 ? await check.json() : null;
  if (marked(saved) !== receipt.coreSha256) throw new Error('write could not be verified');
  log(`updated to ${receipt.commit.slice(0, 7)}`);
  return 'updated';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run({ dryRun: process.argv.includes('--dry-run') }).catch((error) => {
    console.error(`rules-digest: ${error.message}`);
    process.exitCode = error instanceof Refusal ? 2 : 1;
  });
}

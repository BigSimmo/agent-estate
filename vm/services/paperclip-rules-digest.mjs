#!/usr/bin/env node
// Keeps the Paperclip document `shared-rules` current with the rules the cloud pull installed
// (ai-rules core.md), so agents that cannot load the ai-rules repo can read the rules each run.
// Reads only the pull's receipt and core.md. Writes one issue document. No secrets in output.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC_KEY = 'shared-rules';
export const DEFAULT_RULES_DIR = '/opt/ai-rules';
export const DEFAULT_RECEIPT = '/var/lib/ai-rules-cloud/receipt.json';
const MARKER = /<!-- rules-sha: ([0-9a-f]{40}) -->/;

class Refusal extends Error {}

// Receipt fields come from ai-rules scripts/cloud-rules-pull.sh: status, commit, installed_utc.
export function readReceipt(file, read = readFileSync) {
  let r;
  try { r = JSON.parse(read(file, 'utf8')); } catch { throw new Refusal('receipt is missing or unparsable'); }
  if (!r || typeof r !== 'object' || !['installed', 'unchanged'].includes(r.status)) {
    throw new Refusal('receipt is not a successful install');
  }
  if (typeof r.commit !== 'string' || !/^[0-9a-f]{40}$/.test(r.commit)) throw new Refusal('receipt has no valid commit');
  if (typeof r.installed_utc !== 'string' || !Number.isFinite(Date.parse(r.installed_utc))) {
    throw new Refusal('receipt has no valid installed_utc');
  }
  return { commit: r.commit, installedUtc: r.installed_utc };
}

export function buildBody({ commit, installedUtc }, core) {
  const when = new Date(installedUtc).toISOString().replace(/\.\d+Z$/, 'Z');
  return `Shared rules for every agent. Source: ai-rules ${commit.slice(0, 7)}, installed ${when}. ` +
    'Read this at the start of every run and follow it. If this header is more than 2 days old, say so in your report.\n\n' +
    `<!-- rules-sha: ${commit} -->\n\n${core.trimEnd()}\n`;
}

export async function run({ env = process.env, fetcher = fetch, read = readFileSync, log = console.log, dryRun = false } = {}) {
  const issueId = env.PAPERCLIP_RULES_ISSUE_ID;
  const key = env.PAPERCLIP_RULES_WRITER_KEY || env.PAPERCLIP_SWEEPER_WRITER_KEY;
  if (!issueId) throw new Refusal('PAPERCLIP_RULES_ISSUE_ID is required');
  if (!key && !dryRun) throw new Refusal('no writer key (PAPERCLIP_RULES_WRITER_KEY or PAPERCLIP_SWEEPER_WRITER_KEY)');
  const receipt = readReceipt(env.RULES_RECEIPT || DEFAULT_RECEIPT, read);
  let core;
  try { core = read(join(env.RULES_DIR || DEFAULT_RULES_DIR, 'core.md'), 'utf8'); } catch { core = ''; }
  if (!core.trim()) throw new Refusal('core.md is missing or empty');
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
  let baseRevisionId;
  if (got.status === 404) {
    // create: no baseRevisionId
  } else if (got.status === 200) {
    const doc = await got.json();
    if (marked(doc) === receipt.commit) { log('unchanged'); return 'unchanged'; }
    baseRevisionId = doc.latestRevisionId;
    if (!baseRevisionId) throw new Error('current document has no revision id');
  } else {
    throw new Error(`read failed (HTTP ${got.status})`);
  }
  const put = await call('PUT', { title: 'Shared rules', format: 'markdown', body,
    ...(baseRevisionId ? { baseRevisionId } : {}) });
  if (!put.ok) throw new Error(`write failed (HTTP ${put.status})`);
  const check = await call('GET');
  const saved = check.status === 200 ? await check.json() : null;
  if (marked(saved) !== receipt.commit) throw new Error('write could not be verified');
  log(`updated to ${receipt.commit.slice(0, 7)}`);
  return 'updated';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run({ dryRun: process.argv.includes('--dry-run') }).catch((error) => {
    console.error(`rules-digest: ${error.message}`);
    process.exitCode = error instanceof Refusal ? 2 : 1;
  });
}

#!/usr/bin/env node
// Paperclip Nightly Orphan Reconciler
// Stable dedup keys for unlinked BigSimmo/* PRs, failed Hermes jobs,
// Telegram `Task:` messages, and Crosswalk asks.
// Node 24 ESM, zero external deps.

import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readEstop } from './paperclip-ops-common.mjs';
import { checkPaperclipPhi, checkSecrets } from './paperclip-phi.mjs';

function sha256Short(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 16);
}

/**
 * Compute a stable, deterministic dedup key for each orphan source type.
 */
export function computeDedupKey(item) {
  if (!item || typeof item !== 'object') {
    throw new Error('Orphan item must be an object');
  }
  switch (item.kind) {
    case 'github_pr': {
      const repo = String(item.repo || '').trim().toLowerCase();
      if (!repo.startsWith('bigsimmo/')) {
        throw new Error(`Unsupported PR repo outside BigSimmo/*: ${item.repo}`);
      }
      const prNum = Number(item.prNumber);
      if (!Number.isInteger(prNum) || prNum <= 0) {
        throw new Error(`Invalid PR number: ${item.prNumber}`);
      }
      return `orphan:pr:${repo}#${prNum}:${sha256Short(`${repo}#${prNum}`)}`;
    }
    case 'hermes_job': {
      const jobId = String(item.jobId || '').trim();
      if (!jobId) throw new Error('hermes_job requires jobId');
      return `orphan:hermes-job:${jobId}:${sha256Short(`hermes-job:${jobId}`)}`;
    }
    case 'telegram_task': {
      const chatId = String(item.chatId || 'unknown').trim();
      const messageId = item.messageId ? String(item.messageId).trim() : null;
      const basis = messageId
        ? `${chatId}:${messageId}`
        : `${chatId}:${String(item.text || '').trim().toLowerCase()}`;
      return `orphan:telegram-task:${chatId}:${messageId || sha256Short(basis)}`;
    }
    case 'crosswalk_ask': {
      const askId = String(item.askId || '').trim();
      if (!askId) throw new Error('crosswalk_ask requires askId');
      return `orphan:crosswalk-ask:${askId}:${sha256Short(`crosswalk-ask:${askId}`)}`;
    }
    default:
      throw new Error(`Unknown orphan kind: ${item.kind}`);
  }
}

function normalizeOrphanToIssuePayload(item) {
  const dedupKey = computeDedupKey(item);
  let title = '';
  let description = '';
  if (item.kind === 'github_pr') {
    title = `[Orphan PR] ${item.repo}#${item.prNumber}: ${item.title || 'Unlinked PR'}`;
    description = `Unlinked BigSimmo/* PR ${item.url || ''}\n[dedup:${dedupKey}]`;
  } else if (item.kind === 'hermes_job') {
    title = `[Failed Hermes Job] ${item.jobName || item.jobId}`;
    description = `Hermes job ${item.jobId} failed: ${item.error || 'unknown'}\n[dedup:${dedupKey}]`;
  } else if (item.kind === 'telegram_task') {
    const cleanText = String(item.text || '').replace(/^Task:\s*/i, '').trim();
    title = `[Telegram Task] ${cleanText.slice(0, 80)}`;
    description = `${cleanText}\n[dedup:${dedupKey}]`;
  } else if (item.kind === 'crosswalk_ask') {
    title = `[Crosswalk Ask] ${item.title || item.askId}`;
    description = `${item.summary || ''}\n[dedup:${dedupKey}]`;
  }
  return {
    title,
    description,
    status: 'todo',
    metadata: { dedupKey, orphanKind: item.kind },
  };
}

function httpJson(host, port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request({ hostname: host, port, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // ignore
        }
        resolve({ statusCode: res.statusCode || 500, json, text });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function reconcileOrphans(orphans = [], options = {}) {
  const paperclipHost = options.paperclipHost ?? '127.0.0.1';
  const paperclipPort = options.paperclipPort ?? 3101;
  const companyId = options.companyId ?? process.env.PAPERCLIP_COMPANY_ID ?? '';
  const authToken =
    options.automationKey ??
    options.boardKey ??
    options.agentKey ??
    process.env.PAPERCLIP_AUTOMATION_KEY ??
    process.env.PAPERCLIP_BOARD_KEY ??
    'board-key';
  const headers = {
    authorization: `Bearer ${authToken}`,
    'x-paperclip-actor-role': options.actorRole ?? 'board',
  };

  let issuesRes =
    companyId && companyId !== 'default'
      ? await httpJson(
          paperclipHost,
          paperclipPort,
          'GET',
          `/api/companies/${encodeURIComponent(companyId)}/issues`,
          headers,
        )
      : null;
  const hasValidIssuesShape = (res) =>
    Boolean(res && res.statusCode < 400 && (Array.isArray(res.json) || Array.isArray(res.json?.issues)));
  if (!hasValidIssuesShape(issuesRes)) {
    issuesRes = await httpJson(paperclipHost, paperclipPort, 'GET', '/api/issues', headers);
  }
  const existingIssues = Array.isArray(issuesRes.json)
    ? issuesRes.json
    : Array.isArray(issuesRes.json?.issues)
      ? issuesRes.json.issues
      : [];

  const existingKeys = new Set();
  for (const issue of existingIssues) {
    if (issue?.metadata?.dedupKey) existingKeys.add(issue.metadata.dedupKey);
    if (issue?.dedupKey) existingKeys.add(issue.dedupKey);
    if (typeof issue?.description === 'string') {
      const m = issue.description.match(/\[dedup:([^\]]+)\]/);
      if (m) existingKeys.add(m[1]);
    }
  }

  const created = [];
  const skippedDuplicate = [];
  const blockedSafety = [];
  const writeErrors = [];

  for (const item of orphans) {
    if (item.kind === 'github_pr' && !String(item.repo || '').toLowerCase().startsWith('bigsimmo/')) {
      continue;
    }
    const payload = normalizeOrphanToIssuePayload(item);
    const dedupKey = payload.metadata.dedupKey;

    if (existingKeys.has(dedupKey)) {
      skippedDuplicate.push(dedupKey);
      continue;
    }

    const phi = checkPaperclipPhi(payload);
    const sec = checkSecrets(payload);
    if (phi.blocked || sec.blocked) {
      blockedSafety.push({ dedupKey, phi: phi.reasons, secrets: sec.reasons });
      continue;
    }

    const createRes = await httpJson(paperclipHost, paperclipPort, 'POST', '/api/issues', headers, payload);
    if (createRes.statusCode >= 200 && createRes.statusCode < 300) {
      existingKeys.add(dedupKey);
      created.push({ dedupKey, issueId: createRes.json?.id || null });
    } else {
      writeErrors.push({
        dedupKey,
        statusCode: createRes.statusCode,
        error: createRes.json?.error || createRes.text?.slice(0, 200) || 'request_failed',
      });
    }
  }

  return {
    existingCount: existingIssues.length,
    created,
    skippedDuplicate,
    blockedSafety,
    ...(writeErrors.length > 0 ? { writeErrors } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const queuePath = process.env.PAPERCLIP_ORPHAN_QUEUE_FILE || '/var/lib/paperclip-data/orphan-queue.json';
  const estop = readEstop();
  if (estop.active) {
    console.warn(JSON.stringify({ ok: true, skipped: 'estop_active', reason: estop.reason }));
    process.exit(0);
  }
  try {
    let orphans = [];
    if (existsSync(queuePath)) {
      const raw = readFileSync(queuePath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) orphans = parsed;
      }
    }
    const result = await reconcileOrphans(orphans, {
      companyId: process.env.PAPERCLIP_COMPANY_ID || '',
      automationKey: process.env.PAPERCLIP_AUTOMATION_KEY || process.env.PAPERCLIP_BOARD_KEY || '',
    });
    console.log(
      JSON.stringify({
        ok: true,
        existingCount: result.existingCount,
        created: result.created,
        skippedDuplicate: result.skippedDuplicate,
        blockedSafety: result.blockedSafety,
        ...(result.writeErrors ? { writeErrors: result.writeErrors } : {}),
      }),
    );
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  }
}

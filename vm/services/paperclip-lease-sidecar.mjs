#!/usr/bin/env node
// Paperclip Lease Sidecar (127.0.0.1:3102)
// Polls todo, in_review (PC participant), and queued agentWakeupRequests.
// Atomic lease checkout via paperclip-automation key, WIP limits, 60s heartbeat,
// 15-20m TTL, and 409/410 lease_revoked fencing. Node 24 ESM, zero external deps.

import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  WorkerKeyStore,
  bearerFrom,
  estopFile,
  readEstop,
  requireStrongSecret,
  writeEstop,
} from './paperclip-ops-common.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3102;
const DEFAULT_PAPERCLIP_HOST = '127.0.0.1';
const DEFAULT_PAPERCLIP_PORT = 3101;
const DEFAULT_TTL_MS = 18 * 60 * 1000; // 18m (within 15-20m)
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60 * 1000;
// Allow a second minute of polling on the same registration, never a second dispatch.
const DEFAULT_QUEUE_TTL_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_REMOTE_RUNS = 1024;
const MAX_REMOTE_RUN_FENCES = 16_384;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const QUEUE_UNCLAIMED = {
  status: 'failed', exitCode: 75, reason: 'queue_unclaimed',
  summary: 'queue_unclaimed: worker unavailable before claim',
};

export const DEFAULT_PC_AGENTS = new Set([
  'codex',
  'claude-cli',
  'antigravity',
  'grokbot',
  'hermes-local',
  'openclaw-local',
]);

// Agents the PC worker may execute when the cloud server creates the run (remote runs).
// Superset of DEFAULT_PC_AGENTS; the extra three are never self-claimed from todo.
export const REMOTE_RUN_PC_AGENTS = new Set([
  ...DEFAULT_PC_AGENTS,
  'claude-desktop',
  'hermes-cloud',
  'openclaw-cloud',
]);

// The two seats the VM cloud worker (vm/worker/paperclip-cloud-worker.mjs) runs. A worker whose key has
// profile "cloud" claims only these; every other worker is a PC worker.
export const CLOUD_RUN_AGENTS = new Set(['hermes-cloud', 'openclaw-cloud']);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    const fail = (statusCode, message) => {
      cleanup();
      req.pause();
      reject(Object.assign(new Error(message), { statusCode, closeConnection: true }));
    };
    const onData = (chunk) => {
      length += chunk.length;
      if (length > MAX_REQUEST_BODY_BYTES) fail(413, 'request body too large');
      else chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    };
    const onStop = () => fail(503, 'request interrupted');
    const timer = setTimeout(() => fail(408, 'request body deadline exceeded'), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onStop);
      req.off('data', onData).off('end', onEnd);
    };
    req.on('data', onData).once('end', onEnd).once('error', (err) => { cleanup(); reject(err); });
    if (signal.aborted) onStop();
    else signal.addEventListener('abort', onStop, { once: true });
  });
}

function requestJson(host, port, method, reqPath, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      { hostname: host, port, method, path: reqPath, headers: reqHeaders, signal },
      (res) => {
        const chunks = [];
        res.on('error', reject);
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
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function safeBearerMatch(authHeader, expectedToken) {
  if (!expectedToken) return false;
  const auth = String(authHeader || '');
  if (!auth.startsWith('Bearer ')) return false;
  const got = Buffer.from(auth.slice(7).trim());
  const exp = Buffer.from(expectedToken);
  return got.length === exp.length && timingSafeEqual(got, exp);
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mutationConfirmed(response) {
  return response && [200, 201, 204].includes(response.statusCode) &&
    (!response.text.trim() || isRecord(response.json)) && response.json?.ok !== false;
}

export class LeaseStore {
  constructor(stateFile = null) {
    this.stateFile = stateFile;
    this.hadExistingState = false;
    this.state = {
      activeLeases: {}, // leaseId -> lease
      revokedLeases: {}, // leaseId -> { reason, revokedAt }
      consumedWakeups: {}, // wakeupId -> timestamp
      legacyClaimHolds: Object.create(null), // issueId -> unresolved mutation (never a worker lease)
      remoteRunFences: Object.create(null), // run ID digest -> true or fixed-outcome metadata
    };
    if (this.stateFile) {
      try {
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (!isRecord(raw) || (Object.hasOwn(raw, 'remoteRunFences') && !isRecord(raw.remoteRunFences))) {
          throw new Error('invalid lease state');
        }
        for (const [key, fence] of Object.entries(raw.remoteRunFences || {})) {
          if (!isDigest(key) || (fence !== true &&
            !(isRecord(fence) && Object.keys(fence).length === 1 && isDigest(fence.queueUnclaimed)))) {
            throw new Error('invalid remote run fence');
          }
          this.state.remoteRunFences[key] = fence;
        }
        this.hadExistingState = true;
        this.state.activeLeases = raw.activeLeases || {};
        this.state.revokedLeases = raw.revokedLeases || {};
        this.state.consumedWakeups = raw.consumedWakeups || {};
        if (Object.hasOwn(raw, 'legacyClaimHolds') && !isRecord(raw.legacyClaimHolds)) {
          throw new Error('invalid legacy claim holds');
        }
        Object.assign(this.state.legacyClaimHolds, raw.legacyClaimHolds);
        // Carry legacy live lease IDs forward even if the leases are later revoked.
        for (const lease of Object.values(this.state.activeLeases)) {
          if (lease?.kind === 'remote_run' && typeof lease.runId === 'string' && lease.runId) {
            this.state.remoteRunFences[sha(lease.runId)] ??= true;
          }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw new Error('lease state unreadable; refusing to discard remote run fences');
      }
    }
  }

  persist() {
    if (!this.stateFile) return;
    const dir = path.dirname(this.stateFile);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    renameSync(tmp, this.stateFile);
  }

  saveRemoteRunFence(key, value) {
    const fences = this.state.remoteRunFences;
    const previous = fences[key];
    fences[key] = value;
    try {
      this.persist();
    } catch {
      if (previous === undefined) delete fences[key];
      else fences[key] = previous;
      return false;
    }
    return true;
  }

  getActiveLeases(now = Date.now()) {
    return Object.values(this.state.activeLeases).filter((l) => l.expiresAt > now);
  }

  hasActiveIssueLease(issueId, now = Date.now()) {
    return this.getActiveLeases(now).some((l) => l.issueId === issueId);
  }

  isWakeupConsumed(wakeupId) {
    return Boolean(this.state.consumedWakeups[wakeupId]);
  }

  markWakeupConsumed(wakeupId, now = Date.now()) {
    if (!wakeupId) return;
    this.state.consumedWakeups[wakeupId] = now;
    this.persist();
  }

  addLease(lease) {
    this.state.activeLeases[lease.leaseId] = lease;
    this.persist();
  }

  getLease(leaseId) {
    return this.state.activeLeases[leaseId] || null;
  }

  isRevoked(leaseId) {
    return Boolean(this.state.revokedLeases[leaseId]);
  }

  revokeLease(leaseId, reason = 'force_released') {
    const existing = this.state.activeLeases[leaseId];
    if (existing) {
      delete this.state.activeLeases[leaseId];
    }
    this.state.revokedLeases[leaseId] = {
      reason,
      revokedAt: Date.now(),
      issueId: existing?.issueId || null,
    };
    this.persist();
    return existing || null;
  }

  releaseLease(leaseId) {
    const existing = this.state.activeLeases[leaseId];
    if (existing) {
      delete this.state.activeLeases[leaseId];
      this.persist();
    }
    return existing || null;
  }

  touchLease(leaseId, ttlMs, now = Date.now()) {
    const lease = this.state.activeLeases[leaseId];
    if (!lease) return null;
    lease.lastHeartbeatAt = now;
    lease.expiresAt = now + ttlMs;
    this.persist();
    return lease;
  }
}

export function createLeaseSidecarServer(userOptions = {}) {
  const opts = {
    host: userOptions.host ?? DEFAULT_HOST,
    port: userOptions.port ?? DEFAULT_PORT,
    paperclipHost: userOptions.paperclipHost ?? DEFAULT_PAPERCLIP_HOST,
    paperclipPort: userOptions.paperclipPort ?? DEFAULT_PAPERCLIP_PORT,
    automationKey: userOptions.automationKey ?? process.env.PAPERCLIP_AUTOMATION_KEY ?? '',
    workerToken: userOptions.workerToken ?? process.env.PAPERCLIP_WORKER_TOKEN ?? '',
    // Optional expiry for the legacy shared worker token (ISO). Unset => no expiry (legacy behaviour).
    workerTokenExpiresAt:
      userOptions.workerTokenExpiresAt ?? process.env.PAPERCLIP_WORKER_TOKEN_EXPIRES_AT ?? '',
    // Set PAPERCLIP_WORKER_TOKEN_DISABLED=1 once every PC worker uses a per-agent key.
    workerTokenDisabled:
      userOptions.workerTokenDisabled ?? process.env.PAPERCLIP_WORKER_TOKEN_DISABLED === '1',
    workerKeys: userOptions.workerKeys ?? new WorkerKeyStore(userOptions.workerKeysFile),
    estopFile: userOptions.estopFile ?? estopFile(),
    companyId: userOptions.companyId ?? process.env.PAPERCLIP_COMPANY_ID ?? 'default',
    stateFile: userOptions.stateFile ?? null,
    maxRemoteRuns: userOptions.maxRemoteRuns ?? MAX_REMOTE_RUNS,
    maxRemoteRunFences: userOptions.maxRemoteRunFences ?? MAX_REMOTE_RUN_FENCES,
    ttlMs: userOptions.ttlMs ?? DEFAULT_TTL_MS,
    queueTtlMs: userOptions.queueTtlMs ?? DEFAULT_QUEUE_TTL_MS,
    requestTimeoutMs: userOptions.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    heartbeatIntervalMs: userOptions.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    pcAgents: userOptions.pcAgents ? new Set(userOptions.pcAgents) : DEFAULT_PC_AGENTS,
    remotePcAgents: userOptions.remotePcAgents
      ? new Set(userOptions.remotePcAgents)
      : userOptions.pcAgents ? new Set(userOptions.pcAgents) : REMOTE_RUN_PC_AGENTS,
    // Agents the cloud-profile worker may claim.
    cloudAgents: userOptions.cloudAgents ? new Set(userOptions.cloudAgents) : CLOUD_RUN_AGENTS,
    // Rollback switch (JOSA-560): while 1 (the default) a PC worker still claims the cloud seats too, exactly as
    // before the cloud worker existed. Set PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS=0 once the cloud worker is live, so
    // the PC worker no longer takes them. Setting it back to 1 is the whole rollback.
    pcClaimsCloudAgents:
      userOptions.pcClaimsCloudAgents ?? process.env.PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS !== '0',
    maxPcGlobalWip: userOptions.maxPcGlobalWip ?? 2,
    maxOpenclawLocalWip: userOptions.maxOpenclawLocalWip ?? 1,
    maxRepoWip: userOptions.maxRepoWip ?? 1,
    nowFn: userOptions.nowFn ?? (() => Date.now()),
    // Remote-run mode: Paperclip itself creates the heartbeat run (process adapter -> paperclip-remote-run.mjs
    // shim), the shim registers it here, and the PC worker executes it with that run's identity.
    // When on, the sidecar no longer self-claims todo issues (the server's run owns the checkout).
    remoteRunsOnly: userOptions.remoteRunsOnly ?? process.env.PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY === '1',
    verifyRunToken: userOptions.verifyRunToken ?? null,
  };
  // Raw env and worker results stay in memory. Only fixed outcomes can be reconstructed after eviction.
  const preferRecovery = new Set();
  const remoteRuns = new Map();
  const pendingRegistrations = new Map();
  const shutdown = new AbortController();
  let pollFence = new AbortController();
  const REMOTE_ENV_KEYS = /^PAPERCLIP_(RUN_ID|API_KEY|TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;
  const store = new LeaseStore(opts.stateFile);
  // profile ('cloud' | 'pc') -> { at, workerId } of the last poll, so /worker-leases/status shows who is listening.
  const lastPoll = {};

  function finishRun(rec, status, exitCode, summary) {
    clearTimeout(rec.queueTimer);
    rec.queueFence.abort();
    delete rec.env;
    Object.assign(rec, { status, exitCode, summary });
  }

  function expireQueued(rec, now = opts.nowFn()) {
    if (remoteRuns.get(rec.runId) === rec && rec.status === 'queued' && rec.queueDeadline <= now) {
      rec.reason = QUEUE_UNCLAIMED.reason;
      finishRun(rec, QUEUE_UNCLAIMED.status, QUEUE_UNCLAIMED.exitCode, QUEUE_UNCLAIMED.summary);
      if (opts.stateFile && store.saveRemoteRunFence(sha(rec.runId), { queueUnclaimed: rec.tokenHash })) {
        remoteRuns.delete(rec.runId);
      }
    }
  }

  function getRemoteRun(runId) {
    const live = remoteRuns.get(runId);
    if (live || !runId) return live;
    const saved = store.state.remoteRunFences[sha(runId)];
    if (saved?.queueUnclaimed) return { runId, tokenHash: saved.queueUnclaimed, ...QUEUE_UNCLAIMED };
  }

  function httpJson(host, port, method, reqPath, headers = {}, body = null, signal = shutdown.signal) {
    return requestJson(host, port, method, reqPath, headers, body,
      AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(opts.requestTimeoutMs)]));
  }

  // Which remote-run seats a polling worker may claim. null = any (no per-profile limit).
  function claimScopeFor(worker) {
    if (worker?.profile === 'cloud') return { profile: 'cloud', agents: opts.cloudAgents, remoteOnly: true };
    if (opts.pcClaimsCloudAgents) return { profile: 'pc', agents: null, remoteOnly: false };
    const agents = new Set([...opts.remotePcAgents].filter((a) => !opts.cloudAgents.has(a)));
    return { profile: 'pc', agents, remoteOnly: false };
  }
  let lockChain = Promise.resolve();
  let bootReconciled = false;

  // UUID <-> slug cache populated from /api/companies/:cid/agents (fallback /api/agents)
  const agentCache = {
    expiresAt: 0,
    uuidToSlug: new Map(),
    slugToUuid: new Map(),
  };

  function withLock(fn) {
    const next = lockChain.then(fn, fn);
    lockChain = next.catch(() => {});
    return next;
  }

  function automationHeaders() {
    return {
      authorization: `Bearer ${opts.automationKey}`,
    };
  }

  async function refreshAgentRoster(signal) {
    const now = opts.nowFn();
    if (agentCache.expiresAt > now) return;
    const hdrs = automationHeaders();
    let res = await httpJson(
      opts.paperclipHost,
      opts.paperclipPort,
      'GET',
      `/api/companies/${encodeURIComponent(opts.companyId)}/agents`,
      hdrs, null, signal,
    );
    if (res.statusCode >= 400) {
      res = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agents', hdrs, null, signal);
    }
    const list = Array.isArray(res.json)
      ? res.json
      : Array.isArray(res.json?.agents)
        ? res.json.agents
        : [];
    const uuidToSlug = new Map();
    const slugToUuid = new Map();
    for (const a of list) {
      if (!a || typeof a !== 'object') continue;
      const slug = a.slug || a.name || a.id;
      const id = a.id || slug;
      if (id && slug) {
        uuidToSlug.set(id, slug);
        slugToUuid.set(slug, id);
      }
    }
    agentCache.uuidToSlug = uuidToSlug;
    agentCache.slugToUuid = slugToUuid;
    agentCache.expiresAt = now + 60_000;
  }

  function resolveAgentSlug(idOrSlug) {
    if (!idOrSlug) return null;
    return agentCache.uuidToSlug.get(idOrSlug) || idOrSlug;
  }

  function resolveAgentUuid(idOrSlug) {
    if (!idOrSlug) return null;
    return agentCache.slugToUuid.get(idOrSlug) || idOrSlug;
  }

  async function fetchCompanyIssues(hdrs, statusFilter = '', signal) {
    const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
    if (opts.companyId && opts.companyId !== 'default') {
      const compRes = await httpJson(
        opts.paperclipHost,
        opts.paperclipPort,
        'GET',
        `/api/companies/${encodeURIComponent(opts.companyId)}/issues${qs}`,
        hdrs, null, signal,
      );
      if (
        compRes.statusCode < 400 &&
        (Array.isArray(compRes.json) || Array.isArray(compRes.json?.issues))
      ) {
        return compRes;
      }
    }
    return httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', `/api/issues${qs}`, hdrs, null, signal);
  }

  async function reconcileOnBootIfEmpty(signal = pollFence.signal) {
    if (bootReconciled || readEstop(opts.estopFile).active) return;
    if (opts.remoteRunsOnly) return;
    if (store.hadExistingState || Object.keys(store.state.activeLeases).length > 0) return;

    const now = opts.nowFn();
    const issuesRes = await fetchCompanyIssues(automationHeaders(), 'in_progress', signal);
    const issues = Array.isArray(issuesRes.json)
      ? issuesRes.json
      : Array.isArray(issuesRes.json?.issues)
        ? issuesRes.json.issues
        : [];

    await refreshAgentRoster(signal);
    if (signal.aborted || shutdown.signal.aborted || readEstop(opts.estopFile).active) return;
    bootReconciled = true;
    for (const issue of issues) {
      if (issue?.status !== 'in_progress') continue;
      const slug = resolveAgentSlug(issue.assigneeAgentId);
      if (!slug || !opts.pcAgents.has(slug)) continue;
      const leaseId = issue.checkedOutBy || randomUUID();
      store.addLease({
        leaseId,
        issueId: issue.id,
        identifier: issue.identifier || issue.id,
        agentId: issue.assigneeAgentId || slug,
        agentSlug: slug,
        runId: null,
        projectId: issue.projectId || null,
        repo: issue.repo || issue.projectId || null,
        status: 'in_progress',
        kind: 'reconciled',
        wakeupId: null,
        claimedAt: now,
        lastHeartbeatAt: now,
        expiresAt: now + opts.ttlMs,
        heartbeatIntervalMs: opts.heartbeatIntervalMs,
      });
    }
  }

  function canClaimUnderWip(candidate, agentFilterSlug, now) {
    const active = store.getActiveLeases(now);
    if (active.length >= opts.maxPcGlobalWip) {
      return { ok: false, reason: 'wip_pc_global_limit' };
    }
    const targetSlug = agentFilterSlug || candidate.targetAgentSlug;
    if (targetSlug === 'openclaw-local') {
      const openclawCount = active.filter((l) => l.agentSlug === 'openclaw-local').length;
      if (openclawCount >= opts.maxOpenclawLocalWip) {
        return { ok: false, reason: 'wip_openclaw_local_limit' };
      }
    }
    const repoKey = candidate.repo || candidate.projectId || null;
    if (repoKey) {
      const repoCount = active.filter((l) => (l.repo || l.projectId) === repoKey).length;
      if (repoCount >= opts.maxRepoWip) {
        return { ok: false, reason: 'wip_repo_limit' };
      }
    }
    return { ok: true };
  }

  async function fetchCandidates(agentFilterSlug, signal) {
    await refreshAgentRoster(signal);
    const hdrs = automationHeaders();
    const [issuesRes, wakeupsRes] = await Promise.all([
      fetchCompanyIssues(hdrs, 'todo,in_review', signal),
      httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agent-wakeup-requests?status=queued', hdrs, null, signal),
    ]);

    const issues = Array.isArray(issuesRes.json)
      ? issuesRes.json
      : Array.isArray(issuesRes.json?.issues)
        ? issuesRes.json.issues
        : [];
    const wakeups = Array.isArray(wakeupsRes.json)
      ? wakeupsRes.json
      : Array.isArray(wakeupsRes.json?.requests)
        ? wakeupsRes.json.requests
        : [];

    const candidates = [];

    // 1. Queued agentWakeupRequests first (skip already-consumed wakeups)
    for (const w of wakeups) {
      if (w.status && w.status !== 'queued') continue;
      if (w.id && store.isWakeupConsumed(w.id)) continue;
      const targetSlug = resolveAgentSlug(w.agentId);
      if (targetSlug && !opts.pcAgents.has(targetSlug)) continue;
      if (agentFilterSlug && targetSlug && targetSlug !== agentFilterSlug) continue;
      const linkedIssue = issues.find((i) => i.id === w.issueId) || {
        id: w.issueId,
        identifier: w.issueId,
        projectId: w.projectId || null,
        repo: w.repo || null,
        status: 'todo',
      };
      const resolvedSlug = targetSlug || agentFilterSlug || 'codex';
      candidates.push({
        kind: 'wakeup',
        wakeupId: w.id,
        issueId: linkedIssue.id,
        identifier: linkedIssue.identifier || linkedIssue.id,
        projectId: linkedIssue.projectId || null,
        repo: linkedIssue.repo || linkedIssue.projectId || null,
        targetAgentSlug: resolvedSlug,
        targetAgentId: resolveAgentUuid(resolvedSlug),
        issue: linkedIssue,
      });
    }

    // 2. todo issues and in_review issues where currentParticipant is a PC agent
    for (const issue of issues) {
      if (!issue || !issue.id) continue;
      if (issue.status === 'todo') {
        const assigneeSlug = resolveAgentSlug(issue.assigneeAgentId);
        const labels = Array.isArray(issue.labels) ? issue.labels : [];
        const pcEligible =
          (assigneeSlug && opts.pcAgents.has(assigneeSlug)) ||
          labels.includes('needs-pc') ||
          labels.includes('any-agent');
        if (!pcEligible) continue;
        if (agentFilterSlug && assigneeSlug && assigneeSlug !== agentFilterSlug) continue;
        const resolvedSlug = assigneeSlug || agentFilterSlug || 'codex';
        candidates.push({
          kind: 'todo',
          issueId: issue.id,
          identifier: issue.identifier || issue.id,
          projectId: issue.projectId || null,
          repo: issue.repo || issue.projectId || null,
          targetAgentSlug: resolvedSlug,
          targetAgentId: resolveAgentUuid(resolvedSlug),
          issue,
        });
      } else if (issue.status === 'in_review') {
        const participantId = issue.executionState?.currentParticipant?.agentId || null;
        const participantSlug = resolveAgentSlug(participantId);
        if (!participantSlug || !opts.pcAgents.has(participantSlug)) continue;
        if (agentFilterSlug && participantSlug !== agentFilterSlug) continue;
        candidates.push({
          kind: 'in_review',
          issueId: issue.id,
          identifier: issue.identifier || issue.id,
          projectId: issue.projectId || null,
          repo: issue.repo || issue.projectId || null,
          targetAgentSlug: participantSlug,
          targetAgentId: resolveAgentUuid(participantSlug),
          issue,
        });
      }
    }

    return candidates;
  }

  async function tryClaimWork(agentFilter, scope, signal, checkPoll) {
    return withLock(async () => {
      checkPoll();
      await reconcileOnBootIfEmpty(signal);
      checkPoll();
      const now = opts.nowFn();
      for (const [id, l] of Object.entries(store.state.activeLeases)) {
        if (l.expiresAt <= now) {
          store.revokeLease(id, 'ttl_expired');
        }
      }

      const agentFilterSlug = resolveAgentSlug(agentFilter);
      // 0. Server-created remote runs first (they already own a heartbeat run + checkout).
      // Alternate eligible traffic classes per worker scope, FIFO inside each.
      // Use only the wake hint for ordering, never for eligibility or authorization.
      const lane = `${scope.profile}:${agentFilterSlug || '*'}`;
      let recovery, ordinary;
      for (const candidate of remoteRuns.values()) {
        expireQueued(candidate, now);
        if (candidate.status !== 'queued') continue;
        if (agentFilterSlug && candidate.agentSlug !== agentFilterSlug) continue;
        if (scope.agents && !scope.agents.has(candidate.agentSlug)) continue;
        if (candidate.env.PAPERCLIP_WAKE_REASON === 'issue_recovery_action_restored') recovery ??= candidate;
        else ordinary ??= candidate;
        if (ordinary && recovery) break;
      }
      const rec = preferRecovery.has(lane) ? recovery ?? ordinary : ordinary ?? recovery;
      if (rec) {
        const lookupSignal = AbortSignal.any([signal, rec.queueFence.signal]);
        const env = { ...rec.env };
        let issueId = rec.issueId;
        let issue = null;
        if (!issueId) {
          // The process adapter does not always export the task id.
          const rr = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET',
            `/api/heartbeat-runs/${encodeURIComponent(rec.runId)}`, automationHeaders(), null, lookupSignal).catch(() => null);
          const snap = rr?.json?.contextSnapshot || rr?.json?.context_snapshot || {};
          issueId = String(snap.issueId || snap.taskId || '').trim() || null;
          if (issueId && !env.PAPERCLIP_TASK_ID) env.PAPERCLIP_TASK_ID = issueId;
          if (!env.PAPERCLIP_WAKE_REASON && snap.wakeReason) env.PAPERCLIP_WAKE_REASON = String(snap.wakeReason);
        }
        if (issueId && !lookupSignal.aborted) {
          const ir = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}`, automationHeaders(), null, lookupSignal).catch(() => null);
          if (ir && ir.statusCode >= 200 && ir.statusCode < 300) issue = ir.json?.issue || ir.json || null;
        }
        checkPoll();
        const claimedAt = opts.nowFn();
        expireQueued(rec, claimedAt);
        if (rec.status !== 'queued') return { ok: true, lease: null, issue: null };
        const leaseId = randomUUID();
        const lease = {
          leaseId,
          issueId,
          identifier: issue?.identifier || issueId,
          agentId: rec.agentId,
          agentSlug: rec.agentSlug,
          runId: rec.runId,
          projectId: null,
          repo: null,
          status: 'in_progress',
          kind: 'remote_run',
          workerProfile: scope.profile,
          wakeupId: null,
          claimedAt,
          lastHeartbeatAt: claimedAt,
          expiresAt: claimedAt + opts.ttlMs,
          heartbeatIntervalMs: opts.heartbeatIntervalMs,
          timeoutMs: rec.timeoutMs || undefined,
        };
        store.addLease(lease);
        clearTimeout(rec.queueTimer);
        delete rec.env;
        Object.assign(rec, { status: 'leased', leaseId, issueId });
        if (rec === recovery) preferRecovery.delete(lane);
        else preferRecovery.add(lane);
        // runEnv rides only on this response; it is not persisted with the lease.
        return { ok: true, lease: { ...lease, runEnv: env }, issue };
      }
      // The cloud worker only runs server-created remote runs; it never self-claims todo/in_review issues.
      if (opts.remoteRunsOnly || scope.remoteOnly) return { ok: true, lease: null, issue: null };
      const candidates = await fetchCandidates(agentFilterSlug, signal);
      const attemptedIssues = new Set();
      for (const cand of candidates) {
        checkPoll();
        const now = opts.nowFn();
        if (attemptedIssues.has(cand.issueId) || Object.hasOwn(store.state.legacyClaimHolds, cand.issueId)) continue;
        if (store.hasActiveIssueLease(cand.issueId, now)) continue;
        const wip = canClaimUnderWip(cand, agentFilterSlug, now);
        if (!wip.ok) continue;

        const leaseId = randomUUID();
        attemptedIssues.add(cand.issueId);
        const hold = (stage, response) => {
          const detail = { stage, leaseId, wakeupId: cand.wakeupId || null, upstreamStatus: response?.statusCode };
          store.state.legacyClaimHolds[cand.issueId] = detail;
          store.persist();
          checkPoll();
          return { ok: false, error: 'legacy_claim_held', issueId: cand.issueId, stage, upstreamStatus: detail.upstreamStatus };
        };
        const checkoutBody = {
          agentId: cand.targetAgentId,
          leaseId,
          kind: cand.kind,
          wakeupId: cand.wakeupId || null,
          expectedStatuses: [cand.issue.status || 'todo'],
        };
        const checkoutRes = await httpJson(
          opts.paperclipHost,
          opts.paperclipPort,
          'POST',
          `/api/issues/${encodeURIComponent(cand.issueId)}/checkout`,
          automationHeaders(),
          checkoutBody, signal,
        ).catch(() => null);
        // A conflict does not establish ownership. Never clear another checkout to get past it.
        if (checkoutRes?.statusCode === 409) {
          checkPoll();
          continue;
        }
        const updatedIssue = checkoutRes?.json?.issue ?? checkoutRes?.json;
        if (!mutationConfirmed(checkoutRes) || updatedIssue?.id !== cand.issueId) {
          return hold('checkout', checkoutRes);
        }
        let consumeFailure;
        try {
          checkPoll();
          if (cand.wakeupId) {
            const consumed = await httpJson(
              opts.paperclipHost,
              opts.paperclipPort,
              'POST',
              `/api/agent-wakeup-requests/${encodeURIComponent(cand.wakeupId)}/consume`,
              automationHeaders(),
              { leaseId }, signal,
            ).catch(() => null);
            if (mutationConfirmed(consumed) && consumed.json?.consumed !== false) {
              store.markWakeupConsumed(cand.wakeupId, now);
            } else {
              consumeFailure = consumed;
            }
          }
          if (consumeFailure === undefined) checkPoll();
        } catch (err) {
          // Preserve the stop fence: only hand back a known checkout with no unresolved consume.
          const released = await requestJson(opts.paperclipHost, opts.paperclipPort, 'POST',
            `/api/issues/${encodeURIComponent(cand.issueId)}/release`, automationHeaders(), { leaseId },
            AbortSignal.timeout(opts.requestTimeoutMs)).catch(() => null);
          if (!mutationConfirmed(released)) return hold('release', released);
          throw err;
        }
        // Outside the stop compensation above: an interrupted consume may already have applied.
        if (consumeFailure !== undefined) return hold('consume', consumeFailure);
        const claimedAt = opts.nowFn();
        const lease = {
          leaseId,
          issueId: cand.issueId,
          identifier: cand.identifier,
          agentId: cand.targetAgentId,
          agentSlug: cand.targetAgentSlug,
          runId: updatedIssue.runId || null,
          projectId: cand.projectId,
          repo: cand.repo,
          status: updatedIssue.status || 'in_progress',
          kind: cand.kind,
          workerProfile: scope.profile,
          wakeupId: cand.wakeupId || null,
          claimedAt,
          lastHeartbeatAt: claimedAt,
          expiresAt: claimedAt + opts.ttlMs,
          heartbeatIntervalMs: opts.heartbeatIntervalMs,
        };
        store.addLease(lease);
        return { ok: true, lease, issue: updatedIssue };
      }
      return { ok: true, lease: null, issue: null };
    });
  }

  function workerMayUseLease(worker, lease) {
    const scope = claimScopeFor(worker);
    return (!worker.agent || worker.agent === lease.agentSlug) &&
      (!lease.workerProfile || lease.workerProfile === scope.profile) &&
      (!scope.remoteOnly || (lease.kind === 'remote_run' && scope.agents.has(lease.agentSlug)));
  }

  function authenticateWorker(authHeader) {
    const token = bearerFrom(authHeader);
    if (!token) return { ok: false, reason: 'missing_token' };
    const keyRes = opts.workerKeys ? opts.workerKeys.match(token, opts.nowFn()) : { ok: false, reason: 'unknown_key' };
    if (keyRes.ok || keyRes.reason !== 'unknown_key') return keyRes;
    if (opts.workerTokenDisabled) return { ok: false, reason: 'shared_token_disabled' };
    if (!safeBearerMatch(authHeader, opts.workerToken)) return { ok: false, reason: 'unknown_key' };
    if (opts.workerTokenExpiresAt) {
      const exp = Date.parse(opts.workerTokenExpiresAt);
      if (!Number.isFinite(exp) || exp <= opts.nowFn()) return { ok: false, reason: 'shared_token_expired' };
    }
    return { ok: true, keyId: 'shared', agent: null, legacy: true };
  }

  const server = http.createServer({ headersTimeout: DEFAULT_REQUEST_TIMEOUT_MS,
    requestTimeout: DEFAULT_REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 1000 }, async (req, res) => {
    try {
      if (shutdown.signal.aborted) return sendJson(res, 503, { error: "shutting_down" });
      const urlObj = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'paperclip-lease-sidecar' });
      }

      // Remote runs: authenticated by the live heartbeat-run token Paperclip minted for this run.
      if (pathname === '/remote-runs' || pathname.startsWith('/remote-runs/')) {
        const token = bearerFrom(req.headers.authorization);
        if (!token) return sendJson(res, 401, { error: 'missing_run_token' });
        if (method === 'POST' && pathname === '/remote-runs') {
          const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
          const runId = String(body?.runId || '');
          if (!runId) return sendJson(res, 400, { error: 'runId_required' });
          const existing = getRemoteRun(runId);
          if (existing) {
            if (existing.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
            expireQueued(existing);
            return sendJson(res, 200, { ok: true, status: existing.status });
          }
          const tokenHash = sha(token);
          const pendingKey = JSON.stringify([runId, tokenHash]);
          const pending = pendingRegistrations.get(pendingKey) ?? { count: 0, cancelled: false };
          pending.count++;
          pendingRegistrations.set(pendingKey, pending);
          try {
            const ident = await (opts.verifyRunToken
              ? opts.verifyRunToken(token, runId)
              : httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agents/me',
                  { authorization: `Bearer ${token}`, 'x-paperclip-run-id': runId }).then((r) =>
                  r.statusCode === 200 && r.json?.id ? { agentId: r.json.id } : null));
            if (!ident?.agentId) return sendJson(res, 401, { error: 'run_token_invalid' });
            await refreshAgentRoster().catch(() => {});
            const agentSlug = resolveAgentSlug(ident.agentId);
            if (!agentSlug || !opts.remotePcAgents.has(agentSlug)) {
              return sendJson(res, 422, { error: 'agent_not_pc_executable', agentSlug: agentSlug || null });
            }
            const env = {};
            for (const [k, v] of Object.entries(body?.env || {})) {
              if (REMOTE_ENV_KEYS.test(k) && typeof v === 'string') env[k] = v;
            }
            env.PAPERCLIP_RUN_ID = runId;
            env.PAPERCLIP_API_KEY = token;
            if (res.destroyed || shutdown.signal.aborted) return;
            // Another authenticated registration may have won while this request was verifying.
            const registered = getRemoteRun(runId);
            if (registered) {
              if (registered.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
              expireQueued(registered);
              return sendJson(res, 200, { ok: true, status: registered.status });
            }
            const runKey = sha(runId);
            const fences = store.state.remoteRunFences;
            if (fences[runKey]) return sendJson(res, 409, { error: 'remote_run_reconciliation_required' });
            if (remoteRuns.size >= opts.maxRemoteRuns || (opts.stateFile &&
              Object.keys(fences).length >= opts.maxRemoteRunFences)) {
              return sendJson(res, 503, { error: 'remote_run_capacity' });
            }
            if (opts.stateFile && !store.saveRemoteRunFence(runKey, true)) {
              return sendJson(res, 503, { error: 'remote_run_state_unavailable' });
            }
            const queuedAt = opts.nowFn();
            const rec = {
              runId, agentId: ident.agentId, agentSlug,
              issueId: env.PAPERCLIP_TASK_ID || env.PAPERCLIP_ISSUE_ID || null,
              env, tokenHash, status: 'queued', leaseId: null, exitCode: null, summary: '',
              timeoutMs: Number(body?.timeoutMs) > 0 ? Number(body.timeoutMs) : null,
              queueDeadline: queuedAt + opts.queueTtlMs, queueFence: new AbortController(),
            };
            remoteRuns.set(runId, rec);
            if (pending.cancelled) {
              finishRun(rec, 'cancelled', 143, 'remote run cancelled');
              return sendJson(res, 200, { ok: true, status: rec.status });
            }
            rec.queueTimer = setTimeout(() => expireQueued(rec, rec.queueDeadline), opts.queueTtlMs).unref();
            return sendJson(res, 202, { ok: true, status: 'queued', agentSlug });
          } finally {
            if (--pending.count === 0) pendingRegistrations.delete(pendingKey);
          }
        }
        const m = pathname.match(/^\/remote-runs\/([^/]+)(\/cancel)?$/);
        const id = m ? decodeURIComponent(m[1]) : null;
        const rec = getRemoteRun(id);
        if (!rec) {
          const pending = pendingRegistrations.get(JSON.stringify([id, sha(token)]));
          if (method === 'POST' && m?.[2] && pending) {
            pending.cancelled = true;
            return sendJson(res, 200, { ok: true, status: 'cancelled' });
          }
          return sendJson(res, 404, { error: 'unknown_run' });
        }
        if (rec.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
        if (method === 'POST' && m[2]) {
          expireQueued(rec);
          if (rec.status === 'queued' || rec.status === 'leased') {
            if (rec.leaseId && store.getLease(rec.leaseId)) store.revokeLease(rec.leaseId, 'run_cancelled');
            finishRun(rec, 'cancelled', 143, 'remote run cancelled');
          }
          return sendJson(res, 200, { ok: true, status: rec.status });
        }
        if (method === 'GET') {
          expireQueued(rec);
          if (rec.status === 'leased') {
            const lease = store.getLease(rec.leaseId);
            if (!lease || lease.expiresAt <= opts.nowFn() || readEstop(opts.estopFile).active) {
              if (lease) store.revokeLease(rec.leaseId, 'expired_or_estop');
              finishRun(rec, 'failed', 1, 'lease lost (worker stopped heartbeating or ESTOP)');
            }
          }
          const out = { ok: true, runId: rec.runId, status: rec.status, exitCode: rec.exitCode, summary: rec.summary, reason: rec.reason };
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }

      // Require a worker credential on /worker-leases/* and /admin/*:
      // per-agent key (hashed, with expiry) or the legacy shared token (optionally expiring).
      let worker = null;
      if (pathname.startsWith('/worker-leases') || pathname.startsWith('/admin/') || pathname === '/estop') {
        worker = authenticateWorker(req.headers.authorization);
        if (!worker.ok) {
          return sendJson(res, 401, { error: 'unauthorized_worker_token', reason: worker.reason });
        }
      }

      if (method === 'GET' && pathname === '/estop') {
        return sendJson(res, 200, { ok: true, estop: readEstop(opts.estopFile) });
      }

      // Cloud-side emergency stop: any authenticated worker (or the PC relay) may SET it.
      // Clearing is root-only on the VM (`sudo paperclip-estop off`), never over HTTP.
      if (method === 'POST' && pathname === '/admin/estop') {
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        const state = writeEstop(body?.reason || 'estop_via_sidecar', worker.agent || worker.keyId || 'worker', opts.estopFile, body?.expires_at);
        pollFence.abort();
        pollFence = new AbortController();
        const revoked = await withLock(async () => {
          const ids = Object.keys(store.state.activeLeases);
          for (const id of ids) store.revokeLease(id, 'estop');
          return ids.length;
        });
        console.warn(`[paperclip-lease-sidecar] ESTOP set by ${state.by}: ${state.reason} (revoked ${revoked} leases)`);
        return sendJson(res, 200, { ok: true, estop: state, revokedLeases: revoked });
      }

      // While ESTOP is active, refuse new claims and heartbeats here.
      // Lease mutations also check ESTOP at the point of use.
      const estop = readEstop(opts.estopFile);
      if (estop.active) {
        if (method === 'GET' && pathname === '/worker-leases/poll') {
          return sendJson(res, 503, { error: 'estop_active', estop });
        }
        if (method === 'POST' && /^\/worker-leases\/[^/]+\/heartbeat$/.test(pathname)) {
          return sendJson(res, 409, { error: 'lease_revoked', reason: 'estop', estop });
        }
      }

      if (method === 'GET' && pathname === '/worker-leases/status') {
        await withLock(() => reconcileOnBootIfEmpty());
        return sendJson(res, 200, {
          ok: true,
          activeLeases: Object.values(store.state.activeLeases),
          revokedLeases: store.state.revokedLeases,
          pcClaimsCloudAgents: opts.pcClaimsCloudAgents,
          ...(!opts.remoteRunsOnly && { legacyClaimHolds: store.state.legacyClaimHolds }),
          lastPoll,
        });
      }

      if (method === 'GET' && pathname === '/worker-leases/poll') {
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const signal = AbortSignal.any([shutdown.signal, pollFence.signal, disconnected.signal]);
        const checkPoll = () => {
          if (signal.aborted || readEstop(opts.estopFile).active) {
            throw Object.assign(new Error('poll interrupted'), { statusCode: 503 });
          }
        };
        let agentId = urlObj.searchParams.get('agentId') || null;
        // A per-agent key may only claim work for its own agent.
        if (worker.agent) {
          if (!agentId) {
            agentId = worker.agent;
          } else if (agentId !== worker.agent) {
            await refreshAgentRoster(signal).catch(() => {});
            checkPoll();
            if (resolveAgentSlug(agentId) !== worker.agent && resolveAgentUuid(worker.agent) !== agentId) {
              return sendJson(res, 403, { error: 'agent_key_mismatch', keyAgent: worker.agent });
            }
          }
        }
        const waitParam = urlObj.searchParams.get('wait') || '0';
        const waitMs = Math.min(
          15000,
          Math.max(0, waitParam.endsWith('s') ? parseFloat(waitParam) * 1000 : Number(waitParam) || 0),
        );

        const scope = claimScopeFor(worker);
        lastPoll[scope.profile] = { at: opts.nowFn(), workerId: String(urlObj.searchParams.get('workerId') || '').slice(0, 80) };
        let result = await tryClaimWork(agentId, scope, signal, checkPoll);
        if (result.ok && !result.lease && waitMs > 0) {
          const pollStepMs = opts.pollIntervalMs ?? 1500;
          const deadline = Date.now() + waitMs;
          while (result.ok && !result.lease && Date.now() < deadline) {
            await delay(Math.max(0, Math.min(pollStepMs, deadline - Date.now())), undefined, { signal }).catch(checkPoll);
            result = await tryClaimWork(agentId, scope, signal, checkPoll);
          }
        }
        return sendJson(res, result.ok ? 200 : 502, result);
      }

      const hbMatch = method === 'POST' && pathname.match(/^\/worker-leases\/([^/]+)\/heartbeat$/);
      if (hbMatch) {
        const leaseId = decodeURIComponent(hbMatch[1]);
        return await withLock(async () => {
          const now = opts.nowFn();
          if (store.isRevoked(leaseId)) {
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          }
          const existing = store.getLease(leaseId);
          if (!existing) {
            return sendJson(res, 410, { error: 'lease_revoked', leaseId });
          }
          if (!workerMayUseLease(worker, existing)) return sendJson(res, 403, { error: 'lease_worker_mismatch' });
          if (shutdown.signal.aborted || readEstop(opts.estopFile).active) {
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          }
          if (existing.expiresAt <= now) {
            store.revokeLease(leaseId, 'ttl_expired');
            return sendJson(res, 409, { error: 'lease_revoked', reason: 'ttl_expired', leaseId });
          }
          if (existing.kind === 'remote_run') {
            const run = remoteRuns.get(existing.runId);
            if (run?.status !== 'leased' || run.leaseId !== leaseId) {
              store.revokeLease(leaseId, 'missing_remote_run');
              return sendJson(res, 409, { error: 'lease_revoked', leaseId });
            }
          }
          const updated = store.touchLease(leaseId, opts.ttlMs, now);
          return sendJson(res, 200, { ok: true, lease: updated });
        });
      }

      const relOrCompleteMatch =
        method === 'POST' && pathname.match(/^\/worker-leases\/([^/]+)\/(release|complete)$/);
      if (relOrCompleteMatch) {
        const leaseId = decodeURIComponent(relOrCompleteMatch[1]);
        const action = relOrCompleteMatch[2];
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        return await withLock(async () => {
          if (store.isRevoked(leaseId)) {
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          }
          const lease = store.getLease(leaseId);
          if (!lease) return sendJson(res, 410, { error: 'lease_revoked', leaseId });
          if (!workerMayUseLease(worker, lease)) return sendJson(res, 403, { error: 'lease_worker_mismatch' });
          const stopped = () => shutdown.signal.aborted || readEstop(opts.estopFile).active || lease.expiresAt <= opts.nowFn();
          const rejectStale = () => {
            store.revokeLease(leaseId, 'expired_or_stopped');
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          };
          if (stopped()) return rejectStale();
          if (lease.kind === 'remote_run') {
            const rec = remoteRuns.get(lease.runId);
            if (!rec || rec.status !== 'leased' || rec.leaseId !== leaseId) return rejectStale();
            const code = body?.exitCode;
            const validCode = Number.isInteger(code) && code >= -0x80000000 && code <= 0xffffffff;
            if (action === 'complete' && !validCode) return sendJson(res, 400, { error: 'invalid_exit_code' });
            store.releaseLease(leaseId);
            const done = action === 'complete' && code === 0;
            finishRun(rec, done ? 'done' : 'failed', done ? 0 : validCode && code !== 0 ? code : 1,
              String(body?.summary || body?.reason || '').slice(-4000));
            return sendJson(res, 200, { ok: true, action, lease });
          }
          let upstream;
          if (action === 'release') {
            upstream = await httpJson(opts.paperclipHost, opts.paperclipPort, 'POST',
              `/api/issues/${encodeURIComponent(lease.issueId)}/release`, automationHeaders(), { leaseId });
          } else {
            if (typeof body?.status !== 'string' || !body.status.trim()) {
              return sendJson(res, 400, { error: 'status_required' });
            }
            upstream = await httpJson(opts.paperclipHost, opts.paperclipPort, 'PATCH',
              `/api/issues/${encodeURIComponent(lease.issueId)}`, automationHeaders(), { status: body.status });
          }
          if (stopped()) return rejectStale();
          if (!mutationConfirmed(upstream)) {
            return sendJson(res, 502, { error: 'upstream_lease_action_failed', upstreamStatus: upstream.statusCode });
          }
          store.releaseLease(leaseId);
          return sendJson(res, 200, { ok: true, action, lease });
        });
      }

      if (method === 'POST' && pathname === '/admin/force-release') {
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        return await withLock(async () => {
          let targetLeaseId = body.leaseId || null;
          let targetIssueId = body.issueId || null;

          if (!targetLeaseId && targetIssueId) {
            const match = Object.values(store.state.activeLeases).find(
              (l) => l.issueId === targetIssueId,
            );
            if (match) targetLeaseId = match.leaseId;
          }
          const lease = targetLeaseId ? store.getLease(targetLeaseId) : null;
          const remoteRun = lease?.kind === 'remote_run';
          const reason = body.reason || 'admin_force_release';
          // Preserve the immediate local fence for a remote run. A legacy lease, however,
          // must retain ownership until Paperclip acknowledges the explicit force release.
          if (remoteRun) store.revokeLease(targetLeaseId, reason);
          if (lease && !remoteRun && targetIssueId && targetIssueId !== lease.issueId) {
            return sendJson(res, 400, { error: 'lease_issue_mismatch' });
          }
          const issueIdToRelease = targetIssueId || lease?.issueId;
          if (issueIdToRelease) {
            const upstream = await httpJson(
              opts.paperclipHost,
              opts.paperclipPort,
              'POST',
              `/api/issues/${encodeURIComponent(issueIdToRelease)}/admin/force-release`,
              automationHeaders(),
              { leaseId: targetLeaseId, reason },
            );
            if (!mutationConfirmed(upstream)) {
              return sendJson(res, 502, { error: 'upstream_lease_action_failed', upstreamStatus: upstream.statusCode });
            }
          }
          if (targetLeaseId && !remoteRun) store.revokeLease(targetLeaseId, reason);
          return sendJson(res, 200, {
            ok: true,
            revokedLeaseId: targetLeaseId,
            issueId: issueIdToRelease || null,
          });
        });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (res.destroyed) return;
      if (shutdown.signal.aborted) res.setHeader('connection', 'close');
      if (err.name === 'AbortError' && readEstop(opts.estopFile).active) return sendJson(res, 503, { error: 'estop_active' });
      if (err.closeConnection) res.setHeader('connection', 'close');
      return sendJson(res, err.statusCode || (shutdown.signal.aborted ? 503 : 500), {
        error: 'sidecar_error',
        message: err.message,
      });
    }
  });

  const close = server.close.bind(server);
  server.close = (callback) => {
    shutdown.abort();
    for (const rec of remoteRuns.values()) {
      if (rec.status === 'queued') finishRun(rec, 'failed', 1, 'sidecar shutting down before claim');
    }
    return close(callback);
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PAPERCLIP_SIDECAR_PORT || DEFAULT_PORT);
  const host = process.env.PAPERCLIP_SIDECAR_HOST || DEFAULT_HOST;
  try {
    requireStrongSecret('PAPERCLIP_AUTOMATION_KEY', process.env.PAPERCLIP_AUTOMATION_KEY);
    const keys = new WorkerKeyStore();
    if (process.env.PAPERCLIP_WORKER_TOKEN_DISABLED === '1') {
      if (!keys.hasKeys()) throw new Error('PAPERCLIP_WORKER_TOKEN_DISABLED=1 but no per-agent worker keys are configured; refusing to start.');
    } else {
      requireStrongSecret('PAPERCLIP_WORKER_TOKEN', process.env.PAPERCLIP_WORKER_TOKEN);
    }
  } catch (err) {
    console.error(`[paperclip-lease-sidecar] FATAL: ${err.message}`);
    process.exit(78); // EX_CONFIG
  }
  const server = createLeaseSidecarServer({ host, port, stateFile: process.env.PAPERCLIP_SIDECAR_STATE_FILE || null });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  server.listen(port, host, () => {
    console.log(`[paperclip-lease-sidecar] listening on http://${host}:${port}`);
  });
}

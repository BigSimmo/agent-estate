#!/usr/bin/env node
// Paperclip Lease Sidecar (127.0.0.1:3102)
// Polls todo, in_review (PC participant), and queued agentWakeupRequests.
// Atomic lease checkout via paperclip-automation key, WIP limits, 60s heartbeat,
// 15-20m TTL, and 409/410 lease_revoked fencing. Node 24 ESM, zero external deps.

import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
const REVIEW_WAKE = 'execution_review_requested';

function trackingOnly(issue) {
  return String(issue?.kvLabels?.['tracking-only']) === 'true' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function httpJson(host, port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
      reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      { hostname: host, port, method, path: reqPath, headers: reqHeaders },
      (res) => {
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
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error('board request timed out')));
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

export class LeaseStore {
  constructor(stateFile = null) {
    this.stateFile = stateFile;
    this.hadExistingState = false;
    this.state = {
      activeLeases: {}, // leaseId -> lease
      revokedLeases: {}, // leaseId -> { reason, revokedAt }
      consumedWakeups: {}, // wakeupId -> timestamp
    };
    if (this.stateFile && existsSync(this.stateFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (raw && typeof raw === 'object') {
          this.hadExistingState = true;
          this.state.activeLeases = raw.activeLeases || {};
          this.state.revokedLeases = raw.revokedLeases || {};
          this.state.consumedWakeups = raw.consumedWakeups || {};
        }
      } catch {
        // start fresh if corrupt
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
    lease.expiresAt = Math.min(now + ttlMs, lease.deadlineAt ?? Infinity);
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
    ttlMs: userOptions.ttlMs ?? DEFAULT_TTL_MS,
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
    maxQueueMs: userOptions.maxQueueMs ?? 5 * 60_000,
    maxExecutionMs: userOptions.maxExecutionMs ?? 30 * 60_000,
    maxOpenclawLocalWip: userOptions.maxOpenclawLocalWip ?? 1,
    maxRepoWip: userOptions.maxRepoWip ?? 1,
    nowFn: userOptions.nowFn ?? (() => Date.now()),
    // Remote-run mode: Paperclip itself creates the heartbeat run (process adapter -> paperclip-remote-run.mjs
    // shim), the shim registers it here, and the PC worker executes it with that run's identity.
    // When on, the sidecar no longer self-claims todo issues (the server's run owns the checkout).
    remoteRunsOnly: userOptions.remoteRunsOnly ?? process.env.PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY === '1',
    verifyRunToken: userOptions.verifyRunToken ?? null,
  };
  // runId -> { runId, agentId, agentSlug, issueId, env, tokenHash, status, leaseId, exitCode, summary, updatedAt }
  // Memory only. After a restart the shim must reconcile, not redeliver a possibly executed run.
  const remoteRuns = new Map();
  const REMOTE_ENV_KEYS = /^PAPERCLIP_(RUN_ID|API_KEY|TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;
  const sha = (t) => createHash('sha256').update(String(t)).digest('hex');

  const store = new LeaseStore(opts.stateFile);
  // profile ('cloud' | 'pc') -> { at, workerId } of the last poll, so /worker-leases/status shows who is listening.
  const lastPoll = {};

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

  async function refreshAgentRoster() {
    const now = opts.nowFn();
    if (agentCache.expiresAt > now) return;
    const hdrs = automationHeaders();
    let res = await httpJson(
      opts.paperclipHost,
      opts.paperclipPort,
      'GET',
      `/api/companies/${encodeURIComponent(opts.companyId)}/agents`,
      hdrs,
    );
    if (res.statusCode >= 400) {
      res = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agents', hdrs);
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

  async function fetchCompanyIssues(hdrs, statusFilter = '') {
    const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
    if (opts.companyId && opts.companyId !== 'default') {
      const compRes = await httpJson(
        opts.paperclipHost,
        opts.paperclipPort,
        'GET',
        `/api/companies/${encodeURIComponent(opts.companyId)}/issues${qs}`,
        hdrs,
      );
      if (
        compRes.statusCode < 400 &&
        (Array.isArray(compRes.json) || Array.isArray(compRes.json?.issues))
      ) {
        return compRes;
      }
    }
    return httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', `/api/issues${qs}`, hdrs);
  }

  async function reconcileOnBootIfEmpty() {
    if (bootReconciled) return;
    bootReconciled = true;
    if (opts.remoteRunsOnly) return;
    if (store.hadExistingState || Object.keys(store.state.activeLeases).length > 0) return;

    const now = opts.nowFn();
    const issuesRes = await fetchCompanyIssues(automationHeaders(), 'in_progress');
    const issues = Array.isArray(issuesRes.json)
      ? issuesRes.json
      : Array.isArray(issuesRes.json?.issues)
        ? issuesRes.json.issues
        : [];

    await refreshAgentRoster();
    for (const issue of issues) {
      if (issue?.status !== 'in_progress' || trackingOnly(issue)) continue;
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

  function canClaimUnderWip(candidate, agentFilterSlug, now, profile = 'pc') {
    const active = store.getActiveLeases(now);
    // The global limit is per worker profile: VM cloud-worker leases do not use the PC's slots or the
    // reverse. Leases from before profiles were recorded count as PC leases. Repo limits stay shared.
    if (active.filter((l) => (l.workerProfile || 'pc') === profile).length >= opts.maxPcGlobalWip) {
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

  async function fetchCandidates(agentFilterSlug) {
    await refreshAgentRoster();
    const hdrs = automationHeaders();
    const [issuesRes, wakeupsRes] = await Promise.all([
      fetchCompanyIssues(hdrs, 'todo'),
      httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agent-wakeup-requests?status=queued', hdrs),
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
      });
    }

    // 2. Todo issues only. Reviews require a verified server-created run.
    for (const issue of issues) {
      if (!issue?.id || trackingOnly(issue)) continue;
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
        });
      }
    }

    return candidates;
  }

  function expireQueue(rec) {
    if (rec.status !== 'queued' || opts.nowFn() < rec.queueDeadline) return false;
    Object.assign(rec, { status: 'failed', exitCode: 1, summary: 'queue deadline elapsed before claim', updatedAt: opts.nowFn() });
    return true;
  }

  async function boardRead(path) {
    const response = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', path, automationHeaders()).catch(() => null);
    return response?.statusCode === 200 ? response.json : null;
  }

  async function readIssue(id) {
    const result = await boardRead(`/api/issues/${encodeURIComponent(id)}`);
    const issue = result?.issue ?? result;
    return issue?.id === id ? issue : null;
  }

  // A queued process is not yet work. Prove the current assignment immediately before admission.
  async function remoteCandidate(rec) {
    const run = await boardRead(`/api/heartbeat-runs/${encodeURIComponent(rec.runId)}`);
    if (run?.id !== rec.runId || run.agentId !== rec.agentId || run.status !== 'running') return null;
    const snap = run.contextSnapshot || run.context_snapshot || {};
    const id = run.issueId || snap.issueId || snap.taskId;
    if (!id || [snap.issueId, snap.taskId, rec.issueId].some(v => v && v !== id)) return null;
    const issue = await readIssue(id);
    if (!issue || trackingOnly(issue) || issue.assigneeAgentId !== rec.agentId || issue.assigneeUserId) return null;
    const owners = [issue.checkoutRunId, issue.executionRunId].filter(Boolean);
    if (!owners.length || owners.some(v => v !== rec.runId)) return null;
    if (snap.wakeReason === REVIEW_WAKE) {
      const state = issue.executionState;
      if (issue.status !== 'in_review' || issue.companyId !== opts.companyId ||
          issue.executionRunId !== rec.runId || state?.status !== 'pending' || state.currentStageType !== 'review' ||
          state.currentParticipant?.type !== 'agent' || state.currentParticipant.agentId !== rec.agentId ||
          state.returnAssignee?.agentId === rec.agentId) return null;
      rec.env.PAPERCLIP_WAKE_REASON = REVIEW_WAKE;
    } else {
      if (issue.status !== 'in_progress') return null;
      if (rec.env.PAPERCLIP_WAKE_REASON?.trim() === REVIEW_WAKE) delete rec.env.PAPERCLIP_WAKE_REASON;
      if (snap.wakeReason && !rec.env.PAPERCLIP_WAKE_REASON) rec.env.PAPERCLIP_WAKE_REASON = String(snap.wakeReason);
    }
    return issue;
  }

  // The adapter may already have released ownership in a terminal update. In that case
  // require the actual transition by this run. A transport success is not task proof.
  async function ownsResult(lease) {
    const endpoint = `/api/issues/${encodeURIComponent(lease.issueId)}`;
    const res = await boardRead(endpoint);
    const issue = res?.issue ?? res;
    if (issue?.id !== lease.issueId || issue.assigneeAgentId !== lease.agentId) return false;
    const owners = [issue.executionRunId, issue.checkoutRunId].filter(Boolean);
    if (owners.length) return owners.every(id => id === lease.runId);
    if (!['done', 'blocked', 'in_review'].includes(issue.status)) return false;
    const result = await boardRead(`${endpoint}/activity`);
    const events = Array.isArray(result) ? result : result?.items;
    if (!Array.isArray(events)) return false;
    const changes = events.filter(e => e?.action === 'issue.updated' && e.details?.status);
    changes.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const last = changes[0];
    return last?.runId === lease.runId && last.details.status === issue.status &&
      Date.parse(last.createdAt) >= lease.claimedAt;
  }

  async function tryClaimWork(agentFilter, scope = { agents: null, remoteOnly: false }) {
    const profile = scope.profile || 'pc';
    return withLock(async () => {
      await reconcileOnBootIfEmpty();
      const now = opts.nowFn();
      for (const [id, l] of Object.entries(store.state.activeLeases)) {
        if (l.expiresAt <= now) {
          store.revokeLease(id, 'ttl_expired');
        }
      }

      const agentFilterSlug = resolveAgentSlug(agentFilter);
      // 0. Server-created remote runs first (they already own a heartbeat run + checkout).
      for (const rec of remoteRuns.values()) {
        if (rec.status !== 'queued') continue;
        if (agentFilterSlug && rec.agentSlug !== agentFilterSlug) continue;
        if (scope.agents && !scope.agents.has(rec.agentSlug)) continue;
        if (expireQueue(rec) || rec.agentSlug === 'claude-desktop') continue;
        if (!canClaimUnderWip({targetAgentSlug:rec.agentSlug}, agentFilterSlug, now, profile).ok) continue;
        const agents = await boardRead(`/api/companies/${encodeURIComponent(opts.companyId)}/agents`);
        const roster = Array.isArray(agents) ? agents : agents?.agents;
        const agent = Array.isArray(roster) && roster.find(a => a.id === rec.agentId);
        if (!agent || !['running','idle','active'].includes(agent.status)) continue;
        const issue = await remoteCandidate(rec);
        if (!issue?.projectId) continue;
        const claimedAt = opts.nowFn();
        if (expireQueue(rec) || rec.status !== 'queued' || readEstop(opts.estopFile).active) continue;
        const projectId = issue.projectId;
        const repo = issue.project?.primaryWorkspace?.repoUrl?.replace(/\.git\/?$|\/$/i, '').toLowerCase();
        // Store a stable resource fingerprint, never a remote URL or environment.
        const resource = repo ? sha(repo) : null;
        if (store.hasActiveIssueLease(issue.id, claimedAt) ||
            store.getActiveLeases(claimedAt).some(l => l.projectId === projectId) ||
            !canClaimUnderWip({projectId, repo:resource, targetAgentSlug:rec.agentSlug}, agentFilterSlug, claimedAt, profile).ok) continue;
        const timeoutMs = Math.min(rec.timeoutMs || opts.maxExecutionMs, opts.maxExecutionMs);
        const lease = {
          leaseId: randomUUID(), issueId:issue.id, identifier:issue.identifier || issue.id,
          agentId:rec.agentId, agentSlug:rec.agentSlug, runId:rec.runId, projectId, repo:resource,
          status:issue.status, kind:'remote_run', wakeupId:null, claimedAt, lastHeartbeatAt:claimedAt,
          deadlineAt:claimedAt + timeoutMs, expiresAt:claimedAt + Math.min(opts.ttlMs, timeoutMs),
          heartbeatIntervalMs:opts.heartbeatIntervalMs, timeoutMs, workerProfile:profile,
        };
        store.addLease(lease);
        Object.assign(rec, { issueId:issue.id, status:'leased', leaseId:lease.leaseId, updatedAt:claimedAt });
        rec.env.PAPERCLIP_TASK_ID = issue.id;
        return { ok:true, lease:{...lease, runEnv:rec.env}, issue };
      }
      // The cloud worker only runs server-created remote runs; it never self-claims todo/in_review issues.
      if (opts.remoteRunsOnly || scope.remoteOnly) return { ok: true, lease: null, issue: null };
      const candidates = await fetchCandidates(agentFilterSlug);
      for (const cand of candidates) {
        if (store.hasActiveIssueLease(cand.issueId, now)) continue;
        const wip = canClaimUnderWip(cand, agentFilterSlug, now);
        if (!wip.ok) continue;
        const issue = cand.issueId ? await readIssue(cand.issueId) : null;
        if (issue?.status !== 'todo' || trackingOnly(issue)) continue;
        const leaseId = randomUUID();
        const checkoutBody = {
          agentId: cand.targetAgentId,
          leaseId,
          kind: cand.kind,
          wakeupId: cand.wakeupId || null,
          expectedStatuses: ['todo'],
        };
        let checkoutRes = await httpJson(
          opts.paperclipHost,
          opts.paperclipPort,
          'POST',
          `/api/issues/${encodeURIComponent(cand.issueId)}/checkout`,
          automationHeaders(),
          checkoutBody,
        );

        // A conflicting checkout may already have started. Never evict or retry it here.
        if (checkoutRes.statusCode === 409) continue;

        if (checkoutRes.statusCode >= 200 && checkoutRes.statusCode < 300) {
          if (cand.wakeupId) {
            store.markWakeupConsumed(cand.wakeupId, now);
            await httpJson(
              opts.paperclipHost,
              opts.paperclipPort,
              'POST',
              `/api/agent-wakeup-requests/${encodeURIComponent(cand.wakeupId)}/consume`,
              automationHeaders(),
              { leaseId },
            ).catch(() => {});
          }
          const updatedIssue = checkoutRes.json?.issue || issue;
          const lease = {
            leaseId,
            issueId: cand.issueId,
            identifier: cand.identifier,
            agentId: cand.targetAgentId,
            agentSlug: cand.targetAgentSlug,
            runId: updatedIssue?.runId || null,
            projectId: cand.projectId,
            repo: cand.repo,
            status: updatedIssue?.status || 'in_progress',
            kind: cand.kind,
            wakeupId: cand.wakeupId || null,
            claimedAt: now,
            lastHeartbeatAt: now,
            expiresAt: now + opts.ttlMs,
            heartbeatIntervalMs: opts.heartbeatIntervalMs,
          };
          store.addLease(lease);
          return { ok: true, lease, issue: updatedIssue };
        }
      }
      return { ok: true, lease: null, issue: null };
    });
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

  const server = http.createServer(async (req, res) => {
    try {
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
          const body = await readJsonBody(req).catch(() => ({}));
          const runId = String(body?.runId || '');
          if (!runId) return sendJson(res, 400, { error: 'runId_required' });
          const existing = remoteRuns.get(runId);
          if (existing) {
            if (existing.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
            return sendJson(res, 200, { ok: true, status: existing.status });
          }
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
          // Registration can race while the board is being read. Never replace a queued/leased attempt.
          if (remoteRuns.has(runId)) return sendJson(res, 409, { error: 'reconcile_existing_run' });
          remoteRuns.set(runId, {
            queueDeadline: opts.nowFn() + opts.maxQueueMs,
            runId, agentId: ident.agentId, agentSlug,
            issueId: env.PAPERCLIP_TASK_ID || env.PAPERCLIP_ISSUE_ID || null,
            env, tokenHash: sha(token), status: 'queued', leaseId: null, exitCode: null, summary: '',
            timeoutMs: Number(body?.timeoutMs) > 0 ? Number(body.timeoutMs) : null,
            updatedAt: opts.nowFn(),
          });
          return sendJson(res, 202, { ok: true, status: 'queued', agentSlug });
        }
        const m = pathname.match(/^\/remote-runs\/([^/]+)(\/cancel)?$/);
        const rec = m ? remoteRuns.get(decodeURIComponent(m[1])) : null;
        if (!rec) return sendJson(res, 404, { error: 'unknown_run' });
        if (rec.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
        if (method === 'POST' && m[2]) {
          return await withLock(async () => {
            if (rec.leaseId && store.getLease(rec.leaseId)) store.revokeLease(rec.leaseId, 'run_cancelled');
            rec.status = 'cancelled';
            rec.updatedAt = opts.nowFn();
            return sendJson(res, 200, { ok: true, status: rec.status });
          });
        }
        if (method === 'GET') {
          expireQueue(rec);
          const active = store.getLease(rec.leaseId);
          if (rec.status === 'leased' && (!active || active.expiresAt <= opts.nowFn())) {
            rec.status = 'failed';
            rec.summary = rec.summary || 'lease lost (worker stopped heartbeating or ESTOP)';
            rec.exitCode = rec.exitCode ?? 1;
          }
          const out = { ok: true, runId: rec.runId, status: rec.status, exitCode: rec.exitCode, summary: rec.summary };
          if (['done', 'failed', 'cancelled'].includes(rec.status)) {
            // keep briefly so a re-poll still sees the result, then forget the token
            if (opts.nowFn() - rec.updatedAt > 10 * 60 * 1000) remoteRuns.delete(rec.runId);
          }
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
        const body = await readJsonBody(req).catch(() => ({}));
        const state = writeEstop(body?.reason || 'estop_via_sidecar', worker.agent || worker.keyId || 'worker', opts.estopFile, body?.expires_at);
        const revoked = await withLock(async () => {
          const ids = Object.keys(store.state.activeLeases);
          for (const id of ids) store.revokeLease(id, 'estop');
          return ids.length;
        });
        console.warn(`[paperclip-lease-sidecar] ESTOP set by ${state.by}: ${state.reason} (revoked ${revoked} leases)`);
        return sendJson(res, 200, { ok: true, estop: state, revokedLeases: revoked });
      }

      // While ESTOP is active: no new claims, no lease extensions. Release/complete stay allowed
      // so workers can hand work back cleanly.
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
          lastPoll,
        });
      }

      if (method === 'GET' && pathname === '/worker-leases/poll') {
        let agentId = urlObj.searchParams.get('agentId') || null;
        // A per-agent key may only claim work for its own agent.
        if (worker.agent) {
          if (!agentId) {
            agentId = worker.agent;
          } else if (agentId !== worker.agent) {
            await refreshAgentRoster().catch(() => {});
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
        let result = await tryClaimWork(agentId, scope);
        if (!result.lease && waitMs > 0) {
          const pollStepMs = opts.pollIntervalMs ?? 1500;
          const deadline = Date.now() + waitMs;
          while (!result.lease && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, Math.min(pollStepMs, deadline - Date.now())));
            result = await tryClaimWork(agentId, scope);
          }
        }
        return sendJson(res, 200, result);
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
          if (existing.expiresAt <= now) {
            store.revokeLease(leaseId, 'ttl_expired');
            return sendJson(res, 409, { error: 'lease_revoked', reason: 'ttl_expired', leaseId });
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
        const body = await readJsonBody(req);
        return await withLock(async () => {
          if (store.isRevoked(leaseId)) {
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          }
          const current = store.getLease(leaseId);
          if (current && current.expiresAt <= opts.nowFn()) {
            store.revokeLease(leaseId, 'ttl_expired');
            return sendJson(res, 409, { error: 'lease_expired' });
          }
          if (current?.kind === 'remote_run') {
            const rec = remoteRuns.get(current.runId);
            if (rec?.leaseId !== leaseId || rec.status !== 'leased') return sendJson(res, 409, {error:'reconcile_attempt'});
            if (action === 'complete' && (!await ownsResult(current) || current.expiresAt <= opts.nowFn() || rec.status !== 'leased')) {
              store.revokeLease(leaseId, 'reconcile_attempt');
              return sendJson(res, 409, {error:'reconcile_attempt'});
            }
          } else if (current && action === 'complete' && body?.status) {
            // A legacy status PATCH cannot atomically verify checkout ownership.
            return sendJson(res, 409, {
              error: 'reconciliation_required',
              reason: 'legacy_completion_requires_atomic_ownership',
              issueId: current.issueId,
              leaseId,
            });
          }
          const released = store.releaseLease(leaseId);
          if (!released) {
            return sendJson(res, 410, { error: 'lease_revoked', leaseId });
          }
          if (released.kind === 'remote_run') {
            const rec = released.runId ? remoteRuns.get(released.runId) : null;
            if (rec) {
              const code = Number.isInteger(body?.exitCode) ? body.exitCode : action === 'complete' ? 0 : 1;
              rec.status = action === 'complete' && code === 0 ? 'done' : 'failed';
              rec.exitCode = code;
              rec.summary = String(body?.summary || body?.reason || '').slice(-4000);
              rec.updatedAt = opts.nowFn();
            }
            // The server-side heartbeat run owns the issue lifecycle; do not PATCH/release here.
            return sendJson(res, 200, { ok: true, action, lease: released });
          }
          if (action === 'release') {
            await httpJson(
              opts.paperclipHost,
              opts.paperclipPort,
              'POST',
              `/api/issues/${encodeURIComponent(released.issueId)}/release`,
              automationHeaders(),
              { leaseId },
            );
          }
          return sendJson(res, 200, { ok: true, action, lease: released });
        });
      }

      if (method === 'POST' && pathname === '/admin/force-release') {
        const body = await readJsonBody(req);
        return await withLock(async () => {
          const { leaseId, issueId, runId, reason } = body ?? {};
          if (typeof leaseId !== 'string' || !leaseId) return sendJson(res, 400, { error: 'lease_id_required' });
          if (!Object.hasOwn(store.state.activeLeases, leaseId)) return sendJson(res, 404, { error: 'unknown_lease' });
          const lease = store.getLease(leaseId);
          // A boot-reconciled ID can come from checkedOutBy rather than a unique attempt.
          if (lease.kind === 'reconciled' || (issueId !== undefined && issueId !== lease.issueId) ||
              (runId !== undefined && runId !== lease.runId)) {
            return sendJson(res, 409, { error: 'lease_ownership_mismatch' });
          }
          // Fence this exact local lease only. The board release has no atomic owner
          // check; even a fresh read before forwarding could release a replacement run.
          store.revokeLease(leaseId, reason || 'admin_force_release');
          return sendJson(res, 200, {
            ok: true,
            revokedLeaseId: leaseId,
            issueId: lease.issueId,
          });
        });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, {
        error: 'sidecar_error',
        message: err.message,
      });
    }
  });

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
  const server = createLeaseSidecarServer({ host, port });
  server.listen(port, host, () => {
    console.log(`[paperclip-lease-sidecar] listening on http://${host}:${port}`);
  });
}

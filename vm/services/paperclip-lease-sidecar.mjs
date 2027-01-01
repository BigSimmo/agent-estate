#!/usr/bin/env node
// Paperclip Lease Sidecar (127.0.0.1:3102)
// Polls todo, in_review (PC participant), and queued agentWakeupRequests.
// Atomic lease checkout via paperclip-automation key, WIP limits, 60s heartbeat,
// 15-20m TTL, and 409/410 lease_revoked fencing. Node 24 ESM, zero external deps.

import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { loadPaperclipConfig } from './paperclip-config-schema.mjs';
import { availabilityBlocked } from './paperclip-availability.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3102;
const DEFAULT_PAPERCLIP_HOST = '127.0.0.1';
const DEFAULT_PAPERCLIP_PORT = 3101;
const DEFAULT_TTL_MS = 18 * 60 * 1000; // 18m (within 15-20m)
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60 * 1000;
// How long one registration may wait for a PC slot (never a second dispatch). 20 Dec: 2 min was shorter than a
// typical job, so with both PC slots busy most waiting runs expired and retried (11 in 3 min). Capped by maxQueueMs.
// 31 Dec: the cap is 30 min (was 5), so PAPERCLIP_QUEUE_TTL_MS can let runs wait longer for a busy PC. The default stays 5 min.
const envMs = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 1000 ? v : fallback;
};
const DEFAULT_QUEUE_TTL_MS = envMs('PAPERCLIP_QUEUE_TTL_MS', 5 * 60_000);
const MAX_QUEUE_MS = 30 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
// Claim-loop board reads. 5 s matched requestTimeoutMs and aborted under VM load (4–37 s reads on 30 Dec), so
// queued runs sat in board_not_ready until queue_unclaimed. A 15 s live hotfix still cut off the slowest reads.
// Ownership already uses 45 s for the same board.
const DEFAULT_CLAIM_BOARD_TIMEOUT_MS = 45_000;
const CLAIM_BOARD_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
// The registration token check (GET /api/agents/me). 5 s was too short when the VM was busy: token checks took a
// 1.8 s median and often over 5 s on 20 Dec, and every timeout refused a run with HTTP 500. Raised to 20 s on
// 30 Dec 2026 after live timeouts still produced 500s. Keep this plus the roster refresh (2 x 5 s) under the
// launcher's 30 s cap. Board reads use the same 45 s budget as ownership so a slow Paperclip is not treated as "no".
const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;
const DEFAULT_BOARD_READ_TIMEOUT_MS = 45_000;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_REMOTE_RUNS = 1024;
const MAX_REMOTE_RUN_FENCES = 65_536;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function buildLeaseVerifiedCallerAuth(agentSlug, expiresAt) {
  const slug = typeof agentSlug === 'string' ? agentSlug.trim().toLowerCase() : '';
  if (!slug || !Number.isFinite(expiresAt)) return null;
  return {
    verified: true,
    verificationMethod: 'upstream_agents_me',
    agentId: slug,
    expiresAt,
  };
}

const adoptBinding = (lease) => sha(JSON.stringify(['adopt-v1', lease.runId, lease.agentId, lease.agentSlug, lease.issueId]));
const QUEUE_UNCLAIMED = {
  status: 'failed', exitCode: 75, reason: 'queue_unclaimed',
  summary: 'queue_unclaimed: worker unavailable before claim',
};
// JOSA-996: a task whose runs have waited this long in total for a worker raises one Paperclip task and its
// further runs fail fast for QUEUE_ALERT_HOLD_MS instead of queueing again.
// Total queued time per task across retries before the one alert and the fail-fast hold (was 10 min).
const DEFAULT_MAX_QUEUE_WAIT_MS = envMs('PAPERCLIP_MAX_QUEUE_WAIT_MS', 30 * 60_000);
const DEFAULT_QUEUE_ALERT_HOLD_MS = 30 * 60_000;
const QUEUE_WAIT_EXCEEDED = {
  status: 'failed', exitCode: 75, reason: 'queue_wait_exceeded',
  summary: 'queue_wait_exceeded: no worker within the queue limit; not retrying (an alert task is raised once it is confirmed)',
};
const AVAILABILITY_HOLD = {
  status: 'failed', exitCode: 69, reason: 'availability_hold',
  summary: 'availability_hold: agent allowance unavailable before claim',
};
const REPORTED_RUN_REASONS = new Set([QUEUE_UNCLAIMED.reason, QUEUE_WAIT_EXCEEDED.reason, AVAILABILITY_HOLD.reason]);
const FIXED_RUN_SUMMARIES = {
  queue_unclaimed: QUEUE_UNCLAIMED.summary,
  queue_wait_exceeded: QUEUE_WAIT_EXCEEDED.summary,
  availability_hold: AVAILABILITY_HOLD.summary,
  cancelled: 'remote run cancelled',
  lease_lost: 'lease lost (worker stopped heartbeating or ESTOP)',
};
const runStateUnavailable = () => Object.assign(new Error('remote run ledger unavailable'), {
  statusCode: 503, code: 'remote_run_state_unavailable',
});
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
  // Live-only addition made 24 Dec 2026 01:02 Perth on the VM, recorded here so an install does not drop it.
  // Not in DEFAULT_PC_AGENTS, but a todo assigned to it and labelled needs-pc or any-agent can still be
  // self-claimed (see the label check below). The PC worker runs it with the Codex adapter.
  'summarizer',
]);

// The two seats the VM cloud worker (vm/worker/paperclip-cloud-worker.mjs) runs. A worker whose key has
// profile "cloud" claims only these; every other worker is a PC worker.
export const CLOUD_RUN_AGENTS = new Set(['hermes-cloud', 'openclaw-cloud']);

// The two seats the VM coder worker runs, under its own Linux user (paperclip-coder). A worker whose key has profile
// "coder" claims only these, and only server-created runs that do not need the PC (see coderCanRun). The PC worker
// keeps both seats: it takes whatever the coder worker declines, is too busy for, or is not there to take.
export const CODER_RUN_AGENTS = new Set(['codex', 'claude-cli']);
// All a coder key may call. Its jobs run as the user that holds the key, so a job could use it: it must not be able to
// see or end anyone else's work. Each lease route also checks that the lease is its own (workerMayUseLease).
const CODER_ROUTES = [
  ['GET', /^\/worker-leases\/poll$/], ['GET', /^\/estop$/], ['POST', /^\/admin\/estop$/], ['POST', /^\/worker-leases\/[^/]+\/(?:heartbeat|complete|release)$/],
];
const REPO_MENTION = /\bBigSimmo\/[A-Za-z0-9._-]+|\bgithub\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/i;
const CODER_ALIVE_MS = 45_000; // A coder worker that has not polled for this long is treated as gone.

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

function requestJson(host, port, method, reqPath, headers, body, signal, socketTimeoutMs = 5000) {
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
          resolve({ statusCode: res.statusCode || 500, headers: res.headers, json, text });
        });
      },
    );
    req.setTimeout(socketTimeoutMs, () => req.destroy(new Error('board request timed out')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// Token-check timeouts, connection failures and Paperclip 5xx/429 are upstream trouble, not a bad token.
function isUpstreamTransient(err) {
  return err?.name === 'AbortError' || err?.name === 'TimeoutError' || err?.code === 'upstream_unavailable' ||
    err?.code === 'ABORT_ERR' || err?.message === 'board request timed out' ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(err?.code);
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

// Orphan settlement: board outcomes that prove a run ended without success, and how long ago it must have ended.
const ORPHAN_BOARD_STATUSES = new Set(['failed', 'cancelled', 'timed_out']);
const ORPHAN_MIN_AGE_MS = 10 * 60_000;

const stateId = value => typeof value === 'string' && value.trim().length > 0;
const stateTime = value => Number.isFinite(value) && value >= 0;

function validSavedLeaseState(raw) {
  const keys = ['activeLeases', 'revokedLeases', 'consumedWakeups'];
  const allowed = [...keys, 'legacyClaimHolds', 'remoteRunFences', 'remoteRunLedger'];
  if (!isRecord(raw) || Object.keys(raw).some(key => !allowed.includes(key)) ||
      !keys.every(key => Object.hasOwn(raw, key) && isRecord(raw[key]))) return false;
  if (keys.some(key => Object.keys(raw[key]).some(id => !stateId(id) || Object.hasOwn(Object.prototype, id)))) return false;
  for (const [id, lease] of Object.entries(raw.activeLeases)) {
    if (!isRecord(lease) || lease.leaseId !== id || Object.hasOwn(raw.revokedLeases, id) ||
        ![lease.issueId, lease.agentId, lease.agentSlug, lease.status].every(stateId) ||
        !['reconciled', 'wakeup', 'todo', 'remote_run'].includes(lease.kind) ||
        ![lease.claimedAt, lease.lastHeartbeatAt, lease.expiresAt].every(stateTime) ||
        lease.lastHeartbeatAt < lease.claimedAt || lease.expiresAt < lease.lastHeartbeatAt ||
        !Number.isFinite(lease.heartbeatIntervalMs) || lease.heartbeatIntervalMs <= 0 ||
        (lease.deadlineAt != null && (!stateTime(lease.deadlineAt) || lease.expiresAt > lease.deadlineAt))) return false;
    // The bounded remote writer always persists both values; never infer them for older remote attempts.
    if (lease.kind === 'remote_run' && (!stateId(lease.runId) || !stateTime(lease.deadlineAt) ||
        !Number.isFinite(lease.timeoutMs) || lease.timeoutMs <= 0 || lease.deadlineAt <= lease.claimedAt ||
        lease.deadlineAt !== lease.claimedAt + lease.timeoutMs)) return false;
  }
  return Object.values(raw.revokedLeases).every(lease => isRecord(lease) && stateId(lease.reason) &&
    stateTime(lease.revokedAt) && (lease.issueId === null || stateId(lease.issueId))) &&
    Object.values(raw.consumedWakeups).every(stateTime);
}

export class LeaseStore {
  constructor(stateFile = null) {
    this.stateFile = stateFile?.trim() ? stateFile : null;
    this.hadExistingState = false;
    this.recentRemoteRevocations = new Map();
    this.state = {
      activeLeases: {}, // leaseId -> lease
      revokedLeases: {}, // leaseId -> { reason, revokedAt }
      consumedWakeups: {}, // wakeupId -> timestamp
      legacyClaimHolds: Object.create(null), // issueId -> unresolved mutation (never a worker lease)
    };
    this.runLedgerFile = this.stateFile ? `${this.stateFile}.runs.sqlite` : '';
    const legacyFences = new Map();
    if (this.stateFile) {
      try {
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (!validSavedLeaseState(raw) || (Object.hasOwn(raw, 'remoteRunFences') && !isRecord(raw.remoteRunFences)) ||
          (Object.hasOwn(raw, 'remoteRunLedger') && !isDigest(raw.remoteRunLedger))) {
          throw new Error('invalid lease state');
        }
        for (const [key, fence] of Object.entries(raw.remoteRunFences || {})) {
          if (!isDigest(key) || (fence !== true &&
            !(isRecord(fence) && Object.keys(fence).length === 1 && isDigest(fence.queueUnclaimed)))) {
            throw new Error('invalid remote run fence');
          }
          legacyFences.set(key, fence);
        }
        if (raw.remoteRunLedger) this.state.remoteRunLedger = raw.remoteRunLedger;
        this.hadExistingState = true;
        this.state.activeLeases = raw.activeLeases || {};
        this.state.revokedLeases = raw.revokedLeases || {};
        this.state.consumedWakeups = raw.consumedWakeups || {};
        if (Object.hasOwn(raw, 'legacyClaimHolds') && (!isRecord(raw.legacyClaimHolds) ||
          Object.entries(raw.legacyClaimHolds).some(([id, hold]) => !stateId(id) || !isRecord(hold) ||
            !['checkout', 'release', 'consume', 'settlement'].includes(hold.stage) || !stateId(hold.leaseId)))) {
          throw new Error('invalid legacy claim holds');
        }
        Object.assign(this.state.legacyClaimHolds, raw.legacyClaimHolds);
        // Carry legacy live lease IDs forward even if the leases are later revoked.
        for (const lease of Object.values(this.state.activeLeases)) {
          if (lease?.kind === 'remote_run' && typeof lease.runId === 'string' && lease.runId) {
            const key = sha(lease.runId);
            if (!legacyFences.has(key)) legacyFences.set(key, true);
          }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw new Error('Invalid or unreadable saved lease state; refusing to start; refusing to discard remote run fences');
      }
    }
    try {
      const ledgerPresent = this.runLedgerFile && ['', '-journal', '-wal', '-shm']
        .some(suffix => lstatSync(`${this.runLedgerFile}${suffix}`, { throwIfNoEntry: false }));
      if (ledgerPresent && !this.state.remoteRunLedger) throw new Error('unpaired ledger');
      if (this.state.remoteRunLedger || legacyFences.size) {
        this.openRunLedger(legacyFences);
      }
    } catch {
      throw new Error('remote run ledger unreadable; refusing to discard remote run fences');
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

  // Keep one indexed row per admitted run indefinitely: pruning would permit old IDs
  // to execute again. If the ledger reaches capacity, refuse new IDs. Stop the sidecar before
  // backing up/restoring the JSON and its .runs.sqlite together (retain any recovery journal).
  // Never recreate the ledger or roll back to a binary that ignores it without reconciling
  // fences. No raw worker text is written to SQLite.
  openRunLedger(legacyFences = new Map()) {
    if (this.runLedger) return this.runLedger;
    if (!this.runLedgerFile) throw runStateUnavailable();
    const marked = this.state.remoteRunLedger;
    let db;
    try {
      if (marked) statSync(this.runLedgerFile); // Do not create a replacement for a missing ledger.
      else mkdirSync(path.dirname(this.runLedgerFile), { recursive: true });
      db = new DatabaseSync(this.runLedgerFile);
      db.exec('PRAGMA cache_size = -1024; PRAGMA synchronous = FULL;');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version === 0 && !marked) {
        db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE runs (id TEXT PRIMARY KEY, tokenHash TEXT, status TEXT, exitCode INTEGER, outcomeKind TEXT)
          WITHOUT ROWID, STRICT;
          CREATE TABLE ledger_identity (id TEXT NOT NULL);
          INSERT INTO ledger_identity VALUES (lower(hex(randomblob(32))));
          PRAGMA user_version = 1; COMMIT;`);
      } else if (version !== 1) throw new Error('invalid remote run ledger version');
      const identity = db.prepare('SELECT id FROM ledger_identity').get()?.id;
      if (!isDigest(identity) || (marked && marked !== identity)) throw new Error('remote run ledger mismatch');
      // Adoptable leased runs (restart without killing running jobs). Added without a user_version bump so an
      // older binary still opens the ledger and simply ignores this table (it then fences the leases, as before).
      // Keyed by sha256(runId); holds the run-token hash only, never the token or the run's env. Agent and issue
      // identity stay in the JSON lease; the row keeps only a digest binding them, so no raw text enters SQLite.
      db.exec(`CREATE TABLE IF NOT EXISTS adoptable_runs (id TEXT PRIMARY KEY, leaseId TEXT NOT NULL,
        tokenHash TEXT NOT NULL, binding TEXT NOT NULL, timeoutMs INTEGER NOT NULL, deadlineAt INTEGER NOT NULL)
        WITHOUT ROWID, STRICT`);
      const lookup = db.prepare('SELECT tokenHash, status, exitCode, outcomeKind FROM runs WHERE id = ?');
      if (legacyFences.size) {
        const migrate = db.prepare('INSERT OR IGNORE INTO runs VALUES (?, ?, ?, ?, ?)');
        db.exec('BEGIN IMMEDIATE');
        for (const [key, fence] of legacyFences) {
          if (fence === true) migrate.run(key, null, null, null, null);
          else migrate.run(key, fence.queueUnclaimed, QUEUE_UNCLAIMED.status, QUEUE_UNCLAIMED.exitCode, QUEUE_UNCLAIMED.reason);
        }
        db.exec('COMMIT');
      }
      if (!marked) {
        this.state.remoteRunLedger = identity;
        this.persist(); // Pair the files before accepting any new run.
      }
      this.runLedger = {
        db, lookup, admit: db.prepare(`INSERT INTO runs (id)
          SELECT ? WHERE (SELECT count(*) FROM runs) < ? ON CONFLICT(id) DO NOTHING`),
        finish: db.prepare(`UPDATE runs SET tokenHash = ?, status = ?, exitCode = ?, outcomeKind = ?
          WHERE id = ? AND status IS NULL`),
        rewriteLost: db.prepare(`UPDATE runs SET status = ?, exitCode = ?, outcomeKind = ?
          WHERE id = ? AND outcomeKind = 'lease_lost'`),
        saveAdopt: db.prepare('INSERT OR REPLACE INTO adoptable_runs VALUES (?, ?, ?, ?, ?, ?)'),
        dropAdopt: db.prepare('DELETE FROM adoptable_runs WHERE id = ?'),
        listAdopt: db.prepare('SELECT * FROM adoptable_runs'),
      };
      return this.runLedger;
    } catch {
      if (!marked) delete this.state.remoteRunLedger;
      db?.close();
      throw runStateUnavailable();
    }
  }

  findRemoteRun(key) {
    try {
      return this.runLedger?.lookup.get(key);
    } catch {
      throw runStateUnavailable();
    }
  }

  admitRemoteRun(key, limit = MAX_REMOTE_RUN_FENCES) {
    try {
      const ledger = this.openRunLedger();
      if (ledger.admit.run(key, limit).changes === 1) return 'admitted';
      return ledger.lookup.get(key) ? 'fenced' : 'capacity';
    } catch {
      throw runStateUnavailable();
    }
  }

  finishRemoteRun(rec, status, exitCode, outcomeKind) {
    try {
      const done = this.runLedger.finish.run(rec.tokenHash, status, exitCode, outcomeKind, sha(rec.runId)).changes === 1;
      if (done) this.dropAdoptable(sha(rec.runId));
      return done;
    } catch {
      return false;
    }
  }

  rewriteLostRemoteRun(runId, status, exitCode, outcomeKind) {
    try {
      return this.runLedger.rewriteLost.run(status, exitCode, outcomeKind, sha(runId)).changes === 1;
    } catch {
      return false;
    }
  }

  // A leased remote run a restarted sidecar may adopt. Best effort: a missing row only means the run is fenced
  // on restart (the pre-adoption behaviour). Boot re-validates every row against the lease and the ledger.
  saveAdoptable(rec, lease) {
    try {
      this.openRunLedger().saveAdopt.run(sha(rec.runId), lease.leaseId, rec.tokenHash, adoptBinding(lease),
        lease.timeoutMs, lease.deadlineAt);
      return true;
    } catch {
      return false;
    }
  }

  dropAdoptable(key) {
    try { this.runLedger?.dropAdopt.run(key); } catch { /* boot validation still refuses a stale row */ }
  }

  listAdoptable() {
    try { return this.runLedger?.listAdopt.all() ?? []; } catch { return []; }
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
    return this.recentRemoteRevocations.has(leaseId) || Boolean(this.state.revokedLeases[leaseId]);
  }

  revokeLease(leaseId, reason = 'force_released') {
    const existing = this.state.activeLeases[leaseId];
    if (existing) {
      delete this.state.activeLeases[leaseId];
    }
    const revocation = {
      reason,
      revokedAt: Date.now(),
      issueId: existing?.issueId || null,
    };
    if (existing?.kind === 'remote_run') {
      // Removal of the active lease is the durable fence: after eviction/restart an
      // old lease returns 410 instead of 409, and cannot be renewed or completed.
      try {
        this.persist();
      } catch (err) {
        this.state.activeLeases[leaseId] = existing;
        throw err;
      }
      if (stateId(existing.runId)) this.dropAdoptable(sha(existing.runId));
      this.recentRemoteRevocations.set(leaseId, revocation);
      if (this.recentRemoteRevocations.size > MAX_REMOTE_RUNS) {
        this.recentRemoteRevocations.delete(this.recentRemoteRevocations.keys().next().value);
      }
    } else {
      this.state.revokedLeases[leaseId] = revocation;
      this.persist();
    }
    // Revocations used to leave no trace outside memory (21 Dec: openclaw-cloud run_cancelled 409s). Log the reason
    // and the ids only; never a token, a summary or task text.
    try {
      this.onRevoke?.({ leaseId, reason, kind: existing?.kind || null, agentSlug: existing?.agentSlug || null,
        issueId: revocation.issueId });
    } catch { /* logging must never change the fence */ }
    return existing || null;
  }

  releaseLease(leaseId) {
    const existing = this.state.activeLeases[leaseId];
    if (existing) {
      delete this.state.activeLeases[leaseId];
      this.persist();
      if (existing.kind === 'remote_run' && stateId(existing.runId)) this.dropAdoptable(sha(existing.runId));
    }
    return existing || null;
  }

  touchLease(leaseId, ttlMs, now = Date.now()) {
    const lease = this.state.activeLeases[leaseId];
    if (!lease) return null;
    // A backward wall-clock adjustment cannot move a persisted heartbeat backward or extend a lease.
    if (now < lease.lastHeartbeatAt) return lease;
    lease.lastHeartbeatAt = now;
    lease.expiresAt = Math.min(now + ttlMs, lease.deadlineAt ?? Infinity);
    if (lease.verifiedCallerAuth && typeof lease.verifiedCallerAuth === 'object' &&
        !Array.isArray(lease.verifiedCallerAuth) && lease.verifiedCallerAuth.verified === true &&
        lease.verifiedCallerAuth.expiresAt !== undefined && lease.verifiedCallerAuth.expiresAt !== null) {
      lease.verifiedCallerAuth.expiresAt = typeof lease.verifiedCallerAuth.expiresAt === 'string'
        ? new Date(lease.expiresAt).toISOString()
        : lease.expiresAt;
    }
    this.persist();
    return lease;
  }
}

// Fingerprints of the project's code repositories (primary and other workspaces). Jobs sharing a repo run one at
// a time; a shared plain folder does not serialise (one per task and one per repo, as decided 20 Dec), as before
// the first-time upgrade. Never stores a URL or path. folderUnknown when the project could not be read.
// Paperclip tasks created without a project carry projectId null. They share one known default bucket, counted
// against the per-project cap like any project, so they are offered instead of waiting until queue_unclaimed.
export const NO_PROJECT_BUCKET = 'no-project';

export function workspaceResources(project, issue = null) {
  const src = project || issue?.project || null;
  if (!src || typeof src !== 'object') return { resources: [], folderUnknown: true };
  const out = new Set();
  const repos = [src.primaryWorkspace?.repoUrl, ...(Array.isArray(src.workspaces) ? src.workspaces.map((w) => w?.repoUrl) : [])];
  for (const r of repos) {
    const repo = typeof r === 'string' ? r.trim().replace(/\.git\/?$|\/+$/i, '').toLowerCase() : '';
    if (repo) out.add(sha(repo));
  }
  return { resources: [...out], folderUnknown: !project };
}

export function createLeaseSidecarServer(userOptions = {}) {
  const env = userOptions.env ?? process.env;
  const configReport = loadPaperclipConfig(env, { service: 'sidecar' });
  const cfg = configReport.config;
  const opts = {
    host: userOptions.host ?? DEFAULT_HOST,
    port: userOptions.port ?? DEFAULT_PORT,
    paperclipHost: userOptions.paperclipHost ?? DEFAULT_PAPERCLIP_HOST,
    paperclipPort: userOptions.paperclipPort ?? DEFAULT_PAPERCLIP_PORT,
    automationKey: userOptions.automationKey ?? env.PAPERCLIP_AUTOMATION_KEY ?? '',
    workerToken: userOptions.workerToken ?? env.PAPERCLIP_WORKER_TOKEN ?? '',
    // Optional expiry for the legacy shared worker token (ISO). Unset => no expiry (legacy behaviour).
    workerTokenExpiresAt:
      userOptions.workerTokenExpiresAt ?? cfg.PAPERCLIP_WORKER_TOKEN_EXPIRES_AT ?? '',
    // Set PAPERCLIP_WORKER_TOKEN_DISABLED=1 once every PC worker uses a per-agent key.
    workerTokenDisabled:
      userOptions.workerTokenDisabled ?? cfg.PAPERCLIP_WORKER_TOKEN_DISABLED,
    workerKeys: userOptions.workerKeys ?? new WorkerKeyStore(userOptions.workerKeysFile),
    estopFile: userOptions.estopFile ?? estopFile(),
    companyId: userOptions.companyId ?? cfg.PAPERCLIP_COMPANY_ID ?? 'default',
    stateFile: userOptions.stateFile ?? null,
    maxRemoteRuns: userOptions.maxRemoteRuns ?? MAX_REMOTE_RUNS,
    // How long after Paperclip cancels a leased run the worker's successful completion for that lease is still
    // acknowledged (only when the board shows the run itself finished the task). Zero turns the branch off.
    lateCompletionGraceMs: userOptions.lateCompletionGraceMs ?? 5 * 60 * 1000,
    maxRemoteRunFences: Math.min(userOptions.maxRemoteRunFences ?? MAX_REMOTE_RUN_FENCES, MAX_REMOTE_RUN_FENCES),
    ttlMs: userOptions.ttlMs ?? DEFAULT_TTL_MS,
    queueTtlMs: Math.min(userOptions.queueTtlMs ?? cfg.PAPERCLIP_QUEUE_TTL_MS ?? DEFAULT_QUEUE_TTL_MS, userOptions.maxQueueMs ?? MAX_QUEUE_MS),
    requestTimeoutMs: userOptions.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    // Tests that pin requestTimeoutMs keep the short claim budget unless they also set claimBoardTimeoutMs.
    claimBoardTimeoutMs: userOptions.claimBoardTimeoutMs ??
      (userOptions.requestTimeoutMs != null ? userOptions.requestTimeoutMs
        : userOptions.boardReadTimeoutMs ?? cfg.PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS ?? DEFAULT_CLAIM_BOARD_TIMEOUT_MS),
    upstreamTimeoutMs: userOptions.upstreamTimeoutMs ?? userOptions.requestTimeoutMs ??
      cfg.PAPERCLIP_SIDECAR_UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
    boardReadTimeoutMs: userOptions.boardReadTimeoutMs ?? userOptions.requestTimeoutMs ??
      cfg.PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS ?? DEFAULT_BOARD_READ_TIMEOUT_MS,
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
      userOptions.pcClaimsCloudAgents ?? cfg.PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS,
    // PC jobs at once across all PC agents. Env PAPERCLIP_PC_GLOBAL_WIP (whole number >= 1) overrides the code default
    // of 2 (live VM override is 4 as of 20 Dec 2026; see docs/money-and-limits.md), so the limit can match the PC worker's own slot count without a code change.
    maxPcGlobalWip: userOptions.maxPcGlobalWip ?? cfg.PAPERCLIP_PC_GLOBAL_WIP,
    // JOSA-996 (interim until the JOSA-925 cutover): cloud-to-cloud runs claimed by a PC worker do not count
    // against, or wait for, the PC slots above. They have their own small cap instead.
    maxCloudLaneWip: userOptions.maxCloudLaneWip ?? cfg.PAPERCLIP_CLOUD_LANE_WIP,
    coderAgents: userOptions.coderAgents ? new Set(userOptions.coderAgents) : CODER_RUN_AGENTS,
    maxCoderWip: userOptions.maxCoderWip ?? cfg.PAPERCLIP_CODER_WIP,
    // Off until the coder worker has its own GitHub sign-in: a repository job there could not push its work.
    coderRepoJobs: userOptions.coderRepoJobs ?? cfg.PAPERCLIP_CODER_REPO_JOBS,
    // How long the PC leaves a new run for a live, free coder worker. 0 = no head start.
    coderFirstMs: userOptions.coderFirstMs ?? cfg.PAPERCLIP_CODER_FIRST_MS,
    maxQueueWaitMs: userOptions.maxQueueWaitMs ?? cfg.PAPERCLIP_MAX_QUEUE_WAIT_MS ?? DEFAULT_MAX_QUEUE_WAIT_MS,
    queueAlertHoldMs: userOptions.queueAlertHoldMs ?? DEFAULT_QUEUE_ALERT_HOLD_MS,
    maxQueueMs: userOptions.maxQueueMs ?? MAX_QUEUE_MS,
    maxExecutionMs: userOptions.maxExecutionMs ?? 30 * 60_000,
    // openclaw-local jobs at once. Env PAPERCLIP_OPENCLAW_LOCAL_WIP (whole number >= 1) overrides the default of 1.
    maxOpenclawLocalWip: userOptions.maxOpenclawLocalWip ?? cfg.PAPERCLIP_OPENCLAW_LOCAL_WIP,
    maxRepoWip: userOptions.maxRepoWip ?? 1,
    candidateRecheckMs: userOptions.candidateRecheckMs ?? 5000,
    // Project limit, separate from the repo limit: one Paperclip project (e.g. Agent Ops) holds many
    // independent tasks, so allow two at once by code default (env PAPERCLIP_PROJECT_WIP; live VM override is 4 as of
    // 20 Dec 2026; see docs/money-and-limits.md). Repo (one per checkout) and issue (one per task) limits still apply on their own.
    maxProjectWip: userOptions.maxProjectWip ?? cfg.PAPERCLIP_PROJECT_WIP,
    nowFn: userOptions.nowFn ?? (() => Date.now()),
    // Remote-run mode: Paperclip itself creates the heartbeat run (process adapter -> paperclip-remote-run.mjs
    // shim), the shim registers it here, and the PC worker executes it with that run's identity.
    // When on, the sidecar no longer self-claims todo issues (the server's run owns the checkout).
    remoteRunsOnly: userOptions.remoteRunsOnly ?? cfg.PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY,
    verifyRunToken: userOptions.verifyRunToken ?? null,
    log: userOptions.log ?? ((line) => console.log(line)),
    skipLogIntervalMs: userOptions.skipLogIntervalMs ?? 60_000,
    queueWaitsFlushMs: userOptions.queueWaitsFlushMs ?? 5000,
    // Proving who owns a finished run's task. Paperclip took 8 to 24 s for one task read on 22 Dec 2026. The wait stays
    // under the workers' 15 s completion limit.
    ownershipReadMs: userOptions.ownershipReadMs ?? 45_000,
    ownershipWaitMs: userOptions.ownershipWaitMs ?? 10_000,
    ownershipFreshMs: userOptions.ownershipFreshMs ?? 1_000, // The oldest answer that may settle a run, checked inside the lease lock.
  };
  const effectivePublicConfig = () => ({
    ...configReport.effectivePublic,
    PAPERCLIP_SIDECAR_HOST: opts.host,
    PAPERCLIP_SIDECAR_PORT: opts.port,
    PAPERCLIP_COMPANY_ID: opts.companyId,
    PAPERCLIP_ESTOP_FILE: opts.estopFile,
    PAPERCLIP_SIDECAR_UPSTREAM_TIMEOUT_MS: opts.upstreamTimeoutMs,
    PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS: opts.boardReadTimeoutMs,
    PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY: opts.remoteRunsOnly,
    PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS: opts.pcClaimsCloudAgents,
    PAPERCLIP_PC_GLOBAL_WIP: opts.maxPcGlobalWip,
    PAPERCLIP_CLOUD_LANE_WIP: opts.maxCloudLaneWip,
    PAPERCLIP_CODER_WIP: opts.maxCoderWip,
    PAPERCLIP_CODER_REPO_JOBS: opts.coderRepoJobs,
    PAPERCLIP_CODER_FIRST_MS: opts.coderFirstMs,
    PAPERCLIP_OPENCLAW_LOCAL_WIP: opts.maxOpenclawLocalWip,
    PAPERCLIP_PROJECT_WIP: opts.maxProjectWip,
    PAPERCLIP_QUEUE_TTL_MS: opts.queueTtlMs,
    PAPERCLIP_MAX_QUEUE_WAIT_MS: opts.maxQueueWaitMs,
    PAPERCLIP_WORKER_TOKEN_DISABLED: opts.workerTokenDisabled,
    PAPERCLIP_WORKER_TOKEN_EXPIRES_AT: opts.workerTokenExpiresAt,
    PAPERCLIP_AUTOMATION_KEY: opts.automationKey ? '[set]' : '[unset]',
    PAPERCLIP_WORKER_TOKEN: opts.workerToken ? '[set]' : '[unset]',
  });
  const ownershipProofs = new Map(); // leaseId -> { done } while a completion is being proven
  // Raw env and recent worker summaries stay in memory, separately from active run capacity.
  const preferRecovery = new Set();
  const remoteRuns = new Map();
  const terminalSummaries = new Map();
  const pendingRegistrations = new Map();
  // issue (or run) key -> { firstQueuedAt, queuedMs, touchedAt, exhaustedAt, alertedAt, alertPending, alertAmbiguous }:
  // queuedMs is the time the task's runs spent *queued* (gaps between attempts do not count); alertedAt is set
  // only once Paperclip confirmed the alert task, alertPending/alertAmbiguous track an unconfirmed post.
  const queueWaits = new Map();
  // Skip reasons for queued remote runs left unclaimed by a scan. Counts only (no ids); logged at most once per window.
  let skipWindow = {};
  let lastSkipLogAt = 0;
  let lastSkipReasons = { at: null, counts: {} };
  let scanSkips = {};
  const noteSkip = (reason) => {
    scanSkips[reason] = (scanSkips[reason] || 0) + 1;
    skipWindow[reason] = (skipWindow[reason] || 0) + 1;
  };
  function emitSkipSummary(now = opts.nowFn()) {
    if (Object.keys(scanSkips).length) lastSkipReasons = { at: now, counts: { ...scanSkips } };
    scanSkips = {};
    if (!Object.keys(skipWindow).length || now - lastSkipLogAt < opts.skipLogIntervalMs) return;
    lastSkipLogAt = now;
    const queued = [...remoteRuns.values()].filter((r) => r.status === 'queued').length;
    const activePc = Object.values(store.state.activeLeases)
      .filter((l) => (l.workerProfile || 'pc') === 'pc' && !opts.cloudAgents.has(l.agentSlug)).length;
    const counts = skipWindow;
    skipWindow = {};
    try {
      opts.log(`[sidecar] unclaimed queued=${queued} reasons=${JSON.stringify(counts).replace(/"/g, '')} activePc=${activePc}/${opts.maxPcGlobalWip}`);
    } catch { /* logging must never break a scan */ }
  }
  // Queue budgets survive a restart: a small JSON file beside the state file, normally written at most every 5 s on change.
  const queueWaitsFile = opts.stateFile?.trim() ? `${opts.stateFile}.queue-waits.json` : null;
  let queueWaitsWritten = null;
  let queueWaitsLastWriteAt = 0;
  let queueWaitsTimer = null;
  function flushQueueWaits() {
    clearTimeout(queueWaitsTimer);
    queueWaitsTimer = null;
    if (!queueWaitsFile) return true;
    const body = JSON.stringify([...queueWaits]);
    if (body === queueWaitsWritten) return true;
    try {
      const tmp = `${queueWaitsFile}.${process.pid}.tmp`;
      writeFileSync(tmp, body);
      renameSync(tmp, queueWaitsFile);
      queueWaitsWritten = body;
      queueWaitsLastWriteAt = Date.now();
      return true;
    } catch (err) {
      opts.log(`[sidecar] queue-waits write failed: ${err.code || 'error'}`);
      return false;
    }
  }
  function persistQueueWaits() {
    if (!queueWaitsFile || queueWaitsTimer) return;
    const wait = opts.queueWaitsFlushMs - (Date.now() - queueWaitsLastWriteAt);
    if (wait <= 0) return flushQueueWaits();
    queueWaitsTimer = setTimeout(flushQueueWaits, wait);
    queueWaitsTimer.unref?.();
  }
  function loadQueueWaits() {
    if (!queueWaitsFile) return;
    let raw;
    try { raw = readFileSync(queueWaitsFile, 'utf8'); } catch (err) {
      if (err.code !== 'ENOENT') opts.log('[sidecar] queue-waits file unreadable; starting empty');
      return;
    }
    try {
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) throw new Error('shape');
      for (const [key, w] of entries) {
        if (typeof key !== 'string' || !w || typeof w.firstQueuedAt !== 'number' || typeof w.queuedMs !== 'number') continue;
        // An unconfirmed alert post did not survive the restart. Paperclip may already have created the task,
        // and a pending flag may not have reached this (throttled) file, so any unconfirmed wait that had used up
        // its allowance is treated as ambiguous: the next attempt reconciles against the issue list before posting.
        const unconfirmed = w.alertedAt == null && (w.alertPending === true || w.exhaustedAt != null);
        queueWaits.set(key, { ...w, alertPending: false, alertAmbiguous: w.alertAmbiguous === true || unconfirmed });
      }
      queueWaitsWritten = raw;
    } catch {
      opts.log('[sidecar] queue-waits file corrupt; starting empty');
    }
  }
  const shutdown = new AbortController();
  let pollFence = new AbortController();
  const wakeupWaiters = new Set();
  let wakeupSeq = 0;
  function notifyPollWaiters(reason = 'notify') {
    wakeupSeq += 1;
    const waiters = [...wakeupWaiters];
    wakeupWaiters.clear();
    for (const wake of waiters) {
      try { wake(reason); } catch { /* ignore listener errors */ }
    }
    return waiters.length;
  }
  function waitForWakeup(ms, pollSignal, seqBefore) {
    if (pollSignal.aborted) return Promise.reject(pollSignal.reason ?? new Error('aborted'));
    if (wakeupSeq !== seqBefore) return Promise.resolve('notified');
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        wakeupWaiters.delete(onWake);
        pollSignal.removeEventListener('abort', onAbort);
      };
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(arg);
      };
      const onWake = (reason) => finish(resolve, reason);
      const onAbort = () => finish(reject, pollSignal.reason ?? new Error('aborted'));
      const timer = setTimeout(() => finish(resolve, 'timeout'), Math.max(0, ms));
      timer.unref?.();
      wakeupWaiters.add(onWake);
      pollSignal.addEventListener('abort', onAbort, { once: true });
    });
  }
  const terminalRunStatuses = new Set(['done', 'failed', 'cancelled']);
  const unservedTerminal = new Set();
  let unservedOverflow = false;
  let inFlightAdmissions = 0;
  const REMOTE_ENV_KEYS = /^PAPERCLIP_(RUN_ID|API_KEY|TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;
  const store = new LeaseStore(opts.stateFile);
  store.onRevoke = ({ leaseId, reason, kind, agentSlug, issueId }) =>
    opts.log(`[sidecar] lease ${leaseId} revoked reason=${reason} kind=${kind || 'none'} agent=${agentSlug || 'none'} issue=${issueId || 'none'}`);
  // Leases revoked because Paperclip cancelled the run (POST /remote-runs/:id/cancel), kept briefly in memory so the
  // worker's own completion for that exact lease can still be acknowledged (see the late-completion branch below).
  const cancelledLeases = new Map();
  // Leases that expired while a worker was still finishing, kept for the same late-completion grace.
  const expiredLeases = new Map();
  const completedLeases = new Map();
  let lastBoardTimedOut = false;
  // profile ('cloud' | 'pc') -> { at, workerId } of the last poll, so /worker-leases/status shows who is listening.
  const lastPoll = {};

  // Add a leaving queued run's time in the queue to its task's total (never past its own deadline).
  function settleQueued(rec, now = opts.nowFn()) {
    if (rec.status !== 'queued' || rec.queuedAt == null || !rec.queueWait) return;
    const end = Math.min(now, rec.queueDeadline ?? now);
    rec.queueWait.queuedMs += Math.max(0, end - rec.queuedAt);
    rec.queueWait.touchedAt = end;
    // When the allowance ran out: the fail-fast hold runs from here if the alert is never confirmed.
    if (rec.queueWait.queuedMs >= opts.maxQueueWaitMs) rec.queueWait.exhaustedAt ??= end;
    rec.queuedAt = null;
    persistQueueWaits();
  }

  function stopRun(rec, status, exitCode, outcomeKind, summary = FIXED_RUN_SUMMARIES[outcomeKind]) {
    if (outcomeKind === AVAILABILITY_HOLD.reason) rec.queuedAt = null;
    else settleQueued(rec);
    clearTimeout(rec.queueTimer);
    rec.queueFence.abort();
    delete rec.env;
    Object.assign(rec, { status, exitCode, summary, outcomeKind });
    if (REPORTED_RUN_REASONS.has(outcomeKind)) rec.reason = outcomeKind;
  }

  const queueKey = (rec) => rec.issueId || `run:${rec.runId}`;

  function pruneQueueWaits(now) {
    for (const [key, w] of queueWaits) {
      const last = Math.max(w.alertedAt ?? 0, w.touchedAt ?? w.firstQueuedAt);
      if (now - last > opts.queueAlertHoldMs + opts.maxQueueWaitMs) queueWaits.delete(key);
    }
    persistQueueWaits();
  }
  loadQueueWaits();
  pruneQueueWaits(opts.nowFn());

  // Adopt on boot: a restart keeps running remote jobs alive instead of failing them as lease_lost. Only a run
  // whose lease is still live (unexpired, inside its deadline), whose saved record matches that lease, and whose
  // ledger row is not terminal is rebuilt, as 'leased' with no env. The run id stays admitted in the ledger, so it
  // cannot be registered or claimed a second time. Anything else keeps the fence-and-settle path. Queued runs
  // were never persisted and stay fenced, as before.
  let adoptedRuns = 0;
  (function adoptLeasedRuns(now = opts.nowFn()) {
    const rows = store.listAdoptable();
    if (!rows.length) return;
    const estopActive = readEstop(opts.estopFile).active;
    for (const row of rows) {
      const lease = store.getLease(row.leaseId);
      let saved;
      try { saved = isDigest(row.id) ? store.findRemoteRun(row.id) : undefined; } catch { saved = undefined; }
      const adopt = !estopActive && lease?.kind === 'remote_run' && stateId(lease.runId) && sha(lease.runId) === row.id &&
        adoptBinding(lease) === row.binding && lease.timeoutMs === row.timeoutMs && lease.deadlineAt === row.deadlineAt && isDigest(row.tokenHash) &&
        saved && saved.status == null && lease.expiresAt > now && now < lease.deadlineAt &&
        !remoteRuns.has(lease.runId) && remoteRuns.size < opts.maxRemoteRuns;
      if (!adopt) { store.dropAdoptable(row.id); continue; }
      remoteRuns.set(lease.runId, {
        runId: lease.runId, agentId: lease.agentId, agentSlug: lease.agentSlug, issueId: lease.issueId,
        tokenHash: row.tokenHash, status: 'leased', leaseId: lease.leaseId, exitCode: null, summary: '',
        timeoutMs: lease.timeoutMs, queuedAt: null, queueWait: null, queueDeadline: null,
        queueFence: new AbortController(), adopted: true, adoptSaved: true, updatedAt: now,
      });
      adoptedRuns++;
    }
    if (adoptedRuns) opts.log(`[sidecar] adopted ${adoptedRuns} leased remote run(s) after restart`);
  })();

  // Raise exactly one task per held queue wait. The hold (alertedAt) starts only when Paperclip confirms the
  // task; a failed post leaves it unset so the next attempt retries, and an ambiguous outcome (timeout, reset,
  // 5xx) is reconciled against the issue list first so a created-but-unacknowledged task is not duplicated.
  function raiseQueueAlert(rec, waitedMs, now) {
    const w = queueWaits.get(queueKey(rec));
    if (!w || w.alertedAt != null || w.alertPending) return;
    w.alertPending = true;
    // Persist the marker before sending a POST that could succeed during a restart.
    if (!flushQueueWaits()) {
      w.alertPending = false;
      persistQueueWaits();
      return;
    }
    const minutes = Math.round(waitedMs / 60_000);
    const marker = `queue-alert-key: ${queueKey(rec)}@${w.firstQueuedAt}`;
    const body = {
      title: `Run queue wait over ${Math.round(opts.maxQueueWaitMs / 60_000)} min: ${rec.agentSlug} on ${rec.issueId || 'an unknown task'}`,
      description: [
        `A ${rec.agentSlug} run for task ${rec.issueId || '(unknown)'} waited ${minutes} min for a worker and was not started.`,
        `Retries for this task now fail fast for ${Math.round(opts.queueAlertHoldMs / 60_000)} min instead of queueing again (JOSA-996).`,
        'Check /worker-leases/status for busy slots, the PC worker and the cloud lane, then retry the task.',
        marker,
      ].join('\n\n'),
      status: 'todo',
      priority: 'high',
    };
    const base = `/api/companies/${encodeURIComponent(opts.companyId)}/issues`;
    const confirm = () => { w.alertedAt = opts.nowFn(); w.alertAmbiguous = false; persistQueueWaits(); };
    (async () => {
      if (w.alertAmbiguous) {
        const found = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET',
          `${base}?q=${encodeURIComponent(marker)}`, automationHeaders());
        if (!found || found.statusCode >= 300) throw new Error('reconcile failed');
        const list = Array.isArray(found.json) ? found.json : (found.json?.issues ?? found.json?.items ?? []);
        if (list.some((i) => typeof i?.description === 'string' && i.description.includes(marker))) return confirm();
      }
      let r;
      try {
        r = await httpJson(opts.paperclipHost, opts.paperclipPort, 'POST', base,
          { ...automationHeaders(), 'content-type': 'application/json' }, body);
      } catch (e) {
        w.alertAmbiguous = true; // the request may have been processed before the connection failed
        persistQueueWaits();
        throw e;
      }
      if (r && r.statusCode < 300) return confirm();
      // A gateway error can follow a successful upstream create, so reconcile before retrying any 5xx.
      if (!r || r.statusCode >= 500) { w.alertAmbiguous = true; persistQueueWaits(); }
      throw new Error(`HTTP ${r?.statusCode}`);
    })()
      .catch((e) => process.stderr.write(`[lease-sidecar] queue alert not confirmed, will retry on the next attempt (${e?.message || 'request failed'})\n`))
      .finally(() => { w.alertPending = false; });
  }

  function archiveRun(rec, status = rec.status, exitCode = rec.exitCode, outcomeKind = rec.outcomeKind, summary = rec.summary) {
    if (!store.finishRemoteRun(rec, status, exitCode, outcomeKind)) return false;
    stopRun(rec, status, exitCode, outcomeKind, summary);
    remoteRuns.delete(rec.runId);
    if (unservedTerminal.size < opts.maxRemoteRuns) unservedTerminal.add(rec.runId);
    else unservedOverflow = true; // Lost accounting cannot establish local idle.
    if (outcomeKind === 'worker' && summary) {
      terminalSummaries.set(sha(rec.runId), summary);
      if (terminalSummaries.size > opts.maxRemoteRuns) terminalSummaries.delete(terminalSummaries.keys().next().value);
    }
    return true;
  }

  function expireQueued(rec, now = opts.nowFn()) {
    if (shutdown.signal.aborted || remoteRuns.get(rec.runId) !== rec) return;
    if (rec.status === 'queued' && rec.queueDeadline <= now) {
      if (availabilityBlocked({ id: rec.agentId, name: rec.agentSlug }, opts.nowFn())) {
        stopRun(rec, AVAILABILITY_HOLD.status, AVAILABILITY_HOLD.exitCode, AVAILABILITY_HOLD.reason);
      } else {
        const w = queueWaits.get(queueKey(rec));
        const waited = w ? w.queuedMs + Math.max(0, Math.min(now, rec.queueDeadline) - (rec.queuedAt ?? now)) : 0;
        if (w && waited >= opts.maxQueueWaitMs) {
          stopRun(rec, QUEUE_WAIT_EXCEEDED.status, QUEUE_WAIT_EXCEEDED.exitCode, QUEUE_WAIT_EXCEEDED.reason);
          raiseQueueAlert(rec, waited, now);
        } else {
          stopRun(rec, QUEUE_UNCLAIMED.status, QUEUE_UNCLAIMED.exitCode, QUEUE_UNCLAIMED.reason);
        }
      }
    }
    if (rec.outcomeKind) archiveRun(rec);
  }

  function requireDurableOutcome(rec) {
    if (rec.outcomeKind && remoteRuns.get(rec.runId) === rec) throw runStateUnavailable();
  }

  function rememberCancelledLease(lease) {
    if (!(opts.lateCompletionGraceMs > 0) || lease?.kind !== 'remote_run') return;
    cancelledLeases.set(lease.leaseId, { lease: { ...lease }, cancelledAt: opts.nowFn() });
    while (cancelledLeases.size > opts.maxRemoteRuns) cancelledLeases.delete(cancelledLeases.keys().next().value);
  }

  function rememberExpiredLease(lease) {
    if (!(opts.lateCompletionGraceMs > 0) || lease?.kind !== 'remote_run') return;
    expiredLeases.set(lease.leaseId, { lease: { ...lease }, expiredAt: opts.nowFn() });
    while (expiredLeases.size > opts.maxRemoteRuns) expiredLeases.delete(expiredLeases.keys().next().value);
  }

  // Paperclip cancels a run's heartbeat as soon as the run marks its own task done, so a worker whose adapter
  // finished (exit 0) can lose the race to report it: 21 Dec openclaw-cloud, JOSA-1620/1621/1624. Acknowledge that
  // one completion only when it is the same lease, the same worker seat, exit 0, inside the grace window, and the
  // board shows this run's own write made the task terminal (the same ownsResult proof a normal completion uses).
  // Nothing is reopened: the run stays cancelled in the ledger, the lease stays revoked, and the entry is consumed.
  // Returns null to refuse, or 'unknown' when Paperclip has not answered yet and the worker may ask again.
  function acceptLateCompletion(leaseId, worker, body, owned) {
    const cancelled = cancelledLeases.get(leaseId);
    const expired = cancelled ? null : expiredLeases.get(leaseId);
    const entry = cancelled || expired;
    if (!entry) return null;
    const startedAt = cancelled ? entry.cancelledAt : entry.expiredAt;
    const storeMap = cancelled ? cancelledLeases : expiredLeases;
    if (opts.nowFn() - startedAt > opts.lateCompletionGraceMs) {
      storeMap.delete(leaseId);
      return null;
    }
    const { lease } = entry;
    if (!workerMayUseLease(worker, lease)) return null;
    if (Number.isFinite(lease.deadlineAt) && lease.deadlineAt <= opts.nowFn()) return null;
    if (body?.exitCode !== 0 || shutdown.signal.aborted || readEstop(opts.estopFile).active) return null;
    if (owned === null) return 'unknown';
    // Cancel races need the run's own close. An expired lease may still hold the task, or have closed it.
    const proven = cancelled ? owned === 'closed' : owned === 'closed' || owned === 'held';
    if (!proven) {
      storeMap.delete(leaseId); // One answer per lease, whatever the proof says.
      return null;
    }
    return cancelled ? settleLateCompletion(leaseId) : settleExpiredCompletion(leaseId);
  }

  function settleLateCompletion(leaseId) {
    const { lease } = cancelledLeases.get(leaseId);
    cancelledLeases.delete(leaseId);
    // Paperclip started the cancel itself and the board shows the run's own terminal write, so the outcome is
    // known on both sides: stop counting it as an uncollected terminal run (it would block drain forever).
    unservedTerminal.delete(lease.runId);
    opts.log(`[sidecar] lease ${leaseId} late completion accepted after run_cancelled (agent=${lease.agentSlug || 'none'} issue=${lease.issueId || 'none'})`);
    return { ok: true, action: 'complete', lease, lateAfterCancel: true };
  }

  function settleExpiredCompletion(leaseId) {
    const entry = expiredLeases.get(leaseId);
    if (!entry) throw runStateUnavailable();
    const { lease } = entry;
    const rec = remoteRuns.get(lease.runId);
    if (rec && rec.status === 'leased' && rec.leaseId === leaseId) {
      if (!archiveRun(rec, 'done', 0, 'worker', rec.summary || '')) throw runStateUnavailable();
    } else {
      const saved = getRemoteRun(lease.runId);
      // A previous attempt may have rewritten the ledger and then failed before the in-memory receipt was stored.
      if (!(saved?.status === 'done' && saved.exitCode === 0) &&
          !store.rewriteLostRemoteRun(lease.runId, 'done', 0, 'worker')) {
        throw runStateUnavailable();
      }
    }
    expiredLeases.delete(leaseId);
    unservedTerminal.delete(lease.runId);
    completedLeases.set(leaseId, { lease: { ...lease }, completedAt: opts.nowFn() });
    opts.log(`[sidecar] lease ${leaseId} late completion accepted after expiry (agent=${lease.agentSlug || 'none'} issue=${lease.issueId || 'none'})`);
    return { ok: true, action: 'complete', lease, lateAfterExpiry: true };
  }

  function revokeRunLease(leaseId, reason) {
    const lease = store.getLease(leaseId);
    const rec = lease?.kind === 'remote_run' ? remoteRuns.get(lease.runId) : null;
    try {
      return store.revokeLease(leaseId, reason);
    } finally {
      // No live record (a restart could not adopt the run: no adoptable record, lease expired or past its
      // deadline, or ESTOP): settle the ledger row so drain readiness does not count it forever.
      if (!shutdown.signal.aborted && lease?.kind === 'remote_run' && !rec) settleLostRemoteRun(lease.runId);
      if (!shutdown.signal.aborted && rec?.status === 'leased' && rec.leaseId === leaseId) {
        if (reason === 'ttl_expired' || reason === 'expired_or_stopped' || reason === 'expired_or_estop') {
          rememberExpiredLease(lease);
        }
        stopRun(rec, 'failed', 1, 'lease_lost');
        archiveRun(rec);
      }
    }
  }

  // A remote run whose live record is gone (a restart did not adopt it) still needs a terminal
  // disposition, so the outcome is never lost and the run id stays fenced.
  function settleLostRemoteRun(runId) {
    if (!runId) return false;
    try {
      const saved = store.findRemoteRun(sha(runId));
      if (saved?.status) return true;
      return store.finishRemoteRun({ runId, tokenHash: null }, 'failed', 1, 'lease_lost');
    } catch {
      return false;
    }
  }

  // Why an admitted run cannot be settled as an orphan, or null when nothing here still owns it. An orphan is a
  // ledger row with no outcome whose live record, lease and adoptable record are all gone (for example a queued run
  // lost to a restart), so no worker or shim can ever finish it and it blocks drain readiness for good.
  function orphanBlocker(runId, collectLoss) {
    const key = sha(runId);
    const saved = store.findRemoteRun(key);
    if (!saved) return 'run_not_in_ledger';
    if (collectLoss) {
      if (saved.status !== 'failed' || saved.exitCode !== 1 || saved.outcomeKind !== 'lease_lost' ||
          terminalSummaries.has(key)) return 'not_synthetic_loss';
      if (!unservedTerminal.has(runId)) return 'not_awaiting_collection';
      for (const { lease, expiredAt } of expiredLeases.values()) {
        if (lease.runId === runId && !(opts.nowFn() - expiredAt > opts.lateCompletionGraceMs)) return 'late_completion_pending';
      }
      for (const { lease } of cancelledLeases.values()) {
        if (lease.runId === runId) return 'cancelled_lease';
      }
    } else if (saved.status) return 'already_settled';
    if (remoteRuns.has(runId)) return 'live_record';
    if (Object.values(store.state.activeLeases).some((l) => l.runId === runId)) return 'lease_present';
    // Read directly: listAdoptable() hides a read error, and an unreadable record must block, not pass.
    try {
      if (store.runLedger.listAdopt.all().some((row) => row.id === key)) return 'adoptable_record';
    } catch { throw runStateUnavailable(); }
    return null;
  }

  // Settle one orphan run from Paperclip's own receipt. Only a run Paperclip already ended without success, long
  // enough ago for its shim to have gone, qualifies. The ledger row stays, so the run id can never run again.
  async function settleOrphanRun(runId, apply, collectLoss, res) {
    const refuse = (statusCode, reason, extra) => ({ statusCode, body: { error: 'reconciliation_required', reason, runId, ...extra } });
    const stopped = () => shutdown.signal.aborted || readEstop(opts.estopFile).active;
    if (stopped()) return { statusCode: 503, body: { error: 'estop_active' } };
    const before = orphanBlocker(runId, collectLoss);
    if (before) return refuse(before === 'run_not_in_ledger' ? 404 : 409, before);
    const run = await boardRead(`/api/heartbeat-runs/${encodeURIComponent(runId)}`, shutdown.signal);
    if (run?.id !== runId || ((collectLoss || run.companyId) && run.companyId !== opts.companyId)) return refuse(502, 'board_receipt_unreadable');
    const receipt = { status: run.status, agentId: run.agentId ?? null, finishedAt: run.finishedAt ?? null };
    if (!ORPHAN_BOARD_STATUSES.has(run.status)) return refuse(409, 'board_run_not_failed', { receipt });
    const finishedAt = typeof run.finishedAt === 'string' ? Date.parse(run.finishedAt) : NaN;
    if (!(opts.nowFn() - finishedAt >= ORPHAN_MIN_AGE_MS)) return refuse(409, 'board_run_too_recent', { receipt });
    // The board read takes time: prove again that nothing picked the run up and no stop was set meanwhile.
    if (stopped()) return { statusCode: 503, body: { error: 'estop_active' } };
    const after = orphanBlocker(runId, collectLoss);
    if (after) return refuse(409, after);
    if (collectLoss) {
      const outcome = { status: 'failed', exitCode: 1, outcomeKind: 'lease_lost', summary: FIXED_RUN_SUMMARIES.lease_lost };
      // Like a normal result poll, only count a finished response. Never rewrite the replay fence.
      if (apply) res.once('finish', () => {
        try {
          if (stopped() || orphanBlocker(runId, true)) return;
          unservedTerminal.delete(runId);
          opts.log(`[sidecar] collected synthetic lease loss for ${runId} (board status=${run.status})`);
        } catch { /* Uncertain state keeps the drain hold. */ }
      });
      return { statusCode: 200, body: { ok: true, runId, eligible: true, receipt, outcome } };
    }
    if (!apply) return { statusCode: 200, body: { ok: true, runId, eligible: true, settled: false, receipt } };
    if (!store.finishRemoteRun({ runId, tokenHash: null }, 'failed', 1, 'lease_lost')) throw runStateUnavailable();
    opts.log(`[sidecar] orphan run ${runId} settled as failed/lease_lost (board status=${run.status} finishedAt=${run.finishedAt})`);
    return { statusCode: 200, body: { ok: true, runId, eligible: true, settled: true, receipt } };
  }

  function getRemoteRun(runId) {
    const live = remoteRuns.get(runId);
    if (live || !runId) return live;
    const key = sha(runId);
    const saved = store.findRemoteRun(key);
    // An admin disposition without a recoverable token is a fence, not a replayable result.
    if (saved?.status && saved.tokenHash) return {
      runId, ...saved, summary: terminalSummaries.get(key) ?? FIXED_RUN_SUMMARIES[saved.outcomeKind] ?? '',
      reason: REPORTED_RUN_REASONS.has(saved.outcomeKind) ? saved.outcomeKind : undefined,
    };
  }

  // Token check (outside the claim lock) uses upstreamTimeoutMs. Board reads use boardReadTimeoutMs.
  // Other lock-held reads keep the short requestTimeoutMs unless a caller passes a longer limit.
  function httpJson(host, port, method, reqPath, headers = {}, body = null, signal = shutdown.signal,
    timeoutMs = opts.requestTimeoutMs) {
    return requestJson(host, port, method, reqPath, headers, body,
      AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(timeoutMs)]), timeoutMs);
  }

  // Which remote-run seats a polling worker may claim. null = any (no per-profile limit).
  function claimScopeFor(worker, lane = null) {
    if (worker?.profile === 'cloud') return { profile: 'cloud', agents: opts.cloudAgents, remoteOnly: true };
    if (worker?.profile === 'coder') return { profile: 'coder', agents: opts.coderAgents, remoteOnly: true };
    // JOSA-996: a PC worker's cloud lane takes only cloud-to-cloud runs, and only while PCs still claim them.
    if (lane === 'cloud') {
      return { profile: 'pc', agents: opts.pcClaimsCloudAgents ? opts.cloudAgents : new Set(), remoteOnly: true };
    }
    if (lane !== 'pc' && opts.pcClaimsCloudAgents) return { profile: 'pc', agents: null, remoteOnly: false };
    const agents = new Set([...opts.remotePcAgents].filter((a) => !opts.cloudAgents.has(a)));
    return { profile: 'pc', agents, remoteOnly: false };
  }
  function serialQueue() {
    let tail = Promise.resolve();
    return fn => {
      const next = tail.then(fn, fn);
      tail = next.catch(() => {});
      return next;
    };
  }
  const withLock = serialQueue();
  // Serialize competing claims but never queue a lease renewal or completion behind board scans.
  const withClaimLock = serialQueue();
  let bootReconciled = false;
  let nextBootAttemptAt = -Infinity;
  let bootRetryUsed = false;
  const bootPending = () => !opts.remoteRunsOnly && !store.hadExistingState && !bootReconciled;

  // UUID <-> slug cache populated from /api/companies/:cid/agents (fallback /api/agents)
  const agentCache = {
    expiresAt: 0,
    uuidToSlug: new Map(),
    slugToUuid: new Map(),
  };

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

  const nonemptyId = value => typeof value === 'string' && value.trim().length > 0;
  async function readBootInventory(route, key, requireCompletePage = false, signal = pollFence.signal) {
    const res = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', route, automationHeaders(), null, signal);
    const body = res.json;
    const list = Array.isArray(body) ? body : body?.[key];
    // Request the full list; never substitute a fallback for an unverified scoped read.
    if (res.statusCode !== 200 || !Array.isArray(list) ||
        (requireCompletePage && res.headers['x-paperclip-has-more'] !== 'false') ||
        (res.headers['x-paperclip-has-more'] !== undefined && res.headers['x-paperclip-has-more'] !== 'false') ||
        res.headers['x-paperclip-next-offset'] !== undefined || res.headers['x-paperclip-next-after-id'] !== undefined ||
        res.headers['content-range'] !== undefined || res.headers.link !== undefined ||
        (body.hasMore !== undefined && body.hasMore !== false) || body.nextCursor != null || body.nextOffset != null ||
        body.nextAfterId != null || body.pagination != null || (body.total !== undefined && body.total !== list.length)) {
      throw new Error('unverified legacy boot inventory');
    }
    if (list.some(row => !nonemptyId(row?.id)) || new Set(list.map(row => row.id)).size !== list.length) {
      throw new Error('invalid legacy boot inventory rows');
    }
    return list;
  }

  // Both callers hold withLock. The observer never drives retries.
  async function reconcileOnBootIfEmpty(signal = pollFence.signal) {
    if (signal.aborted || readEstop(opts.estopFile).active || !bootPending() || opts.nowFn() < nextBootAttemptAt) return;
    try {
      const scope = opts.companyId && opts.companyId !== 'default' ? `/api/companies/${encodeURIComponent(opts.companyId)}` : '/api';
      // Native company lists suppress pagination headers for actor-filtered inventories.
      const issues = await readBootInventory(`${scope}/issues?status=in_progress`, 'issues', scope !== '/api', signal);
      if (issues.some(issue => issue.status !== 'in_progress' ||
          (issue.assigneeAgentId !== null && !nonemptyId(issue.assigneeAgentId)))) {
        throw new Error('invalid legacy boot issue rows');
      }
      const assigned = issues.filter(issue => issue.assigneeAgentId && !trackingOnly(issue));
      const slugs = new Map();
      if (assigned.length) {
        for (const agent of await readBootInventory(`${scope}/agents`, 'agents', false, signal)) {
          const slug = agent.slug || agent.name;
          if (!nonemptyId(slug)) throw new Error('invalid legacy boot roster rows');
          slugs.set(agent.id, slug);
        }
        if (assigned.some(issue => !slugs.has(issue.assigneeAgentId))) throw new Error('incomplete legacy boot roster');
      }

      if (signal.aborted || shutdown.signal.aborted || readEstop(opts.estopFile).active) return;
      const now = opts.nowFn();
      const previous = store.state.activeLeases;
      const next = new Map(Object.entries(previous));
      const represented = new Set([...next.values()].map(lease => lease.issueId));
      for (const issue of assigned) {
        const slug = slugs.get(issue.assigneeAgentId);
        if (!opts.pcAgents.has(slug) || represented.has(issue.id)) continue;
        const leaseId = issue.checkedOutBy || randomUUID();
        if (!nonemptyId(leaseId) || next.has(leaseId)) throw new Error('conflicting legacy boot lease');
        next.set(leaseId, {
          leaseId,
          issueId: issue.id,
          identifier: issue.identifier || issue.id,
          agentId: issue.assigneeAgentId,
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
          verifiedCallerAuth: buildLeaseVerifiedCallerAuth(slug, now + opts.ttlMs),
        });
      }
      if (next.size !== Object.keys(previous).length) {
        store.state.activeLeases = Object.fromEntries(next);
        try { store.persist(); } catch (err) { store.state.activeLeases = previous; throw err; }
      }
      bootReconciled = true;
    } catch {
      // Allow one immediate caller-driven retry (e.g. recovery just after first status).
      // Sustained failure then admits at most one attempt per cooldown, still under the lock.
      if (bootRetryUsed) nextBootAttemptAt = opts.nowFn() + 5000;
      bootRetryUsed = true;
    }
  }

  /** A run the coder worker can finish without the PC: not marked for the PC, no PC folder, and no repository it can't use. */
  function coderCanRun(issue, project, resources) {
    const labels = (Array.isArray(issue.labels) ? issue.labels : []).map((l) => String(l?.name ?? l).trim().toLowerCase());
    if (labels.includes('needs-pc')) return false;
    const src = project || issue.project || {};
    const spaces = [src.primaryWorkspace, ...(Array.isArray(src.workspaces) ? src.workspaces : [])];
    if (opts.coderRepoJobs) return true;
    return !resources.length && !spaces.some((w) => String(w?.metadata?.pcCwd || '').trim()) &&
      !REPO_MENTION.test(`${issue.title || ''}\n${issue.description || ''}`);
  }

  /** True while a new run should be left for a live coder worker with a free slot. */
  function leaveForCoder(rec, now) {
    if (!opts.coderFirstMs || rec.coderDeclined || !opts.coderAgents.has(rec.agentSlug)) return false;
    if (!(now - rec.queuedAt < opts.coderFirstMs)) return false;
    if (!(now - (lastPoll.coder?.at ?? -Infinity) < CODER_ALIVE_MS)) return false;
    return canClaimUnderWip({ targetAgentSlug: rec.agentSlug }, null, now, 'coder').ok;
  }

  function canClaimUnderWip(candidate, agentFilterSlug, now, profile = 'pc') {
    const active = store.getActiveLeases(now);
    const targetSlug = agentFilterSlug || candidate.targetAgentSlug;
    // The global limit is per worker profile: VM cloud-worker leases do not use the PC's slots or the
    // reverse. Leases from before profiles were recorded count as PC leases. Repo limits stay shared.
    // JOSA-996: on the PC profile, cloud-to-cloud runs neither count toward nor wait for the PC slots.
    const mine = active.filter((l) => (l.workerProfile || 'pc') === profile);
    const cloudLane = profile === 'pc' && opts.cloudAgents.has(targetSlug);
    if (cloudLane) {
      if (mine.filter((l) => opts.cloudAgents.has(l.agentSlug)).length >= opts.maxCloudLaneWip) {
        return { ok: false, reason: 'wip_cloud_lane_limit' };
      }
    } else if (profile === 'coder') {
      if (mine.length >= opts.maxCoderWip) return { ok: false, reason: 'wip_coder_limit' };
    } else if (mine.filter((l) => profile !== 'pc' || !opts.cloudAgents.has(l.agentSlug)).length >= opts.maxPcGlobalWip) {
      return { ok: false, reason: 'wip_pc_global_limit' };
    }
    if (targetSlug === 'openclaw-local') {
      const openclawCount = active.filter((l) => l.agentSlug === 'openclaw-local').length;
      if (openclawCount >= opts.maxOpenclawLocalWip) {
        return { ok: false, reason: 'wip_openclaw_local_limit' };
      }
    }
    if (candidate.workspaceKnown) {
      // Remote runs know the project's repo and every folder the PC adapter might run in (`resources`,
      // fingerprints only). Jobs sharing any of them run one at a time, across projects too. A job beside an older
      // todo/wakeup/reconciled lease in the same project (folder unknown) waits, and so does any job whose project
      // could not be read. Otherwise up to maxProjectWip jobs from one project run at once.
      const sameProject = candidate.projectId ? active.filter((l) => l.projectId === candidate.projectId) : [];
      if (sameProject.some((l) => l.kind !== 'remote_run' || l.folderUnknown || !Array.isArray(l.resources))) {
        return { ok: false, reason: 'wip_repo_limit' };
      }
      if (candidate.folderUnknown && sameProject.length) return { ok: false, reason: 'wip_project_limit' };
      const mineRes = new Set(candidate.resources || []);
      if (mineRes.size) {
        const shared = active.filter((l) => Array.isArray(l.resources) ? l.resources.some((r) => mineRes.has(r))
          : l.repo != null && mineRes.has(l.repo)).length;
        if (shared >= opts.maxRepoWip) return { ok: false, reason: 'wip_repo_limit' };
      }
      if (sameProject.length >= opts.maxProjectWip) return { ok: false, reason: 'wip_project_limit' };
      return { ok: true };
    }
    // Todo/wakeup candidates do not know the folder: any remote lease in the same project blocks them.
    if (candidate.projectId && active.some((l) => l.kind === 'remote_run' && l.projectId === candidate.projectId)) {
      return { ok: false, reason: 'wip_repo_limit' };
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
      fetchCompanyIssues(hdrs, 'todo', signal),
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

  async function boardRead(path, signal, timeoutMs = opts.claimBoardTimeoutMs) {
    lastBoardTimedOut = false;
    try {
      const response = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', path, automationHeaders(), null,
        signal, timeoutMs);
      return response?.statusCode === 200 ? response.json : null;
    } catch {
      lastBoardTimedOut = true;
      return null;
    }
  }

  function noteBoardNotReady(rec) {
    rec.boardFails = (rec.boardFails || 0) + 1;
    const step = CLAIM_BOARD_BACKOFF_MS[Math.min(rec.boardFails - 1, CLAIM_BOARD_BACKOFF_MS.length - 1)];
    rec.notReadyUntil = opts.nowFn() + (lastBoardTimedOut ? step : opts.candidateRecheckMs);
    noteSkip('board_not_ready');
  }

  async function readIssue(id, signal) {
    const result = await boardRead(`/api/issues/${encodeURIComponent(id)}`, signal);
    const issue = result?.issue ?? result;
    return issue?.id === id ? issue : null;
  }

  // A queued process is not yet work. Prove the current assignment immediately before admission.
  async function remoteCandidate(rec, signal) {
    const run = await boardRead(`/api/heartbeat-runs/${encodeURIComponent(rec.runId)}`, signal);
    if (run?.id !== rec.runId || run.agentId !== rec.agentId || run.status !== 'running') return null;
    const snap = run.contextSnapshot || run.context_snapshot || {};
    const id = run.issueId || snap.issueId || snap.taskId;
    if (!id || [snap.issueId, snap.taskId, rec.issueId].some(v => v && v !== id)) return null;
    const issue = await readIssue(id, signal);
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

  // One read of the ownership proof. null = Paperclip gave no usable answer (slow, down or refusing), which proves nothing.
  async function ownershipRead(path) {
    const res = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', path, automationHeaders(), null,
      shutdown.signal, opts.ownershipReadMs).catch(() => null);
    if (res?.statusCode === 404) return { json: null };
    return res?.statusCode === 200 && res.json ? res : null;
  }

  // The adapter may already have released ownership in a terminal update. In that case
  // require the actual transition by this run. A transport success is not task proof.
  // 'held' = the run still holds the task, 'closed' = its own terminal write released it, false = neither,
  // null = Paperclip did not answer, so it is not known.
  async function ownsResult(lease) {
    const endpoint = `/api/issues/${encodeURIComponent(lease.issueId)}`;
    const read = await ownershipRead(endpoint);
    if (!read) return null;
    const issue = read.json?.issue ?? read.json;
    if (issue?.id !== lease.issueId || issue.assigneeAgentId !== lease.agentId) return false;
    const owners = [issue.executionRunId, issue.checkoutRunId].filter(Boolean);
    if (owners.length) return owners.every(id => id === lease.runId) && 'held';
    if (!['done', 'blocked', 'in_review'].includes(issue.status)) return false;
    const feed = await ownershipRead(`${endpoint}/activity`);
    if (!feed) return null;
    const events = Array.isArray(feed.json) ? feed.json : feed.json?.items;
    if (!Array.isArray(events)) return false;
    const changes = events.filter(e => e?.action === 'issue.updated' && e.details?.status);
    changes.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const last = changes[0];
    return last?.runId === lease.runId && last.details.status === issue.status &&
      Date.parse(last.createdAt) >= lease.claimedAt && 'closed';
  }

  // Waits a short while for the proof and answers null if it is still running, so the worker can ask again. The read
  // carries on meanwhile and the next request joins it: a slow Paperclip needs one long read, not many cut-off ones.
  // Runs outside the lease lock, so it never holds up heartbeats or other completions.
  async function proveOwnership(leaseId, lease, waitMs = opts.ownershipWaitMs) {
    let proof = ownershipProofs.get(leaseId);
    if (!proof || performance.now() - proof.answeredAt > opts.ownershipFreshMs) {
      proof = {};
      ownershipProofs.set(leaseId, proof);
      proof.done = ownsResult(lease).catch(() => null).then((value) => {
        // The task can be reassigned a moment later, so an answer is kept only to bridge the workers' 0.1 s gap between
        // requests. The same limit is checked again inside the lease lock.
        proof.answeredAt = performance.now();
        const forget = () => { if (ownershipProofs.get(leaseId) === proof) ownershipProofs.delete(leaseId); };
        if (value === null) forget();
        else setTimeout(forget, opts.ownershipFreshMs).unref();
        return { value };
      });
    }
    let timer;
    const answer = await Promise.race([proof.done, new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); })]);
    clearTimeout(timer);
    if (answer && ownershipProofs.get(leaseId) === proof) ownershipProofs.delete(leaseId); // Used once.
    return { value: answer?.value ?? null, answeredAt: proof.answeredAt };
  }

  async function tryClaimWork(agentFilter, scope, signal, checkPoll) {
    const profile = scope.profile || 'pc';
    return withClaimLock(async () => {
      checkPoll();
      await reconcileOnBootIfEmpty(signal);
      checkPoll();
      if (bootPending()) return { ok: true, lease: null, issue: null };
      const now = opts.nowFn();
      for (const [id, l] of Object.entries(store.state.activeLeases)) {
        if (l.expiresAt <= now) {
          revokeRunLease(id, 'ttl_expired');
        }
      }

      const agentFilterSlug = resolveAgentSlug(agentFilter);
      // 0. Server-created remote runs first (they already own a heartbeat run + checkout).
      const lane = `${profile}:${agentFilterSlug || '*'}`;
      const recovery = rec => rec.env?.PAPERCLIP_WAKE_REASON === 'issue_recovery_action_restored';
      const rank = rec => Number(recovery(rec) !== preferRecovery.has(lane));
      // One roster read per scan, not one per queued run (20 Dec: per-run re-reads of agents, runs and issues
      // multiplied Paperclip load ~15x while runs were queueing).
      let roster;
      scanSkips = {};
      const projectReads = new Map(); // One project read per scan per project, not per queued run.
      for (const rec of [...remoteRuns.values()].sort((a,b) => rank(a) - rank(b))) {
        checkPoll();
        expireQueued(rec, opts.nowFn());
        if (rec.status !== 'queued') continue;
        // A run whose board state was not ready is re-read at most every candidateRecheckMs.
        if (rec.notReadyUntil && opts.nowFn() < rec.notReadyUntil) { noteSkip('board_not_ready'); continue; }
        if (agentFilterSlug && rec.agentSlug !== agentFilterSlug) continue;
        if (scope.agents && !scope.agents.has(rec.agentSlug)) continue;
        if (rec.agentSlug === 'claude-desktop') continue;
        if (profile === 'coder' && rec.coderDeclined) continue;
        if (profile === 'pc' && leaveForCoder(rec, now)) { noteSkip('left_for_coder'); continue; }
        const preWip = canClaimUnderWip({targetAgentSlug:rec.agentSlug}, agentFilterSlug, now, profile);
        if (!preWip.ok) { noteSkip(preWip.reason); continue; }
        const lookupSignal = AbortSignal.any([signal, rec.queueFence.signal]);
        if (roster === undefined) {
          const agents = await boardRead(`/api/companies/${encodeURIComponent(opts.companyId)}/agents`, signal);
          roster = Array.isArray(agents) ? agents : agents?.agents ?? null;
          checkPoll();
        }
        const agent = Array.isArray(roster) && roster.find(a => a.id === rec.agentId);
        // 'error' is allowed: Paperclip marks an agent 'error' after one failed run but still queues its next
        // run, and refusing it here kept the agent stuck (each unclaimed run failed again). Paused, terminated
        // and pending-approval agents stay skipped.
        if (!Array.isArray(roster) && lastBoardTimedOut) { noteBoardNotReady(rec); continue; }
        if (!agent || !['running','idle','active','error'].includes(agent.status)) { noteSkip('agent_not_ready'); continue; }
        if (availabilityBlocked(agent, opts.nowFn())) { noteSkip('agent_unavailable'); continue; }
        checkPoll();
        if (rec.status !== 'queued') continue;
        const candidate = { ...rec, env: { ...rec.env } };
        const issue = await remoteCandidate(candidate, lookupSignal);
        checkPoll();
        // An unreadable issue, or one with no projectId key at all, is malformed: fail closed. An explicit
        // projectId null is a real project-less task and goes to the NO_PROJECT_BUCKET.
        const noProject = !!issue && typeof issue === 'object' && issue.projectId === null;
        if (!noProject && !issue?.projectId) {
          noteBoardNotReady(rec);
          continue;
        }
        rec.boardFails = 0;
        const projectId = noProject ? NO_PROJECT_BUCKET : issue.projectId;
        // Read the project the way the PC adapter does, so the folder key covers every folder it may pick.
        let project = null;
        if (!noProject) {
          project = projectReads.get(projectId);
          if (project === undefined) {
            project = await boardRead(`/api/projects/${encodeURIComponent(projectId)}`, lookupSignal);
            projectReads.set(projectId, project ?? null);
          }
        }
        checkPoll();
        const claimedAt = opts.nowFn();
        expireQueued(rec, claimedAt);
        if (remoteRuns.get(rec.runId) !== rec || rec.status !== 'queued' || readEstop(opts.estopFile).active) continue;
        const ws = workspaceResources(project && typeof project === 'object' ? project : null, issue);
        const resources = ws.resources;
        // An unreadable project proves nothing about its repository, so that run is left to the PC too.
        if (profile === 'coder' && ((!noProject && ws.folderUnknown) || !coderCanRun(issue, project, resources))) {
          rec.coderDeclined = true;
          noteSkip('coder_declined');
          continue;
        }
        // No project means no project folder to fail to read: the bucket's own cap applies, not the unknown-folder rule.
        const folderUnknown = noProject ? false : ws.folderUnknown;
        if (store.hasActiveIssueLease(issue.id, claimedAt)) { noteSkip('issue_lease_held'); continue; }
        const fullWip = canClaimUnderWip({projectId, resources, folderUnknown, workspaceKnown:true, targetAgentSlug:rec.agentSlug},
          agentFilterSlug, claimedAt, profile);
        if (!fullWip.ok) { noteSkip(fullWip.reason); continue; }
        if (availabilityBlocked(agent, claimedAt, { claim: true, runId: rec.runId, issueId: issue.id })) { noteSkip('agent_unavailable'); continue; }
        const timeoutMs = Math.min(rec.timeoutMs || opts.maxExecutionMs, opts.maxExecutionMs);
        const leaseExpiresAt = claimedAt + Math.min(opts.ttlMs, timeoutMs);
        const lease = {
          leaseId: randomUUID(), issueId:issue.id, identifier:issue.identifier || issue.id,
          agentId:rec.agentId, agentSlug:rec.agentSlug, runId:rec.runId, projectId, repo:resources[0] ?? null,
          resources, folderUnknown,
          status:issue.status, kind:'remote_run', wakeupId:null, claimedAt, lastHeartbeatAt:claimedAt,
          deadlineAt:claimedAt + timeoutMs, expiresAt:leaseExpiresAt,
          heartbeatIntervalMs:opts.heartbeatIntervalMs, timeoutMs, workerProfile:profile,
          verifiedCallerAuth: buildLeaseVerifiedCallerAuth(rec.agentSlug, leaseExpiresAt),
        };
        store.addLease(lease);
        queueWaits.delete(queueKey(rec));
        if (rec.issueId !== issue.id) queueWaits.delete(issue.id);
        persistQueueWaits();
        Object.assign(rec, { issueId:issue.id, status:'leased', leaseId:lease.leaseId, updatedAt:claimedAt });
        // The slim restart record is saved on the worker's first heartbeat, not here: a heartbeat proves the worker
        // holds the lease, so a crash between grant and hand-off never leaves an adopted run nobody is running.
        // Until then the run counts in unadoptableRuns and a restart fences it (the pre-adoption behaviour).
        rec.adoptSaved = false;
        clearTimeout(rec.queueTimer);
        if (recovery(rec)) preferRecovery.delete(lane);
        else preferRecovery.add(lane);
        delete rec.env;
        candidate.env.PAPERCLIP_TASK_ID = issue.id;
        emitSkipSummary();
        return { ok:true, lease:{...lease, runEnv:candidate.env}, issue };
      }
      emitSkipSummary();
      // The cloud worker only runs server-created remote runs; it never self-claims todo/in_review issues.
      if (opts.remoteRunsOnly || scope.remoteOnly) return { ok: true, lease: null, issue: null };
      // No PC slot free (and no cloud lane seat a PC scan could use): the todo/wakeup reads could not lead to a claim.
      if (profile === 'pc' && !scope.agents) {
        const full = (slug) => canClaimUnderWip({ targetAgentSlug: slug }, agentFilterSlug, now, profile).reason;
        const cloudSlug = [...opts.cloudAgents][0];
        const cloudBlocked = agentFilterSlug ? !opts.cloudAgents.has(agentFilterSlug) : !cloudSlug || full(cloudSlug) === 'wip_cloud_lane_limit';
        if (cloudBlocked && full(undefined) === 'wip_pc_global_limit') return { ok: true, lease: null, issue: null };
      }
      const candidates = await fetchCandidates(agentFilterSlug, signal);
      const attemptedIssues = new Set();
      for (const cand of candidates) {
        checkPoll();
        if (scope.agents && opts.cloudAgents.has(cand.targetAgentSlug)) continue;
        const now = opts.nowFn();
        if (attemptedIssues.has(cand.issueId) || Object.hasOwn(store.state.legacyClaimHolds, cand.issueId)) continue;
        if (store.hasActiveIssueLease(cand.issueId, now)) continue;
        const wip = canClaimUnderWip(cand, agentFilterSlug, now);
        if (!wip.ok) continue;
        const issue = cand.issueId ? await readIssue(cand.issueId, signal) : null;
        checkPoll();
        if (Object.hasOwn(store.state.legacyClaimHolds, cand.issueId)) continue;
        if (issue?.status !== 'todo' || trackingOnly(issue)) continue;
        if (availabilityBlocked({ id: cand.targetAgentId, name: cand.targetAgentSlug }, opts.nowFn(), { claim: true })) continue;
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
          expectedStatuses: ['todo'],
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
        if (!mutationConfirmed(checkoutRes) || updatedIssue?.id !== cand.issueId ||
            updatedIssue.status !== 'in_progress' || updatedIssue.assigneeAgentId !== cand.targetAgentId ||
            updatedIssue.assigneeUserId || !legacyOwned(updatedIssue, { leaseId })) {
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
            if (mutationConfirmed(consumed) && consumed.json?.consumed === true) {
              store.markWakeupConsumed(cand.wakeupId, now);
            } else {
              consumeFailure = consumed;
            }
          }
          if (consumeFailure === undefined) checkPoll();
        } catch (err) {
          // A best-effort unlock can clear a replacement checkout. Keep a reconciliation hold.
          hold('release');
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
          verifiedCallerAuth: buildLeaseVerifiedCallerAuth(cand.targetAgentSlug, claimedAt + opts.ttlMs),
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

  function legacyOwned(issue, lease) {
    if (!issue) return false;
    const ownsCheckout = issue.checkedOutBy === lease.leaseId ||
      issue.checkoutRunId === (lease.runId || lease.leaseId);
    return ownsCheckout && (issue.checkedOutBy == null || issue.checkedOutBy === lease.leaseId) &&
      [issue.checkoutRunId, issue.executionRunId].every((id) => id == null || id === (lease.runId || lease.leaseId)) &&
      (issue.executionLockedAt == null || issue.executionRunId != null);
  }

  function holdLegacySettlement(issueId, leaseId, wakeupId) {
    // A lost response, crash, or unlock is not permission to run the issue again.
    store.state.legacyClaimHolds[issueId] ??= { stage: 'settlement', leaseId, wakeupId: wakeupId || null };
    store.persist();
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
    let admitting = false;
    try {
      if (shutdown.signal.aborted) return sendJson(res, 503, { error: "shutting_down" });
      const urlObj = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();
      admitting = (method === 'POST' && pathname === '/remote-runs') ||
        (method === 'GET' && ['/worker-leases/poll', '/worker-leases/status'].includes(pathname));
      if (admitting) inFlightAdmissions++;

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
          if (!runId.trim()) return sendJson(res, 400, { error: 'runId_required' });
          if (!store.runLedgerFile) throw runStateUnavailable();
          const existing = getRemoteRun(runId);
          if (existing) {
            if (existing.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
            expireQueued(existing);
            requireDurableOutcome(existing);
            return sendJson(res, 200, { ok: true, status: existing.status });
          }
          const tokenHash = sha(token);
          const pendingKey = JSON.stringify([runId, tokenHash]);
          const pending = pendingRegistrations.get(pendingKey) ?? { count: 0, cancelled: false };
          pending.count++;
          pendingRegistrations.set(pendingKey, pending);
          try {
            let ident;
            try {
              ident = await (opts.verifyRunToken
                ? opts.verifyRunToken(token, runId)
                : httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', '/api/agents/me',
                    { authorization: `Bearer ${token}`, 'x-paperclip-run-id': runId }, null, shutdown.signal,
                    opts.upstreamTimeoutMs).then((r) => {
                      if (r.statusCode === 200 && r.json?.id) return { agentId: r.json.id };
                      if (r.statusCode >= 500 || r.statusCode === 429) {
                        const err = new Error(`upstream_${r.statusCode}`);
                        err.code = 'upstream_unavailable';
                        throw err;
                      }
                      return null;
                    }));
            } catch (err) {
              if (isUpstreamTransient(err)) return sendJson(res, 503, { error: 'upstream_timeout' });
              throw err;
            }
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
              requireDurableOutcome(registered);
              return sendJson(res, 200, { ok: true, status: registered.status });
            }
            const runKey = sha(runId);
            if (store.findRemoteRun(runKey)) return sendJson(res, 409, { error: 'remote_run_reconciliation_required' });
            if (remoteRuns.size >= opts.maxRemoteRuns) {
              const now = opts.nowFn();
              for (const candidate of remoteRuns.values()) {
                const lease = candidate.status === 'leased' && store.getLease(candidate.leaseId);
                if (lease && lease.expiresAt <= now) revokeRunLease(candidate.leaseId, 'ttl_expired');
                else expireQueued(candidate, now);
                if (remoteRuns.size < opts.maxRemoteRuns) break;
              }
            }
            if (remoteRuns.size >= opts.maxRemoteRuns) {
              return sendJson(res, 503, { error: 'remote_run_capacity' });
            }
            const admission = store.admitRemoteRun(runKey, opts.maxRemoteRunFences);
            if (admission === 'capacity') return sendJson(res, 503, { error: 'remote_run_capacity' });
            if (admission === 'fenced') {
              return sendJson(res, 409, { error: 'remote_run_reconciliation_required' });
            }
            const queuedAt = opts.nowFn();
            pruneQueueWaits(queuedAt);
            const waitKey = env.PAPERCLIP_TASK_ID || env.PAPERCLIP_ISSUE_ID || `run:${runId}`;
            let wait = queueWaits.get(waitKey);
            // A hold that has run out starts a fresh wait (and, if it is also too long, one new alert). The hold runs
            // from the confirmed alert, or, if Paperclip never confirmed it, from when the allowance ran out, so an
            // alert that keeps failing cannot block the task forever.
            const heldSince = wait ? (wait.alertedAt ?? wait.exhaustedAt) : null;
            if (!wait || (heldSince != null && queuedAt - heldSince >= opts.queueAlertHoldMs)) {
              wait = { firstQueuedAt: queuedAt, queuedMs: 0, touchedAt: queuedAt, exhaustedAt: null, alertedAt: null, alertPending: false, alertAmbiguous: false };
              queueWaits.set(waitKey, wait);
              persistQueueWaits();
            }
            const rec = {
              runId, agentId: ident.agentId, agentSlug,
              issueId: env.PAPERCLIP_TASK_ID || env.PAPERCLIP_ISSUE_ID || null,
              env, tokenHash, status: 'queued', leaseId: null, exitCode: null, summary: '',
              timeoutMs: Number(body?.timeoutMs) > 0 ? Math.max(1, Number(body.timeoutMs)) : null,
              queuedAt, queueWait: wait,
              queueDeadline: queuedAt + Math.max(0, Math.min(opts.queueTtlMs, opts.maxQueueWaitMs - wait.queuedMs)),
              queueFence: new AbortController(),
            };
            remoteRuns.set(runId, rec);
            // If the worker wait budget is already spent, settle immediately using the same rules as timer expiry.
            if (rec.queueDeadline <= queuedAt) {
              expireQueued(rec, queuedAt);
              requireDurableOutcome(rec);
              return sendJson(res, 200, { ok: true, status: rec.status });
            }
            // After the one alert, retries fail fast for the hold window instead of queueing again.
            if (wait.alertedAt != null && queuedAt - wait.alertedAt < opts.queueAlertHoldMs) {
              stopRun(rec, QUEUE_WAIT_EXCEEDED.status, QUEUE_WAIT_EXCEEDED.exitCode, QUEUE_WAIT_EXCEEDED.reason);
              if (!archiveRun(rec)) throw runStateUnavailable();
              return sendJson(res, 200, { ok: true, status: rec.status });
            }
            if (pending.cancelled) {
              stopRun(rec, 'cancelled', 143, 'cancelled');
              if (!archiveRun(rec)) throw runStateUnavailable();
              return sendJson(res, 200, { ok: true, status: rec.status });
            }
            rec.queueTimer = setTimeout(() => expireQueued(rec, rec.queueDeadline),
              Math.max(0, rec.queueDeadline - queuedAt)).unref();
            notifyPollWaiters('remote_run_queued');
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
            throw runStateUnavailable();
          }
          return sendJson(res, 404, { error: 'unknown_run' });
        }
        if (rec.tokenHash !== sha(token)) return sendJson(res, 403, { error: 'run_token_mismatch' });
        if (method === 'POST' && m[2]) {
          expireQueued(rec);
          if (rec.status === 'queued' || rec.status === 'leased') {
            const liveLease = rec.status === 'leased' && rec.leaseId ? store.getLease(rec.leaseId) : null;
            stopRun(rec, 'cancelled', 143, 'cancelled');
            try {
              if (liveLease) {
                store.revokeLease(rec.leaseId, 'run_cancelled');
                rememberCancelledLease(liveLease);
              }
            } finally {
              if (!archiveRun(rec)) throw runStateUnavailable();
            }
          }
          requireDurableOutcome(rec);
          return sendJson(res, 200, { ok: true, status: rec.status });
        }
        if (method === 'GET') {
          expireQueued(rec);
          if (rec.status === 'leased') {
            const lease = store.getLease(rec.leaseId);
            if (!lease || lease.expiresAt <= opts.nowFn() || readEstop(opts.estopFile).active) {
              if (lease) revokeRunLease(rec.leaseId, 'expired_or_estop');
              else {
                stopRun(rec, 'failed', 1, 'lease_lost');
                archiveRun(rec);
              }
            }
          }
          requireDurableOutcome(rec);
          const out = { ok: true, runId: rec.runId, status: rec.status, exitCode: rec.exitCode, summary: rec.summary, reason: rec.reason, outcomeKind: rec.outcomeKind };
          if (terminalRunStatuses.has(rec.status)) res.once('finish', () => { unservedTerminal.delete(rec.runId); });
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { error: 'method_not_allowed' });
      }

      // Require a worker credential on /worker-leases/*, /admin/*, /estop, and /ops/config:
      // per-agent key (hashed, with expiry) or the legacy shared token (optionally expiring).
      let worker = null;
      if (pathname.startsWith('/worker-leases') || pathname.startsWith('/admin/') || pathname === '/estop' || pathname === '/ops/config') {
        worker = authenticateWorker(req.headers.authorization);
        if (!worker.ok) {
          return sendJson(res, 401, { error: 'unauthorized_worker_token', reason: worker.reason });
        }
        if (worker.profile === 'coder' && !CODER_ROUTES.some(([m, re]) => m === method && re.test(pathname))) {
          return sendJson(res, 403, { error: 'not_for_coder_key' });
        }
      }

      if (method === 'GET' && pathname === '/ops/config') {
        res.setHeader('Cache-Control', 'no-store');
        return sendJson(res, 200, {
          ok: true,
          config: effectivePublicConfig(),
          warnings: configReport.warnings,
        });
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
          for (const id of ids) revokeRunLease(id, 'estop');
          return ids.length;
        });
        console.warn(`[paperclip-lease-sidecar] ESTOP set by ${state.by}: ${state.reason} (revoked ${revoked} leases)`);
        return sendJson(res, 200, { ok: true, estop: state, revokedLeases: revoked });
      }

      if (method === 'GET' && pathname === '/worker-leases/drain-readiness') {
        const counts = { queued: 0, running: 0, terminalUncollected: unservedTerminal.size,
          activeLeases: Object.keys(store.state.activeLeases).length,
          unknownRuns: Object.keys(store.state.legacyClaimHolds).length + Number(unservedOverflow),
          // Leased runs whose adoptable record was not saved: a restart would fence them, so they block a restart.
          unadoptableRuns: 0 };
        for (const rec of remoteRuns.values()) {
          if (rec.status === 'queued') counts.queued++;
          else if (rec.status === 'leased') { counts.running++; if (rec.adoptSaved !== true) counts.unadoptableRuns++; }
          else counts.unknownRuns++; // Includes terminal runs whose durable write has not completed.
        }
        try {
          const pending = store.runLedger?.db.prepare('SELECT count(*) AS n FROM runs WHERE status IS NULL').get().n ?? 0;
          counts.unknownRuns += Math.max(0, pending - remoteRuns.size);
        } catch { counts.unknownRuns++; }
        const bootReconciliationPending = bootPending();
        res.setHeader('Cache-Control', 'no-store');
        return sendJson(res, 200, {
          ok: true, admission: 'unknown', inFlightAdmissions, bootReconciliationPending, ...counts, adoptedRuns,
          lastSkipReasons: { ...lastSkipReasons, counts: { ...lastSkipReasons.counts } },
          sidecarIdle: inFlightAdmissions === 0 && !bootReconciliationPending && Object.values(counts).every((n) => n === 0),
        });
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
        await withClaimLock(() => reconcileOnBootIfEmpty());
        // Until the legacy boot reconciliation is proven, the sidecar cannot certify it is idle.
        if (bootPending()) return sendJson(res, 503, { ok: false, error: 'boot_reconciliation_pending' });
        return sendJson(res, 200, {
          ok: true,
          activeLeases: Object.values(store.state.activeLeases),
          revokedLeases: { ...store.state.revokedLeases, ...Object.fromEntries(store.recentRemoteRevocations) },
          pcClaimsCloudAgents: opts.pcClaimsCloudAgents,
          ...(!opts.remoteRunsOnly && { legacyClaimHolds: store.state.legacyClaimHolds }),
          lastPoll, adoptedRuns,
        });
      }

      if (method === 'POST' && pathname === '/worker-leases/notify') {
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        const rawReason = typeof body?.reason === 'string' ? body.reason.trim() : '';
        const reason = rawReason.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64) || 'notify';
        const woken = notifyPollWaiters(reason);
        return sendJson(res, 200, { ok: true, woken, reason });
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

        const requestedLane = urlObj.searchParams.get('lane');
        const lane = ['pc', 'cloud'].includes(requestedLane) ? requestedLane : null;
        const scope = claimScopeFor(worker, lane);
        lastPoll[lane === 'cloud' ? `${scope.profile}:${lane}` : scope.profile] = { at: opts.nowFn(), workerId: String(urlObj.searchParams.get('workerId') || '').slice(0, 80) };
        let seqBefore = wakeupSeq;
        let result = await tryClaimWork(agentId, scope, signal, checkPoll);
        if (result.ok && !result.lease && waitMs > 0) {
          const pollStepMs = opts.pollIntervalMs ?? 1500;
          const deadline = Date.now() + waitMs;
          while (result.ok && !result.lease && Date.now() < deadline) {
            await waitForWakeup(Math.min(pollStepMs, deadline - Date.now()), signal, seqBefore).catch(checkPoll);
            seqBefore = wakeupSeq;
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
            revokeRunLease(leaseId, 'ttl_expired');
            return sendJson(res, 409, { error: 'lease_revoked', reason: 'ttl_expired', leaseId });
          }
          if (existing.kind === 'remote_run') {
            const run = remoteRuns.get(existing.runId);
            if (run?.status !== 'leased' || run.leaseId !== leaseId) {
              // No live run record (a restart that could not adopt it, see adoptLeasedRuns). Fence the renewal, but keep the
              // lease and the unknown run visible: a force-release must still be able to settle the
              // run durably, and the drain must keep reporting the seat as not idle.
              if (run && (!run.outcomeKind || run.leaseId !== leaseId)) {
                store.revokeLease(leaseId, 'missing_remote_run');
              }
              return sendJson(res, 409, { error: 'lease_revoked', leaseId });
            }
          }
          const updated = store.touchLease(leaseId, opts.ttlMs, now);
          if (existing.kind === 'remote_run') {
            const run = remoteRuns.get(existing.runId);
            // First heartbeat = confirmed hand-off: now save the slim restart record (no env, no raw token).
            if (run && run.adoptSaved !== true) {
              run.adoptSaved = store.saveAdoptable(run, updated);
              if (!run.adoptSaved) opts.log('[sidecar] adoptable run record not saved; a restart will fence this run (counted in unadoptableRuns)');
            }
          }
          return sendJson(res, 200, { ok: true, lease: updated });
        });
      }

      const relOrCompleteMatch =
        method === 'POST' && pathname.match(/^\/worker-leases\/([^/]+)\/(release|complete)$/);
      if (relOrCompleteMatch) {
        const leaseId = decodeURIComponent(relOrCompleteMatch[1]);
        const action = relOrCompleteMatch[2];
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        const unconfirmed = () => {
          opts.log(`[sidecar] lease ${leaseId} completion not confirmed yet: Paperclip has not said who owns the task`);
          return sendJson(res, 503, { error: 'ownership_unconfirmed', leaseId });
        };
        // Prove ownership before taking the lock. Everything else is checked again inside it. If Paperclip cancels the
        // run meanwhile (the cancel route does not take the lock), 'held' is out of date, so read once more.
        let owned = null;
        let ownedAt;
        let wasRevoked = false;
        if (action === 'complete') {
          // One wait for the whole request: both workers give up on a reply after 15 s and never resend after that.
          const waitUntil = performance.now() + opts.ownershipWaitMs;
          for (let read = 0; read < 2; read += 1) {
            wasRevoked = store.isRevoked(leaseId);
            const target = wasRevoked
              ? (cancelledLeases.get(leaseId)?.lease || expiredLeases.get(leaseId)?.lease)
              : store.getLease(leaseId);
            if (target?.kind !== 'remote_run' || !workerMayUseLease(worker, target) || readEstop(opts.estopFile).active ||
                !Number.isInteger(body?.exitCode) || (wasRevoked && body.exitCode !== 0)) break;
            ({ value: owned, answeredAt: ownedAt } = await proveOwnership(leaseId, target, Math.max(0, waitUntil - performance.now())));
            if (owned !== 'held' || wasRevoked || !store.isRevoked(leaseId)) break;
          }
        }
        return await withLock(async () => {
          // Another request may have held the lock for a while; an answer that aged meanwhile has to be read again.
          if (owned !== null && performance.now() - ownedAt > opts.ownershipFreshMs) owned = null;
          if (store.isRevoked(leaseId)) {
            if (action === 'complete') {
              const lateOwned = owned === 'held' && !wasRevoked ? null : owned;
              const late = acceptLateCompletion(leaseId, worker, body, lateOwned);
              if (late === 'unknown') return unconfirmed();
              if (late) return sendJson(res, 200, late);
              const done = completedLeases.get(leaseId);
              if (done && body?.exitCode === 0 && workerMayUseLease(worker, done.lease)) {
                return sendJson(res, 200, { ok: true, action: 'complete', lease: done.lease, idempotent: true });
              }
              const saved = getRemoteRun(cancelledLeases.get(leaseId)?.lease?.runId || expiredLeases.get(leaseId)?.lease?.runId || done?.lease?.runId);
              if (saved?.status === 'done' && saved.exitCode === 0) {
                return sendJson(res, 200, { ok: true, action: 'complete', lease: { leaseId, runId: saved.runId }, idempotent: true });
              }
            }
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          }
          const lease = store.getLease(leaseId);
          if (!lease) {
            const done = completedLeases.get(leaseId);
            if (action === 'complete' && done && body?.exitCode === 0 && workerMayUseLease(worker, done.lease)) {
              return sendJson(res, 200, { ok: true, action: 'complete', lease: done.lease, idempotent: true });
            }
            return sendJson(res, 410, { error: 'lease_revoked', leaseId });
          }
          if (!workerMayUseLease(worker, lease)) return sendJson(res, 403, { error: 'lease_worker_mismatch' });
          const stopped = () => shutdown.signal.aborted || readEstop(opts.estopFile).active || lease.expiresAt <= opts.nowFn();
          const rejectStale = () => {
            revokeRunLease(leaseId, 'expired_or_stopped');
            return sendJson(res, 409, { error: 'lease_revoked', leaseId });
          };
          if (lease.kind === 'remote_run') {
            const rec = remoteRuns.get(lease.runId);
            if (rec?.outcomeKind && rec.leaseId === leaseId) {
              if (action === 'complete' && rec.status === 'done' && rec.exitCode === 0) {
                return sendJson(res, 200, { ok: true, action: 'complete', lease, idempotent: true });
              }
              return sendJson(res, 409, { error: 'lease_revoked', leaseId });
            }
            if (!rec || rec.status !== 'leased' || rec.leaseId !== leaseId) return rejectStale();
            const code = body?.exitCode;
            const validCode = Number.isInteger(code) && code >= -0x80000000 && code <= 0xffffffff;
            if (action === 'complete' && !validCode) return sendJson(res, 400, { error: 'invalid_exit_code' });
            if (shutdown.signal.aborted || readEstop(opts.estopFile).active) return rejectStale();
            if (Number.isFinite(lease.deadlineAt) && lease.deadlineAt <= opts.nowFn()) return rejectStale();
            if (action === 'complete') {
              // Expiry during a slow ownership proof used to discard finished work (30 Dec lease_lost).
              // A proven success still settles; an unanswered proof stays retryable. The hard deadline still fences.
              if (owned === null) return unconfirmed();
              if (!owned) return rejectStale();
              if (lease.expiresAt <= opts.nowFn() && code !== 0) return rejectStale();
            } else if (stopped()) {
              return rejectStale();
            }
            const done = action === 'complete' && code === 0;
            if (!archiveRun(rec, done ? 'done' : 'failed', done ? 0 : validCode && code !== 0 ? code : 1,
              'worker', String(body?.summary || body?.reason || '').slice(-4000))) throw runStateUnavailable();
            store.releaseLease(leaseId);
            completedLeases.set(leaseId, { lease: { ...lease }, completedAt: opts.nowFn() });
            while (completedLeases.size > opts.maxRemoteRuns) completedLeases.delete(completedLeases.keys().next().value);
            return sendJson(res, 200, { ok: true, action, lease, ...(stopped() ? { lateAfterExpiry: true } : {}) });
          }
          if (stopped()) return rejectStale();
          if (action === 'complete' && (typeof body?.status !== 'string' || !body.status.trim())) {
            return sendJson(res, 400, { error: 'status_required' });
          }
          if (action === 'complete') return sendJson(res, 409, { error: 'reconciliation_required', reason: 'legacy_completion_requires_atomic_ownership', issueId: lease.issueId, leaseId });
          if (store.state.legacyClaimHolds[lease.issueId]) {
            return sendJson(res, 409, { error: 'legacy_settlement_held', leaseId });
          }
          const signal = pollFence.signal;
          const issuePath = `/api/issues/${encodeURIComponent(lease.issueId)}`;
          const read = await httpJson(opts.paperclipHost, opts.paperclipPort, 'GET', issuePath,
            automationHeaders(), null, signal).catch(() => null);
          const before = read?.json?.issue ?? read?.json;
          holdLegacySettlement(lease.issueId, leaseId, lease.wakeupId);
          if (stopped() || signal.aborted) return rejectStale();
          if (read?.statusCode !== 200 || before?.id !== lease.issueId ||
              typeof before.status !== 'string' || !before.status.trim() || !legacyOwned(before, lease)) {
            return sendJson(res, 502, { error: 'upstream_lease_action_failed', upstreamStatus: read?.statusCode ?? null });
          }
          if (!store.stateFile) return sendJson(res, 503, { error: 'legacy_settlement_state_required' });
          // Upstream does not guarantee compare-and-release; no pre/post read can make it safe.
          return sendJson(res, 502, { error: 'upstream_lease_action_failed', upstreamStatus: null,
            reason: 'legacy_release_requires_atomic_ownership' });
        });
      }

      // One run per call. Checks only, unless the caller sends apply: true.
      const collectLoss = pathname === '/admin/collect-lease-loss';
      if (method === 'POST' && (pathname === '/admin/settle-orphan-run' || collectLoss)) {
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        if (!stateId(body?.runId)) return sendJson(res, 400, { error: 'runId_required' });
        if (!store.runLedger) throw runStateUnavailable();
        const result = await withLock(() => settleOrphanRun(body.runId, body.apply === true, collectLoss, res));
        return sendJson(res, result.statusCode, result.body);
      }

      if (method === 'POST' && pathname === '/admin/force-release') {
        const body = await readJsonBody(req, opts.requestTimeoutMs, shutdown.signal);
        return await withLock(async () => {
          const { leaseId, issueId, runId, reason } = body ?? {};
          if (!leaseId) return sendJson(res, 400, { error: 'lease_id_required' });
          const lease = store.getLease(leaseId);
          if (!lease) return sendJson(res, 404, { error: 'lease_not_found' });
          if (lease.kind !== 'remote_run' || (issueId && issueId !== lease.issueId) || (runId && runId !== lease.runId)) {
            return sendJson(res, 409, { error: 'reconciliation_required' });
          }
          if (!lease.runId) throw runStateUnavailable();
          const rec = remoteRuns.get(lease.runId);
          if (rec) {
            if (rec.leaseId !== leaseId) throw runStateUnavailable();
            if (!rec.outcomeKind) stopRun(rec, 'failed', 1, 'lease_lost');
            if (!archiveRun(rec)) throw runStateUnavailable();
          } else if (!settleLostRemoteRun(lease.runId)) {
            throw runStateUnavailable();
          }
          try {
            store.revokeLease(leaseId, reason || 'admin_force_release');
          } catch {
            throw runStateUnavailable();
          }
          return sendJson(res, 200, { ok: true, revokedLeaseId: leaseId, issueId: lease.issueId });
        });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (res.destroyed) return;
      if (shutdown.signal.aborted) res.setHeader('connection', 'close');
      if (err.name === 'AbortError' && readEstop(opts.estopFile).active) return sendJson(res, 503, { error: 'estop_active' });
      if (err.closeConnection) res.setHeader('connection', 'close');
      const status = err.statusCode || (shutdown.signal.aborted ? 503 : 500);
      if (status >= 500) {
        // Log why a request failed (no query string, tokens or bodies) so a 500 can be diagnosed from the journal.
        const parts = String(req.url || '').split('?')[0].split('/');
        const route = parts.map((seg, i) => (i > 1 && (i < parts.length - 1 || /[^a-z-]/.test(seg)) ? ':id' : seg)).join('/');
        const why = String(err?.message || err).slice(0, 1000)
          .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
          .replace(/([A-Z_]{0,32}(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z_]{0,32}\s{0,4}[=:]\s{0,4})\S+/gi, '$1[redacted]')
          .replace(/[A-Za-z0-9_\-.]{32,}/g, '[redacted]')
          .slice(0, 160);
        console.error(`[paperclip-lease-sidecar] ${req.method} ${route} -> ${status} ` +
          `${err?.name || 'Error'}${err?.code ? ` ${err.code}` : ''}: ${why}`);
      }
      return sendJson(res, status, {
        error: err.code === 'remote_run_state_unavailable' ? err.code : 'sidecar_error',
        message: err.message,
      });
    } finally {
      if (admitting) inFlightAdmissions--;
    }
  });

  const close = server.close.bind(server);
  server.close = (callback) => {
    shutdown.abort();
    notifyPollWaiters('shutdown');
    for (const rec of remoteRuns.values()) {
      if (rec.status === 'queued') stopRun(rec, 'failed', 1, null, 'sidecar shutting down before claim');
    }
    flushQueueWaits();
    return close((err) => {
      store.runLedger?.db.close();
      store.runLedger = null;
      callback?.(err);
    });
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cliConfig = loadPaperclipConfig(process.env, { service: 'sidecar' });
  for (const w of cliConfig.warnings) {
    console.warn(`[paperclip-lease-sidecar] config warning: ${w.message}`);
  }
  const port = Number(cliConfig.config.PAPERCLIP_SIDECAR_PORT ?? DEFAULT_PORT);
  const host = cliConfig.config.PAPERCLIP_SIDECAR_HOST || DEFAULT_HOST;
  const stateFile = cliConfig.config.PAPERCLIP_SIDECAR_STATE_FILE;
  try {
    if (!stateFile?.trim()) throw new Error('PAPERCLIP_SIDECAR_STATE_FILE is required; refusing to start.');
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
  const server = createLeaseSidecarServer({ host, port, stateFile });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  server.listen(port, host, () => {
    console.log(`[paperclip-lease-sidecar] listening on http://${host}:${port}`);
  });
}

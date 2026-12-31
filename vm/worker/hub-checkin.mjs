// Edge Hub check-in for the Paperclip cloud worker (JOSA-1064).
// Shape CONFIRMED from the josh-edge-hub Worker source (read only): POST /api/checkin, header
// `Authorization: Bearer <key>`, JSON {agent, kind, status, interval_min, lane, host?, version?, note?}.
// Hub rules: agent matches ^[a-z0-9][a-z0-9._-]{0,47}$; kind is one of agent|service|timer|host|connection|source
// ("worker" is not accepted, so this sends "service"); status is ok|warn|fail; note is capped at 200 chars and refused
// if it looks like patient data. The note carries only counters, the last poll time and an error CLASS.
// Fail-soft: never awaited by the poll loop, 5 s timeout, one log line an hour at most, key never logged.
import { readFileSync } from "node:fs";
import os from "node:os";

export const CHECKIN_ID = "paperclip-cloud-worker";
export const DEFAULT_CHECKIN_KEY_FILE = "/run/paperclip-secrets/edge-hub-checkin.key";
const TIMEOUT_MS = 5000;
const LOG_EVERY_MS = 60 * 60 * 1000;
const MAX_TICK_MS = 30_000;
export const DEFAULT_CLEAR_CLEAN_POLLS = 20;
const NOT_A_RUN = new Set(["idle", "poll_error", "frozen", "stopping"]);

/** A short class label for a poll outcome or a thrown error. Never message text. */
export function errorClassOf(x) {
  if (!x) return null;
  if (x instanceof Error || (typeof x === "object" && "name" in x && !("status" in x))) {
    return x.name === "TimeoutError" || x.name === "AbortError" ? "TIMEOUT" : "EXCEPTION";
  }
  const code = x.statusCode ?? x.fencedStatus;
  if (x.status === "poll_error" || x.status === "fenced" || x.status === "lease_unconfirmed") return code ? `HTTP_${code}` : String(x.status).toUpperCase();
  if (["release_unresolved", "completion_unresolved"].includes(x.status)) return String(x.status).toUpperCase();
  return null;
}

function readKey(file) {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}

export class HubCheckin {
  constructor({
    env = process.env, fetchFn = globalThis.fetch, logFn = () => {}, nowFn = Date.now,
    version, keyFile, activeCountFn = null, tickIntervalMs = null, clearAfterCleanPolls = null, pollStaleMs = null,
  } = {}) {
    this.url = String(env.EDGE_HUB_CHECKIN_URL || "").trim();
    this.key = String(env.EDGE_HUB_CHECKIN_KEY || readKey(keyFile ?? env.EDGE_HUB_CHECKIN_KEY_FILE ?? DEFAULT_CHECKIN_KEY_FILE)).trim();
    const sec = Number(env.CLOUD_WORKER_CHECKIN_SEC);
    this.intervalMs = (Number.isFinite(sec) && sec > 0 ? sec : 300) * 1000;
    const rawTick = Number(tickIntervalMs);
    this.tickIntervalMs = Number.isFinite(rawTick) && rawTick > 0 ? rawTick : Math.min(this.intervalMs, MAX_TICK_MS);
    const rawClear = Number(clearAfterCleanPolls ?? env.CLOUD_WORKER_CHECKIN_CLEAR_POLLS);
    this.clearAfterCleanPolls = Number.isInteger(rawClear) && rawClear >= 1 ? rawClear : DEFAULT_CLEAR_CLEAN_POLLS;
    const rawStale = Number(pollStaleMs ?? env.CLOUD_WORKER_CHECKIN_POLL_STALE_MS);
    this.pollStaleMs = Number.isFinite(rawStale) && rawStale > 0 ? rawStale : Math.max(this.intervalMs * 3, 20 * 60_000);
    this.enabled = Boolean(this.url && this.key);
    this.fetchFn = fetchFn;
    this.logFn = logFn;
    this.nowFn = nowFn;
    this.activeCountFn = typeof activeCountFn === "function" ? activeCountFn : null;
    this.version = version || "unknown"; // no package.json or version constant exists in vm/worker
    this.started = 0;
    this.finished = 0;
    this.lastError = null;
    this._errorSeq = 0;
    this.cleanPollsSinceError = 0;
    this.lastPollAt = null;
    this.lastSentAt = null;
    this.lastLogAt = null;
    this.announced = false;
    this._timer = null;
  }

  start() {
    if (!this.enabled) {
      if (this.announced) return;
      this.announced = true;
      this.logFn("[cloud-worker] Hub check-in disabled (EDGE_HUB_CHECKIN_URL or key not set)");
      return;
    }
    if (this._timer) return;
    this._timer = setInterval(() => this.tick(), this.tickIntervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  /** Record confirmed live sidecar progress (e.g. successful lease heartbeat) during long jobs. */
  touchPoll() {
    this.lastPollAt = this.nowFn();
  }

  /** Record one poll outcome (or a thrown error). Counters only: nothing else is kept. */
  record(result) {
    if (result instanceof Error) {
      this._setError(errorClassOf(result));
      return;
    }
    if (result && !["frozen", "poll_error"].includes(result.status)) {
      this.lastPollAt = this.nowFn();
    }
    if (result?.leaseId && !NOT_A_RUN.has(result.status)) this.started += 1;
    if (result?.closed === true) this.finished += 1;
    const cls = errorClassOf(result);
    if (cls) {
      this._setError(cls);
      return;
    }
    if (this.lastError) {
      this.cleanPollsSinceError += 1;
      if (this.cleanPollsSinceError >= this.clearAfterCleanPolls) {
        this.lastError = null;
        this.cleanPollsSinceError = 0;
      }
    }
  }

  _setError(cls) {
    this._errorSeq += 1;
    this.lastError = cls;
    this.cleanPollsSinceError = 0;
  }

  /** Fire and forget: returns at once; a send happens when the interval has passed. */
  tick() {
    if (!this.enabled) { this.start(); return; }
    const now = this.nowFn();
    if (this.lastSentAt !== null && now - this.lastSentAt < this.intervalMs) return;
    this.lastSentAt = now;
    void this._send(now).catch(() => {});
  }

  activeCount() {
    if (!this.activeCountFn) return 0;
    try {
      const n = Number(this.activeCountFn());
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    } catch {
      return 0;
    }
  }

  payload(now = this.nowFn()) {
    const active = this.activeCount();
    const lastPoll = this.lastPollAt === null ? "unknown" : new Date(this.lastPollAt).toISOString();
    const pollStalled = this.lastPollAt !== null && Number.isFinite(now) && (now - this.lastPollAt > this.pollStaleMs);
    const status = this.lastError || this.lastPollAt === null || pollStalled ? "warn" : "ok";
    const noteSuffix = this.lastError
      ? ` err=${this.lastError}`
      : this.lastPollAt === null
        ? " state=awaiting_first_poll"
        : pollStalled
          ? " err=POLL_STALLED"
          : "";
    const note = `lastPoll=${lastPoll} active=${active} started=${this.started} finished=${this.finished}${noteSuffix}`;
    return {
      agent: CHECKIN_ID, kind: "service", status, lane: "system",
      interval_min: Math.min(1440, Math.max(1, Math.ceil(this.intervalMs / 60000) * 2)),
      host: os.hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 63) || "unknown",
      version: String(this.version).replace(/[^A-Za-z0-9 ._:+@/-]/g, "-").slice(0, 63),
      note: note.slice(0, 200),
    };
  }

  async _send(now) {
    const sentErrorSeq = this._errorSeq;
    const hadError = Boolean(this.lastError);
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.key}` },
        body: JSON.stringify(this.payload(now)),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel?.();
      if (!res.ok) {
        this._fail(`HTTP_${res.status}`);
        return;
      }
      if (hadError && this._errorSeq === sentErrorSeq) {
        this.lastError = null;
        this.cleanPollsSinceError = 0;
      }
    } catch (err) {
      this._fail(errorClassOf(err));
    }
  }

  _fail(cls) {
    const now = this.nowFn();
    if (this.lastLogAt !== null && now - this.lastLogAt < LOG_EVERY_MS) return;
    this.lastLogAt = now;
    this.logFn(`[cloud-worker] Hub check-in failed (${cls}); will keep trying quietly`);
  }
}

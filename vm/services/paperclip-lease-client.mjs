// Shared HTTP client for the Paperclip lease sidecar (/worker-leases/*).
// Used by both vm/worker/paperclip-cloud-worker.mjs and pc/worker/paperclip-pc-worker.mjs.
// Node 24 ESM, zero external deps.

import { performance } from "node:perf_hooks";

export const DEFAULT_POLL_WAIT_SEC = 15;
// Extra time after the sidecar's long-poll wait. 15 s was too short when claim-loop board reads ran 4–37 s
// under VM load, and the PC abort then surfaced as "The operation was aborted due to timeout".
export const DEFAULT_POLL_HEADROOM_MS = 45_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
export const DEFAULT_COMPLETION_TIMEOUT_MS = 15_000;
export const DEFAULT_RELEASE_TIMEOUT_MS = 10_000;
export const DEFAULT_COMPLETION_RETRY_MS = 2_000;
export const DEFAULT_COMPLETION_RETRY_FOR_MS = 150_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isFencedStatus(status) {
  return status === 409 || status === 410;
}

function buildHeaders(workerToken) {
  const headers = { "content-type": "application/json" };
  if (workerToken) headers.authorization = `Bearer ${workerToken}`;
  return headers;
}

function validateCompleteReceipt(receipt, leaseId, expectedRunId, expectedIssueId) {
  return (
    receipt?.ok === true &&
    receipt.action === "complete" &&
    receipt.lease?.leaseId === leaseId &&
    (expectedRunId === undefined || receipt.lease?.runId === undefined || receipt.lease.runId === expectedRunId) &&
    (expectedIssueId === undefined || receipt.lease?.issueId === undefined || receipt.lease.issueId === expectedIssueId) &&
    (expectedIssueId === undefined || receipt.disposition?.issueId === undefined || receipt.disposition.issueId === expectedIssueId)
  );
}

function validateReleaseReceipt(receipt, leaseId, { expectedRunId, expectedIssueId, requireDisposition = false } = {}) {
  const base =
    receipt?.ok === true &&
    receipt.action === "release" &&
    receipt.lease?.leaseId === leaseId;
  if (!base) return false;
  if (requireDisposition) {
    return (
      receipt.lease.issueId === expectedIssueId &&
      receipt.disposition?.issueId === expectedIssueId &&
      receipt.disposition.unlocked === true &&
      typeof receipt.disposition.status === "string" &&
      receipt.disposition.status.trim().length > 0
    );
  }
  return (
    (expectedRunId === undefined || receipt.lease.runId === undefined || receipt.lease.runId === expectedRunId) &&
    (expectedIssueId === undefined || receipt.lease.issueId === undefined || receipt.lease.issueId === expectedIssueId) &&
    (expectedIssueId === undefined || receipt.disposition?.issueId === undefined || receipt.disposition.issueId === expectedIssueId) &&
    (receipt.disposition?.unlocked === undefined || receipt.disposition.unlocked === true)
  );
}

/**
 * Create a shared lease-sidecar client honoring redirect: "error", request timeouts,
 * strict receipt validation, and exact 409/410 fencing semantics.
 */
export function createLeaseClient({
  sidecarUrl,
  workerToken = "",
  workerId = "",
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
} = {}) {
  const baseUrl = String(sidecarUrl || "").replace(/\/+$/, "");
  const token = String(workerToken || "").trim();
  const id = String(workerId || "");

  const headers = () => buildHeaders(token);

  async function poll({
    waitSec = DEFAULT_POLL_WAIT_SEC,
    lane = null,
    timeoutMs: callTimeoutMs,
    signal: stopSignal,
  } = {}) {
    const laneParam = lane === "cloud" || lane === "pc" ? `&lane=${lane}` : "";
    const url = `${baseUrl}/worker-leases/poll?wait=${waitSec}s&workerId=${encodeURIComponent(id)}${laneParam}`;
    const pollTimeoutMs = callTimeoutMs ?? Math.max(15_000, (Number(waitSec) || DEFAULT_POLL_WAIT_SEC) * 1000 + DEFAULT_POLL_HEADROOM_MS);
    const timeout = AbortSignal.timeout(pollTimeoutMs);
    const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
    try {
      const res = await fetchFn(url, {
        method: "GET",
        headers: headers(),
        redirect: "error",
        signal,
      });
      if (res.status === 204) return { status: "idle", statusCode: 204 };
      if (!res.ok) {
        void res.body?.cancel?.().catch(() => {});
        return { status: "poll_error", statusCode: res.status };
      }
      const payload = await res.json();
      const lease = payload?.lease ?? (payload?.leaseId ? payload : null);
      const issue = payload?.issue ?? null;
      if (!lease || !lease.leaseId) return { status: "idle", statusCode: res.status };
      return { status: "leased", statusCode: res.status, lease, issue };
    } catch (err) {
      if (stopSignal?.aborted) throw err;
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError" ||
        /aborted due to timeout/i.test(String(err?.message || err));
      if (timedOut) return { status: "poll_error", statusCode: null, reason: "timeout" };
      throw err;
    }
  }

  async function heartbeat(
    leaseId,
    {
      deadline,
      stopSignal,
      timeoutMs: callTimeoutMs = timeoutMs,
      strictExpiry = true,
      raceAbort = false,
    } = {},
  ) {
    const url = `${baseUrl}/worker-leases/${encodeURIComponent(leaseId)}/heartbeat`;
    const body = JSON.stringify({ workerId: id, ts: new Date().toISOString() });
    const checkExpiry = (expiresAt, now) =>
      strictExpiry
        ? Number.isSafeInteger(expiresAt) && expiresAt > now
        : Number.isFinite(expiresAt) && expiresAt > now;

    if (raceAbort) {
      const effDeadline = deadline ?? (Date.now() + callTimeoutMs);
      const timeout = new AbortController();
      const signal = stopSignal ? AbortSignal.any([stopSignal, timeout.signal]) : timeout.signal;
      const unavailable = { status: null, reason: "heartbeat_unavailable", fenced: false };
      const remaining = effDeadline - Date.now();
      if (signal.aborted || remaining <= 0) return unavailable;
      const timer = setTimeout(() => timeout.abort(), remaining);
      let onAbort;
      try {
        return await Promise.race([
          new Promise((resolve) => {
            onAbort = () => resolve(unavailable);
            signal.addEventListener("abort", onAbort, { once: true });
          }),
          (async () => {
            const res = await fetchFn(url, {
              method: "POST",
              headers: headers(),
              body,
              redirect: "error",
              signal,
            });
            if (res.status !== 200) {
              // Don't parse or log heartbeat bodies on failure; they can carry private data.
              void res.body?.cancel?.().catch(() => {});
              return { status: res.status, reason: "heartbeat_http_error", fenced: isFencedStatus(res.status) };
            }
            const receipt = await res.json();
            const expiresAt = receipt?.lease?.expiresAt;
            const now = Date.now();
            if (signal.aborted || now >= effDeadline) return unavailable;
            if (receipt?.ok === true && receipt.lease?.leaseId === leaseId && checkExpiry(expiresAt, now)) {
              return { status: 200, expiresAt, fenced: false, callerAuth: receipt.lease.verifiedCallerAuth };
            }
            return { status: 200, reason: "unverified_heartbeat", fenced: false };
          })(),
        ]);
      } catch {
        // A transport or body-read failure is not proof of ownership.
        return unavailable;
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    }

    const effTimeout = deadline !== undefined ? Math.max(0, deadline - Date.now()) : callTimeoutMs;
    const timeout = AbortSignal.timeout(effTimeout);
    const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
    let status = null;
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: headers(),
        body,
        redirect: "error",
        signal,
      });
      status = res.status;
      if (status === 200) {
        const receipt = await res.json();
        const expiresAt = receipt?.lease?.expiresAt;
        if (!signal.aborted && receipt?.ok === true && receipt.lease?.leaseId === leaseId &&
            checkExpiry(expiresAt, Date.now())) {
          return { status, expiresAt, fenced: false, callerAuth: receipt.lease.verifiedCallerAuth };
        }
        return { status, reason: "unverified_heartbeat", fenced: false };
      }
      // Don't parse or log heartbeat bodies on failure; they can carry private data.
      void res.body?.cancel?.().catch(() => {});
    } catch {
      // A transport or body-read failure is not proof of ownership.
    }
    return {
      status,
      reason: status === null ? "heartbeat_unavailable" : "heartbeat_http_error",
      fenced: isFencedStatus(status),
    };
  }

  async function complete(
    leaseId,
    payloadOrBody,
    {
      expectedRunId,
      expectedIssueId,
      timeoutMs: callTimeoutMs = DEFAULT_COMPLETION_TIMEOUT_MS,
      retryMs = DEFAULT_COMPLETION_RETRY_MS,
      retryForMs = DEFAULT_COMPLETION_RETRY_FOR_MS,
      retryUntil,
      sleepFn = defaultSleep,
      beforeAttempt = () => true,
      canContinueRetry = () => true,
      requireRetryLeaseId = true,
      stopSignal,
    } = {},
  ) {
    const body = typeof payloadOrBody === "string" ? payloadOrBody : JSON.stringify(payloadOrBody);
    const url = `${baseUrl}/worker-leases/${encodeURIComponent(leaseId)}/complete`;
    // Keep the caller's absolute deadline, but a wall-clock rollback must not buy more time.
    const started = Date.now();
    const deadline = retryUntil ?? (started + retryForMs);
    const retryEnd = performance.now() + Math.min(retryForMs, deadline - started);
    const remainingMs = () => Math.min(deadline - Date.now(), retryEnd - performance.now());
    let statusCode = null;
    let receipt;

    for (let retry = true; retry;) {
      retry = false;
      const attempt = beforeAttempt();
      if (attempt && typeof attempt === "object" && attempt.proceed === false) {
        return { ok: false, aborted: true, status: "aborted", statusCode: null, receipt: undefined, fenced: false, reason: "aborted", detail: attempt };
      }
      if (attempt === false) {
        return { ok: false, aborted: true, status: "aborted", statusCode: null, receipt: undefined, fenced: false, reason: "aborted" };
      }
      // A zero retry budget still allows the initial attempt.
      const timeoutMs = statusCode === 503 ? Math.min(callTimeoutMs, Math.floor(remainingMs())) : callTimeoutMs;
      if (statusCode === 503 && timeoutMs <= 0) break;
      statusCode = null;
      const askedAt = performance.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers: headers(),
          body,
          redirect: "error",
          signal,
        });
        statusCode = res.status;
        if (statusCode === 200) receipt = await res.json();
        // Sent again only when the sidecar says nothing was committed: ownership is still unconfirmed,
        // or the ledger lock refused the write. The completion URL already names this lease.
        else if (statusCode === 503) {
          const pending = await res.json();
          const leaseMatches = !requireRetryLeaseId || pending?.leaseId === leaseId;
          const noCommit = pending?.error === "remote_run_state_unavailable" &&
            (!requireRetryLeaseId || pending.leaseId == null || pending.leaseId === leaseId);
          retry = (pending?.error === "ownership_unconfirmed" && leaseMatches) || noCommit;
        } else {
          await res.body?.cancel?.();
        }
      } catch {
        // The sidecar may have committed before the response was lost. Do not replay or release.
      }
      if (retry) {
        // Ask again almost at once after a long wait: the sidecar keeps an answer for only 1 s while nobody is waiting.
        const pause = Math.max(Math.min(100, retryMs), retryMs - Math.floor(performance.now() - askedAt));
        if (pause >= remainingMs() || !canContinueRetry(pause, deadline)) break;
        await sleepFn(pause);
        retry = remainingMs() > 0 && Boolean(canContinueRetry(0, deadline));
      }
    }

    if (statusCode === 200 && validateCompleteReceipt(receipt, leaseId, expectedRunId, expectedIssueId)) {
      return { ok: true, status: "completed", statusCode: 200, receipt, fenced: false, reason: null };
    }
    const reason = statusCode === null ? "no_http_response" : statusCode === 200 ? "unverified_receipt" : "completion_http_error";
    const fenced = isFencedStatus(statusCode);
    return { ok: false, status: fenced ? "fenced" : "completion_unresolved", statusCode, receipt, fenced, reason };
  }

  async function release(
    leaseId,
    payload = {},
    {
      expectedRunId,
      expectedIssueId,
      requireDisposition = false,
      timeoutMs: callTimeoutMs = DEFAULT_RELEASE_TIMEOUT_MS,
      stopSignal,
    } = {},
  ) {
    const body = typeof payload === "string" ? payload : JSON.stringify({ workerId: id, ...payload });
    const url = `${baseUrl}/worker-leases/${encodeURIComponent(leaseId)}/release`;
    const timeout = AbortSignal.timeout(callTimeoutMs);
    const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
    let statusCode = null;
    let receipt;
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: headers(),
        body,
        redirect: "error",
        signal,
      });
      statusCode = res.status;
      if (statusCode === 200) receipt = await res.json();
      else void res.body?.cancel?.().catch(() => {});
    } catch {
      // A disconnect can happen after settlement. Never retry or send a completion instead.
    }
    const ok = !signal.aborted && statusCode === 200 &&
      validateReleaseReceipt(receipt, leaseId, { expectedRunId, expectedIssueId, requireDisposition });
    if (ok) return { ok: true, statusCode, receipt, fenced: false, reason: null };
    const reason = statusCode === null ? "no_http_response" : statusCode === 200 ? "unverified_receipt" : "release_http_error";
    return { ok: false, statusCode, receipt, fenced: isFencedStatus(statusCode), reason };
  }

  return {
    sidecarUrl: baseUrl,
    workerId: id,
    poll,
    heartbeat,
    complete,
    release,
  };
}

// Run budget for PC adapters (JOSA-996).
//
// The budget clock starts when the PC worker was granted the lease (PAPERCLIP_LEASE_STARTED_AT, set by
// paperclip-pc-worker.mjs from lease.claimedAt), not when Paperclip created or queued the run. The lease
// sidecar's own deadline is claimedAt + timeoutMs, so both sides measure from the same moment. Time spent
// waiting for a worker no longer eats the run's budget. Without a lease start (older worker), the run's own
// start is used exactly as before.
//
// The live helper (adapters/paperclip-run-helper.mjs) re-exports computeRemainingRunTimeoutMs from here.

export function resolveTimeoutMs(defaultTimeoutMs, allowEnvTimeoutOverride = true, env = process.env) {
  if (!allowEnvTimeoutOverride) return defaultTimeoutMs;
  const raw = env?.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  if (!raw) return defaultTimeoutMs;
  const parsed = Number(raw);
  // Env overrides from pc-worker (lease.timeoutMs - 60s) may tighten a wrapper's timeout
  // under a shorter lease, but must never stretch an adapter's own tighter ceiling.
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(defaultTimeoutMs, parsed) : defaultTimeoutMs;
}

const parseTime = (value) => {
  const ms = Date.parse(String(value ?? "").trim());
  return Number.isFinite(ms) ? ms : null;
};

// The moment the run budget starts: the lease grant when known, else the run's own start.
export function resolveBudgetStartMs({ runStartedAtMs = null, env = process.env } = {}) {
  const leaseStart = parseTime(env?.PAPERCLIP_LEASE_STARTED_AT);
  if (leaseStart !== null) return { startMs: leaseStart, source: "lease" };
  if (Number.isFinite(runStartedAtMs)) return { startMs: runStartedAtMs, source: "run" };
  const envRunStart = parseTime(env?.PAPERCLIP_RUN_STARTED_AT);
  if (envRunStart !== null) return { startMs: envRunStart, source: "run" };
  return { startMs: null, source: "none" };
}

export function computeRemainingRunTimeoutMs({
  defaultTimeoutMs,
  runStartedAtMs = null,
  env = process.env,
  nowMs = Date.now(),
  serverMarginMs = 120_000,
  minTimeoutMs = 15_000,
  defaultServerMarginMs = 60_000,
} = {}) {
  const baseTimeoutMs = resolveTimeoutMs(defaultTimeoutMs, true, env);
  const rawEnvTimeout = env?.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  const parsedEnvTimeout = rawEnvTimeout ? Number(rawEnvTimeout) : NaN;
  const envTimeoutMs = Number.isFinite(parsedEnvTimeout) && parsedEnvTimeout > 0 ? parsedEnvTimeout : null;
  const serverCeilingMs = (envTimeoutMs !== null ? envTimeoutMs : defaultTimeoutMs) + defaultServerMarginMs;

  const { startMs: effectiveStartMs, source: budgetStart } = resolveBudgetStartMs({ runStartedAtMs, env });

  if (effectiveStartMs !== null && effectiveStartMs <= nowMs) {
    const elapsedQueueMs = nowMs - effectiveStartMs;
    const remainingServerMs = serverCeilingMs - elapsedQueueMs;
    const remainingSafeMs = remainingServerMs - serverMarginMs;
    if (remainingSafeMs < minTimeoutMs) {
      return {
        timeoutMs: 0,
        preExpired: true,
        elapsedQueueMs,
        remainingServerMs: Math.max(0, remainingServerMs),
        serverCeilingMs,
        budgetStart,
      };
    }
    return {
      timeoutMs: Math.min(baseTimeoutMs, remainingSafeMs),
      preExpired: false,
      elapsedQueueMs,
      remainingServerMs,
      serverCeilingMs,
      budgetStart,
    };
  }

  return {
    timeoutMs: baseTimeoutMs,
    preExpired: false,
    elapsedQueueMs: 0,
    remainingServerMs: serverCeilingMs,
    serverCeilingMs,
    budgetStart,
  };
}

// An agent that does not know when it will be cut off loses its unfinished work. Tell it the real moment.
// PAPERCLIP_PROGRESS_NOTES=on also asks for a short note as a long job goes along, so a run cut off early can be resumed.
export function deadlineNote(timeoutMs, nowMs = Date.now(), env = process.env) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return "";
  const wrapUpMs = Math.min(5 * 60_000, Math.floor(timeoutMs / 3));
  const clock = (ms) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
  return `\n\nTime limit: this run is stopped at ${clock(nowMs + timeoutMs)}, about ${Math.max(1, Math.floor(timeoutMs / 60_000))} minutes from now. ` +
    `If the work will not be finished by ${clock(nowMs + timeoutMs - wrapUpMs)}, stop then and make your final reply a progress note: ` +
    "what is done, where it is saved, what is left, and the next step. Do not call unfinished work done." +
    (env?.PAPERCLIP_PROGRESS_NOTES?.trim().toLowerCase() === "on" ? PROGRESS_NOTE_ASK : "");
}

const PROGRESS_NOTE_ASK = " If this job takes more than about 10 minutes, also save a short \"where I'm up to\" note with your work after each " +
  "main step: what is done, where it is saved, and the next step. Skip the note for a quick job, and leave out patient details, passwords and keys.";

// The same note for wrappers that let execChecked choose the timeout. It counts from the lease, so it never promises extra time.
export function taskDeadlineNote(brief, defaultTimeoutMs, { nowMs = Date.now(), env = process.env } = {}) {
  if (!brief?.issue?.id) return "";
  const { timeoutMs } = computeRemainingRunTimeoutMs({ defaultTimeoutMs, runStartedAtMs: brief.runStartedAtMs, env, nowMs });
  return deadlineNote(timeoutMs, nowMs, env);
}

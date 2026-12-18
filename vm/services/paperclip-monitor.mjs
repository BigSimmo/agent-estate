// Receipt metadata only: this module does not run the sweeper or contact any service.
const LAST_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const isTimestamp = (value) => Number.isSafeInteger(value) && value >= 0 && value <= LAST_TIMESTAMP_MS;

function digestOpensAt(perthDate) {
  if (typeof perthDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(perthDate)) return NaN;
  const midnight = Date.parse(`${perthDate}T00:00:00Z`);
  if (!isTimestamp(midnight) || new Date(midnight).toISOString().slice(0, 10) !== perthDate) return NaN;
  // The current Australia/Perth schedule is AWST (UTC+08:00, no DST).
  return Date.parse(`${perthDate}T08:30:00+08:00`);
}

function evaluateWindow(nowMs, window, feed) {
  const result = { status: 'unknown', incidentKey: null, opensAtMs: null, deadlineAtMs: null, receiptAtMs: null, receiptCount: null };
  if (!window) return result;
  const { opensAtMs, deadlineAtMs, perthDate } = window;
  Object.assign(result, window);
  if (!isTimestamp(nowMs)) return result;

  const { coverage, receipts } = feed;
  if (nowMs < deadlineAtMs) result.status = 'pending';
  if (!Array.isArray(receipts)) return result;
  const unique = new Map();
  for (const receipt of receipts) {
    if (typeof receipt?.id !== 'string' || !receipt.id.trim() || !isTimestamp(receipt.atMs)) return result;
    const date = perthDate === undefined ? undefined : receipt.perthDate;
    if (perthDate !== undefined && !isTimestamp(digestOpensAt(date))) return result;
    const prior = unique.get(receipt.id);
    if (prior && (prior.atMs !== receipt.atMs || prior.date !== date)) return result;
    unique.set(receipt.id, { atMs: receipt.atMs, date });
  }

  let receiptCount = 0;
  for (const { atMs, date } of unique.values()) {
    if (date !== perthDate || atMs < opensAtMs || atMs > nowMs) continue;
    receiptCount++;
    if (result.receiptAtMs === null || atMs < result.receiptAtMs) result.receiptAtMs = atMs;
  }

  const { receiptAtMs } = result;
  const coversThrough = (throughMs) => isTimestamp(coverage?.fromMs) && isTimestamp(coverage?.throughMs)
    && coverage.fromMs <= opensAtMs && coverage.fromMs <= coverage.throughMs &&
    throughMs <= coverage.throughMs && coverage.throughMs <= nowMs;
  if (receiptCount || (nowMs >= opensAtMs && coversThrough(nowMs))) result.receiptCount = receiptCount;
  if (receiptAtMs !== null && receiptAtMs < deadlineAtMs) result.status = 'ok';
  else if (receiptAtMs !== null && coversThrough(deadlineAtMs - 1)) result.status = 'recovered';
  else if (receiptAtMs === null && nowMs >= deadlineAtMs && coversThrough(nowMs)) result.status = 'missed';
  return result;
}

/**
 * Evaluate independent, caller-supplied receipt evidence. All timestamps are UTC epoch ms.
 * sweep: {opensAtMs, deadlineAtMs, receipts, coverage}, with [opensAtMs, deadlineAtMs)
 * as the on-time interval. Give each expectation a distinct deadline.
 * digest: {perthDate: YYYY-MM-DD, receipts, coverage}; the send window is [08:30, 09:00) AWST.
 * receipts: successful completions only, [{id: stable opaque string, atMs}].
 * Digest receipts also carry perthDate, the date they were intended for, even when delivered late.
 * coverage: optional {fromMs, throughMs}, independently attesting a gap-free,
 * inclusive observation range. Missing/stale evidence is not evidence of a miss.
 * Without coverage through now, an empty result has a null count rather than zero.
 * Keep the same expectation when checking for recovery; keys are stable across polls.
 * A late receipt proves recovery only if coverage excludes an on-time receipt.
 */
export function evaluatePaperclipMonitor(input) {
  const { nowMs, sweep, digest } = input ?? {};
  const { opensAtMs, deadlineAtMs } = sweep ?? {};
  const sweepWindow = isTimestamp(opensAtMs) && isTimestamp(deadlineAtMs) && opensAtMs < deadlineAtMs
    ? { opensAtMs, deadlineAtMs, incidentKey: `paperclip:sweep:${deadlineAtMs}` }
    : null;
  const perthDate = digest?.perthDate;
  const digestOpen = digestOpensAt(perthDate);
  const digestWindow = isTimestamp(digestOpen) ? {
    opensAtMs: digestOpen,
    deadlineAtMs: digestOpen + 30 * 60_000,
    incidentKey: `paperclip:digest:${perthDate}`,
    perthDate,
  } : null;
  return {
    sweep: evaluateWindow(nowMs, sweepWindow, sweep),
    digest: evaluateWindow(nowMs, digestWindow, digest),
  };
}

// Coverage only: issue/run/proof health is handled by paperclip-shadow.
import { routes } from './paperclip-starts.mjs';

const FRESH_FOR_MS = 10 * 60_000;
const IDENTITY = ['eventId', 'runId', 'agentId', 'projectId', 'startedAt', 'route'];
const ROW_KEYS = [...IDENTITY, 'issueId'];
const uuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const unknown = { status: 'unknown', declared: null, confirmed: null, unconfirmed: null, unmatchedReceipts: null };

function timestamp(value) {
  if (typeof value !== 'string') return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function validRow(row, isReceipt) {
  if (row === null || typeof row !== 'object' || Array.isArray(row) ||
      !ROW_KEYS.every((key) => Object.hasOwn(row, key)) ||
      Object.keys(row).some((key) => !ROW_KEYS.includes(key) && key !== (isReceipt ? 'confirmed' : 'delivery')) ||
      ![row.eventId, row.runId, row.agentId, row.projectId].every(uuid) || !routes.includes(row.route)) return false;
  if (isReceipt) return Object.hasOwn(row, 'confirmed') && row.confirmed === true && uuid(row.issueId);
  return (row.issueId === null || uuid(row.issueId)) &&
    (!Object.hasOwn(row, 'delivery') || ['pending', 'uncertain', 'verified'].includes(row.delivery));
}

function readFeed(feed, since, through, nowMs, isReceipt) {
  const unavailable = { covered: new Set(), rows: new Map() };
  const observed = timestamp(feed?.observedAt);
  if (!Number.isFinite(nowMs) || feed?.complete !== true || !Array.isArray(feed.rows) ||
      !Array.isArray(feed.coveredRoutes) || !feed.coveredRoutes.every((route) => routes.includes(route)) ||
      !(timestamp(feed.since) <= since && since <= through && through <= observed &&
        observed <= nowMs && nowMs - observed <= FRESH_FOR_MS)) return unavailable;
  const covered = new Set(feed.coveredRoutes);
  const rows = new Map();
  const byEvent = new Map();
  const byRun = new Map();
  for (const row of feed.rows) {
    if (!validRow(row, isReceipt)) return unavailable;
    const started = timestamp(row.startedAt);
    if (!(started <= observed)) return unavailable;
    // Detect aliases and collisions even outside the requested window. Matching stays literal.
    for (const [index, id] of [[byEvent, row.eventId], [byRun, row.runId]]) {
      const key = id.toLowerCase();
      const previous = index.get(key);
      if (!previous) index.set(key, row);
      else if (!ROW_KEYS.every((field) => row[field] === previous[field])) {
        covered.delete(previous.route);
        covered.delete(row.route);
      }
    }
    if (since <= started && started <= through) rows.set(row.eventId, row);
  }
  return { covered, rows };
}

/**
 * Pure JSON-in/JSON-out. `nowMs` is caller-supplied epoch milliseconds.
 * `snapshot` is {since, through, starts, receipts}. Each independent feed is
 * {since, observedAt, complete: boolean, coveredRoutes: string[], rows: []} and
 * must cover the full requested inclusive start-time window, with an observation
 * at most 10 min old. Timestamps use Date#toISOString, per the start contract.
 * Starts are paperclip-starts metadata (optional `delivery` is not evidence).
 * Receipts have the same identity fields plus `confirmed: true` and a non-null
 * board issueId. The caller must project separately verified board receipts,
 * not queue exports, for the same company. A null declared issue permits the new
 * tracking issue on a receipt with otherwise exact identity. Malformed rows
 * invalidate their feed; conflicting event or run identities invalidate the
 * affected routes. Unknown routes have null counts; measured empty routes zero.
 */
export function reportCoverage(snapshot, nowMs) {
  return analyzeCoverage(snapshot, nowMs).coverage;
}

// Candidates are readback hints for uncertain queue rows, never authorization to write.
export function analyzeCoverage(snapshot, nowMs) {
  const since = timestamp(snapshot?.since);
  const through = timestamp(snapshot?.through);
  const starts = readFeed(snapshot?.starts, since, through, nowMs, false);
  const receipts = readFeed(snapshot?.receipts, since, through, nowMs, true);
  const byRoute = Object.fromEntries(routes.map((route) => [route, { ...unknown }]));
  const recoveryCandidates = [];
  for (const route of routes) {
    if (!starts.covered.has(route) || !receipts.covered.has(route)) continue;
    const declared = [...starts.rows.values()].filter((row) => row.route === route);
    const receiptCount = [...receipts.rows.values()].filter((row) => row.route === route).length;
    const confirmed = declared.filter((row) => {
      const receipt = receipts.rows.get(row.eventId);
      if (!receipt || !IDENTITY.every((key) => receipt[key] === row[key]) ||
          (row.issueId !== null && receipt.issueId !== row.issueId)) return false;
      if (row.delivery === 'uncertain') recoveryCandidates.push({ eventId: row.eventId, issueId: receipt.issueId });
      return true;
    }).length;
    byRoute[route] = { status: 'measured', declared: declared.length, confirmed,
      unconfirmed: declared.length - confirmed, unmatchedReceipts: receiptCount - confirmed };
  }
  const status = routes.every((route) => byRoute[route].status === 'measured') ? 'measured' : 'unknown';
  return { coverage: { status, routes: byRoute }, recoveryCandidates };
}

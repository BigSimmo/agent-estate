// Reads the weekly connector sign-in tests (JOSA-770 document `connector-signin-tests`, written by
// registry/signin_tests.py): which connectors still let Claude in. No writes.
import { createHash } from 'node:crypto';

export const SIGNIN_KEY = 'connector-signin-tests';
export const SIGNIN_JOB = 'connector-signin-tests';
export const SIGNIN_UNREADABLE = 'connector sign-in tests unreadable';
const RESULTS = new Set(['worked', 'failed', 'could not test']);
// Two weekly runs in a row without a test, with a day to spare. A second run on the same day does not count.
const UNTESTED_ALERT_MS = 6 * 24 * 60 * 60 * 1000;

/** The tests in a document body. Throws when it is missing, altered, malformed or dated in the future. */
export function parseSignins(body, nowMs, maxSkewMs) {
  const block = /```json\n([\s\S]*?)\n```/.exec(String(body ?? ''));
  if (!block) throw new Error('no sign-in test block');
  const { digest, payload } = JSON.parse(block[1]);
  if (createHash('sha256').update(JSON.stringify(payload)).digest('hex') !== digest) throw new Error('digest does not match');
  const readAt = Date.parse(payload?.readAt);
  if (payload?.version !== 1 || !Number.isFinite(readAt) || readAt > nowMs + maxSkewMs) throw new Error('bad version or time');
  const rows = payload.connectors;
  const time = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);
  // One malformed row makes the document unreadable, never the whole check. Ids are safe to print as they are.
  if (!Array.isArray(rows) || !rows.length || new Set(rows.map((row) => row?.id)).size !== rows.length
    || !rows.every((row) => /^[a-z0-9][a-z0-9_-]{0,60}$/.test(typeof row?.id === 'string' ? row.id : '') && RESULTS.has(row.result)
      && (row.lastWorkedAt === null || time(row.lastWorkedAt) <= readAt)
      && (row.result !== 'worked' || time(row.lastWorkedAt) === readAt)
      && (row.result === 'could not test' ? time(row.untestedSince) <= readAt : row.untestedSince === null))) {
    throw new Error('malformed sign-in test row');
  }
  return { ...payload, readAt };
}

/** `{ tests, unreadable }`. A document not written yet is ordinary missing evidence, so both are empty. */
export async function readSignins(call, hubIssueId, nowMs, maxSkewMs) {
  const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${SIGNIN_KEY}`).catch(() => ({ statusCode: 0 }));
  if (doc.statusCode === 404) return { tests: null, unreadable: false };
  try {
    if (doc.statusCode !== 200) throw new Error(`HTTP ${doc.statusCode}`);
    return { tests: parseSignins(doc.json?.body ?? doc.json?.latestBody, nowMs, maxSkewMs), unreadable: false };
  } catch {
    return { tests: null, unreadable: true };
  }
}

const list = (title, rows) => (rows.length ? [`**${title}**`, ...rows.map((row) => `- ${row.id}`), ''] : []);

/** Findings as Markdown lines, or []. Holds no times, so an unchanged finding never rewrites its alert. */
export function signinFindings(tests) {
  return [
    ...list('Connector sign-in refused', tests.connectors.filter((row) => row.result === 'failed')),
    ...list('Used to work, but could not be tested two weeks running', tests.connectors.filter((row) =>
      row.result === 'could not test' && row.lastWorkedAt !== null && tests.readAt - Date.parse(row.untestedSince) >= UNTESTED_ALERT_MS)),
  ];
}

/** Page section. "Could not test" is listed as not covered, never as working. */
export function signinSection(tests) {
  const named = (result) => tests.connectors.filter((row) => row.result === result).map((row) => row.id).join(', ') || 'none';
  return ['## Connector sign-in tests', '', `Tested ${new Date(tests.readAt).toISOString()}.`, '',
    `- Worked: ${named('worked')}`, `- Refused: ${named('failed')}`, `- Not covered (could not test): ${named('could not test')}`, ''];
}

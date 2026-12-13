#!/usr/bin/env node
// Paperclip 90-day WA Health text trim (JOSA-502). DRY RUN BY DEFAULT.
//
// Targets issues that are done/cancelled and last updated >90 days ago whose
// description, comments or documents match checkPaperclipPhi or WA Health
// markers (health.wa.gov.au, UMRN/MRN, WA Health mailbox addresses).
// Matched text is replaced by TRIM_STUB; titles, ids, status and [PROOF]
// lines are never touched.
//
// Dry run prints COUNTS AND JOSA IDS ONLY, never any text.
// --apply exists but is gated and is NOT to be used until Josh approves
// separately (the trim permanently removes text).
//
// Comments: the Paperclip server has no PATCH for issue comments (only DELETE
// /issues/:id/comments/:commentId and PATCH on queued comments), so comment
// text can only be trimmed with SQL. See COMMENT_TRIM_SQL below; apply never
// edits comments.
// Node 24 ESM, zero external deps.

import { pathToFileURL } from 'node:url';
import { checkPaperclipPhi } from './paperclip-phi.mjs';

export const TRIM_STUB = '[WA Health text trimmed after 90 days]';
export const TRIM_AFTER_DAYS = 90;
export const TRIM_STATUSES = ['done', 'cancelled'];
const DAY_MS = 24 * 60 * 60 * 1000;

// Span markers (global; lastIndex is reset before every use).
const SPAN_RES = [
  // WA Health mailbox addresses and URLs
  /[A-Za-z0-9._%+-]*@(?:[A-Za-z0-9-]+\.)*health\.wa\.gov\.au\b/gi,
  /(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)*health\.wa\.gov\.au[^\s)>\]"']*/gi,
  // labelled UMRN / MRN / URN numbers
  /\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#_-]?\s*[A-Za-z]?\d{5,10}\b/gi,
  // bare UMRN (1 letter + 7 digits)
  /(?<![A-Za-z0-9])[A-Za-z]\d{7}(?![A-Za-z0-9])/g,
];
const MARKER_TEST_RES = SPAN_RES.map((re) => new RegExp(re.source, re.flags.replace('g', '')));
const PROOF_LINE_RE = /^\s*(?:[-*>]\s*)?\[PROOF\]/;

export function hasWaHealthMarker(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return MARKER_TEST_RES.some((re) => re.test(s)) || checkPaperclipPhi(s).blocked;
}

/**
 * Trim matched text. [PROOF] lines are kept verbatim. Within other text:
 * - a block (run of non-PROOF lines) that checkPaperclipPhi blocks (UMRN + name
 *   signal) is replaced wholesale, because name spans cannot be isolated;
 * - otherwise only marker spans are replaced.
 */
export function trimText(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const out = [];
  let block = [];
  let changed = false;
  const flush = () => {
    if (!block.length) return;
    const joined = block.join('\n');
    let res = joined;
    if (checkPaperclipPhi(joined).blocked) {
      res = TRIM_STUB;
    } else {
      for (const re of SPAN_RES) {
        re.lastIndex = 0;
        res = res.replace(re, TRIM_STUB);
      }
      res = res.split(`${TRIM_STUB}${TRIM_STUB}`).join(TRIM_STUB);
    }
    if (res !== joined) changed = true;
    out.push(res);
    block = [];
  };
  for (const line of lines) {
    if (PROOF_LINE_RE.test(line)) {
      flush();
      out.push(line);
    } else {
      block.push(line);
    }
  }
  flush();
  return { text: out.join('\n'), changed };
}

export function cutoffMs(nowMs = Date.now()) {
  return nowMs - TRIM_AFTER_DAYS * DAY_MS;
}

export function isEligible(issue, nowMs = Date.now()) {
  if (!TRIM_STATUSES.includes(issue?.status)) return false;
  const updated = Date.parse(issue.updatedAt);
  return Number.isFinite(updated) && updated < cutoffMs(nowMs);
}

/** Scan one issue. Returns counts only (never text). */
export function scanIssue(issue, comments = [], documents = []) {
  const descHit = trimText(issue.description).changed;
  const commentHits = comments.filter((c) => trimText(c.body).changed).length;
  const docHits = documents.filter((d) => trimText(d.body ?? d.latestBody).changed).length;
  return { descHit, commentHits, docHits, any: descHit || commentHits > 0 || docHits > 0 };
}

/**
 * Dry-run planner. `client` supplies listIssues(), listComments(id), listDocuments(id).
 * Output: counts + identifiers only.
 */
export async function planTrim(client, nowMs = Date.now()) {
  const issues = (await client.listIssues()).filter((i) => isEligible(i, nowMs));
  const report = { scanned: issues.length, targets: 0, descriptions: 0, comments: 0, documents: 0, ids: [] };
  for (const issue of issues) {
    const [comments, documents] = await Promise.all([
      client.listComments(issue.id),
      client.listDocuments(issue.id),
    ]);
    const s = scanIssue(issue, comments, documents);
    if (!s.any) continue;
    report.targets += 1;
    report.descriptions += s.descHit ? 1 : 0;
    report.comments += s.commentHits;
    report.documents += s.docHits;
    report.ids.push(issue.identifier);
  }
  return report;
}

/**
 * Apply (GATED, NOT FOR USE until Josh approves). Edits descriptions and
 * documents through the API only. Comments are never edited here; they need
 * COMMENT_TRIM_SQL run by Josh.
 */
export async function applyTrim(client, nowMs = Date.now(), env = process.env) {
  if (env.PAPERCLIP_WA_TRIM_APPLY_APPROVED !== 'josh-approved') {
    const err = new Error('--apply refused: not approved by Josh (JOSA-502 is dry-run only)');
    err.code = 'APPLY_NOT_APPROVED';
    throw err;
  }
  const issues = (await client.listIssues()).filter((i) => isEligible(i, nowMs));
  const done = { descriptions: 0, documents: 0 };
  for (const issue of issues) {
    const d = trimText(issue.description);
    if (d.changed) {
      await client.updateDescription(issue.id, d.text);
      done.descriptions += 1;
    }
    for (const doc of await client.listDocuments(issue.id)) {
      const t = trimText(doc.body ?? doc.latestBody);
      if (t.changed) {
        await client.updateDocument(issue.id, doc.key, t.text);
        done.documents += 1;
      }
    }
  }
  return done;
}

// Exact SQL needed for comments (no API can edit them). Review on a restored
// backup first; take a fresh pg_dump before running. Not executed by this script.
// :cutoff = now() - interval '90 days'. Comment text is replaced WHOLE for
// matching comments except [PROOF] lines, which need the regexp_replace split
// below; simplest safe form keeps any comment whose only match is outside PROOF lines intact.
export const COMMENT_TRIM_SQL = `
-- Run in a transaction on the Paperclip Postgres, after a fresh pg_dump.
BEGIN;
UPDATE issue_comments c
SET body = regexp_replace(
      regexp_replace(
        regexp_replace(c.body,
          '[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+\\.)*health\\.wa\\.gov\\.au|([A-Za-z0-9-]+\\.)*health\\.wa\\.gov\\.au[^[:space:])>\\]"'']*',
          '${TRIM_STUB}', 'gi'),
        '(UMRN|MRN|URN)[[:space:]]*(no\\.?|number|#)?[[:space:]]*[:#_-]?[[:space:]]*[A-Za-z]?[0-9]{5,10}',
        '${TRIM_STUB}', 'gi'),
      '(^|[^A-Za-z0-9])[A-Za-z][0-9]{7}($|[^A-Za-z0-9])',
      '\\1${TRIM_STUB}\\2', 'g')
FROM issues i
WHERE c.issue_id = i.id
  AND i.status IN ('done', 'cancelled')
  AND i.updated_at < now() - interval '90 days'
  AND c.body !~ '^\\s*\\[PROOF\\]'          -- never rewrite PROOF comments
  AND (c.body ~* 'health\\.wa\\.gov\\.au'
       OR c.body ~* '(UMRN|MRN|URN)[[:space:]]*(no\\.?|number|#)?[[:space:]]*[:#_-]?[[:space:]]*[A-Za-z]?[0-9]{5,10}'
       OR c.body ~ '(^|[^A-Za-z0-9])[A-Za-z][0-9]{7}($|[^A-Za-z0-9])');
-- Check row count is as the dry run predicted, then COMMIT (or ROLLBACK).
`;

function httpClient(base, companyId, key) {
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const call = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}`);
    return r.json();
  };
  const arr = (j) => (Array.isArray(j) ? j : j.items || j.issues || j.comments || j.documents || []);
  const cutoff = new Date(cutoffMs()).toISOString();
  return {
    listIssues: async () =>
      arr(await call('GET', `/api/companies/${companyId}/issues?status=${TRIM_STATUSES.join(',')}&updatedBefore=${encodeURIComponent(cutoff)}`)),
    listComments: async (id) => arr(await call('GET', `/api/issues/${id}/comments`)),
    listDocuments: async (id) => {
      const out = [];
      for (const d of arr(await call('GET', `/api/issues/${id}/documents`))) {
        const full = d.body !== undefined || d.latestBody !== undefined ? d : await call('GET', `/api/issues/${id}/documents/${d.key}`);
        out.push({ key: d.key, body: full.body ?? full.latestBody });
      }
      return out;
    },
    updateDescription: (id, description) => call('PATCH', `/api/issues/${id}`, { description }),
    updateDocument: (id, key, body) => call('PUT', `/api/issues/${id}/documents/${key}`, { body, format: 'markdown' }),
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const apply = argv.includes('--apply');
  const base = env.PAPERCLIP_API_URL;
  const key = env.PAPERCLIP_API_KEY;
  const companyId = env.PAPERCLIP_COMPANY_ID;
  if (!base || !key || !companyId) {
    console.error('PAPERCLIP_API_URL, PAPERCLIP_API_KEY and PAPERCLIP_COMPANY_ID are required');
    return 2;
  }
  const client = httpClient(base, companyId, key);
  if (apply) {
    try {
      console.log(JSON.stringify(await applyTrim(client, Date.now(), env)));
      return 0;
    } catch (e) {
      console.error(e.message);
      return e.code === 'APPLY_NOT_APPROVED' ? 3 : 1;
    }
  }
  const r = await planTrim(client);
  console.log(JSON.stringify({ mode: 'dry-run', ...r }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
}

#!/usr/bin/env node
// Paperclip State-Aware Guard Proxy (127.0.0.1:3101 -> 127.0.0.1:3100)
// Node 24 ESM, zero external npm dependencies.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  claimOwnerApprovalKeys,
  defaultOwnerApprovalLedgerPath,
  loadOwnerApprovalPublicKeys,
  verifyOwnerCloseApprovalHeader,
} from './paperclip-owner-approval-v2.mjs';
import {
  readEstop, estopFile, isWeakSecret, requireStrongSecret, textHasValidProof, findStoredAssigneeProof, commentsSinceCheckout, completeProofList, hasStalledClosure,
  allowAgentTaskOps, clinicalOrPrivateMarks, doubtMarks, hasPrivateLabel, onlyPrivateLabel, askedByJosh, closableWhenAsked, onlyMedicineWords, isCheckLabelled, storedAssigneeProofRefusal, isCompletionProof, terminalStatusRefusal, latestHumanStatusChange, TERMINAL_ISSUE_STATUSES, ownerClosesOnly, ownerMarks, takenFromOwner,
} from './paperclip-ops-common.mjs';
let redactObjectPatientData;
try {
  ({ redactObjectPatientData } = await import('./vendor/patient-filter.mjs'));
} catch (err) {
  const detail = err?.code === 'ERR_MODULE_NOT_FOUND'
    ? 'Missing required ./vendor/patient-filter.mjs (stage from pc/worker/vendor/patient-filter.mjs per docs/guard-proxy-install.md).'
    : `Failed to load ./vendor/patient-filter.mjs: ${err?.message || err}`;
  const fatal = new Error(`[paperclip-guard-proxy] FATAL (fail-closed): ${detail}`, { cause: err });
  console.error(fatal.message);
  throw fatal;
}
if (typeof redactObjectPatientData !== 'function') {
  const fatal = new Error('[paperclip-guard-proxy] FATAL (fail-closed): ./vendor/patient-filter.mjs does not export redactObjectPatientData');
  console.error(fatal.message);
  throw fatal;
}
const {
  applyItem8RoutePolicy, checkPaperclipPhi, checkSecrets, classifyItem8Caller, paperclipSwitchOn,
} = await import('./paperclip-phi.mjs');
import { createMeCache } from './paperclip-me-cache.mjs';
import { scanUploadBody } from './paperclip-upload-scan.mjs';

// The proof validators live in ops-common so the sweeper can use them without the patient filter.
export { textHasValidProof, findStoredAssigneeProof, commentsSinceCheckout, storedAssigneeProofRefusal, isCompletionProof };

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3101;
const DEFAULT_UPSTREAM_HOST = '127.0.0.1';
const DEFAULT_UPSTREAM_PORT = 3100;
const SSE_TIMEOUT_MS = 3600 * 1000;
const ME_CACHE_TTL_MS = 10_000;
const ME_CACHE_SWEEP_MS = 60_000;

// Constant-time key comparison (JOSA-1037, from PR 54). Length is not secret; the content is.
function matchesKey(token, key) {
  if (!token || !key) return false;
  const presented = Buffer.from(token);
  const expected = Buffer.from(key);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

// Exact isApprovalReviewComment semantics from @paperclipai/server routes/issues.js:1202-1219
const APPROVAL_NEGATION_REGEX =
  /\b(?:NOT|REJECT(?:ED|ING|S)?|DENY|DENIED|DENYING|BLOCK(?:ED|ING|S)?|CHANGES?\s+REQUESTED)\b/i;

export function isApprovalReviewComment(body) {
  if (typeof body !== 'string') return false;
  const normalized = body.replace(/\r\n?/g, '\n');
  const headingMatch = normalized.match(/(?:^|\n)##\s*Review:\s*([^\n]*)/i);
  if (headingMatch) {
    const headingText = headingMatch[1];
    if (/\bAPPROVED\b/i.test(headingText) && !APPROVAL_NEGATION_REGEX.test(headingText)) {
      return true;
    }
  }
  return (
    /^[ \t]*kind[ \t]*:[ \t]*review[ \t]*\n[ \t]*decision[ \t]*:[ \t]*approved[ \t]*$/im.test(normalized) ||
    /^[ \t]*decision[ \t]*:[ \t]*approved[ \t]*\n[ \t]*kind[ \t]*:[ \t]*review[ \t]*$/im.test(normalized)
  );
}

const RESTRICTED_NON_BOARD_PATTERNS = [
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?tools\/connections(?:\/|$)/i,
  /^\/(?:api\/)?(?:companies\/[^/]+\/)?board-api-keys(?:\/|$)/i,
  /^\/(?:api\/)?cli-auth\/challenges\/[^/]+\/approve(?:\/|$)/i,
  /^\/(?:api\/)?setup-secret(?:\/|$)/i,
];

// Paperclip's router ignores letter case and one trailing slash. Checks that refuse match this form, which also folds
// doubled slashes and needless %XX, so no spelling skips one. Allow-lists and doors keep matching the path as sent.
export function normalisePath(pathname) {
  const plain = pathname.replace(/%(2D|2E|5F|7E|3\d|[46][1-9A-F]|[57][\dA])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return plain.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

const CLOSE_REQUEST_RE = /^\s*CLOSE-REQUEST:\s*(done|cancell?ed)\b/i; // the sweeper acts on these
const lower = (value) => String(value ?? '').toLowerCase();
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The issue call behind a connector tool, unwrapping the tools that carry another one: [method, path, body] or null.
function toolIssueCall(name, args, depth = 0) {
  if (!isObject(args) || depth > 4) return null;
  if (/(?:dot|grok)_tool$/i.test(name)) return toolIssueCall(String(args.name ?? ''), args.arguments, depth + 1);
  if (/call_?api$/i.test(name)) {
    const operation = String(args.operationId ?? '').trim();
    const rest = operation.match(/^([a-z]+)\s+(\/\S*)$/i);
    if (!rest) return toolIssueCall(operation, args.arguments, depth + 1);
    const call = isObject(args.arguments) ? { ...args.arguments, ...args } : args;
    const path = rest[2].replace(/\{([^}]+)\}/g, (_, key) => encodeURIComponent(call.pathParams?.[key] ?? ''));
    return [rest[1].toUpperCase(), path, isObject(call.body) ? call.body : {}];
  }
  if (/api_?request$/i.test(name) && depth && typeof args.path === 'string') {
    let extra = null;
    try { extra = JSON.parse(args.jsonBody ?? 'null'); } catch { /* the server cannot read it either */ }
    return [String(args.method ?? 'GET').toUpperCase(), args.path, { ...args.body, ...extra }];
  }
  if (/update_?project$/i.test(name) && args.projectId) {
    return ['PATCH', `/api/projects/${encodeURIComponent(args.projectId)}`, isObject(args.changes) ? args.changes : args];
  }
  const id = /issue/i.test(name) ? args.issueId ?? args.id ?? args.taskId : args.taskId ?? args.issueId ?? args.id;
  if (!id) return null;
  const path = `/api/issues/${encodeURIComponent(id)}`;
  if (/finish_?task/i.test(name)) return ['PATCH', path, { status: 'done' }];
  if (/cancel_?task/i.test(name)) return ['PATCH', path, { status: 'cancelled' }];
  if (/update_?task/i.test(name) && isObject(args.changes)) return ['PATCH', path, args.changes];
  if (/update_?issue/i.test(name)) return ['PATCH', path, args];
  if (/add_?comment/i.test(name)) return ['POST', `${path}/comments`, args];
  return null;
}

// The task and move behind a checkout, release, assign, handoff or reopen tool, also inside a tool that carries another one.
function toolMove(name, args, depth = 0) {
  if (!isObject(args) || depth > 4) return null;
  if (/(?:dot|grok)_tool$/i.test(name)) return toolMove(String(args.name ?? '').trim(), args.arguments, depth + 1);
  if (/call_?api$/i.test(name)) return toolMove(String(args.operationId ?? '').trim(), { ...args, ...args.pathParams, ...args.body, ...args.arguments }, depth + 1);
  const move = name.match(/(checkout|release|assign|handoff|reopen)_?(?:issue|task)$/i)?.[1];
  const id = move && (args.issueId ?? args.taskId ?? args.id);
  return id ? { move, id: String(id) } : null;
}

const NATIVE_RUN_RE = /^\/mcp\/native-runs\/([^/]+)$/i;
const RUN_TOOL_RE = /_(dot|grok)_(?:tool|finish)$/i;

// A run session's finish or review call names no task. True when it could close the one the session works on: any
// finish not plainly reported as unfinished, or any review not rejected.
function finishesRun(name, args) {
  const input = isObject(args) ? args : {};
  if (/_(?:dot|grok)_tool$/i.test(name)) return finishesRun(String(input.name ?? '').trim(), input.arguments);
  if (/resolve_review$/i.test(name)) return input.decision !== 'reject';
  return /finish$/i.test(name) &&
    !['needs_review', 'yielded', 'blocked'].includes((isObject(input.result) ? input.result : input).reportedWorkDisposition);
}

// The task as it would read after a change to its labels, project or wording, or null when none is touched.
function issueAfterChange(issue, tail, body) {
  const after = { ...issue, kvLabels: { ...issue?.kvLabels } };
  let touched = false;
  if (tail === '' || tail === '/title') {
    for (const key of ['title', 'description']) if (Object.hasOwn(body, key)) { after[key] = body[key]; touched = true; }
  }
  if (tail === '' && Object.hasOwn(body, 'projectId') && body.projectId !== issue?.projectId) { after.project = null; touched = true; }
  if (tail === '' && Object.hasOwn(body, 'labelIds')) {
    after.labels = (Array.isArray(issue?.labels) ? issue.labels : []).filter((label) => Array.isArray(body.labelIds) && body.labelIds.includes(label?.id));
    touched = true;
  }
  // Other spellings of a mark. Paperclip may replace the whole field, so a mark the change leaves out counts as removed.
  for (const key of tail === '' ? ['metadata', 'needsJosh', 'visibility'] : []) if (Object.hasOwn(body, key)) { after[key] = body[key]; touched = true; }
  if (tail === '' && Object.hasOwn(body, 'kvLabels') && !isObject(body.kvLabels)) { after.kvLabels = {}; touched = true; }
  if (tail === '' && Object.hasOwn(body, 'labels') && !isObject(body.labels)) { after.labels = body.labels; touched = true; }
  for (const set of [body.kvLabels, body.labels, body.set]) {
    if (isObject(set)) { Object.assign(after.kvLabels, set); touched = true; }
  }
  for (const unset of [body.unset, body.unsetLabels]) {
    if (Array.isArray(unset)) { for (const key of unset) delete after.kvLabels[key]; touched = true; }
  }
  return touched ? after : null;
}

// Fields that can carry the same mark. Text is apart, so a long description is read three times at most.
const TEXT_FIELDS = ['title', 'description'];
const MARK_FIELDS = ['labelIds', 'labels', 'metadata', 'kvLabels', 'set', 'unset', 'unsetLabels'];

/**
 * True when every mark on the task survives the change. Which fields Paperclip acts on is not known, so a mark must
 * survive any mix of them: one that repeats a mark cannot cover for others that drop it.
 */
function keepsMarks(issue, tail, body, marksOf = ownerMarks) {
  const wordless = { ...issue, title: '', description: '' };
  const survives = (from, fields) => {
    const present = fields.filter((key) => Object.hasOwn(body, key));
    const marks = marksOf(from);
    for (let mix = 1; marks.length && mix < 2 ** present.length; mix += 1) {
      const after = issueAfterChange(from, tail, Object.fromEntries(present.filter((_, i) => mix & (2 ** i)).map((key) => [key, body[key]])));
      if (!after) continue;
      const left = marksOf(after);
      if (!marks.every((mark) => left.includes(mark))) return false;
    }
    return true;
  };
  // A sign-off in the wording locks only with a needs-Josh mark, so those marks are also tested against short wording.
  if (marksOf(issue).includes('signoff-text') && !survives({ ...wordless, title: 'Sign off' }, [...MARK_FIELDS, 'needsJosh'])) return false;
  return survives(issue, TEXT_FIELDS) && survives(wordless, MARK_FIELDS) && survives(wordless, ['needsJosh']) && survives(wordless, ['visibility']) && survives(wordless, ['projectId']);
}

const wordingLocks = (issue) => clinicalOrPrivateMarks(issue).includes('text');
const waitsOnPerson = (issue) => Boolean(issue?.unblockDescriptor?.owner && !issue.unblockDescriptor.owner.agentId);
// The fields that can carry the label, in any spelling. What cannot be read as one is judged by its text.
const LABEL_FIELDS = ['kvLabels', 'labels', 'addLabels', 'set', 'metadata'];
const CHECK_WORD_RE = /(?:^|[^a-z])(?:test|read[\s_-]?only)(?:[^a-z]|$)/i;

/**
 * True when a change would turn a task locked by its wording into a test or read-only check an agent can close: adding the
 * label, dropping the words or marks that keep it Josh's, or taking it off a person. Any mix of the fields counts, since
 * Paperclip may act on only some.
 */
function opensMedicineCheck(issue, tail, body) {
  if (!wordingLocks(issue)) return false;
  if (!isCheckLabelled(issue)) return LABEL_FIELDS.some((key) => body[key] && CHECK_WORD_RE.test(JSON.stringify(body[key])));
  if (issue.assigneeUserId && ((Object.hasOwn(body, 'assigneeUserId') && body.assigneeUserId !== issue.assigneeUserId) || body.assigneeAgentId)) return true;
  if (waitsOnPerson(issue) && (Object.hasOwn(body, 'unblockDescriptor') || (Object.hasOwn(body, 'status') && lower(body.status) !== lower(issue.status)))) return true;
  if (onlyMedicineWords(issue)) return false;
  return anyMixPasses(issue, tail, body, onlyMedicineWords);
}

// True when some mix of the changed fields would make the task pass the test given.
function anyMixPasses(issue, tail, body, passes) {
  const fields = [...TEXT_FIELDS, ...MARK_FIELDS, 'needsJosh', 'visibility', 'projectId'].filter((key) => Object.hasOwn(body, key));
  if (fields.length > 5) return true;
  for (let mix = 1; mix < 2 ** fields.length; mix += 1) {
    const after = issueAfterChange(issue, tail, Object.fromEntries(fields.filter((_, i) => mix & (2 ** i)).map((key) => [key, body[key]])));
    if (after && (passes(after) || (after.project === null && passes({ ...after, project: issue.project })))) return true;
  }
  return false;
}

// True when a change would take off a private task what stops it closing when Josh asks: clinical, sign-off, patient or emergency stop wording or marks.
const opensAskedClose = (issue, tail, body) => clinicalOrPrivateMarks(issue).length > 0 && !closableWhenAsked(issue) &&
  anyMixPasses(issue, tail, body, closableWhenAsked);

// Moves that take a task off a person, or clear who it waits on, without a trace: refused on such a check as on a private task.
const hidesWhoHolds = (issue, move) => wordingLocks(issue) && isCheckLabelled(issue) &&
  (waitsOnPerson(issue) || Boolean(issue.assigneeUserId && lower(move) !== 'reopen'));

/**
 * True when a change leaves every doubtful mark on a private-labelled task as it was, so an agent cannot clear one and
 * then close the task as if the private label were its only mark. Each field is tried alone.
 */
function keepsDoubtMarks(issue, tail, body) {
  const marks = doubtMarks(issue);
  if (!marks.length) return true;
  if (tail === '') {
    if (marks.includes('in_review') && Object.hasOwn(body, 'status') && lower(body.status) !== 'in_review') return false;
    if (issue.assigneeUserId && ((Object.hasOwn(body, 'assigneeUserId') && body.assigneeUserId !== issue.assigneeUserId) || body.assigneeAgentId)) return false;
    if (marks.includes('unblockDescriptor') && (Object.hasOwn(body, 'unblockDescriptor') || (Object.hasOwn(body, 'status') && lower(body.status) !== lower(issue.status)))) return false;
  }
  return Object.entries(body).every(([key, value]) => {
    const after = issueAfterChange(issue, tail, { [key]: value });
    if (!after) return true;
    const left = doubtMarks(after);
    return marks.every((mark) => left.includes(mark));
  });
}

// Operator door (josh, 20 Dec 2026): named agents may cancel a heartbeat run or pause an agent, nothing else.
// Resume is never offered: ai-rules hard lines say agent resume never relays, and a resume could undo a pause
// Josh chose (budget, quota or his own). Core makes these board-only, so the proxy re-sends just that call with the sweeper's existing
// writer key (PAPERCLIP_SWEEPER_WRITER_KEY, a board key the sweeper already uses for run cancels), with no body
// and no client headers, and logs who did what. That key is never treated as a board caller here. Off unless
// PAPERCLIP_OPERATOR_AGENT_IDS lists agent ids AND that key is set. ESTOP still freezes it like any other
// non-board write.
const OPERATOR_ROUTES = [
  { re: /^\/api\/heartbeat-runs\/([A-Za-z0-9_-]{1,128})\/cancel\/?$/, action: 'cancel_run' },
  { re: /^\/api\/agents\/([A-Za-z0-9_-]{1,128})\/pause\/?$/, action: 'pause_agent' },
];

export function matchOperatorRoute(method, pathname) {
  if (method !== 'POST' || typeof pathname !== 'string') return null;
  for (const { re, action } of OPERATOR_ROUTES) {
    const m = pathname.match(re);
    if (m) return { action, targetId: m[1] };
  }
  return null;
}

export function parseOperatorAgentIds(value) {
  return new Set(String(value || '').split(',').map((v) => v.trim()).filter((v) => /^[A-Za-z0-9_-]{8,128}$/.test(v)));
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'completed']);

// Bounded sliding-window rate limiter for runless interactive agent writes (prevents runaway loops).
export function createAgentWriteLimiter({
  limit = 20,
  windowMs = 600_000,
  maxKeys = 512,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map();
  return {
    take(key) {
      if (!Number.isFinite(limit) || limit <= 0) {
        return { allowed: true, count: 0, limit: 0, windowMs };
      }
      const ts = now();
      const cutoff = ts - windowMs;
      const existing = buckets.get(key) || [];
      const fresh = existing.filter((t) => t > cutoff);
      if (fresh.length >= limit) {
        buckets.delete(key);
        buckets.set(key, fresh);
        const retryAfterSeconds = Math.max(1, Math.ceil((fresh[0] + windowMs - ts) / 1000));
        return { allowed: false, count: fresh.length, limit, windowMs, retryAfterSeconds };
      }
      fresh.push(ts);
      buckets.delete(key);
      buckets.set(key, fresh);
      while (buckets.size > maxKeys) {
        const oldestKey = buckets.keys().next().value;
        buckets.delete(oldestKey);
      }
      return { allowed: true, count: fresh.length, limit, windowMs };
    },
    size() {
      return buckets.size;
    },
  };
}

function isRunlessAgentCaller(caller, reqHeaders) {
  return caller?.role === 'agent' && Boolean(caller?.agentId) && !String(reqHeaders?.['x-paperclip-run-id'] || '').trim();
}

function isRunlessIssueWriteRoute(method, pathname) {
  const norm = normalisePath(pathname);
  if (method === 'PATCH' && /^\/(?:api\/)?issues\/[^/]+$/i.test(norm)) return true;
  if (method === 'POST' && /^\/(?:api\/)?issues\/[^/]+\/comments$/i.test(norm)) return true;
  return false;
}

const ATTACHMENT_PATH_RE =
  /^\/(?:api\/)?(?:(?:companies\/[^/]+\/)?(?:issues\/[^/]+\/)?attachments|cases\/[^/]+\/attachments|assets)(?:\/|$)/i;

// Off-switches for the 20 Dec 2026 loosenings (G31, G32). Each is on unless its variable is 0/off/false/no.
function switchOn(value) {
  return !['0', 'off', 'false', 'no'].includes(String(value ?? '').trim().toLowerCase());
}

// Opt-in switch: on only when set to 1/on/true/yes.
function switchOnExplicit(value) {
  return ['1', 'on', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase());
}

// G31 (josh, 19 Dec 2026): an agent may reopen a cancelled/done issue when the request carries a reason.
// Only explicit fields count: a run report's ordinary `comment` must not reopen an issue (JOSA-804).
const REOPEN_REASON_FIELDS = ['reason', 'reopenReason'];
const REOPEN_TARGET_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review']);
export function reopenReason(body) {
  if (!body || typeof body !== 'object') return '';
  for (const key of REOPEN_REASON_FIELDS) {
    if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  }
  return '';
}

const AUTOMATION_ALLOWED_FIELDS = new Set(['assigneeAgentId', 'assigneeUserId', 'status']);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

const SAFE_LOG_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SECRET_LIKE_LOG_RE =
  /\b(?:Bearer|Basic|Token)\s+\S+|\b(?:sk|pk|rk|gh[pousr]|github_pat|xox[baprs]|xapp|pcp|sm|glpat|hf|npm|pypi|ops|sb_secret)[_-][A-Za-z0-9_-]{6,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\bAIza[0-9A-Za-z_-]{20,}/gi;

function safeLogText(value, maxLen = 200) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').slice(0, maxLen);
}

function safeLogPath(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl || '/', 'http://127.0.0.1').pathname;
  } catch {
    pathname = String(rawUrl || '/').split('?')[0];
  }
  return safeLogFreeText(pathname.replace(SECRET_LIKE_LOG_RE, '[redacted]'), 200);
}

// Caller-controlled text (URL path, MCP sub-path, tool name, user-agent) goes through the same secret and patient
// filters the proxy enforces on bodies before it can reach the log: raw and percent-decoded (up to three layers, so
// double-encoding does not hide it), and checked whole before it is cut to length, so a name and number split by the
// cut are still caught. Any hit, or a filter error, drops the whole field.
const LOG_CHECK_MAX = 16384;
function logTextIsSensitive(value) {
  const raw = String(value ?? '').slice(0, LOG_CHECK_MAX);
  if (!raw) return false;
  const variants = [raw];
  let current = raw;
  for (let i = 0; i < 3; i += 1) {
    let next;
    try { next = decodeURIComponent(current); } catch { break; }
    if (next === current) break;
    variants.push(next);
    current = next;
  }
  const text = variants.join('\n');
  try {
    if (checkSecrets(text).blocked || checkPaperclipPhi(text).blocked) return true;
    const masked = redactObjectPatientData({ text }, { maskCore: false });
    return Boolean(masked.blocked || masked.changed);
  } catch {
    return true;
  }
}

function safeLogFreeText(value, maxLen = 200) {
  const raw = String(value ?? '');
  if (!raw) return raw;
  if (logTextIsSensitive(raw)) return '[redacted]';
  return safeLogText(raw, maxLen);
}

function safeLogCode(value) {
  if (typeof value !== 'string' || !SAFE_LOG_TOKEN_RE.test(value)) return null;
  SECRET_LIKE_LOG_RE.lastIndex = 0;
  return SECRET_LIKE_LOG_RE.test(value) ? null : value;
}

function safeLogClient(req) {
  const ua = req?.headers?.['user-agent'];
  if (!ua) return null;
  return safeLogFreeText(String(ua).replace(SECRET_LIKE_LOG_RE, '[redacted]'), 64).trim() || null;
}

function warnRefusal({ status, method, pathname, error, reason, outcome, reasons, caller, req, tool, subMethod, subPath }) {
  const meta = { status, method: safeLogCode(String(method || 'GET')) || '[redacted]', path: safeLogPath(pathname) };
  const errCode = safeLogCode(error);
  if (errCode) meta.error = errCode;
  const rCode = safeLogCode(reason);
  if (rCode) meta.reason = rCode;
  const outCode = safeLogCode(outcome);
  if (outCode) meta.outcome = outCode;
  if (Array.isArray(reasons) && reasons.length > 0) {
    const clean = reasons.map(safeLogCode).filter(Boolean).slice(0, 12);
    if (clean.length > 0) meta.reasons = clean;
  }
  if (caller && typeof caller === 'object') {
    meta.actorRole = safeLogCode(caller.role) || 'unknown';
    const actorId = safeLogCode(caller.agentSlug || caller.agentId || caller.userId);
    if (actorId) meta.actorId = actorId;
  }
  const client = safeLogClient(req);
  if (client) meta.client = client;
  // Tool names and sub-methods come from the request body: real ones are plain tokens, so anything else is dropped.
  if (tool) meta.tool = safeLogFreeText(safeLogCode(String(tool)) || '[redacted]');
  if (subMethod) meta.subMethod = safeLogFreeText(safeLogCode(String(subMethod)) || '[redacted]');
  if (subPath) meta.subPath = safeLogPath(subPath);
  // A name in one field and a number in another can pair up in the one log line, so check the caller-controlled
  // fields together too and drop them all on a hit.
  const freeFields = ['path', 'subPath', 'tool', 'subMethod', 'client'].filter((k) => typeof meta[k] === 'string');
  if (freeFields.length > 1 && logTextIsSensitive(freeFields.map((k) => meta[k]).join('\n'))) {
    for (const k of freeFields) meta[k] = '[redacted]';
  }
  console.warn(`[paperclip-guard-proxy] refused ${JSON.stringify(meta)}`);
}

function sendRefusal(res, statusCode, payload, ctx = {}) {
  if (statusCode === 403 || statusCode === 422) {
    warnRefusal({
      status: statusCode,
      error: payload?.error,
      reason: payload?.reason,
      outcome: payload?.outcome,
      reasons: payload?.reasons,
      ...ctx,
    });
  }
  return sendJson(res, statusCode, payload);
}

function readBodyBuffer(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function verifyGithubWebhook(req, rawBody, secret) {
  // Fail closed if secret is unset — never trust header-only spoofing
  if (!secret) return false;
  const sig = String(
    req.headers['x-paperclip-signature-256'] || req.headers['x-hub-signature-256'] || '',
  );
  if (!sig.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function upstreamRequest(upstreamHost, upstreamPort, method, path, headers = {}, body, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: upstreamHost, port: upstreamPort, method, path, headers, signal },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json
          }
          resolve({ statusCode: res.statusCode || 500, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(20_000, () => req.destroy(new Error('Upstream lookup timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

const WS_EVENTS_PATH_RE = /^\/api\/companies\/[^/]+\/events\/ws$/;

// Routes that change many tasks in one call, and the ids of the tasks such a call names.
const BULK_ISSUES_RE = /^\/(?:api\/)?(?:companies\/[^/]+\/)?issues(?:\/(?:bulk|batch)[^/]*(?:\/[^/]+)?)?$/i;
function bulkIssueIds(body) {
  const lists = Array.isArray(body) ? [body] : ['ids', 'issueIds', 'taskIds', 'issues', 'tasks', 'updates', 'items', 'operations'].map((key) => body?.[key]);
  return [...new Set(lists.flatMap((list) => (Array.isArray(list) ? list : []))
    .map((item) => (isObject(item) ? item.id ?? item.issueId ?? item.taskId : item)).filter((id) => typeof id === 'string' && id))];
}

// Deleting or renaming a label takes its mark off every task, clinical ones included. Deleting a task or project ends it.
function removesMarks(method, rawPath) {
  const kinds = method === 'DELETE' ? 'issues|projects|labels' : ['PATCH', 'PUT'].includes(method) ? 'labels' : null;
  return Boolean(kinds) && new RegExp(`^/(?:api/)?(?:companies/[^/]+/)?(?:${kinds})(?:/|$)`, 'i').test(normalisePath(rawPath));
}

function isRestrictedNonBoardRoute(method, rawPath) {
  const pathname = normalisePath(rawPath);
  return removesMarks(method, pathname) || RESTRICTED_NON_BOARD_PATTERNS.some((re) => re.test(pathname));
}

const AUTOMATION_TASK_POST_RE =
  /^\/(?:api\/)?issues\/[^/]+\/(?:checkout|release|force-release|admin\/force-release|comments|close|reopen|cancel|handoff|title|kv-labels|tree-holds|stalled-review-decision|claim\/(?:release|complete)|recovery-actions(?:\/[^/]+)?\/resolve)\/?$/i;
const AUTOMATION_COMPANY_ISSUE_CREATE_RE = /^\/(?:api\/)?companies\/[^/]+\/issues\/?$/i;
const AUTOMATION_LEGACY_POST_RE =
  /^\/(?:api\/)?issues\/[^/]+\/(?:checkout|release|force-release|admin\/force-release)(?:\/|$)/i;
const AUTOMATION_FORCE_RELEASE_RE = /^\/(?:api\/)?admin\/force-release(?:\/|$)/i;
const AUTOMATION_ISSUE_PATCH_RE = /^\/(?:api\/)?issues\/[^/]+(?:\/(?:title|kv-labels))?\/?$/i;
const AUTOMATION_LEGACY_ISSUE_PATCH_RE = /^\/(?:api\/)?issues\/[^/]+$/i;

function hasPathTraversal(rawPath) {
  const raw = String(rawPath || '');
  if (/%(?:2e|2f|5c|25)/i.test(raw) || raw.includes('\\')) return true;
  const p = normalisePath(raw);
  return /(?:^|\/)\.\.?(?:\/|$)|%(?:2f|5c|25)/i.test(p) || p.includes('\\');
}

function stripQuery(rawPath) {
  return String(rawPath || '').split(/[?#]/, 1)[0];
}

export function isAutomationAllowedRoute(method, rawPath, parsedBody, allowTaskOps = false) {
  const raw = String(rawPath || '');
  if (hasPathTraversal(raw)) return false;
  const p = normalisePath(raw);
  if (method === 'GET' || method === 'HEAD') return true;
  if (method === 'POST') {
    if (AUTOMATION_FORCE_RELEASE_RE.test(p)) return true;
    if (allowTaskOps) {
      // Agent task ops widen the automation scope ONLY to explicit issue/task routes,
      // exact-path company issue create (preserved from ece18d08 pending grokbot/Josh review),
      // and force-release. Non-issue admin/agent routes stay refused.
      return AUTOMATION_TASK_POST_RE.test(p) || AUTOMATION_COMPANY_ISSUE_CREATE_RE.test(p);
    }
    return AUTOMATION_LEGACY_POST_RE.test(raw);
  }
  if (method === 'PATCH') {
    if (!isObject(parsedBody)) return false;
    if (allowTaskOps) return AUTOMATION_ISSUE_PATCH_RE.test(p);
    if (!AUTOMATION_LEGACY_ISSUE_PATCH_RE.test(raw)) return false;
    const keys = Object.keys(parsedBody);
    return keys.length > 0 && keys.every((k) => AUTOMATION_ALLOWED_FIELDS.has(k));
  }
  return false;
}

function forwardAuthHeaders(reqHeaders) {
  const fwdHeaders = {};
  if (reqHeaders.authorization) fwdHeaders.authorization = reqHeaders.authorization;
  if (reqHeaders.cookie) fwdHeaders.cookie = reqHeaders.cookie;
  return fwdHeaders;
}

async function fetchIssueContext(upstreamHost, upstreamPort, issueId, reqHeaders) {
  const fwdHeaders = forwardAuthHeaders(reqHeaders);

  const [issueRes, commentsRes] = await Promise.all([
    upstreamRequest(upstreamHost, upstreamPort, 'GET', `/api/issues/${encodeURIComponent(issueId)}`, fwdHeaders),
    upstreamRequest(upstreamHost, upstreamPort, 'GET', `/api/issues/${encodeURIComponent(issueId)}/comments`, fwdHeaders),
  ]);

  const issue =
    issueRes.statusCode < 400 && issueRes.json && typeof issueRes.json === 'object' ? issueRes.json : null;
  const comments = Array.isArray(commentsRes.json)
    ? commentsRes.json
    : Array.isArray(commentsRes.json?.comments)
      ? commentsRes.json.comments
      : Array.isArray(issue?.comments)
        ? issue.comments
        : [];

  // children stays undefined until loadOpenChildren runs; checkIssueWideProofAndChildren refuses without it.
  return { issue, comments, issueStatus: issueRes.statusCode };
}

// Open child issues, read through the company issue list. Paperclip 2026.1207.0 has no
// GET /api/issues/{id}/children route (it answers 404), and reading that 404 as "no children"
// let a parent close with open children. Any failure here leaves children unset, so the close is refused.
// If the server ever ignored the parentIds filter, the list would hold other open issues and the close
// would still be refused (fail closed), never allowed.
async function loadOpenChildren(upstreamHost, upstreamPort, ctx, reqHeaders) {
  ctx.children = undefined;
  const companyId = ctx.issue?.companyId;
  const id = ctx.issue?.id;
  if (!companyId || !id) return ctx;
  let res;
  try {
    res = await upstreamRequest(upstreamHost, upstreamPort, 'GET',
      `/api/companies/${encodeURIComponent(companyId)}/issues?view=rows&parentIds=${encodeURIComponent(id)}&status=backlog,todo,in_progress,in_review,blocked`,
      forwardAuthHeaders(reqHeaders));
  } catch {
    return ctx;
  }
  if (res.statusCode === 200 && Array.isArray(res.json) && res.json.every(
    (child) => typeof child?.id === 'string' && child.id.trim() &&
      typeof child.status === 'string' && child.status.trim(),
  )) ctx.children = res.json;
  return ctx;
}

export function checkIssueWideProofAndChildren(context, requestBody, caller, { allowMissingProof = false, allowOpenChildren = false } = {}) {
  const isVerifiedWebhook = caller.role === 'github-webhook';
  const candidateTexts = [];

  if (requestBody && typeof requestBody === 'object') {
    // Every field these routes accept as completion text must be inspected. claim/complete takes `message` and
    // stalled-review-decision takes `note`, which Paperclip persists as review feedback: omitting them would
    // classify proof carried only there as absent, and would leave a forged proof in those fields unexamined.
    for (const key of ['proof', 'comment', 'body', 'text', 'message', 'note', 'resolutionNote', 'description']) {
      if (typeof requestBody[key] === 'string') {
        candidateTexts.push({ text: requestBody[key], allowWebhookProof: isVerifiedWebhook });
      }
    }
  }
  if (typeof context.issue?.description === 'string') {
    candidateTexts.push({ text: context.issue.description, allowWebhookProof: false });
  }
  for (const c of context.comments) {
    if (typeof c?.body === 'string') {
      const commentFromWebhook =
        c.authorType === 'github-webhook' ||
        c.metadata?.verifiedGithubWebhook === true ||
        c.verifiedGithubWebhook === true;
      candidateTexts.push({
        text: c.body,
        allowWebhookProof: isVerifiedWebhook || commentFromWebhook,
      });
    }
  }

  let hasValidProof = false;
  let sawForgedWebhook = false;
  for (const item of candidateTexts) {
    const res = textHasValidProof(item.text, { allowWebhookProof: item.allowWebhookProof });
    if (res.valid) {
      hasValidProof = true;
      break;
    }
    if (res.forgedWebhookProof) sawForgedWebhook = true;
  }

  if (!hasValidProof && (!allowMissingProof || sawForgedWebhook)) {
    return {
      ok: false,
      error: sawForgedWebhook ? 'forged_pr_merged_url_proof' : 'missing_issue_wide_proof',
      message: sawForgedWebhook
        ? 'pr_merged_url/[github-webhook] proof can only be supplied by an HMAC-verified github-webhook caller'
        : 'Final close requires structured issue-wide [PROOF] evidence (command=... and exit_code=0 or verified_at=...)',
    };
  }

  if (!allowOpenChildren) {
    if (!Array.isArray(context.children)) {
      return {
        ok: false,
        error: 'issue_children_unavailable',
        message: 'Cannot close issue: its child issues could not be read, so open children cannot be ruled out',
      };
    }
    const openChildren = context.children.filter(
      (ch) => !['done', 'cancelled'].includes(ch.status.toLowerCase()),
    );
    if (openChildren.length > 0) {
      return {
        ok: false,
        error: 'open_child_issues',
        message: `Cannot close issue while ${openChildren.length} child issue(s) remain open`,
        openChildIds: openChildren.map((c) => c.id),
      };
    }
  }

  return { ok: true };
}

// Sign-in requests carry a credential by design, so the JSON and secret checks would refuse every sign-in and renewal.
// These are the only bodies forwarded uninspected, so they may hold nothing but known sign-in fields, and no free text.
// Both match the raw URL, not the normalised path, so no other route can be reached through this door.
// After any change here, run vm/scripts/check-signin-passes.mjs (docs/guard-proxy-install.md).
const SIGN_IN_MAX_BYTES = 16 * 1024;
// Token and revoke requests are form-encoded (RFC 6749, RFC 7009), and so is the device sign-in request (RFC 8628),
// which has its own, smaller field list. The device-code grant itself is a token request.
// Source of truth: @paperclipai/server 2026.1214.0, dist/routes/public-mcp.js and dist/services/public-mcp/oauth.js.
const OAUTH_FORM_ROUTES = [
  {
    re: /^\/mcp\/(?:runner\/)?oauth\/(?:token|revoke)$/,
    fields: new Set([
      'grant_type', 'code', 'code_verifier', 'refresh_token', 'device_code', 'client_id', 'client_secret', 'redirect_uri',
      'resource', 'scope', 'token', 'token_type_hint',
    ]),
  },
  {
    re: /^\/mcp\/(?:runner\/)?oauth\/device_authorization$/,
    fields: new Set(['client_id', 'resource', 'scope', 'company_id']),
  },
];
const BOARD_LOGIN_URL = '/api/auth/sign-in/email';
// Better Auth 1.7.16 change-password. Only for a caller already signed in as the board user; Paperclip checks the
// session again. Password reset is left out: Paperclip configures no reset email, so Better Auth refuses it anyway.
const PASSWORD_CHANGE_URL = '/api/auth/change-password';

/** The body to forward for a genuine sign-in request, or null to send the request through the normal checks. */
function signInBody(method, req, rawBody, caller) {
  if (method !== 'POST' || req.headers['content-encoding'] || rawBody.length > SIGN_IN_MAX_BYTES) return null;
  const contentType = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
  const url = req.url || '';
  if (contentType === 'application/x-www-form-urlencoded') {
    const route = OAUTH_FORM_ROUTES.find((r) => r.re.test(url));
    return route && isOAuthForm(rawBody, route.fields) ? rawBody : null;
  }
  if (contentType !== 'application/json') return null;
  if (url === BOARD_LOGIN_URL) return loginBody(rawBody);
  // A fresh web session only (cookie, no Authorization): never the board key or a bearer token that resolves to the board.
  if (url === PASSWORD_CHANGE_URL && caller?.role === 'board' && caller.webSession === true) return passwordChangeBody(rawBody);
  return null;
}

// Each field once, printable and without spaces. Scope is a space-separated list of scope names.
function isOAuthForm(rawBody, fields) {
  const seen = new Set();
  for (const [name, value] of new URLSearchParams(rawBody.toString('utf8'))) {
    if (!fields.has(name) || seen.has(name)) return false;
    seen.add(name);
    const ok = name === 'scope' ? /^(?:(?:paperclip:[a-z]+|offline_access)(?: |$))*$/.test(value)
      : name === 'company_id' ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
        : /^[\x21-\x7e]{0,4096}$/.test(value);
    if (!ok) return false;
  }
  return seen.size > 0;
}

function parseJsonObject(rawBody) {
  try {
    const body = JSON.parse(rawBody.toString('utf8'));
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

const isPassword = (value) => typeof value === 'string' && value.length <= 256;

// Only the login form's own fields. Rebuilt from the parsed values, so a duplicate key cannot carry hidden text.
function loginBody(rawBody) {
  const body = parseJsonObject(rawBody);
  if (!body) return null;
  const { email, password, rememberMe, callbackURL, ...rest } = body;
  const ok = Object.keys(rest).length === 0 &&
    typeof email === 'string' && /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email) &&
    isPassword(password) &&
    ['undefined', 'boolean'].includes(typeof rememberMe) &&
    (callbackURL === undefined || (typeof callbackURL === 'string' && /^\/[\w\-./]{0,200}$/.test(callbackURL)));
  return ok ? Buffer.from(JSON.stringify({ email, password, rememberMe, callbackURL }), 'utf8') : null;
}

// Only the change-password form's own fields, rebuilt the same way, so neither password is masked or altered.
function passwordChangeBody(rawBody) {
  const body = parseJsonObject(rawBody);
  if (!body) return null;
  const { currentPassword, newPassword, revokeOtherSessions, ...rest } = body;
  const ok = Object.keys(rest).length === 0 && isPassword(currentPassword) && isPassword(newPassword) &&
    ['undefined', 'boolean'].includes(typeof revokeOtherSessions);
  return ok ? Buffer.from(JSON.stringify({ currentPassword, newPassword, revokeOtherSessions }), 'utf8') : null;
}

function forwardToUpstream(req, rawBody, res, opts, onWritten) {
  const isSse =
    String(req.headers.accept || '').includes('text/event-stream') ||
    /\/(?:events|stream)(?:$|\?)/i.test(req.url || '');

  const headers = { ...req.headers };
  delete headers.host;
  // Strip spoofable actor headers before forwarding upstream
  delete headers['x-paperclip-actor-role'];
  delete headers['x-paperclip-agent-id'];
  delete headers['x-github-webhook-verified'];
  delete headers['x-paperclip-owner-approval'];
  delete headers['transfer-encoding'];

  if (rawBody.length > 0) {
    headers['content-length'] = String(rawBody.length);
  }
  headers['x-forwarded-host'] = req.headers.host || `${opts.host}:${opts.port}`;
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';

  const upReq = http.request(
    {
      hostname: opts.upstreamHost,
      port: opts.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
      // Aligned with paperclip-run-helper.mjs PAPERCLIP_RUN_WRITE_TIMEOUT_MS max cap (120s).
      timeout: isSse ? SSE_TIMEOUT_MS : 120_000,
    },
    (upRes) => {
      if (isSse) {
        res.setTimeout(SSE_TIMEOUT_MS);
      }
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      if (onWritten) upRes.on('end', () => { onWritten(upRes.statusCode || 502); });
      upRes.pipe(res);
    },
  );
  upReq.on('timeout', () => upReq.destroy(new Error('Upstream timed out')));
  upReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'upstream_error', message: err.message });
    } else {
      res.destroy();
    }
  });
  if (rawBody.length > 0) upReq.write(rawBody);
  upReq.end();
}

// True under an active stop that the hub relay does not own, or whose owner cannot be read.
function stoppedByOther(file) {
  if (!readEstop(file).active) return false;
  try { return JSON.parse(readFileSync(file, 'utf8')).by !== 'hub-relay'; } catch { return readEstop(file).active; }
}

// Separate listener, never a role or header on the HTTP proxy. systemd owns the
// socket and grants its group to the relay unit only. Never forward client input.
export function createEstopRelayServer({
  company = process.env.PAPERCLIP_COMPANY_ID, key = process.env.PAPERCLIP_SWEEPER_WRITER_KEY,
  file = estopFile(), upstreamPort = DEFAULT_UPSTREAM_PORT,
} = {}) {
  return http.createServer(async (req, res) => {
    const refuse = (status, error) => {
      if (status === 403 || status === 422) {
        warnRefusal({ status, method: req.method, pathname: req.url, error, caller: { role: 'hub-estop-relay' }, req });
      }
      return sendJson(res, status, { ok: false });
    };
    req.resume();
    if (req.socket.remoteAddress || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0 ||
        req.headers.authorization || req.headers.cookie) return refuse(403, 'invalid_relay_request');
    if (!company || !/^[A-Za-z0-9_-]{1,128}$/.test(company) || isWeakSecret(key)) return refuse(503);
    const rosterPath = `/api/companies/${company}/agents`;
    const read = req.method === 'GET' && req.url === rosterPath;
    const route = matchOperatorRoute(req.method, req.url);
    // Pause is the one write here. During ESTOP it is allowed only under the relay's own stop, so the relay can
    // finish individual stops before it lifts that one. Under any other stop it is refused.
    if (!read && route?.action !== 'pause_agent') return refuse(403, 'forbidden_relay_route');
    if (!read && stoppedByOther(file)) return refuse(423);
    const signal = AbortSignal.timeout(4_500);
    const headers = { authorization: `Bearer ${key}` };
    try {
      const roster = await upstreamRequest(DEFAULT_UPSTREAM_HOST, upstreamPort, 'GET', rosterPath, headers, undefined, signal);
      const rows = Array.isArray(roster.json) ? roster.json : roster.json?.agents;
      if (roster.statusCode !== 200 || !Array.isArray(rows) || !rows.every(row =>
        typeof row?.id === 'string' && typeof row.name === 'string' && typeof row.status === 'string')) return refuse(502);
      if (read) return sendJson(res, 200, rows.map(({ id, name, status }) => ({ id, name, status })));
      const matches = rows.filter(row => row?.id === route.targetId);
      if (matches.length !== 1) return refuse(403, 'unknown_relay_target');
      if (matches[0].status === 'paused') return sendJson(res, 200, { ok: true });
      if (stoppedByOther(file)) return refuse(423);
      const audit = `[paperclip-guard-proxy] operator pause_agent ${route.targetId} by hub-estop-relay`;
      console.log(`${audit}: sending`);
      const result = await upstreamRequest(DEFAULT_UPSTREAM_HOST, upstreamPort, 'POST', `/api/agents/${route.targetId}/pause`,
        { ...headers, 'content-type': 'application/json', 'content-length': '2' }, '{}', signal);
      console.log(`${audit}: upstream ${result.statusCode}`);
      return result.statusCode >= 200 && result.statusCode < 300 ? sendJson(res, 200, { ok: true }) : refuse(502);
    } catch { return refuse(502); }
  });
}

function parseTaskOpsList(raw) {
  if (raw instanceof Set) return new Set([...raw].map((v) => lower(String(v).trim())).filter(Boolean));
  if (Array.isArray(raw)) return new Set(raw.map((v) => lower(String(v).trim())).filter(Boolean));
  return new Set(String(raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/**
 * Granular per-agent and per-project task-ops fast-path decision (F18).
 * - With PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS on (the default) and no allow/deny list set, ANY authenticated agent, MCP connector,
 *   automation caller or board caller gets the fast path on any ordinary or owner-marked admin task.
 * - Clinical and private tasks (clinicalOrPrivateMarks) ALWAYS fail closed (false): only Josh closes them, except
 *   that a finished task whose only mark is a private label, or a finished test or read-only check that only mentions a
 *   medicine or dose, closes with proof (ownerCloseRefusal), and one Josh asked for by name closes on the record of
 *   his words unless it is clinical, about a patient or the emergency stop (closesWhenAsked).
 *   The hard safety guards (PHI/secret scanning, ESTOP, restricted admin routes, sign-in allowlists,
 *   forged webhook proof, hard DELETE) are separate stages and are not affected by this function.
 * - With the flag off (PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0) the whole fast path is off, so the legacy
 *   owner/proof/terminal/assignee holds apply exactly as before.
 * - Empty allow/deny lists preserve merged PR #566 behavior identically.
 * - Project denylist always blocks fast-path; non-empty allowlists restrict fast-path to listed entries only.
 * - Fails closed (false) when project scoping is configured and project metadata is missing.
 */
export function allowAgentTaskOpsFor(caller, fullIssue, opts = {}) {
  if (!opts?.allowAgentTaskOps) return false;
  if (fullIssue && clinicalOrPrivateMarks(fullIssue).length > 0) return false;

  const agentAllow = opts.taskOpsAgentAllowlist instanceof Set ? opts.taskOpsAgentAllowlist : parseTaskOpsList(opts.taskOpsAgentAllowlist);
  const projAllow = opts.taskOpsProjectAllowlist instanceof Set ? opts.taskOpsProjectAllowlist : parseTaskOpsList(opts.taskOpsProjectAllowlist);
  const projDeny = opts.taskOpsProjectDenylist instanceof Set ? opts.taskOpsProjectDenylist : parseTaskOpsList(opts.taskOpsProjectDenylist);

  const hasProjectLists = projAllow.size > 0 || projDeny.size > 0;
  if (hasProjectLists && !fullIssue) return false;

  const projectKeys = new Set();
  if (fullIssue) {
    for (const candidate of [
      fullIssue.projectId,
      fullIssue.project?.id,
      fullIssue.project?.slug,
      fullIssue.project?.urlKey,
      fullIssue.project?.name,
    ]) {
      const v = String(candidate ?? '').trim().toLowerCase();
      if (v) projectKeys.add(v);
    }
  }
  if (projDeny.size > 0) {
    if (fullIssue?.projectId && !fullIssue.project?.name && !fullIssue.project?.slug && !fullIssue.project?.urlKey) {
      return false;
    }
    for (const key of projectKeys) {
      if (projDeny.has(key)) return false;
    }
  }
  if (projAllow.size > 0) {
    if (projectKeys.size === 0) return false;
    let matched = false;
    for (const key of projectKeys) {
      if (projAllow.has(key)) { matched = true; break; }
    }
    if (!matched) return false;
  }
  if (agentAllow.size > 0) {
    const callerRole = lower(caller?.role).trim();
    if (callerRole === 'board' && !caller?.connector) return true;
    const callerKeys = [caller?.agentSlug, caller?.agentId]
      .map((v) => String(v ?? '').trim().toLowerCase())
      .filter(Boolean);
    if (callerKeys.length === 0 || !callerKeys.some((k) => agentAllow.has(k))) return false;
  }
  return true;
}

export function createGuardProxyServer(userOptions = {}) {
  const env = userOptions.env ?? process.env;
  const operatorAgentIds = parseOperatorAgentIds(
    userOptions.operatorAgentIds ?? env.PAPERCLIP_OPERATOR_AGENT_IDS ?? '',
  );
  // Task closure is independent of general agent pause and run cancellation.
  const chatCloseAgentIds = parseOperatorAgentIds(
    userOptions.chatCloseAgentIds ?? env.PAPERCLIP_CHAT_CLOSE_AGENT_IDS ?? '',
  );
  const chatCloseDoor = userOptions.chatCloseDoor ?? switchOn(env.PAPERCLIP_CHAT_CLOSE_DOOR);
  const chatWriteRateLimit = parseNonNegativeInt(
    userOptions.chatWriteRateLimit ?? env.PAPERCLIP_CHAT_WRITE_RATE_LIMIT,
    20,
  );
  const chatWriteWindowMs = parsePositiveInt(
    userOptions.chatWriteWindowMs ?? env.PAPERCLIP_CHAT_WRITE_WINDOW_MS,
    600_000,
  );
  const strictRunlessClose = userOptions.strictRunlessClose ?? (
    env.PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE !== undefined
      ? switchOn(env.PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE)
      : (Boolean(chatCloseDoor) && (operatorAgentIds.size > 0 || chatCloseAgentIds.size > 0))
  );
  const opts = {
    host: userOptions.host ?? DEFAULT_HOST,
    port: userOptions.port ?? DEFAULT_PORT,
    upstreamHost: userOptions.upstreamHost ?? DEFAULT_UPSTREAM_HOST,
    upstreamPort: userOptions.upstreamPort ?? DEFAULT_UPSTREAM_PORT,
    automationKey: userOptions.automationKey ?? env.PAPERCLIP_AUTOMATION_KEY ?? '',
    estopFile: userOptions.estopFile ?? estopFile(),
    boardUserId: (userOptions.boardUserId ?? env.PAPERCLIP_BOARD_USER_ID ?? '').trim(),
    boardKey: userOptions.boardKey ?? env.PAPERCLIP_BOARD_KEY ?? '',
    githubWebhookSecret:
      userOptions.githubWebhookSecret ?? env.PAPERCLIP_GITHUB_WEBHOOK_SECRET ?? '',
    // PAPERCLIP_GUARD_AGENT_REOPEN=0 restores board-only reopening of cancelled/done issues.
    // G31 agent reopen is OFF unless PAPERCLIP_GUARD_AGENT_REOPEN=1 (Codex review of PR 293): Paperclip has no
    // conditional status write, so the owner-decision check cannot be made atomic with the reopen. The re-read
    // and after-write repair below narrow the race but do not close it.
    agentReopen: userOptions.agentReopen ?? switchOnExplicit(env.PAPERCLIP_GUARD_AGENT_REOPEN),
    // PAPERCLIP_GUARD_UPLOADS=0 restores the blanket refusal of non-JSON attachment uploads.
    uploads: userOptions.uploads ?? switchOn(env.PAPERCLIP_GUARD_UPLOADS),
    // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores legacy owner/proof/terminal/assignee/automation holds.
    allowAgentTaskOps: allowAgentTaskOps(userOptions, env),
    // Optional F18 scoping lists (all unset/empty = 100% identical to merged PR #566).
    taskOpsAgentAllowlist: parseTaskOpsList(userOptions.taskOpsAgentAllowlist ?? env.PAPERCLIP_GUARD_TASK_OPS_AGENT_ALLOWLIST),
    taskOpsProjectAllowlist: parseTaskOpsList(userOptions.taskOpsProjectAllowlist ?? env.PAPERCLIP_GUARD_TASK_OPS_PROJECT_ALLOWLIST),
    taskOpsProjectDenylist: parseTaskOpsList(userOptions.taskOpsProjectDenylist ?? env.PAPERCLIP_GUARD_TASK_OPS_PROJECT_DENYLIST),
    operatorKey: userOptions.operatorKey ?? env.PAPERCLIP_SWEEPER_WRITER_KEY ?? '',
    operatorAgentIds,
    chatCloseAgentIds,
    // Interactive chat close-door for stuck/in_progress issues + runaway cap + strict runless close guards.
    chatCloseDoor: Boolean(chatCloseDoor),
    chatWriteRateLimit,
    chatWriteWindowMs,
    strictRunlessClose: Boolean(strictRunlessClose),
    // Optional canonical v2 Ed25519 public keys + persistent single-use replay ledger for
    // owner-assigned NON-CLINICAL, NON-PRIVATE tasks when PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0.
    // Clinical, private, and waiting-on-Josh tasks (ownerMarks > 0) are ALWAYS refused regardless of flag or signature.
    ownerApprovalPublicKeys: loadOwnerApprovalPublicKeys({
      publicKeys: userOptions.ownerApprovalPublicKeys,
      pubkeysPath: userOptions.ownerApprovalPubkeysPath,
    }),
    ownerApprovalLedgerPath:
      userOptions.ownerApprovalLedgerPath ?? defaultOwnerApprovalLedgerPath(),
  };
  const chatWriteLimiter = createAgentWriteLimiter({
    limit: opts.chatWriteRateLimit,
    windowMs: opts.chatWriteWindowMs,
    ...(typeof userOptions.chatWriteNow === 'function' ? { now: userOptions.chatWriteNow } : {}),
  });
  const inspectedIssues = new WeakMap();
  const inFlightOwnerApprovals = new Set(); // blocks concurrent in-process reuse before disk claim

  if (!opts.boardUserId) {
    console.warn('[paperclip-guard-proxy] PAPERCLIP_BOARD_USER_ID is unset or empty. Retaining existing authenticated board role detection.');
  }

  // Short-lived cache for :3100 session/agent identity lookups keyed by Cookie/Authorization
  const meCache = createMeCache({ ttlMs: ME_CACHE_TTL_MS });
  const meCacheSweep = setInterval(() => meCache.sweep(), ME_CACHE_SWEEP_MS);
  meCacheSweep.unref();

  function toItem8CallerAuth(caller) {
    if (caller?.role === 'agent' && (caller.agentSlug || caller.agentId)) {
      return {
        verified: true,
        verificationMethod: 'upstream_agents_me',
        agentId: caller.agentSlug || caller.agentId,
        expiresAt: caller.expiresAt ?? (Date.now() + ME_CACHE_TTL_MS),
      };
    }
    if (caller?.role === 'board' && caller.userId) {
      return {
        verified: true,
        verificationMethod: caller.verificationMethod || 'oauth_session',
        role: 'board',
        userId: caller.userId,
        expiresAt: caller.expiresAt ?? (Date.now() + ME_CACHE_TTL_MS),
      };
    }
    return { verified: false };
  }

  function item8OptionsFor(caller) {
    // Only a matched static board key sets verificationMethod 'bearer_token'; its userId is the literal 'board', never
    // the owner id. Session callers must still be the configured owner.
    const allowedBoardUserIds = caller?.verificationMethod === 'bearer_token'
      ? new Set(['board'])
      : (opts.boardUserId ? new Set([opts.boardUserId]) : undefined);
    return {
      ...(allowedBoardUserIds ? { allowedBoardUserIds } : {}),
      ...(opts.ownAgentAllowlist ? { allowlist: opts.ownAgentAllowlist } : {}),
    };
  }
  async function resolveCaller(req, rawBody, { fresh = false } = {}) {
    // (a) HMAC-verified github-webhook (fail closed if secret unset)
    if (verifyGithubWebhook(req, rawBody, opts.githubWebhookSecret)) {
      return { role: 'github-webhook', agentId: null, userId: 'github-webhook' };
    }

    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

    // (b) Dedicated automation key
    if (matchesKey(token, opts.automationKey)) {
      return { role: 'paperclip-automation', agentId: null, userId: 'paperclip-automation' };
    }
    if (matchesKey(token, opts.boardKey)) {
      return { role: 'board', agentId: null, userId: 'board', verificationMethod: 'bearer_token' };
    }

    // (c) Better Auth cookie / token lookup via :3100 /api/auth/get-session then /api/agents/me
    // (never trust X-Paperclip-Actor-Role!; upstream has no /api/me route)
    const cookie = String(req.headers.cookie || '');
    const cacheKey = JSON.stringify([auth, cookie]);
    if (auth || cookie) {
      const cached = fresh ? null : meCache.get(cacheKey);
      if (cached) {
        return cached;
      }
      try {
        const fwd = {};
        if (auth) fwd.authorization = auth;
        if (cookie) fwd.cookie = cookie;
        let meRes = { statusCode: 404, json: null };
        const sessRes = await upstreamRequest(
          opts.upstreamHost,
          opts.upstreamPort,
          'GET',
          '/api/auth/get-session',
          fwd,
        );
        if (sessRes.statusCode === 200 && sessRes.json && typeof sessRes.json === 'object') {
          const uid = sessRes.json.user?.id || sessRes.json.session?.userId || null;
          if (uid) {
            meRes = { statusCode: 200, json: { role: 'board', actorType: 'user', userId: uid } };
          }
        }
        if (meRes.statusCode !== 200) {
          const agRes = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET', '/api/agents/me', fwd);
          if (agRes.statusCode === 200 && agRes.json?.id) {
            const rawSlug = agRes.json.slug || agRes.json.urlKey || agRes.json.agentSlug || agRes.json.name || null;
            const agentSlug = typeof rawSlug === 'string' && rawSlug.trim() ? rawSlug.trim().toLowerCase() : null;
            meRes = { statusCode: 200, json: { actorType: 'agent', agentId: agRes.json.id, agentSlug } };
          }
        }
        if (meRes.statusCode === 200 && meRes.json && typeof meRes.json === 'object') {
          const me = meRes.json;
          let caller;
          const userId = me.userId || me.id;
          const board = me.role === 'board' || me.actorType === 'user' || me.type === 'board' || me.isBoard === true;
          if (board && (!opts.boardUserId || userId === opts.boardUserId)) {
            caller = { role: 'board', agentId: null, userId: userId || 'board' };
            // Resolved from the session cookie alone, with a real user id: the only caller the password door accepts.
            if (!auth && cookie && userId) caller.webSession = true;
          } else if (me.actorType === 'agent' || me.agentId) {
            const rawSlug = me.agentSlug || me.slug || me.urlKey || me.name || null;
            let agentSlug = typeof rawSlug === 'string' && rawSlug.trim() ? rawSlug.trim().toLowerCase() : null;
            const recordId = me.agentId || me.id || null;
            if (!agentSlug && recordId) {
              const recRes = await upstreamRequest(
                opts.upstreamHost, opts.upstreamPort, 'GET', `/api/agents/${encodeURIComponent(recordId)}`, fwd,
              ).catch(() => null);
              if (recRes?.statusCode === 200 && recRes.json && typeof recRes.json === 'object') {
                const resolved = recRes.json.slug || recRes.json.urlKey || recRes.json.name || null;
                if (typeof resolved === 'string' && resolved.trim()) agentSlug = resolved.trim().toLowerCase();
              }
            }
            caller = { role: 'agent', agentId: recordId, agentSlug, userId: null };
          } else {
            caller = { role: 'unknown', agentId: null, userId: null };
          }
          meCache.set(cacheKey, caller);
          return caller;
        }
      } catch {
        // fail closed to unknown/agent
      }
    }

    // X-Paperclip-Agent-Id is client-supplied and never establishes identity.
    return { role: 'unknown', agentId: null, userId: null };
  }

  function terminalStatusResponse(issueId, caller, reason, currentStatus, requested) {
    const who = caller.agentId || caller.role;
    console.warn(`[paperclip-guard-proxy] refused ${who} status change on issue ${issueId}: ${reason} ` +
      `(current=${currentStatus ?? 'unknown'}, requested=${requested})`);
    const messages = {
      issue_terminal_status: opts.agentReopen
        ? 'This issue is cancelled or done. To reopen it, include a non-empty `reason` field with the status change.'
        : 'This issue is cancelled or done. Only a board user can reopen it; post a comment instead.',
      human_terminal_status: 'A board user last set this issue to cancelled or done. Only a board user can change its status now; post a comment instead.',
      issue_status_unverified: 'The issue status could not be verified, so the status change was not applied. Retry or post a comment instead.',
      issue_changed_during_reopen: 'The issue changed while the reopen was being checked, so it was not applied. Retry or post a comment instead.',
    };
    return { status: 409, payload: { error: 'status_change_refused', reason, currentStatus: currentStatus ?? null, message: messages[reason] } };
  }

  // Read activity with the board key when configured, so agent-key read scope cannot turn this into a refusal.
  // Returns the event list, or null when it could not be read (callers fail closed).
  async function readIssueActivity(issueId, reqHeaders) {
    const fwd = {};
    if (opts.boardKey) fwd.authorization = `Bearer ${opts.boardKey}`;
    else {
      if (reqHeaders.authorization) fwd.authorization = reqHeaders.authorization;
      if (reqHeaders.cookie) fwd.cookie = reqHeaders.cookie;
    }
    const res = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
      `/api/issues/${encodeURIComponent(issueId)}/activity`, fwd).catch(() => null);
    return completeProofList(res, 'activity');
  }

  // G31 reopens waiting for their after-write check, keyed by the request's headers object.
  const pendingReopens = new WeakMap();

  // After an agent reopen is written: if a human cancelled/done decision landed between the check and the
  // write, put the issue back to the human's status with the board key. Never throws.
  async function verifyReopenAfterWrite({ issueId, seenHumanAt }) {
    try {
      const events = await readIssueActivity(issueId, {});
      if (events === null) {
        console.warn(`[paperclip-guard-proxy] could not re-check owner decision after reopen of issue ${issueId}`);
        return;
      }
      const human = latestHumanStatusChange(events);
      if (!human || !TERMINAL_ISSUE_STATUSES.has(human.status) || human.createdAt === seenHumanAt) return;
      const auth = { authorization: `Bearer ${opts.boardKey}` };
      const now = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
        `/api/issues/${encodeURIComponent(issueId)}`, auth);
      if (now.statusCode === 200 && String(now.json?.status || '').toLowerCase() === human.status) return;
      const body = JSON.stringify({ status: human.status });
      const put = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'PATCH',
        `/api/issues/${encodeURIComponent(issueId)}`,
        { ...auth, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, body);
      console.warn(`[paperclip-guard-proxy] restored owner's ${human.status} on issue ${issueId} after a racing agent reopen ` +
        `(PATCH ${put.statusCode})`);
    } catch (err) {
      console.warn(`[paperclip-guard-proxy] after-reopen check failed for issue ${issueId}: ${err.message}`);
    }
  }

  async function nonBoardStatusRefusal(issueId, issue, requestedStatus, reqHeaders, caller, body) {
    let reason = terminalStatusRefusal(issue, requestedStatus);
    // G31: an agent (never automation) may move a cancelled/done issue back to an open status, with a reason.
    // A board user's own cancelled/done decision still wins: the latest human status change is read
    // first, and an unreadable activity log refuses the reopen (fail closed).
    if (reason === 'issue_terminal_status' && opts.agentReopen && caller.role === 'agent' &&
        REOPEN_TARGET_STATUSES.has(String(requestedStatus ?? '').toLowerCase()) && reopenReason(body)) {
      const events = await readIssueActivity(issueId, reqHeaders);
      if (events === null) {
        return terminalStatusResponse(issueId, caller, 'issue_status_unverified', issue?.status, requestedStatus);
      }
      const human = latestHumanStatusChange(events);
      if (human && TERMINAL_ISSUE_STATUSES.has(human.status)) {
        return terminalStatusResponse(issueId, caller, 'human_terminal_status', issue?.status, requestedStatus);
      }
      // Paperclip has no conditional write for this transition, so the owner-decision check cannot be atomic
      // with the reopen (Codex review of PR 293). Two guards close the gap: the issue is re-read as the last
      // step before forwarding and must be unchanged, and after the write the activity log is read again; a
      // human cancelled/done decision that landed in between is restored with the board key. Without a board
      // key that repair is impossible, so the reopen is refused (fail closed).
      if (!opts.boardKey) {
        return terminalStatusResponse(issueId, caller, 'issue_status_unverified', issue?.status, requestedStatus);
      }
      const recheck = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
        `/api/issues/${encodeURIComponent(issueId)}`, { authorization: `Bearer ${opts.boardKey}` }).catch(() => null);
      const fresh = recheck?.statusCode === 200 ? recheck.json : null;
      if (!fresh || !['status', 'statusVersion', 'updatedAt']
        .every((key) => (fresh[key] ?? null) === (issue?.[key] ?? null))) {
        return terminalStatusResponse(issueId, caller, 'issue_changed_during_reopen', issue?.status, requestedStatus);
      }
      pendingReopens.set(reqHeaders, { issueId, seenHumanAt: human?.createdAt ?? null });
      console.log(`[paperclip-guard-proxy] agent ${caller.agentId} reopened issue ${issueId} ` +
        `(${issue?.status} -> ${requestedStatus}) with a reason`);
      return null;
    }
    if (!reason && issue && String(requestedStatus ?? '').toLowerCase() !== String(issue.status || '').toLowerCase()) {
      const events = await readIssueActivity(issueId, reqHeaders);
      reason = terminalStatusRefusal(issue, requestedStatus, events);
    }
    return reason ? terminalStatusResponse(issueId, caller, reason, issue?.status, requestedStatus) : null;
  }

  function boardUserIdForAssign(caller) {
    if (caller?.role !== 'board') return null;
    const userId = caller.userId;
    if (!userId || userId === 'board') return null;
    return userId;
  }

  // Paperclip rejects status=in_progress unless the issue has an assignee
  // ("in_progress issues require an assignee"). Board MCP clients often send a
  // status-only update, so fill the signed-in board user when the task is unassigned.
  async function assignBoardUserIfStartingUnassigned(issueId, bodyObj, caller, reqHeaders) {
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) return false;
    if (String(bodyObj.status ?? '').toLowerCase() !== 'in_progress') return false;
    if (bodyObj.assigneeUserId || bodyObj.assigneeAgentId) return false;
    const userId = boardUserIdForAssign(caller);
    if (!userId) return false;
    let ctx;
    try {
      ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, reqHeaders);
    } catch {
      return false;
    }
    const issue = ctx.issue;
    if (!issue) return false;
    if (issue.assigneeUserId || issue.assigneeAgentId) return false;
    bodyObj.assigneeUserId = userId;
    return true;
  }

  // josh, 23 Dec 2026: only a board user closes a clinical task or one that waits on him, whatever proof an agent has.
  const OWNER_CLOSES_REFUSAL = { status: 422, payload: { error: 'owner_closes_only',
    message: 'This task is clinical or needs Josh, so only he closes it. Set it to in_review with your proof instead.' } };
  const LOOKUP_REFUSAL = { status: 422, payload: { error: 'issue_lookup_failed',
    message: 'This task or its project could not be read, so it was not changed. Check the task id and try again in a minute.' } };
  const MARK_REFUSAL = { status: 422, payload: { error: 'owner_mark_removal',
    message: 'This change would remove what marks the task as clinical, private or waiting on Josh. Only he removes that.' } };

  const PERSON_REFUSAL = { status: 422, payload: { error: 'assigned_to_person',
    message: 'This task is assigned to a person. Assign it to yourself with a PATCH first, so the change is on record.' } };
  const BLOCKED_REFUSAL = { status: 422, payload: { error: 'blocked_reason_required',
    message: 'To set a task to blocked, say why in `comment`, and name who or what unblocks it in `unblockDescriptor` or `blockedByIssueIds`. Add a check date if there is one.' } };

  // A connector acts under Josh's login, so its calls get these checks whatever the role.
  // With PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS on (the default) only the clinical/private lock applies to a task op;
  // setting it to 0 restores every legacy hold.
  const actorNeedsOwnerGuard = (caller) => caller.role !== 'board' || Boolean(caller.connector);

  // Task ops are open on this task for this caller: the flag is on, the F18 lists (when set) allow it, and the task is
  // neither clinical nor private.
  const taskOpen = (caller, issue) => allowAgentTaskOpsFor(caller, issue, opts);

  // A connector's own token cannot read /api, so its lookups (only reads) use a server key.
  function lookupHeaders(caller, reqHeaders) {
    const key = caller.connector && caller.role === 'unknown' && (opts.boardKey || opts.operatorKey);
    return key ? { authorization: `Bearer ${key}` } : reqHeaders;
  }

  async function validateSignedOwnerCloseApproval(reqHeaders, issue, closeStep, pendingApprovals, callerHeaders) {
    // Approvals no longer lapse by time, so the task's activity decides whether it changed after Josh signed.
    // Only read when a signed approval header is present; unreadable activity refuses the approval.
    const activity = reqHeaders?.['x-paperclip-owner-approval']
      ? await readIssueActivity(issue.id, callerHeaders ?? {})
      : undefined;
    const verdict = verifyOwnerCloseApprovalHeader({
      rawHeader: reqHeaders?.['x-paperclip-owner-approval'],
      issue,
      closeStep,
      publicKeys: opts.ownerApprovalPublicKeys,
      ledgerPath: opts.ownerApprovalLedgerPath,
      inFlight: inFlightOwnerApprovals,
      pendingApprovals,
      activity,
    });
    if (!verdict.ok) return false;
    if (!verdict.reusedInRequest && pendingApprovals) {
      pendingApprovals.set(verdict.key, {
        key: verdict.key,
        id: verdict.id,
        issueId: verdict.issueId,
        step: verdict.step,
      });
    }
    return true;
  }

  const hasTaskOpsLists =
    opts.taskOpsAgentAllowlist.size > 0 ||
    opts.taskOpsProjectAllowlist.size > 0 ||
    opts.taskOpsProjectDenylist.size > 0;

  async function resolveFullIssueForPolicy(issue, caller, reqHeaders) {
    if (!issue?.id) return { issue: null, failed: true };
    if (issue.projectId && !issue.project?.name) {
      const res = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
        `/api/projects/${encodeURIComponent(issue.projectId)}`, forwardAuthHeaders(lookupHeaders(caller, reqHeaders))).catch(() => null);
      if (res?.statusCode !== 200 || !res.json?.name) return { issue, failed: true };
      return { issue: { ...issue, project: res.json }, failed: false };
    }
    return { issue, failed: false };
  }

  async function ensureProjectForTaskOps(ctx, caller, reqHeaders) {
    if (!hasTaskOpsLists || !ctx?.issue) return ctx?.issue ?? null;
    const resolved = await resolveFullIssueForPolicy(ctx.issue, caller, reqHeaders);
    if (!resolved.failed && resolved.issue) ctx.issue = resolved.issue;
    return resolved.failed ? ctx.issue : resolved.issue;
  }

  async function ownerCloseRefusal(issue, caller, reqHeaders, closeStep = 'close', pendingApprovals = null, { allowSignedApproval = true, finishBody = null } = {}) {
    if (!actorNeedsOwnerGuard(caller)) return null;
    if (!issue?.id) return LOOKUP_REFUSAL;
    // Resolve project metadata first so a clinical/private project mark can never be bypassed by the flag or a signed approval.
    // A task or project that cannot be read could be one of those, so it is refused.
    const resolved = await resolveFullIssueForPolicy(issue, caller, reqHeaders);
    if (resolved.failed) return LOOKUP_REFUSAL;
    const fullIssue = resolved.issue;
    // Clinical and private tasks are ALWAYS Josh's to close, whatever the flag, allowlist or signed approval says.
    // One that only carries a private label closes as done once it is finished: valid proof and no open child tasks.
    // Callers pass finishBody only for a close as done, so cancelling or hiding one is still refused.
    // So does a test or read-only check that only a medicine name or dose locks (josh, 2 Jan 2027), unless an agent took it off a person.
    if (clinicalOrPrivateMarks(fullIssue).length > 0) {
      const medicineOnly = onlyMedicineWords(fullIssue);
      if (!finishBody || !(medicineOnly || onlyPrivateLabel(fullIssue)) ||
        !(await hasFinishedEvidence(fullIssue.id, finishBody, caller, reqHeaders))) return OWNER_CLOSES_REFUSAL;
      if (medicineOnly) {
        const activity = fullIssue.assigneeUserId ? null : await readIssueActivity(fullIssue.id, lookupHeaders(caller, reqHeaders));
        if (!activity || takenFromOwner(fullIssue, activity)) return OWNER_CLOSES_REFUSAL;
      }
    }
    // With agent task ops open to this caller no other owner mark, takenFromOwner or signed approval stands in the way.
    if (taskOpen(caller, { projectId: fullIssue.projectId, project: fullIssue.project })) return null;
    // Legacy strict mode (the flag is off, or an F18 list leaves this caller or project out): explicitly owner-marked
    // tasks are ALWAYS Josh-only — never overridable by signed approval.
    if (ownerMarks(fullIssue).length > 0) return OWNER_CLOSES_REFUSAL;
    // His login also makes the connector's own tasks, so there only the marks and who holds it now decide. A run session is an agent.
    const marksOnly = caller.connector && !caller.runSession && caller.role !== 'agent';
    const his = marksOnly ? (it) => ownerMarks(it).length > 0 || Boolean(it.assigneeUserId && !it.assigneeAgentId) : ownerClosesOnly;
    let needsOwner = his(fullIssue);
    if (!needsOwner) {
      const activity = await readIssueActivity(fullIssue.id, lookupHeaders(caller, reqHeaders));
      if (!activity) return LOOKUP_REFUSAL;
      needsOwner = takenFromOwner(fullIssue, activity);
    }
    if (!needsOwner) return null;
    if (allowSignedApproval && await validateSignedOwnerCloseApproval(reqHeaders, fullIssue, closeStep, pendingApprovals, lookupHeaders(caller, reqHeaders))) return null;
    return OWNER_CLOSES_REFUSAL;
  }

  // Finds the task behind a run session's finish call. A bot's call names only its assignment, which its own connection
  // can read, and that names the run.
  async function finishRefusal(toolName, args, pathname, caller, reqHeaders, pendingApprovals = null) {
    let runId = normalisePath(pathname).match(NATIVE_RUN_RE)?.[1];
    if (!runId) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: toolName.replace(RUN_TOOL_RE, '_$1_read'), arguments: { assignmentId: args?.assignmentId } } });
      const read = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'POST', pathname, {
        ...forwardAuthHeaders(reqHeaders), 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'content-length': String(Buffer.byteLength(body)) }, body).catch(() => null);
      runId = read?.json?.result?.structuredContent?.result?.binding?.runId;
    }
    const headers = lookupHeaders(caller, reqHeaders);
    const run = runId && await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
      `/api/heartbeat-runs/${encodeURIComponent(decodeURIComponent(runId))}`, forwardAuthHeaders(headers)).catch(() => null);
    const issueId = run?.statusCode === 200 && (run.json?.nativeIssueId ?? run.json?.issueId);
    if (!issueId) return LOOKUP_REFUSAL;
    const { issue } = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, headers);
    const refusal = await ownerCloseRefusal(issue, caller, reqHeaders, 'done', pendingApprovals, { finishBody: isObject(args) ? args : {} });
    return refusal === OWNER_CLOSES_REFUSAL ? { status: 422, payload: { ...refusal.payload,
      message: 'This task is clinical or needs Josh, so only he closes it. Report needs_review with your proof instead.' } } : refusal;
  }

  // The strict checks a runless close passes when task ops are off, applied whatever the flag says.
  async function passesStrictClose(issueId, issue, body, caller, reqHeaders) {
    if (ownerMarks(issue).length > 0) return false;
    if (await nonBoardStatusRefusal(issueId, issue, body.status, reqHeaders, caller, body)) return false;
    return lower(body.status) !== 'done' || await hasFinishedEvidence(issueId, body, caller, reqHeaders);
  }

  // The strict finished check: valid proof in the call or on the task, and no open child tasks.
  async function hasFinishedEvidence(issueId, body, caller, reqHeaders) {
    const headers = lookupHeaders(caller, reqHeaders);
    const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, headers);
    await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, headers);
    return checkIssueWideProofAndChildren(ctx, body, caller, { allowMissingProof: false }).ok;
  }

  // Each named task gets the same check as a single close. Read a few at a time.
  async function anyCloseRefusal(ids, caller, reqHeaders) {
    const headers = lookupHeaders(caller, reqHeaders);
    for (let at = 0; at < ids.length; at += 8) {
      const refusals = await Promise.all(ids.slice(at, at + 8).map(async (id) => {
        const { issue } = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, id, headers);
        return ownerCloseRefusal(issue, caller, reqHeaders, 'cancelled', null, { allowSignedApproval: false });
      }));
      const refusal = refusals.find(Boolean);
      if (refusal) return refusal;
    }
    return null;
  }

  // Cancelling a tree cancels every open task under it, however deep. Paperclip's own preview of the cancel names them
  // all, including hidden ones the task list leaves out; without it the cancel is refused.
  async function subtreeCancelRefusal(root, caller, reqHeaders) {
    const body = JSON.stringify({ mode: 'cancel' });
    const res = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'POST', `/api/issues/${encodeURIComponent(root.id)}/tree-control/preview`, {
      ...forwardAuthHeaders(lookupHeaders(caller, reqHeaders)), 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, body).catch(() => null);
    const tree = res?.statusCode === 200 ? res.json?.issues : null;
    if (!Array.isArray(tree) || !tree.every((it) => typeof it?.id === 'string' && it.id)) return LOOKUP_REFUSAL;
    return anyCloseRefusal(tree.filter((it) => it.id !== root.id && it.skipped !== true).map((it) => it.id), caller, reqHeaders);
  }

  // A plain done or cancelled on a task Josh asked for by name, with his words and a link recorded on it (askedByJosh).
  // The change may carry a comment and nothing else, so it can't also drop a mark or move the task.
  async function closesWhenAsked(ctx, tail, body, caller, reqHeaders) {
    if (tail !== '' || !['done', 'cancelled'].includes(lower(body.status)) || Object.keys(body).some((key) => !['status', 'comment', 'issueId', 'taskId', 'companyId', 'requestId'].includes(key)) ||
      !askedByJosh(ctx.issue, ctx.comments)) return false;
    const resolved = await resolveFullIssueForPolicy(ctx.issue, caller, reqHeaders);
    return !resolved.failed && closableWhenAsked(resolved.issue);
  }

  // Closes, cancels and mark changes that do not go through the PATCH, approval and recovery checks below.
  async function inspectOwnerTask(method, pathname, body, caller, reqHeaders, known, pendingApprovals = null) {
    const match = pathname.match(/^\/(?:api\/)?issues\/([^/]+)(|\/(?:comments|title|kv-labels|handoff|cancel|close|tree-holds|stalled-review-decision|claim\/(?:release|complete)))$/i);
    if (!match || ['GET', 'HEAD'].includes(method) || !actorNeedsOwnerGuard(caller)) return null;
    const tail = match[2].toLowerCase();
    if (tail === '/tree-holds') {
      if (lower(body.mode) !== 'cancel') return null;
      if (!opts.allowAgentTaskOps) return OWNER_CLOSES_REFUSAL;
      const ctx = known ?? await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, decodeURIComponent(match[1]), lookupHeaders(caller, reqHeaders));
      const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
      if (!taskOpen(caller, fullIssue)) return OWNER_CLOSES_REFUSAL;
      return await ownerCloseRefusal(fullIssue, caller, reqHeaders, 'cancelled', pendingApprovals) ??
        await subtreeCancelRefusal(fullIssue, caller, reqHeaders);
    }
    const request = ['body', 'text', 'comment'].map((key) => CLOSE_REQUEST_RE.exec(String(body[key] ?? ''))?.[1]).find(Boolean);
    const done = tail === '/claim/complete' || lower(request) === 'done' ||
      (tail === '/stalled-review-decision' && lower(body.action) === 'approve');
    // Hiding a task takes it off every list, so it counts as closing it.
    const closes = done || Boolean(request) || ['/cancel', '/close'].includes(tail) || (tail === '' && Boolean(body.hiddenAt)) || (tail === '' && ['done', 'cancelled'].includes(lower(body.status)));
    if (!closes && !issueAfterChange(null, tail, body)) return null;
    const ctx = known ?? await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, decodeURIComponent(match[1]), lookupHeaders(caller, reqHeaders));
    if (closes) {
      // No proof or open-children hold either, as on an ordinary task; the forged-proof check still applies.
      if (ctx.issue && await closesWhenAsked(ctx, tail, request ? {} : body, caller, reqHeaders)) {
        ctx.asked = true;
        const proofCheck = checkIssueWideProofAndChildren(ctx, body, caller, { allowMissingProof: true, allowOpenChildren: true });
        return proofCheck.ok ? null : { status: 422, payload: proofCheck };
      }
      const closeStep = tail === '/cancel' ? 'cancelled' : done ? 'done' : lower(body.status || request || 'close');
      const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
      const refusal = await ownerCloseRefusal(fullIssue, caller, reqHeaders, closeStep, pendingApprovals, {
        allowSignedApproval: tail !== '/comments',
        finishBody: closeStep === 'done' && !request && !body.hiddenAt ? body : null,
      });
      if (refusal) return refusal;
      // With task ops open, missing proof and open children are permitted, but a forged pr_merged_url/[github-webhook]
      // proof is still refused.
      if (done && caller.connector) {
        const permit = taskOpen(caller, fullIssue);
        if (!permit) await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, lookupHeaders(caller, reqHeaders));
        const proofCheck = checkIssueWideProofAndChildren(ctx, body, caller, { allowMissingProof: permit, allowOpenChildren: permit });
        if (!proofCheck.ok) return { status: 422, payload: proofCheck };
      }
    }
    // A move out of a project that cannot be read could be a move out of the private one.
    if (!ctx.issue || (Object.hasOwn(body, 'projectId') && ctx.issue.projectId && !ctx.issue.project?.name && body.projectId !== ctx.issue.projectId)) return LOOKUP_REFUSAL;
    if (hasPrivateLabel(ctx.issue) && !keepsDoubtMarks(ctx.issue, tail, body)) return MARK_REFUSAL;
    // With task ops open to this caller in this project an agent may drop an admin mark, but never the clinical or
    // private one that locks the task.
    const scoped = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
    const open = taskOpen(caller, { projectId: scoped.projectId, project: scoped.project });
    if (opensMedicineCheck(ctx.issue, tail, body) || opensAskedClose(ctx.issue, tail, body)) return MARK_REFUSAL;
    const marksOf = open ? clinicalOrPrivateMarks : (it) => [...ownerMarks(it), ...clinicalOrPrivateMarks(it)];
    return keepsMarks(ctx.issue, tail, body, marksOf) ? null : MARK_REFUSAL;
  }

  async function inspectIssueMutation(method, rawPath, bodyObj, caller, reqHeaders, pendingApprovals = null) {
    const pathname = normalisePath(rawPath);
    const readHeaders = lookupHeaders(caller, reqHeaders);
    const strictRunless = opts.strictRunlessClose && isRunlessAgentCaller(caller, reqHeaders);
    const patchIssueMatch = method === 'PATCH' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)$/i);
    if (patchIssueMatch && bodyObj && typeof bodyObj === 'object') {
      const issueId = decodeURIComponent(patchIssueMatch[1]);
      const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, readHeaders);
      if (ctx.issue) inspectedIssues.set(reqHeaders, ctx.issue);

      const ownerRefusal = await inspectOwnerTask(method, pathname, bodyObj, caller, reqHeaders, ctx, pendingApprovals);
      if (ownerRefusal) return ownerRefusal;

      // Status and assignee changes carry no mark of their own, so the check above skips them.
      if (!ctx.asked && actorNeedsOwnerGuard(caller) && hasPrivateLabel(ctx.issue) && !keepsDoubtMarks(ctx.issue, '', bodyObj)) return MARK_REFUSAL;
      if (!ctx.asked && actorNeedsOwnerGuard(caller) && ctx.issue && opensMedicineCheck(ctx.issue, '', bodyObj)) return MARK_REFUSAL;

      const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
      // With agent task ops allowed (the default) no proof or open-children gate applies to an open task;
      // only the forged-webhook proof rejection below survives. A clinical or private task keeps the legacy checks.
      const taskOpsAllowed = Boolean(ctx.asked) || taskOpen(caller, fullIssue);
      // The strict runless-close guards step aside too: a runless agent chat then acts like any other caller.
      const runlessStrict = strictRunless && !taskOpsAllowed;

      const existingChat =
        ctx.issue?.originating_chat ?? ctx.issue?.metadata?.originating_chat ?? null;
      const incomingChat =
        bodyObj.originating_chat !== undefined
          ? bodyObj.originating_chat
          : bodyObj.metadata?.originating_chat;
      if (
        existingChat !== null &&
        existingChat !== undefined &&
        incomingChat !== undefined &&
        incomingChat !== existingChat
      ) {
        return {
          status: 422,
          payload: {
            error: 'immutable_originating_chat',
            message: 'originating_chat cannot be modified once set',
          },
        };
      }

      if (lower(bodyObj.status) === 'done') {
        if (runlessStrict) {
          await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, readHeaders);
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller, { allowMissingProof: false });
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        } else if (taskOpsAllowed) {
          // Still enforce forged_pr_merged_url_proof even when agent task ops are allowed.
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller, { allowMissingProof: true, allowOpenChildren: true });
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        } else if (caller.role === 'paperclip-automation') {
          // Only ACK and proof posted since the latest checkout or reassignment count, as in the sweeper,
          // and the proof must be scoped to the whole assignment (scope=assignment, JOSA-543 format).
          const activity = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}/activity`, { authorization: reqHeaders.authorization });
          const activityRows = completeProofList(activity, 'activity');
          if (!activityRows) {
            return { status: 422, payload: { error: 'issue_activity_unavailable' } };
          }
          const currentComments = commentsSinceCheckout(ctx.issue, activityRows, ctx.comments);
          const statusOnly = Object.keys(bodyObj).length === 1;
          const proof = statusOnly && findStoredAssigneeProof(ctx.issue, currentComments);
          if (!proof) {
            return {
              status: 422,
              payload: {
                error: 'missing_stored_assignee_proof',
                reason: statusOnly
                  ? storedAssigneeProofRefusal(ctx.issue, currentComments, ctx.comments)
                  : 'status_only_close_required',
                message: 'Automation requires a status-only close of a blocked issue with a stored assignee ACK and a [PROOF] line ending in scope=assignment, both posted since the latest checkout or reassignment',
              },
            };
          }
          if (!hasStalledClosure(ctx.issue, currentComments)) {
            return { status: 422, payload: { error: 'missing_stalled_closure' } };
          }
          // The live API exposes children through the company list, not the legacy children route.
          const childCtx = await loadOpenChildren(opts.upstreamHost, opts.upstreamPort,
            { issue: ctx.issue }, { authorization: reqHeaders.authorization });
          if (!Array.isArray(childCtx.children)) {
            return { status: 422, payload: { error: 'issue_children_unavailable' } };
          }
          const proofCheck = checkIssueWideProofAndChildren(
            { comments: [], children: childCtx.children }, { proof }, caller);
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
          const refusal = await nonBoardStatusRefusal(issueId, ctx.issue, bodyObj.status, reqHeaders, caller);
          if (refusal) return refusal;

          // Keep this as the final upstream read. Paperclip has no atomic conditional close,
          // so a change after this read can still race the unconditional PATCH.
          const recheck = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}`, { authorization: reqHeaders.authorization });
          const fresh = recheck.statusCode === 200 ? recheck.json : null;
          if (!fresh || ![
            'id', 'companyId', 'status', 'statusVersion', 'assigneeAgentId', 'assigneeUserId',
            'checkoutRunId', 'executionRunId', 'executionLockedAt', 'updatedAt',
          ].every((key) => (fresh[key] ?? null) === (ctx.issue[key] ?? null))) {
            return { status: 409, payload: { error: 'issue_changed_during_close' } };
          }
          return null;
        } else {
          await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, readHeaders);
          // The shared board key also resolves to role=board. Only the configured owner's web session qualifies.
          const allowMissingProof = !caller.connector && caller.webSession === true && caller.userId === opts.boardUserId;
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller, { allowMissingProof });
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        }
      }

      // JOSA-804: only a board user may change the status of a cancelled/done issue, or override a
      // human's latest cancelled/done decision (a comment wake can move it to in_progress in core).
      // Fails closed for the status field only: if the issue or its activity cannot be read, the
      // status change is refused (409) and the agent can retry or comment instead.
      // With agent task ops allowed (the default) any authenticated caller reopens or re-statuses any open task.
      if ((runlessStrict || (!taskOpsAllowed && caller.role !== 'board' && !caller.taskTool)) &&
          Object.hasOwn(bodyObj, 'status')) {
        const refusal = await nonBoardStatusRefusal(issueId, ctx.issue, bodyObj.status, reqHeaders, caller, bodyObj);
        if (refusal) return refusal;
      }

      // Paperclip already refuses a move to blocked that names nobody and nothing to unblock it, so only the reason is
      // checked here: with the change, or in the agent's own comment just before it. The connector's own task tools
      // have no field for one. With agent task ops allowed (the default) no reason is demanded.
      if (!taskOpsAllowed && !['board', 'paperclip-automation', 'github-webhook'].includes(caller.role) && (!caller.taskTool || caller.runSession) &&
          lower(bodyObj.status) === 'blocked' && lower(ctx.issue?.status) !== 'blocked' &&
          !String(bodyObj.comment ?? '').trim() &&
          !ctx.comments.some((c) => caller.agentId && c?.authorAgentId === caller.agentId && Date.now() - Date.parse(c.createdAt) < 600_000)) {
        return BLOCKED_REFUSAL;
      }
    }

    if (!patchIssueMatch) {
      const ownerRefusal = await inspectOwnerTask(method, pathname, bodyObj ?? {}, caller, reqHeaders, undefined, pendingApprovals);
      if (ownerRefusal) return ownerRefusal;
    }

    // These move a task off a person or out of review without a PATCH, which would clear that doubt on a private one.
    const moveMatch = method === 'POST' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/(assign|handoff|reopen|checkout|release|claim\/(?:release|fail)|(?:admin\/)?force-release)$/i);
    if (moveMatch && actorNeedsOwnerGuard(caller)) {
      const { issue } = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, decodeURIComponent(moveMatch[1]), readHeaders);
      if (hasPrivateLabel(issue) && doubtMarks(issue).some((mark) => mark === 'in_review' || mark === 'unblockDescriptor' ||
        (mark.startsWith('assigneeUserId=') && lower(moveMatch[2]) !== 'reopen'))) return MARK_REFUSAL;
      if (issue && hidesWhoHolds(issue, moveMatch[2])) return MARK_REFUSAL;
    }

    if (method !== 'GET' && method !== 'HEAD' && BULK_ISSUES_RE.test(pathname) && actorNeedsOwnerGuard(caller)) {
      const refusal = await anyCloseRefusal(bulkIssueIds(bodyObj), caller, reqHeaders);
      if (refusal) return refusal;
    }

    // Renaming the private or a clinical project, or taking its owner off, would unmark every task in it.
    const projectMatch = method === 'PATCH' && pathname.match(/^\/(?:api\/)?projects\/([^/]+)$/i);
    if (projectMatch && actorNeedsOwnerGuard(caller) && ['name', 'personalOwnerUserId'].some((key) => Object.hasOwn(bodyObj ?? {}, key))) {
      const res = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET', `/api/projects/${projectMatch[1]}`, forwardAuthHeaders(readHeaders));
      if (res.statusCode !== 200 || !res.json?.name) return LOOKUP_REFUSAL;
      const { name = res.json.name, personalOwnerUserId = res.json.personalOwnerUserId } = bodyObj;
      if (res.json.personalOwnerUserId && personalOwnerUserId !== res.json.personalOwnerUserId) return MARK_REFUSAL;
      if (ownerMarks({ project: res.json }).length && !ownerMarks({ project: { ...res.json, name } }).length) return MARK_REFUSAL;
    }

    const checkoutMatch = method === 'POST' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/checkout$/i);
    if (checkoutMatch && caller.role !== 'board') {
      const issueId = decodeURIComponent(checkoutMatch[1]);
      const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, readHeaders);
      const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
      const checkoutAllowed = taskOpen(caller, fullIssue);
      if (!checkoutAllowed && ctx.issue && TERMINAL_ISSUE_STATUSES.has(String(ctx.issue.status || '').toLowerCase())) {
        return terminalStatusResponse(issueId, caller, 'issue_terminal_status', ctx.issue.status, 'checkout');
      }
      // Checkout takes a task off a person without a trace, which would hide that it was his (takenFromOwner).
      if (!checkoutAllowed && ctx.issue?.assigneeUserId) return PERSON_REFUSAL;
    }

    const commentMatch =
      method === 'POST' && pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/comments$/i);
    if (commentMatch && bodyObj && typeof bodyObj === 'object') {
      if (isApprovalReviewComment(bodyObj.body)) {
        const issueId = decodeURIComponent(commentMatch[1]);
        const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, readHeaders);
        // Fail closed: unknown/missing issue is treated like in_review (no upstream 404 leak, no proof => 422)
        if (!ctx.issue || ctx.issue?.status === 'in_review') {
          const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
          const refusal = await ownerCloseRefusal(fullIssue, caller, reqHeaders, 'done', pendingApprovals, {
            allowSignedApproval: false, finishBody: bodyObj,
          });
          if (refusal) return refusal;
          // With agent task ops allowed (the default) no proof or open-children check stands in the way; the
          // forged-webhook proof rejection inside checkIssueWideProofAndChildren still applies.
          const commentAllowed = taskOpen(caller, fullIssue);
          if (!commentAllowed) await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, readHeaders);
          const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller, { allowMissingProof: commentAllowed, allowOpenChildren: commentAllowed });
          if (!proofCheck.ok) return { status: 422, payload: proofCheck };
        }
      }
    }

    const recoveryMatch =
      method === 'POST' &&
      pathname.match(/^\/(?:api\/)?issues\/([^/]+)\/recovery-actions(?:\/[^/]+)?\/resolve$/i);
    if (recoveryMatch && bodyObj && typeof bodyObj === 'object') {
      const closes = bodyObj.outcome === 'resolved' || bodyObj.sourceIssueStatus === 'done';
      if (closes || lower(bodyObj.sourceIssueStatus) === 'cancelled') {
        const issueId = decodeURIComponent(recoveryMatch[1]);
        const ctx = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, issueId, readHeaders);
        const fullIssue = await ensureProjectForTaskOps(ctx, caller, reqHeaders);
        const refusal = await ownerCloseRefusal(fullIssue, caller, reqHeaders, closes ? 'done' : 'cancelled', pendingApprovals,
          { finishBody: closes && lower(bodyObj.sourceIssueStatus) !== 'cancelled' ? bodyObj : null });
        if (refusal) return refusal;
        if (!closes) return null;
        // With agent task ops allowed (the default) no proof or open-children check stands in the way; the
        // forged-webhook proof rejection inside checkIssueWideProofAndChildren still applies.
        const recoveryAllowed = taskOpen(caller, fullIssue);
        if (!recoveryAllowed) await loadOpenChildren(opts.upstreamHost, opts.upstreamPort, ctx, readHeaders);
        const proofCheck = checkIssueWideProofAndChildren(ctx, bodyObj, caller, { allowMissingProof: recoveryAllowed, allowOpenChildren: recoveryAllowed });
        if (!proofCheck.ok) return { status: 422, payload: proofCheck };
      }
    }

    return null;
  }

  const server = http.createServer(async (req, res) => {
    const pendingApprovals = new Map(); // validated signed owner approvals for this request; claimed only right before forwarding
    const reservedInFlight = [];
    const releaseInFlight = () => {
      for (const k of reservedInFlight) inFlightOwnerApprovals.delete(k);
      reservedInFlight.length = 0;
    };
    try {
      const urlObj = new URL(req.url || '/', `http://${opts.host}:${opts.port}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'paperclip-guard-proxy' });
      }

      if (
        method === 'GET' &&
        (String(req.headers.accept || '').includes('text/event-stream') ||
          /\/(?:events|stream)$/i.test(pathname))
      ) {
        return forwardToUpstream(req, Buffer.alloc(0), res, opts);
      }

      // G32 (josh, 19 Dec 2026): PDF and file uploads go through once the shared filter has scanned them (below).
      // PAPERCLIP_GUARD_UPLOADS=0 restores the old blanket refusal.
      let isUpload = false;
      if (['POST', 'PUT'].includes(method) && ATTACHMENT_PATH_RE.test(pathname)) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (
          ct.includes('multipart/form-data') ||
          ct.includes('application/pdf') ||
          ct.includes('application/octet-stream') ||
          !ct.includes('application/json')
        ) {
          if (!opts.uploads) {
            req.resume();
            return sendRefusal(res, 422, {
              error: 'attachment_upload_blocked',
              message: 'Unvetted binary/PDF attachment uploads are blocked at :3101',
            }, { method, pathname, req });
          }
          isUpload = true;
        }
      }

      const rawBody = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
        ? await readBodyBuffer(req)
        : Buffer.alloc(0);

      const caller = await resolveCaller(req, rawBody, { fresh: method === 'POST' && req.url === PASSWORD_CHANGE_URL });

      // Forged webhook-identity headers without a valid HMAC are rejected (403) BEFORE any upstream call.
      const claimsWebhook =
        String(req.headers['x-paperclip-actor-role'] || '').toLowerCase() === 'github-webhook' ||
        req.headers['x-github-webhook-verified'] !== undefined ||
        req.headers['x-paperclip-github-webhook'] !== undefined;
      if (claimsWebhook && caller.role !== 'github-webhook') {
        return sendRefusal(res, 403, {
          error: 'forged_webhook_identity',
          message: 'github-webhook identity requires a valid x-paperclip-signature-256 HMAC',
        }, { method, pathname, caller, req });
      }

      // Cloud ESTOP freezes board writes too. Josh clears the marker via the root-only VM command.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const estop = readEstop(opts.estopFile);
        if (estop.active) {
          const isRelease = method === 'POST' &&
            /^\/(?:api\/)?(?:issues\/[^/]+\/(?:release|force-release|admin\/force-release)|admin\/force-release)\/?$/i.test(pathname);
          if (!(caller.role === 'paperclip-automation' && isRelease)) {
            req.resume?.();
            return sendJson(res, 423, { error: 'estop_active', reason: estop.reason, since: estop.since });
          }
        }
      }

      // Operator door: an allowed agent's run cancel or agent pause goes upstream with the operator key.
      const operatorRoute = caller.role === 'agent' ? matchOperatorRoute(method, pathname) : null;
      if (operatorRoute && opts.operatorKey && caller.agentId && opts.operatorAgentIds.has(caller.agentId)) {
        // Audit before forwarding: if core applies the stop but the reply is lost (timeout, reset), the attempt is
        // still on record. The outcome line follows; neither line carries a key.
        const auditTag = `[paperclip-guard-proxy] operator ${operatorRoute.action} ${operatorRoute.targetId} by agent ${caller.agentId}`;
        console.log(`${auditTag}: sending`);
        let up;
        try {
          up = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'POST', pathname, {
            authorization: `Bearer ${opts.operatorKey}`,
            'content-type': 'application/json',
            'content-length': '2',
          }, '{}');
        } catch (err) {
          console.log(`${auditTag}: upstream failed (${String(err?.message || err).slice(0, 120)}); outcome unknown`);
          throw err;
        }
        console.log(`${auditTag}: upstream ${up.statusCode}`);
        res.writeHead(up.statusCode, { 'content-type': 'application/json; charset=utf-8', 'x-paperclip-operator-door': '1' });
        return res.end(up.text);
      }

      const signIn = isUpload ? null : signInBody(method, req, rawBody, caller);
      if (signIn) return forwardToUpstream(req, signIn, res, opts);

      let parsedBody = null;
      let forwardBody = rawBody;
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (rawBody.length > 0 && !isUpload) {
        // Paperclip decodes the body with the charset named here, so any but UTF-8 would hide it from these checks.
        if (contentType.split(';')[0].trim() !== 'application/json' || req.headers['content-encoding'] ||
            (contentType.includes('charset') && !/^application\/json\s*;\s*charset="?utf-?8"?\s*$/.test(contentType))) {
          return sendJson(res, 415, { error: 'json_required' });
        }
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8'));
          if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
            return sendJson(res, 400, { error: 'json_object_required' });
          }
        } catch {
          return sendJson(res, 400, { error: 'invalid_json' });
        }
      }

      // 1. Non-board caller restrictions (403)
      if (caller.role !== 'board') {
        if (isRestrictedNonBoardRoute(method, pathname)) {
          return sendRefusal(res, 403, {
            error: 'forbidden_non_board_route',
            message: `Caller role '${caller.role}' cannot access ${method} ${pathname}`,
          }, { method, pathname, caller, req });
        }
      }

      // 2. Scoped paperclip-automation allow-list (403)
      if (caller.role === 'paperclip-automation') {
        const rawReqPath = stripQuery(req.url || '/');
        if (!isAutomationAllowedRoute(method, rawReqPath, parsedBody, opts.allowAgentTaskOps) ||
            !isAutomationAllowedRoute(method, pathname, parsedBody, opts.allowAgentTaskOps)) {
          return sendRefusal(res, 403, {
            error: 'forbidden_automation_scope',
            message: opts.allowAgentTaskOps
              ? 'paperclip-automation is restricted to issue/task operations and force-release only'
              : 'paperclip-automation is restricted to checkout, release, force-release, assign, and status only',
          }, { method, pathname, caller, req });
        }
      }

      // 2b. Attachment upload: scan the extractable text with the shared secret and patient filters, refuse if it
      // cannot be scanned or holds patient details (a binary cannot be masked), otherwise forward the bytes untouched.
      if (isUpload) {
        // paperclip_upload_scan (Josh #12, 23 Dec 2026, Paperclip has no filter; off by default) skips ONLY this
        // attachment upload scan for a verified allowlisted own agent. Non-own/unverified callers stay scanned, and
        // logTextIsSensitive (always on) plus applyItem8RoutePolicy (MCP/REST bodies, separate switches) stay enforced.
        // See the scope table in docs/guard-proxy-install.md.
        const ownAgent = classifyItem8Caller(toItem8CallerAuth(caller), item8OptionsFor(caller)).ownAgent;
        if (ownAgent && !paperclipSwitchOn('paperclip_upload_scan')) {
          res.setHeader('x-paperclip-upload-scanned', 'disabled');
          return forwardToUpstream(req, rawBody, res, opts);
        }
        const verdict = scanUploadBody({
          rawBody, contentType: String(req.headers['content-type'] || ''), contentEncoding: req.headers['content-encoding'], pathname,
          urlFilename: urlObj.searchParams.get('filename') || urlObj.searchParams.get('name') || '',
          disposition: String(req.headers['content-disposition'] || ''),
          checkers: { checkSecrets, redactObjectPatientData, checkPaperclipPhi },
        });
        if (!verdict.ok) {
          return sendRefusal(
            res,
            422,
            { error: verdict.error, message: verdict.message, reasons: verdict.reasons || [] },
            { method, pathname, caller, req },
          );
        }
        res.setHeader('x-paperclip-upload-scanned', verdict.scanned);
        return forwardToUpstream(req, rawBody, res, opts);
      }

      // 3. /mcp JSON-RPC inspection (PHI, secrets, route 403s, and [PROOF] 422s)
      if (method === 'POST' && parsedBody && typeof parsedBody === 'object') {
        if (parsedBody.method === 'tools/call') {
          const toolName = String(parsedBody.params?.name || '').trim(); // a native run's server trims it too
          const runSession = NATIVE_RUN_RE.test(normalisePath(pathname)) || RUN_TOOL_RE.test(toolName);
          const connector = { ...caller, connector: true, runSession };
          const args = parsedBody.params?.arguments || {};

          // Inspect paperclipApiRequest / API-wrapping MCP tools
          if (toolName === 'paperclipApiRequest' && typeof args.path === 'string') {
            const subMethod = String(args.method || 'GET').toUpperCase();
            const rawSub = args.path.trim().replace(/^[\\/]+/, '/');
            const rawSubPath = stripQuery(rawSub.startsWith('/') ? rawSub : `/${rawSub}`);
            const subPath = new URL(rawSub, 'http://127.0.0.1').pathname;
            if (args.body != null && (typeof args.body !== 'object' || Array.isArray(args.body))) {
              return sendJson(res, 400, { error: 'json_object_required' });
            }
            let subBody = args.body ?? null;
            if (typeof args.jsonBody === 'string' && args.jsonBody.trim()) {
              try { subBody = { ...subBody, ...JSON.parse(args.jsonBody) }; } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
            }
            if (caller.role !== 'board' ? isRestrictedNonBoardRoute(subMethod, subPath) : removesMarks(subMethod, subPath)) {
              return sendRefusal(res, 403, {
                error: 'forbidden_non_board_route',
                message: `MCP ${toolName} cannot access ${subMethod} ${subPath}`,
              }, { method, pathname, caller, req, tool: toolName, subMethod, subPath });
            }
            if (caller.role === 'paperclip-automation' &&
                (!isAutomationAllowedRoute(subMethod, rawSubPath, subBody, opts.allowAgentTaskOps) ||
                 !isAutomationAllowedRoute(subMethod, subPath, subBody, opts.allowAgentTaskOps))) {
              return sendRefusal(res, 403, {
                error: 'forbidden_automation_scope',
                message: `MCP ${toolName} exceeds paperclip-automation allow-list`,
              }, { method, pathname, caller, req, tool: toolName, subMethod, subPath });
            }
            const mcpMutationErr = await inspectIssueMutation(subMethod, subPath, subBody, connector, req.headers, pendingApprovals);
            if (mcpMutationErr) {
              return sendRefusal(
                res,
                mcpMutationErr.status,
                mcpMutationErr.payload,
                { method, pathname, caller, req, tool: toolName, subMethod, subPath },
              );
            }
          }

          // Inspect paperclipCreateIssue / create_issue MCP tools
          if (/create_?issue/i.test(toolName) && args && typeof args === 'object') {
            const createPath = args.companyId
              ? `/api/companies/${encodeURIComponent(args.companyId)}/issues`
              : '/api/issues';
            const mcpCreateErr = await inspectIssueMutation('POST', createPath, args, caller, req.headers, pendingApprovals);
            if (mcpCreateErr) {
              return sendRefusal(
                res,
                mcpCreateErr.status,
                mcpCreateErr.payload,
                { method, pathname, caller, req, tool: toolName, subMethod: 'POST', subPath: createPath },
              );
            }
          }

          // Inspect paperclip_update_issue / updateIssue MCP tools
          if (/update_?issue/i.test(toolName) && (args.issueId || args.id)) {
            const targetId = args.issueId || args.id;
            const targetPath = `/api/issues/${encodeURIComponent(targetId)}`;
            const mcpMutationErr = await inspectIssueMutation(
              'PATCH',
              targetPath,
              args,
              connector,
              req.headers,
              pendingApprovals,
            );
            if (mcpMutationErr) {
              return sendRefusal(
                res,
                mcpMutationErr.status,
                mcpMutationErr.payload,
                { method, pathname, caller, req, tool: toolName, subMethod: 'PATCH', subPath: targetPath },
              );
            }
          }

          if (runSession && finishesRun(toolName, args)) {
            const finishErr = await finishRefusal(toolName, args, pathname, connector, req.headers, pendingApprovals);
            if (finishErr) return sendRefusal(res, finishErr.status, finishErr.payload, { method, pathname, caller, req, tool: toolName });
          }

          // Checkout and release tools name their task like the other issue tools. Only the check above is added for them.
          const moved = toolMove(toolName, args);
          if (moved && actorNeedsOwnerGuard(connector)) {
            const { issue } = await fetchIssueContext(opts.upstreamHost, opts.upstreamPort, moved.id, lookupHeaders(connector, req.headers));
            if (issue && hidesWhoHolds(issue, moved.move)) return sendRefusal(res, MARK_REFUSAL.status, MARK_REFUSAL.payload, { method, pathname, caller, req, tool: toolName });
          }

          // The connector's own task tools, and any tool that wraps one.
          const call = toolIssueCall(toolName, args);
          if (call) {
            const rawCall = String(call[1] ?? '').trim().replace(/^[\\/]+/, '/');
            const rawCallPath = stripQuery(rawCall.startsWith('/') ? rawCall : `/${rawCall}`);
            const callPath = new URL(call[1].replace(/^[\\/]+/, '/'), 'http://127.0.0.1').pathname;
            if (caller.role !== 'board' ? isRestrictedNonBoardRoute(call[0], callPath) : removesMarks(call[0], callPath)) {
              return sendRefusal(res, 403, { error: 'forbidden_non_board_route', message: `MCP ${toolName} cannot access ${call[0]} ${callPath}` },
                { method, pathname, caller, req, tool: toolName, subMethod: call[0], subPath: callPath });
            }
            if (caller.role === 'paperclip-automation' &&
                (!isAutomationAllowedRoute(call[0], rawCallPath, call[2], opts.allowAgentTaskOps) ||
                 !isAutomationAllowedRoute(call[0], callPath, call[2], opts.allowAgentTaskOps))) {
              return sendRefusal(res, 403, { error: 'forbidden_automation_scope', message: `MCP ${toolName} exceeds paperclip-automation allow-list` },
                { method, pathname, caller, req, tool: toolName, subMethod: call[0], subPath: callPath });
            }
            const callErr = await inspectIssueMutation(call[0], callPath, call[2], { ...connector, taskTool: true }, req.headers, pendingApprovals);
            if (callErr) return sendRefusal(res, callErr.status, callErr.payload, { method, pathname, caller, req, tool: toolName, subMethod: call[0], subPath: callPath });
          }

          // Public MCP paperclip_update_task nests fields under changes and PATCHes /issues/:id.
          if (/update_?task/i.test(toolName) && args.taskId && args.changes && typeof args.changes === 'object') {
            const assigned = await assignBoardUserIfStartingUnassigned(
              args.taskId, args.changes, caller, req.headers,
            );
            if (assigned) {
              parsedBody.params.arguments = args;
              forwardBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
            }
          }
          // Step 4 below runs applyItem8RoutePolicy once across the full parsedBody (including params).
        }
      }

      // 4. REST POST/PATCH/PUT PHI & Secret check (Option A dedicated `paperclip` tier)
      if (['POST', 'PATCH', 'PUT'].includes(method) && parsedBody !== null) {
        const mcpTool = /^\/mcp(?:\/|$)/i.test(normalisePath(pathname)) && parsedBody.method === 'tools/call'
          ? String(parsedBody.params?.name || '').trim() || undefined
          : undefined;
        const refusalMeta = mcpTool ? { method, pathname, caller, req, tool: mcpTool } : { method, pathname, caller, req };
        const policy = applyItem8RoutePolicy(parsedBody, toItem8CallerAuth(caller), item8OptionsFor(caller));
        if (!policy.allowed) {
          if (policy.outcome === 'blocked_secret') {
            return sendRefusal(res, 422, { error: 'secret_blocked', reasons: policy.reasons }, refusalMeta);
          }
          return sendRefusal(
            res,
            422,
            { error: 'phi_blocked', outcome: policy.outcome, reasons: policy.reasons || [] },
            refusalMeta,
          );
        }
        if (policy.masked) {
          parsedBody = policy.value;
          forwardBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
          res.setHeader('x-paperclip-patient-masked', '1');
        }
      }

      // 5. State-aware checks on Issue mutations
      const mutationErr = await inspectIssueMutation(method, pathname, parsedBody, caller, req.headers, pendingApprovals);
      if (mutationErr) {
        inspectedIssues.delete(req.headers);
        return sendRefusal(res, mutationErr.status, mutationErr.payload, { method, pathname, caller, req });
      }

      const restPatchMatch = method === 'PATCH' && normalisePath(pathname).match(/^\/(?:api\/)?issues\/([^/]+)$/i);
      const inspectedIssue = inspectedIssues.get(req.headers) ?? null;
      inspectedIssues.delete(req.headers);
      if (restPatchMatch && parsedBody && typeof parsedBody === 'object') {
        const assigned = await assignBoardUserIfStartingUnassigned(
          decodeURIComponent(restPatchMatch[1]), parsedBody, caller, req.headers,
        );
        if (assigned) forwardBody = Buffer.from(JSON.stringify(parsedBody), 'utf8');
      }

      // 5b. Per-agent runaway rate cap for runless interactive chat writes (20 / 10 min by default).
      // With agent task ops allowed (the default) no rate cap blocks an authenticated agent's task writes.
      // An agent or project left out by an F18 list keeps the cap.
      const capped = !opts.allowAgentTaskOps || (hasTaskOpsLists && !allowAgentTaskOpsFor(caller, inspectedIssue, opts));
      if (capped && isRunlessAgentCaller(caller, req.headers) && isRunlessIssueWriteRoute(method, pathname)) {
        const limitVerdict = chatWriteLimiter.take(caller.agentId);
        if (!limitVerdict.allowed) {
          res.setHeader('retry-after', String(limitVerdict.retryAfterSeconds));
          return sendRefusal(res, 429, {
            error: 'chat_write_rate_limit_exceeded',
            limit: limitVerdict.limit,
            windowMs: limitVerdict.windowMs,
            retryAfterSeconds: limitVerdict.retryAfterSeconds,
            message: `Interactive chat write limit reached (${limitVerdict.limit} per ${Math.round(limitVerdict.windowMs / 60_000)} min). Retry after ${limitVerdict.retryAfterSeconds}s.`,
          }, { method, pathname, caller, req });
        }
      }

      // Phase 2 of signed owner-approval consumption: claim atomically in the persistent ledger
      // ONLY after every inspection, proof, open-children, PHI, secret, and rate-limit check has passed,
      // and BEFORE the interactive chat close-door can issue any operator-key mutation.
      const claimApprovals = () => {
        if (!pendingApprovals.size) return true;
        const claims = [...pendingApprovals.values()];
        for (const c of claims) {
          if (inFlightOwnerApprovals.has(c.key)) {
            releaseInFlight();
            sendRefusal(res, 422, OWNER_CLOSES_REFUSAL.payload, { method, pathname, caller, req });
            return false;
          }
          inFlightOwnerApprovals.add(c.key);
          reservedInFlight.push(c.key);
        }
        const claimed = claimOwnerApprovalKeys(opts.ownerApprovalLedgerPath, claims);
        if (!claimed.ok) {
          releaseInFlight();
          sendRefusal(res, 422, OWNER_CLOSES_REFUSAL.payload, { method, pathname, caller, req });
          return false;
        }
        for (const c of claims) {
          console.log(`[paperclip-guard-proxy] owner_close_approved via signed record ${c.id} for ${c.issueId} (${c.step})`);
        }
        return true;
      };

      // 5c. Interactive chat close-door: when an allowlisted agent closes (done/cancelled) a stuck/in_progress
      // task from a runless chat (where upstream requireAgentRunId refuses with 401), cancel its live runs
      // and apply the close via operatorKey with stamped [via <agent> chat-door] attribution and audit logs.
      const requestedCloseStatus = parsedBody && typeof parsedBody === 'object' ? lower(parsedBody.status) : '';
      if (
        opts.chatCloseDoor &&
        opts.operatorKey &&
        restPatchMatch &&
        isRunlessAgentCaller(caller, req.headers) &&
        (opts.chatCloseAgentIds.size ? opts.chatCloseAgentIds : opts.operatorAgentIds).has(caller.agentId) &&
        (requestedCloseStatus === 'done' || requestedCloseStatus === 'cancelled')
      ) {
        const issueId = decodeURIComponent(restPatchMatch[1]);
        let currentIssue = inspectedIssue;
        if (!currentIssue) {
          const r = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}`, { authorization: `Bearer ${opts.operatorKey}` }).catch(() => null);
          currentIssue = r?.statusCode === 200 ? r.json : null;
        }
        const needsCloseDoor = currentIssue && (
          lower(currentIssue.status) === 'in_progress' ||
          Boolean(currentIssue.checkoutRunId || currentIssue.executionRunId)
        );
        if (needsCloseDoor) {
          // The privileged forwarder must never carry unrelated field edits. Extra fields do not change the route or
          // its approval: with agent task ops allowed they are left out of the close and named in its comment.
          const extras = Object.keys(parsedBody).filter(k => !['status', 'comment', 'commentClientRequestId'].includes(k));
          if (extras.length && !opts.allowAgentTaskOps) {
            return sendRefusal(res, 422, { error: 'chat_close_only' }, { method, pathname, caller, req });
          }
          const closeList = opts.chatCloseAgentIds.size > 0;
          if (closeList && (typeof parsedBody.comment !== 'string' || !parsedBody.comment.trim())) {
            return sendRefusal(res, 422, { error: 'closure_reason_required' }, { method, pathname, caller, req });
          }
          // This door cancels live runs with the operator key, so it needs the owner's exact-task approval. Only a
          // named operator's close that passes every strict check (proof, children, marks, status) goes without.
          const scopedClose = closeList || !await passesStrictClose(issueId, currentIssue, parsedBody, caller, req.headers);
          const agentTag = safeLogCode(caller.agentSlug || caller.agentId) || caller.agentId;
          const checkEstop = () => {
            const estop = readEstop(opts.estopFile);
            if (estop.active) {
              sendJson(res, 423, { error: 'estop_active', reason: estop.reason, since: estop.since });
              return true;
            }
            return false;
          };
          if (checkEstop()) return;
          const runsRes = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'GET',
            `/api/issues/${encodeURIComponent(issueId)}/runs`, { authorization: `Bearer ${opts.operatorKey}` }).catch(() => null);
          const runsList = Array.isArray(runsRes?.json)
            ? runsRes.json
            : Array.isArray(runsRes?.json?.runs)
              ? runsRes.json.runs
              : null;
          if (runsRes?.statusCode !== 200 || !runsList) {
            return sendRefusal(res, 502, {
              error: 'chat_close_door_runs_unavailable',
              message: 'Could not read issue runs to safely cancel active execution before closing',
            }, { method, pathname, caller, req });
          }
          const liveRuns = runsList.filter((r) => !TERMINAL_RUN_STATUSES.has(lower(r?.status)));
          const liveRunIds = liveRuns.map((r) => r?.runId ?? r?.id);
          if (liveRunIds.some((id) => typeof id !== 'string' || !id.trim())) {
            return sendRefusal(res, 502, {
              error: 'chat_close_door_runs_unavailable',
              message: 'Live run entry is missing its run ID; refusing to close',
            }, { method, pathname, caller, req });
          }
          // A terminal PATCH can interrupt a new checkout even after a clean
          // runs read. Never infer authority from a stale snapshot. The owner
          // must authorise interruption of this task at the time of closure.
          if (scopedClose) {
            const approved = await validateSignedOwnerCloseApproval(
              req.headers, currentIssue, requestedCloseStatus, pendingApprovals, lookupHeaders(caller, req.headers));
            // Inspect only the same signed bytes accepted by the v2 verifier.
            const scope = approved && JSON.parse(Buffer.from(
              req.headers['x-paperclip-owner-approval'], 'base64').toString('utf8')).scope;
            const steps = new Set(scope ? scope.steps.map(lower) : []);
            const exactAction = steps.has(requestedCloseStatus) ||
              (requestedCloseStatus === 'cancelled' && steps.has('cancel'));
            if (!exactAction || scope.targets.length !== 1 || !steps.has('interrupt-task-at-close')) {
              return sendRefusal(res, 409, {
                error: 'task_interruption_approval_required',
                message: 'A locked task needs signed permission for this task and interruption at closure.',
              }, { method, pathname, caller, req });
            }
          }
          if (checkEstop() || !claimApprovals()) return;
          for (const runId of [...new Set(liveRunIds)]) {
            if (checkEstop()) return;
            const cancelTag = `[paperclip-guard-proxy] chat-close-door cancel_run ${runId} on ${issueId} by agent ${agentTag}`;
            console.log(`${cancelTag}: sending`);
            let cancelRes;
            try {
              cancelRes = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'POST',
                `/api/heartbeat-runs/${encodeURIComponent(runId)}/cancel`, {
                  authorization: `Bearer ${opts.operatorKey}`,
                  'content-type': 'application/json',
                  'content-length': '2',
                }, '{}');
            } catch (err) {
              console.log(`${cancelTag}: upstream failed (${String(err?.message || err).slice(0, 120)}); outcome unknown`);
              throw err;
            }
            console.log(`${cancelTag}: upstream ${cancelRes.statusCode}`);
            if (cancelRes.statusCode >= 400 && cancelRes.statusCode !== 404 && cancelRes.statusCode !== 409) {
              return sendRefusal(res, 502, {
                error: 'chat_close_door_cancel_failed',
                runId,
                statusCode: cancelRes.statusCode,
                message: `Could not cancel active run ${runId} before closing (HTTP ${cancelRes.statusCode})`,
              }, { method, pathname, caller, req });
            }
          }
          if (checkEstop()) return;
          const stamp = `[via ${agentTag} chat-door]`;
          const patchBody = Object.fromEntries(Object.entries(parsedBody).filter(([k]) => !extras.includes(k)));
          if (typeof patchBody.comment === 'string' && patchBody.comment.trim()) {
            const trimmed = patchBody.comment.trim();
            patchBody.comment = trimmed.startsWith(stamp) ? trimmed : `${stamp}\n${trimmed}`;
          } else {
            patchBody.comment = `${stamp} Closed as ${requestedCloseStatus}.`;
          }
          if (extras.length) patchBody.comment += `\nNot applied with this close: ${extras.map((k) => safeLogCode(k) || 'unnamed field').join(', ')}.`;
          const serializedPatch = Buffer.from(JSON.stringify(patchBody), 'utf8');
          const patchTag = `[paperclip-guard-proxy] chat-close-door PATCH ${issueId} status=${requestedCloseStatus} by agent ${agentTag}`;
          console.log(`${patchTag}: sending`);
          let up;
          try {
            up = await upstreamRequest(opts.upstreamHost, opts.upstreamPort, 'PATCH',
              `/api/issues/${encodeURIComponent(issueId)}`, {
                authorization: `Bearer ${opts.operatorKey}`,
                'content-type': 'application/json',
                'content-length': String(serializedPatch.length),
              }, serializedPatch);
          } catch (err) {
            console.log(`${patchTag}: upstream failed (${String(err?.message || err).slice(0, 120)}); outcome unknown`);
            throw err;
          }
          console.log(`${patchTag}: upstream ${up.statusCode}`);
          res.writeHead(up.statusCode, {
            'content-type': 'application/json; charset=utf-8',
            'x-paperclip-chat-close-door': '1',
          });
          return res.end(up.text);
        }
      }

      if (!claimApprovals()) return;
      const reopen = pendingReopens.get(req.headers);
      pendingReopens.delete(req.headers);
      return forwardToUpstream(req, forwardBody, res, opts, reopen
        ? (code) => { if (code >= 200 && code < 300) return verifyReopenAfterWrite(reopen); return undefined; }
        : undefined);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err.statusCode || 500, {
          error: 'guard_proxy_error',
          message: err.message,
        });
      }
    } finally {
      releaseInFlight();
    }
  });

  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;

  // Board live updates use a WebSocket at /api/companies/<id>/events/ws. Forward only GET upgrades on exactly
  // that path (after the same caller checks as normal requests; upstream authorises the upgrade itself).
  // Every other upgrade is refused.
  const refuseUpgrade = (socket, status = '403 Forbidden') => {
    socket.on('error', () => socket.destroy());
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const method = String(req?.method || '').toUpperCase();
      const pathname = new URL(req?.url || '/', 'http://127.0.0.1').pathname;
      if (method !== 'GET' || !WS_EVENTS_PATH_RE.test(pathname) ||
          String(req.headers?.upgrade || '').toLowerCase() !== 'websocket') {
        warnRefusal({ status: 403, method: method || 'GET', pathname, error: 'forbidden_upgrade_route', req });
        return refuseUpgrade(socket);
      }
      const caller = await resolveCaller(req, Buffer.alloc(0));
      const claimsWebhook =
        String(req.headers['x-paperclip-actor-role'] || '').toLowerCase() === 'github-webhook' ||
        req.headers['x-github-webhook-verified'] !== undefined ||
        req.headers['x-paperclip-github-webhook'] !== undefined;
      if (claimsWebhook || (caller.role !== 'board' && isRestrictedNonBoardRoute('GET', pathname))) {
        warnRefusal({
          status: 403,
          method,
          pathname,
          error: claimsWebhook ? 'forged_webhook_identity' : 'forbidden_non_board_route',
          caller,
          req,
        });
        return refuseUpgrade(socket);
      }
      const headers = { ...req.headers };
      delete headers.host;
      delete headers['x-paperclip-actor-role'];
      delete headers['x-paperclip-agent-id'];
      delete headers['x-github-webhook-verified'];
      delete headers['x-paperclip-owner-approval'];
      headers['x-forwarded-host'] = req.headers.host || `${opts.host}:${opts.port}`;
      headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
      const upReq = http.request({
        hostname: opts.upstreamHost, port: opts.upstreamPort, method: 'GET', path: req.url, headers,
      });
      upReq.on('upgrade', (upRes, upSocket, upHead) => {
        const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}`];
        for (let i = 0; i < upRes.rawHeaders.length; i += 2) lines.push(`${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}`);
        socket.write(lines.join('\r\n') + '\r\n\r\n');
        if (upHead?.length) socket.write(upHead);
        if (head?.length) upSocket.write(head);
        upSocket.on('error', () => socket.destroy());
        socket.on('close', () => upSocket.destroy());
        upSocket.on('close', () => socket.destroy());
        upSocket.pipe(socket);
        socket.pipe(upSocket);
      });
      // Upstream declined the upgrade (for example 401/403): relay its status and close.
      upReq.on('response', (upRes) => {
        socket.end(`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        upRes.resume();
      });
      upReq.on('error', () => refuseUpgrade(socket, '502 Bad Gateway'));
      upReq.end();
    } catch {
      refuseUpgrade(socket, '502 Bad Gateway');
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PAPERCLIP_GUARD_PORT || DEFAULT_PORT);
  const host = process.env.PAPERCLIP_GUARD_HOST || DEFAULT_HOST;
  try {
    requireStrongSecret('PAPERCLIP_AUTOMATION_KEY', process.env.PAPERCLIP_AUTOMATION_KEY);
  } catch (err) {
    console.error(`[paperclip-guard-proxy] FATAL: ${err.message}`);
    process.exit(78);
  }
  const server = createGuardProxyServer({ host, port });
  if (process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === '1' &&
      process.env.LISTEN_FDNAMES === 'paperclip-estop-relay') {
    createEstopRelayServer().listen({ fd: 3 });
  }
  server.listen(port, host, () => {
    console.log(`[paperclip-guard-proxy] listening on http://${host}:${port}`);
  });
}

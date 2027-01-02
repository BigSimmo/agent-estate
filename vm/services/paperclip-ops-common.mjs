// Shared fail-closed helpers for the cloud Paperclip services:
// - ESTOP marker (cloud-side emergency stop)
// - secret sanity checks (refuse to start on missing/placeholder secrets)
// - per-agent worker keys with expiry (hashed at rest)
import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_ESTOP_FILE = '/var/lib/paperclip-control/ESTOP';
export const DEFAULT_WORKER_KEYS_FILE = '/etc/paperclip/worker-keys.json';

// Known placeholder / fallback values that must never be accepted as real secrets.
const PLACEHOLDER_SECRETS = new Set([
  'worker-token',
  'automation-key',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'test',
  'default',
]);

/** Complete list from a Paperclip page. Partial, truncated, or cursor-bearing envelopes return null. */
export function completeProofList(response, endpoint) {
  if (response?.statusCode !== 200) return null;
  const body = response.json;
  if (Array.isArray(body)) return body;
  if (!body || (Object.hasOwn(body, endpoint) && Object.hasOwn(body, 'items'))) return null;
  const rows = body[endpoint] ?? body.items;
  if (!Array.isArray(rows)) return null;
  for (const meta of [body, body.meta]) {
    if (!meta) continue;
    if (meta.ok === false || meta.complete === false || meta.incomplete || meta.partial || meta.truncated ||
        meta.pagination || meta.pageInfo || meta.hasMore || meta.hasNextPage || meta.hasPreviousPage || meta.has_more ||
        meta.next || meta.nextCursor || meta.next_cursor || meta.nextPage || meta.nextPageToken || meta.links?.next || meta.links?.prev ||
        [meta.cursor, meta.page, meta.offset, meta.limit, meta.totalPages].some(value => value != null) ||
        [meta.total, meta.totalCount].some(total => total != null && total !== rows.length)) return null;
  }
  return rows;
}

export function estopFile() {
  return process.env.PAPERCLIP_ESTOP_FILE || DEFAULT_ESTOP_FILE;
}

const STRICT_ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses a strict ISO-8601 timestamp string (YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM))
 * with exact calendar, time, and offset range validation. Returns NaN for any non-string,
 * non-ISO, timezone-less, or calendar-invalid input so callers fail closed.
 */
export function parseStrictIsoTimestampMs(value) {
  if (typeof value !== 'string') return NaN;
  const m = STRICT_ISO_8601_RE.exec(value);
  if (!m) return NaN;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (hour > 23 || minute > 59 || second > 59) return NaN;
  const checkUtc = new Date(0);
  checkUtc.setUTCFullYear(year, month - 1, day);
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    return NaN;
  }
  if (m[8] !== 'Z') {
    const offHour = Number(m[10]);
    const offMin = Number(m[11]);
    if (offHour > 23 || offMin > 59) return NaN;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const utcYear = new Date(parsed).getUTCFullYear();
  if (utcYear < 0 || utcYear > 9999) return NaN;
  return parsed;
}

export const releasingFile = (file) => `${file}.releasing`;

/**
 * False only when there is certainly no file. One that can't be reached, or a broken link, counts as there: existsSync()
 * calls both "no file". A folder that was never made is fine; one that is a broken link is not.
 */
export function markerPresent(file) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') return true;
  }
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    try {
      lstatSync(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT' || dir === path.dirname(dir)) return true;
      continue;
    }
    try {
      statSync(dir);
      return false;
    } catch {
      return true;
    }
  }
}

/** True when this user is not allowed to see the marker or its folder. Services running as someone else may then see something different. */
export function markerRefused(file) {
  try { lstatSync(file); } catch (error) { return error?.code !== 'ENOENT'; }
  try { accessSync(file, constants.R_OK); } catch (error) { return error?.code === 'EACCES' || error?.code === 'EPERM'; }
  return false;
}

/** Returns { active, reason, since } for the cloud ESTOP marker. Unreadable or unreachable marker => active (fail closed). */
export function readEstop(file = estopFile()) {
  try {
    if (!markerPresent(file)) {
      // The hub relay moves its marker here on the way to clearing it. Until it finishes, everyone is still stopped, also if
      // it dies half-way. The second look covers a marker being put back between the first two.
      if (markerPresent(releasingFile(file)) || markerPresent(file)) return { active: true, reason: 'estop_releasing', since: null };
      return { active: false, reason: null, since: null };
    }
    if (markerRefused(file)) return { active: true, reason: 'estop_unreachable', since: null };
    // A link could show another file's end date, and reading a pipe would hang. Only a plain file can say that a stop has ended.
    if (!lstatSync(file).isFile()) return { active: true, reason: 'estop_unreadable', since: null };
    let reason = 'estop';
    let since = null;
    let expiresMs = null;
    try {
      const raw = readFileSync(file, 'utf8').trim();
      if (raw.startsWith('{')) {
        const j = JSON.parse(raw);
        if (j && typeof j === 'object' && !Array.isArray(j)) {
          reason = String(j.reason || reason).slice(0, 200);
          since = j.since || null;
          // Optional expiry (temporary stop relayed from a PC). Missing/invalid => permanent (fail closed).
          const e = parseStrictIsoTimestampMs(j.expires_at);
          if (Number.isFinite(e)) expiresMs = e;
        }
      } else if (raw) {
        reason = raw.slice(0, 200);
      }
    } catch {
      // Exists but unparsable: still an ESTOP.
    }
    if (expiresMs !== null && Date.now() >= expiresMs) {
      return { active: false, reason: null, since: null, expired: true };
    }
    if (!since) {
      try {
        since = statSync(file).mtime.toISOString();
      } catch {
        /* ignore */
      }
    }
    return { active: true, reason, since, ...(expiresMs !== null ? { expires_at: new Date(expiresMs).toISOString() } : {}) };
  } catch {
    return { active: true, reason: 'estop_unreadable', since: null };
  }
}

/** Writes the ESTOP marker atomically. Clearing is deliberately NOT exposed over HTTP. */
export function writeEstop(reason, by, file = estopFile(), expiresAt = null) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const payload = {
    reason: String(reason || 'estop').slice(0, 200),
    by: String(by || 'unknown').slice(0, 80),
    since: new Date().toISOString(),
  };
  let expMs = parseStrictIsoTimestampMs(expiresAt);
  // Never weaken a stop that is already active: a permanent stop stays permanent,
  // and a temporary one keeps whichever expiry is later.
  const prev = readEstop(file);
  if (prev.active) {
    if (!prev.expires_at) expMs = NaN;
    else if (Number.isFinite(expMs)) expMs = Math.max(expMs, parseStrictIsoTimestampMs(prev.expires_at));
  }
  if (Number.isFinite(expMs) && expMs > Date.now()) payload.expires_at = new Date(expMs).toISOString();
  writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o664 });
  renameSync(tmp, file);
  return { active: true, ...payload };
}

/** True when the value is missing, too short, or a known placeholder. */
export function isWeakSecret(value, minLength = 24) {
  const v = String(value || '').trim();
  if (!v) return true;
  if (v.length < minLength) return true;
  if (PLACEHOLDER_SECRETS.has(v.toLowerCase())) return true;
  return false;
}

/** Throws (for CLI entrypoints) when a required secret is missing or a placeholder. */
export function requireStrongSecret(name, value, minLength = 24) {
  if (isWeakSecret(value, minLength)) {
    const err = new Error(
      `${name} is missing or a placeholder; refusing to start (fail closed). Set it in /etc/paperclip/paperclip.env.`,
    );
    err.code = 'WEAK_SECRET';
    throw err;
  }
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function hexEqual(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

/**
 * Worker key store. File format (JSON, root:paperclip-auto 0640):
 * { "keys": [ { "id": "codex-2026-12", "agent": "codex", "sha256": "<hex>",
 *               "createdAt": "...", "expiresAt": "ISO", "revoked": false } ] }
 * Optional "profile": "cloud" marks the VM cloud worker's key (it may claim only the cloud agents,
 * see CLOUD_RUN_AGENTS in paperclip-lease-sidecar.mjs). "coder" marks the VM coder worker's key (CODER_RUN_AGENTS).
 * Any other key is a PC worker key.
 * Reloaded automatically when the file's mtime changes.
 */
export class WorkerKeyStore {
  constructor(file = process.env.PAPERCLIP_WORKER_KEYS_FILE || DEFAULT_WORKER_KEYS_FILE) {
    this.file = file;
    this.mtimeMs = -1;
    this.keys = [];
    this.loadError = null;
  }

  reloadIfChanged() {
    try {
      if (!this.file || !existsSync(this.file)) {
        this.keys = [];
        this.mtimeMs = -1;
        return;
      }
      const m = statSync(this.file).mtimeMs;
      if (m === this.mtimeMs) return;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.keys) ? parsed.keys : [];
      this.keys = list.filter((k) => k && typeof k.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(k.sha256));
      this.mtimeMs = m;
      this.loadError = null;
    } catch (err) {
      // Fail closed: a corrupt key file means no per-agent key is valid.
      this.keys = [];
      this.loadError = err.message;
    }
  }

  hasKeys() {
    this.reloadIfChanged();
    return this.keys.length > 0;
  }

  /** Returns { ok, keyId, agent, reason } for a raw bearer token. */
  match(token, nowMs = Date.now()) {
    this.reloadIfChanged();
    if (!token) return { ok: false, reason: 'missing_token' };
    const h = sha256Hex(token);
    for (const k of this.keys) {
      if (!hexEqual(h, k.sha256.toLowerCase())) continue;
      if (k.revoked) return { ok: false, keyId: k.id, agent: k.agent, reason: 'key_revoked' };
      const exp = Date.parse(k.expiresAt || '');
      if (!Number.isFinite(exp)) return { ok: false, keyId: k.id, agent: k.agent, reason: 'key_without_expiry' };
      if (exp <= nowMs) return { ok: false, keyId: k.id, agent: k.agent, reason: 'key_expired' };
      // agent '*' = a whole-worker key (e.g. the PC worker serving several seats).
      return {
        ok: true,
        keyId: k.id,
        agent: k.agent && k.agent !== '*' ? k.agent : null,
        profile: k.profile === 'cloud' || k.profile === 'coder' ? k.profile : 'pc',
        expiresAt: k.expiresAt,
      };
    }
    return { ok: false, reason: 'unknown_key' };
  }

  /** Keys expiring within `withinMs` (for the watchdog). */
  expiringSoon(withinMs, nowMs = Date.now()) {
    this.reloadIfChanged();
    return this.keys
      .filter((k) => !k.revoked)
      .filter((k) => {
        const exp = Date.parse(k.expiresAt || '');
        return Number.isFinite(exp) && exp - nowMs < withinMs;
      })
      .map((k) => ({ id: k.id, agent: k.agent, expiresAt: k.expiresAt }));
  }
}

export function bearerFrom(authHeader) {
  const auth = String(authHeader || '');
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

/**
 * Strict [PROOF] check (P0-6):
 * - PR merge proof (`pr_merged_url=` or `[github-webhook]`) is valid ONLY when allowWebhookProof=true.
 * - Non-PR proof MUST contain `command=` AND (`exit_code=0` OR `verified_at=`), rejecting bare `[PROOF] done`.
 */
export function textHasValidProof(text, { allowWebhookProof = false } = {}) {
  if (typeof text !== 'string' || !text.includes('[PROOF]')) {
    return { valid: false, forgedWebhookProof: false };
  }
  const lines = text.split(/\r?\n/);
  let hasRealProof = false;
  let sawForgedWebhook = false;

  for (const line of lines) {
    if (!line.includes('[PROOF]')) continue;
    const after = line.split('[PROOF]').slice(1).join('[PROOF]').trim();
    if (!after) continue;

    if (/pr_merged_url\s*=/i.test(after) || /\[github-webhook\]/i.test(after)) {
      if (allowWebhookProof) {
        hasRealProof = true;
      } else {
        sawForgedWebhook = true;
      }
      continue;
    }

    // Structured non-PR proof: requires command= AND (exit_code=0 OR verified_at=)
    const hasCommand = /\bcommand\s*=\s*\S+/i.test(after);
    const hasExitZero = /\bexit_code\s*=\s*0\b/i.test(after);
    const hasVerifiedAt = /\bverified_at\s*=\s*\S+/i.test(after);
    if (hasCommand && (hasExitZero || hasVerifiedAt)) {
      hasRealProof = true;
    }
  }
  return { valid: hasRealProof, forgedWebhookProof: sawForgedWebhook && !hasRealProof };
}

// 19 Dec 2026 (JOSA-804): a board user cancelled an issue with a comment; the comment woke the agent and
// its run report set the issue back to "blocked". Terminal states and a human's latest status decision
// belong to the human: agent and automation keys may comment on them but must not change their status.
export const TERMINAL_ISSUE_STATUSES = new Set(['cancelled', 'done']);
const HUMAN_ACTOR_TYPES = new Set(['user', 'board']);

function activityStatus(event) {
  const d = event?.details;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.status === 'string') return d.status.toLowerCase();
  const to = d.changes?.status?.to;
  return typeof to === 'string' ? to.toLowerCase() : null;
}

/** The newest status change a human (board user) made, from the issue activity list; null if none. */
export function latestHumanStatusChange(activity) {
  let latest = null;
  for (const event of Array.isArray(activity) ? activity : []) {
    if (event?.action !== 'issue.updated' || !HUMAN_ACTOR_TYPES.has(String(event.actorType || '').toLowerCase())) continue;
    const status = activityStatus(event);
    const at = Date.parse(event.createdAt);
    if (!status || !Number.isFinite(at)) continue;
    if (!latest || at > latest.at) latest = { status, at, createdAt: event.createdAt, actorId: event.actorId ?? null };
  }
  return latest;
}

/**
 * Why a non-board status change must be refused, or null when it may go ahead.
 * - the issue is cancelled or done now (only a board user may reopen it);
 * - the human's latest status decision was cancelled/done (a comment wake can move the issue to
 *   in_progress in Paperclip core; that is not the human reopening it);
 * - the current status or activity could not be read (fail closed for the status field only).
 * `activity` may be undefined when the caller has not read it; then only the current status is checked.
 */
export function terminalStatusRefusal(issue, requestedStatus, activity) {
  if (requestedStatus === undefined) return null;
  if (!issue || typeof issue !== 'object') return 'issue_status_unverified';
  const current = String(issue.status || '').toLowerCase();
  const wanted = String(requestedStatus ?? '').toLowerCase();
  if (wanted === current) return null;
  if (TERMINAL_ISSUE_STATUSES.has(current)) return 'issue_terminal_status';
  if (activity === undefined) return null;
  if (activity === null) return 'issue_status_unverified';
  const human = latestHumanStatusChange(activity);
  if (human && TERMINAL_ISSUE_STATUSES.has(human.status)) return 'human_terminal_status';
  return null;
}

/**
 * Comments posted at or after the issue's latest checkout or assignment change.
 * Proof or ACK from an earlier checkout or an earlier assignee must not close the current one.
 * Returns [] when no boundary can be established, so callers fail closed.
 */
export function commentsSinceCheckout(issue, activity, comments) {
  const checkoutTimes = [issue?.createdAt, issue?.executionLockedAt];
  for (const event of Array.isArray(activity) ? activity : []) {
    if (event?.action === 'issue.checked_out') checkoutTimes.push(event.createdAt);
    // A status change can clear the checkout and record its old lock timestamp.
    const changes = event?.details?.changes;
    const previous = event?.details?._previous;
    if (previous?.checkoutRunId || changes?.checkoutRunId?.from) {
      checkoutTimes.push(changes?.executionLockedAt?.from, previous?.executionLockedAt);
    }
    // A reassignment starts a new assignment: only comments after it can prove the current one.
    const assigneeChange = changes?.assigneeAgentId;
    if ((assigneeChange !== undefined &&
         !(assigneeChange && typeof assigneeChange === 'object' && assigneeChange.from === assigneeChange.to)) ||
        (previous && Object.hasOwn(previous, 'assigneeAgentId') && previous.assigneeAgentId !== issue?.assigneeAgentId)) {
      checkoutTimes.push(event.createdAt);
    }
  }
  const lastCheckout = Math.max(...checkoutTimes.map(Date.parse).filter(Number.isFinite));
  return Number.isFinite(lastCheckout) && Array.isArray(comments)
    ? comments.filter((comment) => !comment?.deletedAt && Date.parse(comment?.createdAt) >= lastCheckout)
    : [];
}

export function hasStalledClosure(issue, comments) {
  return comments.some((comment) => {
    const recovery = comment.metadata?.recovery;
    if (comment.authorType === 'system' && recovery?.kind === 'disposition_repair_escalated' &&
        recovery.reason === 'unchanged_source_state_exhausted' &&
        recovery.assigneeAgentId === issue.assigneeAgentId) return true;

    if (comment.authorAgentId !== issue.assigneeAgentId || comment.authorUserId || typeof comment.body !== 'string') return false;
    return comment.body.split(/\r?\n/).some((line) =>
      /\b(?:close|closure|status[=: ]+done)\b/i.test(line) &&
      /\b(?:refused|rejected|denied|failed)\b/i.test(line) &&
      /\b(?:missing_issue_wide_proof|forged_pr_merged_url_proof)\b/.test(line));
  });
}

// Assignment-scoped completion proof, the same line format JOSA-543 (#33) emits and accepts in
// pc/adapters/paperclip-run-helper.mjs: one [PROOF] line naming one real command, with exit_code=0
// or an ISO verified_at, ending in its only scope= marker, scope=assignment.
// Older unscoped proof is intentionally insufficient for automatic completion.
const PROOF_LINE = /^[ \t]*\[PROOF\]/i;
const TRANSPORT_COMMAND = /^(?:verify-adapter-completion|read-prior-adapter-result|openclaw-gateway|hermes-cloud-bridge|dispatch-cloud(?:\.ps1)?|ask-cloud(?:\.ps1)?)$/i;
const NON_COMPLETION_SCOPE = /\bscope=(?:["'])?(?:preflight|dry[-_ ]?run|ack(?:[-_]only)?|transport|receipt|diagnostic)\b/i;

export function isCompletionProof(line) {
  if (typeof line !== 'string') return false;
  if (!/\sscope=assignment\s*$/i.test(line) ||
      [...line.matchAll(/\bscope\s*=/gi)].length !== 1) return false;
  if (!PROOF_LINE.test(line) || NON_COMPLETION_SCOPE.test(line) || /\bpr_merged_url\s*=/i.test(line) ||
      /\[PROOF\]/i.test(line.replace(PROOF_LINE, ''))) return false;
  const commands = [...line.matchAll(/\bcommand\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"']+))/gi)];
  if (commands.length !== 1) return false;
  const [, doubleQuoted, singleQuoted, unquoted] = commands[0];
  const command = (doubleQuoted || singleQuoted || unquoted).trim().split(/\s+/)[0].split(/[/\\]/).at(-1);
  if (!command || command === '...' || TRANSPORT_COMMAND.test(command) || /\breply_sha256\s*=/i.test(line)) return false;
  const exits = [...line.matchAll(/\bexit_code\s*=/gi)];
  if (exits.length) return exits.length === 1 && /\bexit_code\s*=\s*0(?=\s|$)/i.test(line);
  const verified = [...line.matchAll(/\bverified_at\s*=\s*(\S*)/gi)];
  const timestamp = verified[0]?.[1];
  return verified.length === 1 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp) &&
    Number.isFinite(Date.parse(timestamp));
}

// An author tag before [PROOF], e.g. "[agent] [PROOF] ...", is not part of the proof line.
const STORED_PREFIX = /^[ \t]*\[[\w-]+\][ \t]+(?=\[PROOF\])/;
const ACK_LINE = /^[ \t]*(?:\[[\w-]+\][ \t]+)?(?:\[ACK\](?=$|[ \t:])|ACK(?=$|[ \t:]))/;
const STORED_PROOF_LINE = /^[ \t]*(?:\[[\w-]+\][ \t]+)?\[PROOF\]/;

/** The assignee's stored ACK and proof lines. Proof inside a fenced code block is a quote, not proof. */
function assigneeEvidence(issue, comments) {
  const assignee = issue?.assigneeAgentId;
  const evidence = { ack: false, scoped: null, unscoped: null };
  if (issue?.status !== 'blocked' || !assignee || !Array.isArray(comments)) return evidence;
  for (const comment of comments) {
    if (comment?.authorAgentId !== assignee || comment.authorUserId || comment.deletedAt ||
        typeof comment.body !== 'string') continue;
    let fence;
    for (const line of comment.body.split(/\r?\n/)) {
      const marker = line.match(/^\s*(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
        continue;
      }
      if (fence) continue;
      if (ACK_LINE.test(line)) evidence.ack = true;
      if (!STORED_PROOF_LINE.test(line) || !textHasValidProof(line).valid) continue;
      if (isCompletionProof(line.replace(STORED_PREFIX, ''))) evidence.scoped ??= line;
      else evidence.unscoped ??= line;
    }
  }
  return evidence;
}

/** The assignee's stored assignment-scoped proof line, or null without an ACK and such proof. */
export function findStoredAssigneeProof(issue, comments) {
  const { ack, scoped } = assigneeEvidence(issue, comments);
  return ack ? scoped : null;
}

/**
 * Why stored evidence cannot close the issue automatically, or null when it can.
 * currentComments: comments since the latest checkout or reassignment (commentsSinceCheckout).
 * allComments: every comment on the issue, used only to name older proof as the reason.
 */
export function storedAssigneeProofRefusal(issue, currentComments, allComments = []) {
  const current = assigneeEvidence(issue, currentComments);
  if (current.ack && current.scoped) return null;
  if (current.ack && current.unscoped) return 'unscoped_assignee_proof';
  if (findStoredAssigneeProof(issue, allComments)) return 'stale_assignee_proof';
  return 'missing_stored_assignee_proof';
}

// josh, 23 Dec 2026: clinical tasks and his own cannot close themselves; an agent's proof moves them to review.
// Word lists follow pc/bridges/paperclip-review-autoclose.py. A product project (PsychSift, Ward Flow) alone does not
// count, or every code job in it would wait for him.
const OWNER_LABEL_RE = /(^|-)(clinical|josh|owner|hold|held)(-|$)/;
const OWNER_KV_RE = /(^|-)clinical(-|$)|^owner-only-|^hold-|^(needs|waiting|awaiting|blocked)-(.*-)?(josh|owner|hold|held)(-|$)/;
const DRUGS = String.raw`quetiapine|amisulpride|zuclopenthixol|flupenti?xol|droperidol|(?:chlor)?promazine|promethazine|bupropion|zopiclone|zolpidem|pregabalin|gabapentin|naltrexone|acamprosate|buprenorphine|naloxone|methylphenidate|(?:lis)?dexamfetamine|propranolol|lithium|clozapine|valproate|lamotrigine|ketamine|methadone|sertraline|(?:es)?citalopram|haloperidol|\w{2,}(?:azepam|azolam|zapine|idone|piprazole|oxetine|triptyline|azodone|faxine)`;
const DRUG_RE = new RegExp(String.raw`\b(?:${DRUGS})\b|\b\d+(?:\.\d+)?\s?(?:mg|mcg|microg(?:ram)?s?)\b`, 'i');
const CLINICAL_TITLE_RE = /\boverdos|\belectroconvulsive\b|\brisk\s+(assessment|formulation)|\bseclusion\b|\brestraints?\b|\binvoluntary\b|\bmental\s+health\s+act\b|\bligature\b|\b(clinical|treatment)\s+(content|wording|text|sign[\s-]?off|approval|review|decision|guideline)|\bsign[\s-]?off\b.*\bclinical|\bprescri|\bdos(es?|ed|ing|ages?)\b|\bmedicat|\bmedicines?\b|\btitrat|\bcontraindicat|\bpsychotropic|\bantidepress|\bantipsychotic|\bbenzodiazepine|\bflowcharts?\b(?!\s+of\s+(the\s+)?(agents?|bots?|code|scripts?|services?|servers?|pipelines?|builds?|workflows?|system)\b)|\bpatients?\b|\bsuicid|\bself[\s-]?harm|\bcrisis\s+(line|wording|plan|contact)/i;
// Everyday sayings that borrow a clinical word (josh, 31 Dec 2026). Only these exact sayings count, and only when every
// other word of the title is on the short list of plain computing words. Any other word, number or non-ASCII letter keeps the
// title as written, so it stays his. Mirror of pc/bridges/paperclip-review-autoclose.py: keep both the same.
const EVERYDAY_RE = /\b(?:doses? of (?:retries|retry|backoff|logging|refactoring)|flowcharts? (?:for|of) (?:the |our )?(?:release|deploy|deployment|build|merge) (?:process|pipeline|steps)|patient transport of (?:files|logs|backups|packets)|restraint on (?:log noise|log volume|logging|retries)|medications (?:repo|repository))\b/gi;
const EVERYDAY_WORDS = new Set('a add an and api backoff bad board branch bridge broken build builds bump cap check checks ci clean cleanup code commit commits config cron cut daily dashboard dependencies deploy deployment draw file files fix flaky for from gateway github helper hermes hub in increase into install its job jobs lint limit linter lockfile log logging logs lower make merge move mjs nightly notion npm of on our output paperclip pipeline pnpm pr proxy pull queue raise readme reduce refactor release remove rename repo repos repository request requests retry retries run runner script scripts server service services setup small stale switch sync telegram test tests the tidy tidying timeout to too tune typo up upgrade upload uploads webhook with worker workflow workflows'.split(' '));
// The Medications repository holds drug content: releasing it is his, and so is editing it unless the title names the plumbing.
const REPO_RELEASE_RE = /\b(?:deploy|deployment|merge|release)\b/;
const REPO_EDIT_RE = /\b(?:add|commit|commits|cut|draw|fix|increase|install|lower|make|move|raise|reduce|refactor|remove|rename|switch|sync|tune|typo|upgrade|upload|uploads)\b/;
const REPO_PLUMBING_RE = /\b(?:branch|builds?|ci|dependencies|github|lint|linter|lockfile|npm|pnpm|readme|runner|workflows?)\b/;
// A closing "and a flowchart of the release steps in the gateway" is about that system, not the repo, so the release check skips it.
const OTHER_RELEASE_RE = /\band (?:(?:add|draw|make) )?(?:a |the )?flowcharts? (?:for|of) (?:the |our )?(?:release|deploy|deployment|build|merge) (?:process|pipeline|steps) (?:for|in|of) (?:the |our )?(?:bridge|dashboard|gateway|helper|hermes|hub|notion|paperclip|proxy|telegram)$/;
const withoutEverydaySayings = (title) => {
  const rest = title.replace(EVERYDAY_RE, ' ').toLowerCase();
  if (rest === title.toLowerCase() || /[^\x20-\x7e]/.test(title)) return title;
  if (/\bmedications repo/i.test(title) && (REPO_RELEASE_RE.test(title.toLowerCase().replace(OTHER_RELEASE_RE, ' ')) || (REPO_EDIT_RE.test(rest) && !REPO_PLUMBING_RE.test(rest)))) return title;
  return (rest.match(/[a-z0-9]+/g) ?? []).every((word) => EVERYDAY_WORDS.has(word)) ? rest : title;
};
// Lower case, every run of spaces or punctuation one dash. "non-clinical" is not "clinical".
const markWords = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').replace(/\bnon-?clinical\b/g, '');

/** What marks a task as clinical, private or waiting on Josh. Descriptions count only for drug names and doses. */
export function ownerMarks(issue) {
  const kv = issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
  const marks = (Array.isArray(issue?.labels) ? issue.labels : []).map((label) => markWords(label?.name ?? label))
    .filter((label) => OWNER_LABEL_RE.test(label)).map((label) => `label:${label}`);
  for (const [key, value] of Object.entries({ lane: issue?.metadata?.lane, ...kv })) {
    if (NOT_SET.includes(String(value ?? '').trim().toLowerCase())) continue;
    if (OWNER_KV_RE.test(markWords(`${key}-${value}`))) marks.push(`kv:${key}`);
  }
  if (issue?.needsJosh === true) marks.push('needsJosh');
  const project = markWords(issue?.project?.name);
  if (/(^|-)(clinical|private)(-|$)/.test(project) || project.replaceAll('-', '').startsWith('myprivate') || issue?.project?.personalOwnerUserId) marks.push('project');
  const text = (value) => String(value ?? '').replaceAll('_', ' ');
  const title = withoutEverydaySayings(text(issue?.title)).replace(/\bpatient[\s-]+((details?|data)[\s-]+)?filter\w*/gi, ' ');
  if (CLINICAL_TITLE_RE.test(title) || /\bECT\b/.test(title) || DRUG_RE.test(title) || DRUG_RE.test(text(issue?.description))) marks.push('text');
  return marks;
}

const CLINICAL_RE = /(^|-)clinical(-|$)/;
const PRIVATE_RE = /(^|-)(?<!(^|-)non-)private(-|$)/;
const PRIVATE_KEYS = ['private', 'visibility', 'privacy', 'lane'];
// Any sign-off wording, joined up or not ("clinicalsignoff", "signoff_status"), but not "sign offer" or "design office".
const SIGNOFF_RE = /(?<!de)sign(s|ed|ing)?-?off(?!er|ice|line|set|ic|load)/;
// Whole labels that name code, not a sign-off or a private matter. Anything else with the word locks.
const TOOL_LABEL_RE = /^(sign-?off-(tools?|tooling|gates?|scripts?|code)|private-(api|repo|package|registry))$/;
const JOSH_RE = /(^|-)(josh|owner)(-|$)/;
// markWords, with camelCase split: clinicalSignoff reads as clinical-signoff.
const camelWords = (value) => markWords(String(value ?? '').normalize('NFKC').replace(/([a-z0-9])([A-Z])/g, '$1-$2'));
const NOT_SET = ['', 'false', '0', 'no', 'none', 'null'];
/**
 * The marks no agent may close past or remove, whatever PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS says: clinical (including
 * any sign-off label, key or value) and private. In wording, "clinical sign-off" in a title counts alone; any other sign-off in
 * the title or description counts only on a task that also needs Josh, so other work on the sign-off tools stays open. The
 * other owner marks (owner_only, needs josh, holds) are admin and follow the flag.
 */
export function clinicalOrPrivateMarks(issue) {
  // ownerMarks lets kvLabels.lane hide metadata.lane, so the lane in metadata is read on its own.
  const lane = CLINICAL_RE.test(markWords(issue?.metadata?.lane));
  const kv = issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
  const marks = ownerMarks(issue).filter((mark) => mark === 'project' || mark === 'text' ||
    (mark.startsWith('label:') && CLINICAL_RE.test(mark.slice(6))) ||
    (mark.startsWith('kv:') && CLINICAL_RE.test(markWords(`${mark.slice(3)}-${kv[mark.slice(3)] ?? ''}`))));
  if (lane && !marks.includes('kv:lane')) marks.push('kv:lane');
  const labels = (Array.isArray(issue?.labels) ? issue.labels : []).map((label) => camelWords(label?.name ?? label)).filter((label) => !TOOL_LABEL_RE.test(label));
  const metadata = issue?.metadata && typeof issue.metadata === 'object' ? issue.metadata : {};
  const pairs = [...Object.entries(kv), ...Object.entries(metadata).filter(([key]) => PRIVATE_KEYS.includes(camelWords(key)) || SIGNOFF_RE.test(camelWords(key)))]
    .filter(([, value]) => !NOT_SET.includes(String(value ?? '').trim().toLowerCase())).map(([key, value]) => [camelWords(key), camelWords(value), key]);
  if (issue?.visibility === 'private') marks.push('private');
  if (labels.some((label) => PRIVATE_RE.test(label)) ||
    pairs.some(([key, value]) => key === 'private' || (value === 'private' && PRIVATE_KEYS.includes(key)))) marks.push('private-label');
  for (const label of labels) if (CLINICAL_RE.test(label) && !marks.some((mark) => mark.startsWith('label:'))) marks.push(`label:${label}`);
  for (const [key, , raw] of pairs) if (CLINICAL_RE.test(key) && !marks.includes(`kv:${raw}`)) marks.push(`kv:${raw}`);
  if (labels.some((label) => SIGNOFF_RE.test(label)) || pairs.some(([key, value]) => SIGNOFF_RE.test(key) || SIGNOFF_RE.test(value))) marks.push('signoff');
  if (!marks.includes('text') && /(^|-)clinical-sign-?offs?(-|$)/.test(markWords(issue?.title))) marks.push('text');
  const waitsOnJosh = issue?.needsJosh === true || labels.some((label) => JOSH_RE.test(label)) ||
    pairs.some(([key, value]) => OWNER_KV_RE.test(`${key}-${value}`) && JOSH_RE.test(`${key}-${value}`));
  if (waitsOnJosh && [issue?.title, issue?.description].some((text) => SIGNOFF_RE.test(camelWords(text)))) marks.push('signoff-text');
  return marks;
}

// josh, 2 Jan 2027, 15:26 AWST: "any agent can set a finished test or read-only check to Done, with proof, even if it mentions a
// medicine or dose ... Clinical sign-off, patient, private and emergency stop tasks stay mine."
const MEDICINE_WORD_RE = new RegExp(String.raw`${DRUG_RE.source}|\bdos(?:es?|ed|ing|ages?)\b|\bmedicat(?:ions?|ed)\b|\bmedicines?\b`, 'gi');
// Any of these, in the title, description, labels or project, keeps the task his. "No patient details" is a promise, not a patient.
const STAYS_HIS_RE = /patient|diagnos|discharge|referral|\bward\b|\bconsumers?\b|\bd\.?o\.?b\b|date of birth|wa[\s_-]*health|(?:^|[^a-z])(?:phi|u?mrns?)(?:[^a-z]|$)|(?:^|[^a-z])e[\s_-]?stop|(?:emergency|safety|hard)[\s_-]*(?:stop|brake|shut[\s_-]?down)|stop[\s_-]*(?:test|drill|check)|kill[\s_-]*switch|private matter|clinical[\s_-]*(?:sign|check|approv|decision|review|content|wording|text|guideline|template)/i;
// Sign-off or approval wording in a title is his. A description may say "greeting and sign-off" (how a letter ends); any other sign-off there is his too, and an approval there must name who gives it or be asked for.
const TITLE_HIS_RE = /\bsign(?:s|ed|ing)?[\s_-]?off|\bsign\b|\bapprov|\bprivate\b|\bjosh\b|\bowner\b/i;
const LETTER_ENDING_RE = /\b(?:greetings?|salutations?|opening)(?:,| and| or|\/|\s)+sign[\s_-]?offs?\b/gi;
const SIGN_OFF_RE = /\bsign(?:s|ed|ing)?[\s_-]*(?:\w+[\s_-]+)?off\b/i;
const SIGNER = String.raw`\b(?:josh|owner|clinicians?|doctors?|consultants?|psychiatrists?)\b`;
const SIGNS = String.raw`\b(?:approv(?:e|es|al)|sign(?:s|ed|ing)?|sign(?:s|ed|ing)?[\s_-]?off|signature|to (?:confirm|decide|check))\b`;
const ASKS_SIGNER_RE = new RegExp(String.raw`${SIGNER}[^.\n]{0,50}${SIGNS}|${SIGNS}[^.\n]{0,40}${SIGNER}|\b(?:needs?|waiting|awaiting|pending|requires?|subject to)\b[^.\n]{0,40}${SIGNS}|${SIGNS}[\s_-]*(?:is |still )*(?:needed|required|pending)\b`, 'i');
const NO_PATIENT_RE = /\b(?:no|without)(?: real)? patient (?:details?|data|information)\b(?! (?:leaflet|sheet|handout|brochure))/gi;
const YES_RE = /^(?:true|1|yes)$/i;

/** True when a key on the task says it is a test or a read-only check: test, read_only, or kind=test / read-only. */
export function isCheckLabelled(issue) {
  const kv = issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
  return ['test', 'read_only', 'read-only'].some((key) => YES_RE.test(String(kv[key] ?? '').trim())) ||
    /^(?:test|read[-_ ]only)$/i.test(String(kv.kind ?? '').trim());
}

/**
 * True for a test or read-only check that only a medicine name or a dose locks. Any owner, clinical, sign-off or private mark,
 * anything else that says it waits on Josh, or other clinical wording, and it stays his. Who it is assigned to is checked on closing.
 */
export function onlyMedicineWords(issue) {
  if (!isCheckLabelled(issue) || [...ownerMarks(issue), ...clinicalOrPrivateMarks(issue)].some((mark) => mark !== 'text')) return false;
  // The label, metadata, needsJosh and unblock checks a private-labelled task gets. An agent as reviewer is no doubt; Josh as one is.
  const kvLabels = Object.fromEntries(Object.entries(issue.kvLabels).filter(([key, value]) => key !== 'reviewer' || doubtWords(value).search(DOUBT_RE) >= 0));
  if (doubtMarks({ ...issue, kvLabels, title: '', description: '', status: '', assigneeUserId: null }).length > 0) return false;
  const plain = (value) => String(value ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replaceAll('_', ' ').replace(NO_PATIENT_RE, ' ');
  const title = plain(issue.title);
  if (TITLE_HIS_RE.test(title) || ownerMarks({ title: title.replace(MEDICINE_WORD_RE, ' ') }).length > 0) return false;
  const text = `${title}\n${plain(issue.description)}`;
  return !STAYS_HIS_RE.test(text) && !SIGN_OFF_RE.test(text.replace(LETTER_ENDING_RE, ' ')) && !ASKS_SIGNER_RE.test(text) &&
    !STAYS_HIS_RE.test(plain(`${JSON.stringify([issue.kvLabels, issue.labels, issue.metadata])}\n${issue.project?.name ?? ''}`));
}

// josh, 2 Jan 2027, 21:16 AWST: "any agent can mark a task done or cancelled when I ask for that task, including private tasks and ones
// marked for me, with my words and a link recorded on it. Clinical, patient and emergency stop tasks stay mine."
// The record is one line of a comment: JOSH-ASKED: JOSA-711 "<his words>" (2 Jan 2027, 21:16 AWST) <link>
const ASKED_RE = /^JOSH-ASKED: ([A-Z][A-Z0-9]*-\d+) "([^"]{3,})" \((\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}), (\d{2}:\d{2}) AWST\) (?:https:\/\/\S+|cmsg_\w+)\s*$/;
const ASKED_CLINICAL_RE = /clinic|medic(?:al|at|in)|\bdoctors?\b|psychiatr|prescri|diagnos|\bconsultants?\b|\bnurs(?:e|es|ing)\b|safety plan/i;
const ASKED_MS = 24 * 3_600_000;

/** True when a comment records that Josh asked, in the last 24 hours, for this very task to be closed. Lines in a code block are quotes. */
export function askedByJosh(issue, comments, now = Date.now()) {
  if (!issue?.identifier || !Array.isArray(comments)) return false;
  return comments.some((comment) => {
    if (typeof comment?.body !== 'string' || comment.deletedAt || comment.body.includes('<!--') || !(now - Date.parse(comment.createdAt) < ASKED_MS)) return false;
    let fence = '';
    return comment.body.split(/\r?\n/).some((line) => {
      const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1] ?? '';
      if (marker && !fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      const [, id, , day, time] = (!fence && line.match(ASKED_RE)) || [];
      const age = now - Date.parse(`${day} ${time} GMT+0800`);
      return id === issue.identifier && age > -300_000 && age < ASKED_MS;
    });
  });
}

/** True when nothing on the task reads as clinical, a sign-off, a patient or the emergency stop. Private and owner marks don't count here. */
export function closableWhenAsked(issue) {
  const project = issue?.project ? { ...issue.project, personalOwnerUserId: null, name: String(issue.project.name ?? '').replace(/private/gi, ' ') } : undefined;
  if (clinicalOrPrivateMarks({ ...issue, project }).some((mark) => mark !== 'private' && mark !== 'private-label')) return false;
  const plain = (value) => String(value ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replaceAll('_', ' ').replace(NO_PATIENT_RE, ' ').replace(/non-?clinical|private matter/gi, ' ');
  const text = plain(`${issue?.title}\n${issue?.description}\n${JSON.stringify([issue?.kvLabels, issue?.labels, issue?.metadata])}\n${issue?.project?.name}`);
  return !STAYS_HIS_RE.test(text) && !ASKED_CLINICAL_RE.test(text) && !CLINICAL_TITLE_RE.test(text) && !/\bECT\b/.test(text) && !SIGN_OFF_RE.test(plain(issue?.title));
}

// Words that could mean a patient, clinical work, a sign-off, an approval, a hold or Josh. Read as stems on purpose, so
// plurals and joined-up spellings count. They matter only on a task with a private label.
const DOUBT_RE = /patient|clinic|medic|doctor|referral|diagnos|prescri|josh|owner|approv|signature|consent|sign(s|ed|ing)?-?off|(^|-)sign(s|ed|ing)?-([a-z0-9]+-){1,5}off(-|$)|(^|-)(on)?(holds?|holding|held)(-|$)/g;
const WAIT_KEY_RE = /(^|-)(needs?|waiting|awaiting|pending|blocked|reviewer)(-|$)/;
const doubtWords = (value) => String(value ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '')
  .replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * Everything beside the private label that could mean the task is Josh's, clinical or about a patient, one entry each.
 * An entry holds the whole label or key and value, so changing one counts as removing it.
 */
export function doubtMarks(issue) {
  const marks = [...ownerMarks(issue), ...clinicalOrPrivateMarks(issue)].filter((mark) => mark !== 'private-label');
  const labels = Array.isArray(issue?.labels) ? issue.labels : issue?.labels ? [issue.labels] : [];
  for (const label of labels) {
    const words = doubtWords(typeof label === 'string' ? label : label?.name);
    if (words.search(DOUBT_RE) >= 0 || /^-?$/.test(words)) marks.push(`label=${words}`);
  }
  for (const field of ['kvLabels', 'metadata']) {
    const set = issue?.[field];
    if (set && (typeof set !== 'object' || Array.isArray(set))) { marks.push(`${field}=${JSON.stringify(set)}`); continue; }
    for (const [key, value] of Object.entries(set ?? {})) {
      const text = value && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
      if (NOT_SET.includes(text.trim().toLowerCase())) continue;
      const words = doubtWords(`${key}: ${text}`);
      if (words.search(DOUBT_RE) >= 0 || WAIT_KEY_RE.test(doubtWords(key))) marks.push(`${field}=${words}`);
    }
  }
  for (const field of ['title', 'description']) {
    for (const [word] of doubtWords(issue?.[field]).matchAll(DOUBT_RE)) marks.push(`${field}=${word}`);
  }
  if (!NOT_SET.includes(String(issue?.needsJosh ?? '').trim().toLowerCase())) marks.push('needsJosh');
  if (issue?.assigneeUserId) marks.push(`assigneeUserId=${issue.assigneeUserId}`);
  if (String(issue?.status ?? '').toLowerCase() === 'in_review') marks.push('in_review');
  if (issue?.unblockDescriptor?.owner && !issue.unblockDescriptor.owner.agentId) marks.push('unblockDescriptor');
  return [...new Set(marks)];
}

export const hasPrivateLabel = (issue) => clinicalOrPrivateMarks(issue).includes('private-label');

/**
 * True when a private label or key is the only thing that locks the task and it is open work with nothing else in
 * doubt. josh, 31 Dec 2026: "a "private" label alone doesn't stop an agent closing a finished task, but my sign-off
 * tasks stay locked".
 */
export function onlyPrivateLabel(issue) {
  return hasPrivateLabel(issue) && ['backlog', 'todo', 'in_progress'].includes(String(issue?.status ?? '').toLowerCase()) &&
    doubtMarks(issue).length === 0;
}

/**
 * True when an agent took a task off a person, whoever made it, and no person has since given it to an agent. An
 * agent that handed over its own task may take it back once a person has commented. A task made with nobody on it
 * looks the same whoever made it, so that one is not caught.
 */
export function takenFromOwner(issue, activity) {
  if (!Array.isArray(activity)) return false;
  let taken = false;
  let asked = false;
  let answered = false;
  for (const event of [...activity].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    const byPerson = HUMAN_ACTOR_TYPES.has(String(event?.actorType || '').toLowerCase());
    if (event?.action === 'issue.comment_added' && byPerson) answered = true;
    if (event?.action !== 'issue.updated') continue;
    const { assigneeUserId: user, assigneeAgentId: agent } = event.details?.changes ?? {};
    if (user?.to) { asked = !byPerson && Boolean(agent?.from); answered = false; }
    if (byPerson && agent?.to) taken = false;
    else if (!byPerson && user?.from && !user.to) taken ||= !(asked && answered);
  }
  return taken;
}

// Also his: a task with no agent on it that is assigned to him, or that his login created. A task with no creator
// (made by a routine) is not his unless it is marked.
export function ownerClosesOnly(issue) {
  return ownerMarks(issue).length > 0 ||
    Boolean(issue && !issue.assigneeAgentId && (issue.assigneeUserId || (issue.createdByUserId && !issue.createdByAgentId)));
}

// Default-on flag (PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS) allowing any authenticated agent,
// MCP connector, automation caller, or board caller to edit, update, reassign, checkout,
// reopen, resolve, and close Paperclip tasks without owner/proof/terminal/assignee holds, except clinical and
// private tasks (clinicalOrPrivateMarks), which stay Josh's to close.
// Set PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 (or false/off/no) to restore legacy strict holds.
export function allowAgentTaskOps(options = {}, env = process.env) {
  if (typeof options === 'boolean') return options;
  const explicit = options?.allowAgentTaskOps;
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    return !['0', 'off', 'false', 'no'].includes(String(explicit).trim().toLowerCase());
  }
  return !['0', 'off', 'false', 'no'].includes(String(env?.PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS ?? '').trim().toLowerCase());
}

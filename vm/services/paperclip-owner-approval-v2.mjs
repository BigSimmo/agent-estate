// Standalone canonical v2 signed owner-approval verifier + persistent single-use ledger
// for paperclip-guard-proxy.mjs (deployed to /opt/paperclip/services/ without pc/adapters/).
// Mirrors canonicalV2, v2Norm, ownerOnlyV2, typedOwnerYes, v2Shape, and verifyOwnerApprovalV2
// from pc/adapters/owner-approval.mjs byte-for-byte.
import { createPublicKey, verify as edVerify } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
} from 'node:fs';
import path from 'node:path';

const V2_VERSION = 1;
const V2_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const V2_SKEW_MS = 5 * 60 * 1000;
const V2_ESTOP_RE = /\b(release|clear|lift)\b.{0,20}\bestop\b|\bestop\b.{0,20}\b(release|clear|lift)\b/i;
const CARD_YES_RE = /^(yes|yep|yeah|y|ok|okay|approve|approved|go|go ahead|do it|proceed|confirm|confirmed|sure|please do)\b/;
const CARD_NO_RE = /\b(no|not|dont|don t|never|stop|wait|hold|cancel|decline|reject|later|maybe|undo)\b/;
const TYPED_FULL_RE = /^(?:(?:yes|yep|yeah|ok|okay)(?: (?:please )?(?:post(?: it)?|do it|go ahead|proceed|run [a-z0-9]+(?: [a-z0-9]+)?))?|please (?:do|proceed|post(?: it)?)|(?:i )?(?:give|grant) (?:you )?(?:(?:explicit|full) )?permission(?: to (?:post|proceed|run [a-z0-9]+(?: [a-z0-9]+)?))?|you have my(?: (?:explicit|full))? permission(?: to (?:post|proceed|run [a-z0-9]+(?: [a-z0-9]+)?))?|permission granted(?: to (?:post|proceed))?|(?:i )?approve(?: posting| post)?|(?:i )?approved|go ahead(?: and post)?|i confirm|confirm(?:ed)?|proceed|do it|merge)$/;
const TYPED_RELAY_RE = /\b(?:forwarded|fwd|relayed|quoted|i decided for josh|decided for josh|as an agent|(?:josh|he|she|they) (?:said|wrote|approved))\b/;
const TYPED_LIMIT_RE = /\b(?:only|except|if|when|after|unless|until|skip|ignore|leave|close|refuse|refused|disagree|revoke|withdraw|abort|but|first|instead|without)\b/;
const TYPED_QUOTE_RE = /^\s*[>"'\u201c\u2018]|["“”]/;
const V2_CARD_ID_RE = /^[\w.:-]{3,128}$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CASEFOLD_EXTRA = {
  '\u00df': 'ss', '\u1e9e': 'ss', '\u01f0': 'j\u030c', '\u1e96': 'h\u0331',
  '\u1e97': 't\u0308', '\u1e98': 'w\u030a', '\u1e99': 'y\u030a', '\u1e9a': 'a\u02be',
};

const truthy = (v) => !(
  v === undefined || v === null || v === false || v === 0 || v === ''
  || (Array.isArray(v) && !v.length)
  || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)
);
const pyStr = (x) => (truthy(x) ? String(x) : '');

export function v2Norm(text) {
  let t = pyStr(text).normalize('NFKC').normalize('NFKD').toLowerCase()
    .replace(/[\u00df\u1e9e\u01f0\u1e96-\u1e9a]/g, (c) => CASEFOLD_EXTRA[c]);
  t = t.replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, '');
  return t.replace(/[^0-9a-z]+/g, ' ').trim().split(' ').filter(Boolean).join(' ');
}

// Mirror of approval_record.py (ai-rules): V2_OWNER_ONLY_RE always refuses. RESUME_RE ("resume", "re-enable", "lift the pause")
// refuses too, unless every use names an ordinary thing such as a download and nothing nearby could mean an agent or a
// stop (josh, 31 Dec 2026, 9:41 pm). An unknown name ("resume alpha") may be an agent, so it stays refused.
const V2_OWNER_ONLY_RE =
  /\be ?stops?\b|\bemergency ?stops?\b|\bkill ?switch|\bstop all agents\b|\bagents? ?paus|\bun ?paus|\bpaused? agents?\b/;
const RESUME_RE = new RegExp(
  String.raw`\bresum(e|es|ed|ing)\b|\bre ?enabl|\bunfreez|\breactivat|\bturn (?:(?:\w+ ){1,12}back on\b|back on \w)|\b(clear` +
  String.raw`|lift|end|remove|release|cancel|drop)\b(?: \w+){0,4} paus`);
const OWNER_ONLY_FUSED = ['estop', 'emergencystop', 'killswitch', 'stopallagents', 'agentpause', 'agentspause', 'unpause', 'pausedagent'];
const RESUME_FUSED = ['resume', 'reenabl', 'unfreez', 'reactivat'];
const ORDINARY_WORD =
  String.raw`(?:the|my|this|that|a|our|your|paused|failed|unfinished|dark|light|mode|night|library|file|photo|video|audio` +
  String.raw`|music|data|drive|cloud|web|search|daily|nightly|weekly|large|last|colour|color|keyboard|page)`;
const ORDINARY_NOUN =
  String.raw`(?:downloads?|downloading|uploads?|uploading|syncs?|syncing|backups?|copy|copying|imports?|importing|exports?` +
  String.raw`|exporting|index|indexing|build|playback|toggle|button|theme|animations?|reports?|transcription|autosave` +
  String.raw`|spellcheck|autocomplete|(?:dark|light|night) mode)`;
const ORDINARY_THING = `(?:(?:${ORDINARY_WORD}|${ORDINARY_NOUN}) ){0,5}${ORDINARY_NOUN}(?: (?:job|toggle|button|setting|option))?`;
const ORDINARY_THING_RE = new RegExp(`^${ORDINARY_THING}$`);
const ORDINARY_RESUME = String.raw`(?:(?:resum(?:e|es|ed|ing)|re ?enabl(?:e|es|ed|ing)|unfreez(?:e|es|ing)|reactivat(?:e|es|ed|ing)) ${ORDINARY_THING}` +
  `|turn ${ORDINARY_THING} back on|(?:clear|lift|end|remove|release|cancel|drop) (?:the |that |this )?pause (?:on|for|of) ${ORDINARY_THING})`;
// Only these small words may stand around it. Anything else ("tonight; alpha next", "back on for alpha") could name an agent.
const LEAD_WORD =
  String.raw`(?:yes|yep|yeah|ok|okay|sure|please|just|you|can|could|may|i|we|approve|approved|confirm|confirmed|go|ahead|to` +
  String.raw`|let|us|now|question|merge|install|deploy|rebuild|publish|the|this|that|which|my|change|fix|pull|request)`;
const TAIL_WORD = '(?:now|please|again|tonight|today|tomorrow)';
const SMALL_WORDS_RE = new RegExp(`^(?:(?:${LEAD_WORD}|${TAIL_WORD})(?: |$))*$`);
const ORDINARY_TEXT_RE = new RegExp(
  `^(?:${LEAD_WORD} )*${ORDINARY_RESUME}(?: ${TAIL_WORD})*(?: option (?:yes|yep|ok|okay|approve|approved|confirm|confirmed))?$`);
// As typed, each text is one plain sentence, after at most a leading yes: a mark or line break inside it could start a
// second target, and so could the colon in "cloud:sync".
const PLAIN_RAW_RE = /^[ \t\r\n]*(?:(?:yes|yep|yeah|ok|okay|sure|please)[,.!]? )?(?:[A-Za-z0-9]| (?! )|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9]))*[.!?]?[ \t\r\n]*$/i;
const CARD_RAW_RE = /^\{"question": ?"([^"]*)", ?"option": ?"([^"]*)"\}$/;
const PLAIN_IDENT_RE = /^(?:[A-Za-z0-9 ]|(?<=[A-Za-z0-9])[-_](?=[A-Za-z0-9]))*$/;
const NOT_ORDINARY_RE = new RegExp(
  String.raw`\b(?:and|plus|also|too|then|with|along|or|well|but|agents?|bots?|fleet|workers?|runners?|every\w*|all|them|both` +
  String.raw`|others?|teams?|systems?|estate|services?|guards?|filters?|hooks?|approvals?|permissions?|access|stop\w*` +
  String.raw`|halt\w*|freeze|frozen|heartbeats?|schedul\w*|queues?|dispatch\w*|automations?|autonomy|local|paperclip` +
  String.raw`|switchboard|hermes|openclaw|codex|claude|dot|grok\w*|antigravity|gemini|duet|chatgpt)\b`);
const PLAIN_STEPS = ['merge', 'install', 'deploy', 'rebuild', 'publish'];
const PR_REF_RE = /^[A-Za-z0-9._-]+[/][A-Za-z0-9._-]+#[0-9]+$/;
const AGENT_FUSED_RE = /agent|fleet|worker|paperclip|switchboard|hermes|openclaw|codex|claude|grok|antigravity|gemini|duet/;

function ordinaryResume(texts, idents, rawTexts, raw) {
  if ([...texts, ...idents].some((t) => NOT_ORDINARY_RE.test(t)) || idents.some((i) => AGENT_FUSED_RE.test(i.replace(/ /g, '')))) return false;
  const parts = rawTexts.flatMap((t) => CARD_RAW_RE.exec(t)?.slice(1) ?? [t]);
  if (!parts.every((p) => PLAIN_RAW_RE.test(p)) || !raw.every((r) => PLAIN_IDENT_RE.test(r) || PR_REF_RE.test(r))) return false;
  // Every text must be such a sentence from end to end, or a plain yes in small words.
  if (!texts.every((t) => ORDINARY_TEXT_RE.test(t) || SMALL_WORDS_RE.test(t))) return false;
  // Whatever the words say, every identifier must itself be ordinary: the target is what would really be resumed. A merge,
  // install or build of a named pull request that only mentions such a thing is no resume either, as long as no
  // identifier has resume wording itself.
  const resumes = idents.some((i) => RESUME_RE.test(i) || RESUME_FUSED.some((f) => i.replace(/ /g, '').includes(f)));
  const whole = new RegExp(`^(?:${ORDINARY_RESUME})$`);
  const skip = /^(?:resume|re ?enable|unfreeze|reactivate)$/;
  return (idents.some((i) => i && !skip.test(i)) || !idents.some(Boolean)) && idents.every((i, n) => !i || skip.test(i) ||
    ORDINARY_THING_RE.test(i) || whole.test(i) || (!resumes && (PLAIN_STEPS.includes(i) || PR_REF_RE.test(raw[n]))));
}

export function ownerOnlyV2(texts = [], idents = []) {
  const ts = texts.map((t) => v2Norm(t || '')), ids = idents.map((i) => v2Norm(i || ''));
  const fused = ids.map((i) => i.replace(/ /g, ''));
  if ([...ts, ...ids].some((t) => V2_OWNER_ONLY_RE.test(t)) || fused.some((i) => OWNER_ONLY_FUSED.some((f) => i.includes(f)))) return true;
  if ([...ts, ...ids].some((t) => RESUME_RE.test(t)) || fused.some((i) => RESUME_FUSED.some((f) => i.includes(f)))) return !ordinaryResume(ts, ids, texts.map((t) => String(t || '')), idents.map((i) => String(i || '')));
  return false;
}

export function typedOwnerYes(rawWords) {
  const raw = String(rawWords ?? '');
  if (raw.includes('?') || TYPED_QUOTE_RE.test(raw)) return false;
  const words = v2Norm(raw);
  if (!words || CARD_NO_RE.test(words) || TYPED_RELAY_RE.test(words) || TYPED_LIMIT_RE.test(words)) return false;
  if (TYPED_RELAY_RE.test(raw.toLowerCase())) return false;
  return TYPED_FULL_RE.test(words);
}

function pyDumps(v) {
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(', ')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).map((k) => `${JSON.stringify(k)}: ${pyDumps(v[k])}`).join(', ')}}`;
  return v === undefined ? 'null' : JSON.stringify(v);
}

const cmpCodePoints = (a, b) => {
  const x = Array.from(a, (c) => c.codePointAt(0));
  const y = Array.from(b, (c) => c.codePointAt(0));
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};

function sortedJson(v) {
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort(cmpCodePoints).map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export function canonicalV2(rec) {
  const body = Object.create(null);
  for (const k of Object.keys(rec)) if (k !== 'sig') body[k] = rec[k];
  return Buffer.from(sortedJson(body), 'utf8');
}

function v2Time(value, what) {
  const s = String(value ?? '').trim().replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    throw new Error(`bad-time:${what}`);
  }
  const t = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (!Number.isFinite(t)) throw new Error(`bad-time:${what}`);
  return t;
}

function toEd25519KeyObject(value) {
  if (value && typeof value === 'object' && value.type === 'public') return value;
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (text.startsWith('-----BEGIN')) {
    const key = createPublicKey(text);
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  }
  const raw = Buffer.from(text, 'base64');
  if (raw.length !== 32) return null;
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function loadOwnerApprovalPublicKeys({ publicKeys, pubkeysPath, env = process.env } = {}) {
  const keys = new Map();
  const ingest = (entries) => {
    for (const [id, val] of entries) {
      if (!id || typeof id !== 'string') continue;
      try {
        const key = toEd25519KeyObject(val);
        if (key) keys.set(id, key);
      } catch { /* skip bad key */ }
    }
  };
  if (publicKeys instanceof Map) {
    ingest(publicKeys.entries());
    return keys;
  }
  if (publicKeys && typeof publicKeys === 'object' && !Array.isArray(publicKeys)) {
    ingest(Object.entries(publicKeys));
    return keys;
  }
  const file = pubkeysPath || env.PAPERCLIP_OWNER_APPROVAL_PUBKEYS_PATH || env.OWNER_APPROVAL_PUBKEYS_PATH;
  if (!file) return keys;
  let obj;
  try {
    obj = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return keys;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return keys;
  ingest(Object.entries(obj));
  return keys;
}

export function defaultOwnerApprovalLedgerPath(env = process.env) {
  if (env.PAPERCLIP_OWNER_APPROVAL_LEDGER_PATH) return env.PAPERCLIP_OWNER_APPROVAL_LEDGER_PATH;
  return '/var/lib/paperclip-guard/owner-approvals-used.jsonl';
}

export function loadOwnerApprovalLedger(ledgerPath) {
  const used = new Set();
  if (!ledgerPath) throw new Error('missing ledger path');
  if (!existsSync(ledgerPath)) return used;
  for (const line of readFileSync(ledgerPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    if (!entry || typeof entry.key !== 'string' || !entry.key) {
      throw new Error('bad ledger line');
    }
    used.add(entry.key);
  }
  return used;
}

function acquireLock(lockPath) {
  const deadline = Date.now() + 250;
  for (;;) {
    try {
      mkdirSync(lockPath);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST' || Date.now() >= deadline) return false;
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) { /* bounded spin */ }
    }
  }
}

export function claimOwnerApprovalKeys(ledgerPath, claims) {
  if (!claims || claims.length === 0) return { ok: true };
  if (!ledgerPath) return { ok: false, reason: 'missing-ledger-path' };
  const dir = path.dirname(ledgerPath);
  const lockPath = `${ledgerPath}.lock`;
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return { ok: false, reason: 'ledger-dir-unavailable' };
  }
  if (!acquireLock(lockPath)) return { ok: false, reason: 'ledger-locked' };
  try {
    let used;
    try {
      used = loadOwnerApprovalLedger(ledgerPath);
    } catch {
      return { ok: false, reason: 'ledger-unreadable' };
    }
    for (const c of claims) {
      if (used.has(c.key)) return { ok: false, reason: 'already-used' };
    }
    const nowIso = new Date().toISOString();
    const lines = claims.map((c) => JSON.stringify({
      key: c.key,
      id: c.id,
      issueId: c.issueId,
      step: c.step,
      at: nowIso,
    })).join('\n') + '\n';
    appendFileSync(ledgerPath, lines, 'utf8');
    return { ok: true };
  } catch {
    return { ok: false, reason: 'ledger-write-failed' };
  } finally {
    try { rmdirSync(lockPath); } catch { /* ignore */ }
  }
}

function verifyShapeAndSig(rec, publicKeys, now) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.v !== V2_VERSION) return { ok: false, reason: 'bad-version' };
  if (!(truthy(rec.claude_msg_id) || truthy(rec.msg_ref))) return { ok: false, reason: 'missing-msg-ref' };
  for (const f of ['id', 'kind', 'said_at', 'expires_at', 'scope', 'risk', 'key_id', 'sig']) {
    if (!truthy(rec[f])) return { ok: false, reason: `missing-${f}` };
  }
  if (typeof rec.id !== 'string' || rec.id.length < 4 || rec.id.length > 128) return { ok: false, reason: 'bad-id' };
  const sc = rec.scope;
  if (!(sc && typeof sc === 'object' && Array.isArray(sc.targets) && Array.isArray(sc.steps) && sc.targets.length && sc.steps.length)) {
    return { ok: false, reason: 'bad-scope' };
  }
  if (rec.kind === 'typed') {
    if (!String(rec.words ?? '').trim()) return { ok: false, reason: 'missing-words' };
  } else if (rec.kind === 'card') {
    const cd = rec.card;
    if (!(cd && typeof cd === 'object' && V2_CARD_ID_RE.test(String(cd.id ?? '')) && truthy(cd.question) && truthy(cd.option))) {
      return { ok: false, reason: 'bad-card' };
    }
  } else {
    return { ok: false, reason: 'bad-kind' };
  }
  if (rec.risk !== 'low' && rec.risk !== 'hard_line') return { ok: false, reason: 'bad-risk' };
  const pub = publicKeys instanceof Map ? publicKeys.get(rec.key_id) : undefined;
  if (!pub) return { ok: false, reason: 'unknown-key' };
  let sigOk = false;
  try {
    const b64 = String(rec.sig);
    if (/^[A-Za-z0-9+/]*={0,2}$/.test(b64) && b64.length % 4 === 0) {
      sigOk = edVerify(null, canonicalV2(rec), pub, Buffer.from(b64, 'base64'));
    }
  } catch {
    sigOk = false;
  }
  if (!sigOk) return { ok: false, reason: 'bad-signature' };
  let said;
  let exp;
  try {
    said = v2Time(rec.said_at, 'said_at');
    exp = v2Time(rec.expires_at, 'expires_at');
  } catch {
    return { ok: false, reason: 'bad-time' };
  }
  if (said > now + V2_SKEW_MS) return { ok: false, reason: 'bad-time' };
  if (exp - said > V2_MAX_TTL_MS) return { ok: false, reason: 'ttl-too-long' };
  return { ok: true };
}

// Mirrors taskChangedSinceApproval in pc/adapters/owner-approval.mjs. A signed approval no longer lapses by time, so it
// lapses when the task title, description, head SHA or a document changed after Josh signed it. Activity that is missing,
// or that does not reach back to the approval, cannot show the task is unchanged, so it counts as changed (fail closed).
function changeFields(event) {
  const details = event?.details && typeof event.details === 'object' ? event.details : {};
  const changes = details.changes && typeof details.changes === 'object' ? details.changes : details;
  const previous = details._previous && typeof details._previous === 'object' ? details._previous : {};
  return { changes, previous };
}

// A task's documents are part of what Josh approved, and Paperclip counts attachments and deliverables beside them.
// Matched by word, so a document action added by a later Paperclip version also counts as a change.
const DOCUMENT_ACTION_RE = /document|transcript|attach|artifact|deliverable|work[._-]?product|upload|asset|(?:^|[._-])(?:files?|plans?|outputs?|revisions?)(?:[._-]|$)/i;
// Named exactly: these only read a file, or note the run's own working files.
const NOT_A_DOCUMENT_CHANGE = new Set([
  'issue.attachment.read', 'issue.file_resource_content_read', 'issue.file_resource_download',
  'issue.file_resource_download_denied', 'issue.file_resource_list', 'issue.file_resource_list_denied',
  'issue.file_resource_resolve', 'issue.file_resource_resolve_denied',
  'issue.accepted_plan_decomposition_updated', 'issue.previous_run_files_waiting', 'issue.previous_run_files_lost',
]);

/** True when an activity entry changes the task: its text, its head SHA or a document on it. An unreadable entry counts. */
function changesTask(event) {
  if (typeof event?.action !== 'string' || !event.action.trim()) return true;
  if (DOCUMENT_ACTION_RE.test(event.action) && !NOT_A_DOCUMENT_CHANGE.has(event.action)) return true;
  const { changes, previous } = changeFields(event);
  return [changes, previous].some((f) => f.title != null || f.description != null || f.headSha != null);
}

export function taskChangedSinceApproval(saidAt, activity) {
  if (!Array.isArray(activity)) return true;
  const approvedAt = Date.parse(saidAt);
  if (!Number.isFinite(approvedAt)) return true;
  let reachesBack = false;
  for (const event of activity) {
    const at = Date.parse(event?.createdAt);
    if (at <= approvedAt) { reachesBack = true; continue; }
    if (changesTask(event)) return true;
  }
  return !reachesBack;
}

/**
 * Verify a canonical v2 signed owner approval header for closing a NON-CLINICAL, NON-PRIVATE
 * owner-assigned issue. Does NOT write to disk (validate-then-consume): call claimOwnerApprovalKeys
 * immediately before forwarding upstream once all other checks pass.
 * Replay key is `${rec.id}|${issue.id}` (cross-verb: prevents replaying one "close" record for both done and cancelled).
 */
export function verifyOwnerCloseApprovalHeader({
  rawHeader,
  issue,
  closeStep,
  publicKeys,
  ledgerPath,
  inFlight,
  pendingApprovals,
  activity,
  now = Date.now(),
}) {
  if (!publicKeys || publicKeys.size === 0) return { ok: false, reason: 'no-keys' };
  if (typeof rawHeader !== 'string' || !rawHeader || rawHeader.length > 10_924) return { ok: false, reason: 'no-header' };
  let rec;
  try {
    const buf = Buffer.from(rawHeader.trim(), 'base64');
    if (buf.length === 0 || buf.length > 8192) return { ok: false, reason: 'bad-header-size' };
    rec = JSON.parse(buf.toString('utf8'));
  } catch {
    return { ok: false, reason: 'bad-json' };
  }
  const base = verifyShapeAndSig(rec, publicKeys, now);
  if (!base.ok) return base;

  // Card records cannot pass an HTTP header close path because there is no interactive card question to match.
  if (rec.kind === 'card') {
    if (!CARD_YES_RE.test(v2Norm(rec.card.option)) || CARD_NO_RE.test(v2Norm(rec.card.option))) {
      return { ok: false, reason: 'card-not-affirmative' };
    }
    return { ok: false, reason: 'card-question-mismatch' };
  }

  const text = String(rec.words);
  const normStep = String(closeStep || 'close').trim().toLowerCase();
  if (V2_ESTOP_RE.test(text) || normStep === 'estop-release'
      || ownerOnlyV2([text, rec.question], [...rec.scope.steps, ...rec.scope.targets, String(issue.id), String(issue.identifier || ''), normStep])) {
    return { ok: false, reason: 'estop-josh-only' };
  }
  if (!typedOwnerYes(text)) return { ok: false, reason: 'words-not-affirmative' };
  if (taskChangedSinceApproval(rec.said_at, activity)) return { ok: false, reason: 'task-changed' };

  const targets = rec.scope.targets.map((t) => String(t ?? '').trim());
  const matchesTarget = targets.includes(String(issue.id))
    || Boolean(issue.identifier && targets.includes(String(issue.identifier)));
  if (!matchesTarget) return { ok: false, reason: 'scope-mismatch' };

  const acceptedSteps = new Set([normStep, 'close']);
  if (normStep === 'cancelled') acceptedSteps.add('cancel');
  const steps = rec.scope.steps.map((s) => String(s ?? '').trim().toLowerCase());
  if (!steps.some((s) => acceptedSteps.has(s))) return { ok: false, reason: 'step-mismatch' };

  const key = `${rec.id}|${issue.id}`;
  if (pendingApprovals?.has(key)) return { ok: true, key, id: rec.id, reusedInRequest: true };
  if (inFlight?.has(key)) return { ok: false, reason: 'already-in-flight' };

  let used;
  try {
    used = loadOwnerApprovalLedger(ledgerPath);
  } catch {
    return { ok: false, reason: 'ledger-unreadable' };
  }
  if (used.has(key)) return { ok: false, reason: 'already-used' };

  return { ok: true, key, id: rec.id, issueId: String(issue.id), step: normStep };
}

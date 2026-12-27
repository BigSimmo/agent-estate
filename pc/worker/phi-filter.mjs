/**
 * Shared Option A `paperclip` PHI tier & `store_send` egress redaction.
 *
 * Option A (`paperclip` tier):
 * - Allows WA Health clinical prose without patient identity.
 * - Allows standalone UMRN/MRN without a paired name.
 * - Allows Name + clinical prose without a UMRN/MRN.
 * - REFUSES any UMRN/MRN paired anywhere in the same payload/object with
 *   any name-like signal (labelled name, Mr/Mrs/Ms/Dr + Name, unlabelled
 *   capitalised name pair, SURNAME, Given, or filename Surname_Given_UMRN).
 *
 * `store_send` egress redaction:
 * - Redacts clinical/WA Health summaries leaving Paperclip for Notion,
 *   Telegram, Crosswalk, Supermemory, or external logs.
 */

import {
  checkObjectPatientData,
  checkPatientData,
  cutDosesSpec,
  hasCoreNonPatientReason,
  PAPERCLIP_WRITE_TIER,
  PATIENT_MASK,
  redactObjectPatientData,
  redactPatientData,
} from "./vendor/patient-filter.mjs";
import { isFilterEnabled } from "./filter-switches.mjs";

// JOSA-1095: the name+identifier verdict is ALSO taken from the canonical ai-rules filter
// (vendored at pc/worker/vendor, source sha in its header). The local heuristics below stay
// in force, so a payload is blocked if EITHER the canonical filter OR the local check blocks it
// (tighten only; nothing here is looser than before).

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;

// Labelled or bare UMRN/MRN: e.g. "UMRN A1234567", "MRN: 1234567", "A1234567", "Citizen_Jane_A1234567.pdf"
const LABELLED_UMRN_RE = /\b(?:umrn|mrn|urn|unit\s*record(?:\s*number)?|patient\s*id)\s*[:#=\-\s]*([a-z]{0,3}\d{6,10}[a-z]?)\b/i;
const BARE_UMRN_RE = /(?:^|[^a-z0-9])([a-z]\d{7})(?:[^a-z0-9]|$)/i;

// Name signals
const LABELLED_NAME_RE = /\b(?:patient(?:\s*name)?|pt(?:\s*name)?|name|surname|given\s*name|from|dear|attn)\s*[:=]\s*([a-z][a-z'’-]{1,}(?:[\s,]+[a-z][a-z'’-]{1,}){0,3})/i;
const TITLED_NAME_RE = /\b(?:mr|mrs|ms|miss|mx|dr|prof)\.?\s+([a-z][a-z'’-]{1,}(?:\s+[a-z][a-z'’-]{1,}){1,2})\b/i;
const SURNAME_COMMA_GIVEN_RE = /\b([A-Z]{2,20}),\s*([A-Z][a-z'’-]{1,20})\b/;
const CAPITALISED_PAIR_RE = /\b([A-Z][a-z'’-]{1,20})\s+([A-Z][a-z'’-]{1,20})\b/g;
const FILENAME_NAME_UMRN_RE = /(?:^|[\\/])([a-z]{2,20})[-_]([a-z]{2,20})[-_][a-z]?\d{6,10}(?:\.[a-z0-9]+)?$/i;

// Non-name capitalised bigrams common in clinical/ops text to avoid false positives
const NON_NAME_STOPWORDS = new Set([
  "wa health", "royal perth", "fiona stanley", "sir charles", "charles gairdner",
  "king edward", "perth children", "mental health", "emergency department",
  "intensive care", "ward flow", "caring contacts", "paperclip cloud",
  "cloud paperclip", "modern standby", "tailscale funnel", "discharge summary",
  "clinical notes", "medical record", "unit record", "health service",
  "north metropolitan", "south metropolitan", "east metropolitan",
  "west australian", "western australia", "australia perth", "general hospital",
  "psychiatric unit", "acute psychiatric", "community mental",
]);

// Secret patterns for log/egress & privacy scrub
export const SECRET_PATTERNS = [
  { name: "openai_key", re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "github_pat", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github_fine_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "jwt_token", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "bearer_secret", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi },
  { name: "private_key_pem", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |AGE )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |PGP |AGE )?PRIVATE KEY-----|$)/g },
];

const WA_HEALTH_CLINICAL_RE = /\b(?:wa\s*health|health\s*wa|ward\s*\d+|admission|admitted|discharged|triage|ed\s+presentation|mental\s+health\s+act|mha\s*2014|form\s+[0-9]+[a-z]?|cto|community\s+treatment\s+order|clozapine|lithium|risperidone|olanzapine|quetiapine|psychiatri(?:c|st)|umrn|mrn)\b/i;

export const STORE_SEND_REDACTION_STUB = "[WA Health summary redacted — open in Paperclip UI]";

export function normalizeTextForScan(input) {
  return String(input ?? "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(/\r\n/g, "\n");
}

function collectStrings(value, pathPrefix = "", out = []) {
  if (value === null || value === undefined) return out;
  if (typeof value === "string") {
    if (value.trim()) out.push({ field: pathPrefix || "text", text: value });
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return out;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectStrings(item, `${pathPrefix}[${idx}]`, out));
    return out;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const next = pathPrefix ? `${pathPrefix}.${k}` : k;
      collectStrings(v, next, out);
    }
  }
  return out;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const SCRATCH_PATH_RE = /(?:[A-Za-z]:\\|\/)[^\s"'`]*?(?:paperclip[-_]?scratch|tmp[\\/]paperclip)[^\s"'`]*/gi;

export function detectUmrnSignals(rawText) {
  const text = normalizeTextForScan(rawText);
  const normalizedSpaces = text.replace(/[_]+/g, " ");
  const matches = [];

  const labelled = LABELLED_UMRN_RE.exec(normalizedSpaces);
  if (labelled) {
    matches.push({ kind: "labelled_umrn", value: labelled[1] });
  }
  const bareText = normalizedSpaces
    .replace(UUID_RE, " ")
    .replace(SCRATCH_PATH_RE, " ");
  const bare = BARE_UMRN_RE.exec(bareText);
  if (bare) {
    matches.push({ kind: "bare_umrn", value: bare[1] });
  }
  return matches;
}

export function detectNameSignals(rawText) {
  const text = normalizeTextForScan(rawText);
  const signals = [];

  if (FILENAME_NAME_UMRN_RE.test(text.trim())) {
    const m = FILENAME_NAME_UMRN_RE.exec(text.trim());
    signals.push({ kind: "filename_name", value: `${m[1]}_${m[2]}` });
  }

  const normalized = text.replace(/[_]+/g, " ");
  const labelled = LABELLED_NAME_RE.exec(normalized);
  if (labelled) {
    signals.push({ kind: "labelled_name", value: labelled[1].trim() });
  }

  const titled = TITLED_NAME_RE.exec(normalized);
  if (titled) {
    signals.push({ kind: "titled_name", value: titled[1].trim() });
  }

  const surnameComma = SURNAME_COMMA_GIVEN_RE.exec(normalized);
  if (surnameComma) {
    signals.push({ kind: "surname_comma_given", value: `${surnameComma[1]}, ${surnameComma[2]}` });
  }

  CAPITALISED_PAIR_RE.lastIndex = 0;
  let m;
  while ((m = CAPITALISED_PAIR_RE.exec(normalized)) !== null) {
    const pair = `${m[1]} ${m[2]}`;
    if (!NON_NAME_STOPWORDS.has(pair.toLowerCase())) {
      signals.push({ kind: "capitalised_pair", value: pair });
    }
  }

  // Lowercase "fwd:" / email-header or prose fallback when paired with a UMRN
  if (signals.length === 0) {
    const lowerPair = /\b(?:re|fwd|from|dear|attn|pt|patient|for|of)\s*[:\s]+\s*(?:mr|mrs|ms|dr)?\s*([a-z]{2,18}\s+[a-z]{2,18})\b/i.exec(normalized);
    if (lowerPair && !NON_NAME_STOPWORDS.has(lowerPair[1].toLowerCase())) {
      signals.push({ kind: "lowercase_context_name", value: lowerPair[1] });
    }
  }

  return signals;
}

/**
 * Check a string or structured JSON payload against Option A `paperclip` tier.
 * Refuses ONLY when BOTH a UMRN/MRN signal and a name-like signal appear
 * anywhere in the payload (including across different fields like { title, body }).
 */
export function checkPaperclipPhiTier(payload, { canonicalCheck = checkObjectPatientData } = {}) {
  // Josh #12 (23 Dec 2026): Paperclip has no run-blocking privacy filter when paperclip_privacy_filter is off (default).
  // External/public route guards (outbound_secret_filter) stay strictly on.
  if (!isFilterEnabled("paperclip_privacy_filter")) {
    return {
      allowed: true,
      tier: "paperclip",
      reason: "disabled",
      umrnHits: [],
      nameHits: [],
      canonicalBlocked: false,
      canonicalReasons: [],
    };
  }
  const entries = collectStrings(payload);
  const umrnHits = [];
  const nameHits = [];

  for (const entry of entries) {
    for (const u of detectUmrnSignals(entry.text)) {
      umrnHits.push({ field: entry.field, ...u });
    }
    for (const n of detectNameSignals(entry.text)) {
      nameHits.push({ field: entry.field, ...n });
    }
  }

  const localBlocked = umrnHits.length > 0 && nameHits.length > 0;
  let canonical;
  try {
    canonical = canonicalCheck(payload ?? "", { tier: PAPERCLIP_WRITE_TIER });
  } catch {
    canonical = { blocked: true, reasons: ["canonical_filter_error"] }; // fail closed
  }
  // Fail closed: a result that is not an object with a boolean `blocked` must never let a write through.
  if (canonical === null || typeof canonical !== "object" || typeof canonical.blocked !== "boolean") {
    canonical = { blocked: true, reasons: ["canonical_filter_malformed"] };
  }
  const canonicalReasons = Array.isArray(canonical?.reasons) ? canonical.reasons : [];
  const canonicalBlocked = Boolean(canonical?.blocked);
  const blocked = localBlocked || canonicalBlocked;
  const reason = localBlocked
    ? "umrn_and_name_detected"
    : canonicalBlocked
      ? (canonicalReasons.filter(Boolean).join(",") || "canonical_filter_blocked")
      : "ok";
  return {
    allowed: !blocked,
    tier: "paperclip",
    reason,
    umrnHits,
    nameHits,
    canonicalBlocked,
    canonicalReasons,
  };
}

/**
 * Scan text for secrets.
 */
export function detectSecrets(rawText) {
  const text = normalizeTextForScan(rawText);
  const hits = [];
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) {
      hits.push(name);
    }
  }
  return hits;
}

/**
 * Strict `store_send` egress redaction for external surfaces & logs.
 * Redacts secrets, UMRN+Name pairs, and WA Health clinical prose.
 */
export function redactForStoreSend(rawText) {
  let text = normalizeTextForScan(rawText);
  if (!text) return "";

  for (const { re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, "[SECRET_REDACTED]");
  }

  const phi = checkPaperclipPhiTier(text);
  if (!phi.allowed || WA_HEALTH_CLINICAL_RE.test(text)) {
    return STORE_SEND_REDACTION_STUB;
  }

  return text;
}

// Item 8: Explicit server-side allowlist of Josh's own agents (mirrors vm/services/paperclip-phi.mjs).
export const OWN_AGENT_ALLOWLIST = Object.freeze([
  "antigravity",
  "antigravity-local",
  "claude",
  "claude-cli",
  "claude-code",
  "claude-desktop",
  "claude-duet",
  "claude-local",
  "codex",
  "codex-cloud",
  "codex-local",
  "dot",
  "gemini",
  "grok",
  "grok-cli",
  "grokbot",
  "hermes",
  "hermes-cloud",
  "hermes-local",
  "openclaw",
  "openclaw-cloud",
  "openclaw-local",
  "pc-operator",
]);
const OWN_AGENT_ALLOWLIST_SET = new Set(OWN_AGENT_ALLOWLIST);
const TRUSTED_VERIFICATION_METHODS = new Set([
  "bearer_token",
  "oauth_session",
  "cf_access_jwt",
  "upstream_agents_me",
]);
const DENIED_TIERS = new Set(["public", "free", "anonymous", "unlisted", "search", "search-only", "guest", "external"]);

/**
 * Determine whether caller auth proves a verified Josh own-agent route.
 * Never inspects x-edge-client-id, x-agent-name, User-Agent, or tool arguments.
 */
export function classifyItem8Caller(
  callerAuth,
  { allowlist = OWN_AGENT_ALLOWLIST_SET, allowedBoardUserIds = null, nowMs = Date.now() } = {},
) {
  if (!callerAuth || typeof callerAuth !== "object" || Array.isArray(callerAuth)) {
    return { ownAgent: false, callerId: null, reason: "missing_auth" };
  }
  if (callerAuth.verified !== true) {
    return { ownAgent: false, callerId: null, reason: "unverified_caller" };
  }
  const method = typeof callerAuth.verificationMethod === "string" ? callerAuth.verificationMethod.trim() : "";
  if (!TRUSTED_VERIFICATION_METHODS.has(method)) {
    return { ownAgent: false, callerId: null, reason: "untrusted_verification_method" };
  }
  if (callerAuth.expired === true) {
    return { ownAgent: false, callerId: null, reason: "expired_token" };
  }
  if (callerAuth.expiresAt !== undefined && callerAuth.expiresAt !== null) {
    const expMs = typeof callerAuth.expiresAt === "number"
      ? callerAuth.expiresAt
      : Date.parse(String(callerAuth.expiresAt));
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ownAgent: false, callerId: null, reason: "expired_token" };
    }
  } else if (callerAuth.nonExpiring !== true) {
    return { ownAgent: false, callerId: null, reason: "missing_expiry" };
  }
  const tier = typeof callerAuth.tier === "string" ? callerAuth.tier.trim().toLowerCase() : "";
  if (tier && DENIED_TIERS.has(tier)) {
    return { ownAgent: false, callerId: null, reason: "denied_tier" };
  }
  const allowedSet = allowlist instanceof Set ? allowlist : new Set(allowlist);
  const agentId = typeof callerAuth.agentId === "string" ? callerAuth.agentId.trim().toLowerCase() : "";
  if (agentId && allowedSet.has(agentId)) {
    return { ownAgent: true, callerId: agentId, reason: "allowlisted_own_agent" };
  }
  const role = typeof callerAuth.role === "string" ? callerAuth.role.trim().toLowerCase() : "";
  const userId = typeof callerAuth.userId === "string" ? callerAuth.userId.trim() : "";
  if (role === "board" && userId && allowedBoardUserIds instanceof Set && allowedBoardUserIds.has(userId)) {
    return { ownAgent: true, callerId: `board:${userId}`, reason: "allowlisted_board_owner" };
  }
  return { ownAgent: false, callerId: agentId || userId || null, reason: "unlisted_caller" };
}

// --- Item 8 whole-payload masking (this block is the same in pc/worker/phi-filter.mjs and vm/services/paperclip-phi.mjs;
// a test compares the two copies). The shared filter masks a name and number that sit close together, and clears a pair
// split across fields by masking the number alone. A saved write must lose both wherever they sit, so every text field
// is read again beside a made-up identifier: the shared filter then marks each name and each hospital number in it.
const ITEM8_MARK = '\uE0F0';
const ITEM8_PROBE = `${ITEM8_MARK}Patient: Jane Citizen UMRN Z0000000${ITEM8_MARK}`;
const ITEM8_PROBE_RE = new RegExp(`${ITEM8_MARK}[^${ITEM8_MARK}]*${ITEM8_MARK}`, 'g');
const ITEM8_PROBE_STEP = 100;
const ITEM8_ID_KEY_RE = /^(?:u?mrn|urn|(?:u?mrn|urn)[-_ ]?(?:no|number)|(?:patient|client|pt)[-_ ]?(?:u?mrn|id))$/i;
const ITEM8_NAME_KEY_RE = /^(?:(?:patient|person|client|full)[-_ ]?name|name|patient)$/i;
const ITEM8_TITLED_RE = /\b(?:mr|mrs|ms|miss|mx|dr|prof)\.?\s+[a-z][a-z'’-]+(?:\s+[a-z][a-z'’-]+){1,2}\b/gi;
const ITEM8_LABELLED_ID_START_RE = /^\W*(?:umrn|mrn|urn)\b/i;
const ITEM8_WORD = "\\p{L}[\\p{L}'’-]{1,40}";
const ITEM8_CAPITAL_RUN_RE = new RegExp(`(?<![\\p{L}])\\p{Lu}[\\p{L}'’-]{1,40}(?:[\\s_,-]+\\p{Lu}[\\p{L}'’-]{1,40}){1,3}`, 'gu');
const ITEM8_LABELLED_RUN_RE = new RegExp(`\\b(?:re|fwd|fw|from|to|dear|attn|patient|pt|client|name|surname)\\s*[:#-]+\\s*(${ITEM8_WORD}(?:[ \\t]+${ITEM8_WORD}){1,2})`, 'giu');
const ITEM8_TWO_WORDS_RE = new RegExp(`^\\s*(?:\\p{L}\\.|${ITEM8_WORD})\\s+${ITEM8_WORD}\\W*$`, 'u');
const ITEM8_TOOL_NAME_RE = /^[a-z][A-Za-z]*(?:_[a-z]+)*$/;
const ITEM8_DIGIT_GAP_RE = /^[ \t\u00a0\u2000-\u2015\u202f\u2060\ufeff-]{1,3}$/;
const ITEM8_NOT_NUMBER_RE = new RegExp([
  '(?<![a-z0-9])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![a-z0-9])',
  '\\bJOSA-\\d{1,6}\\b',
  '(?<!\\d)(?:19|20)\\d\\d([ -])(?:0[1-9]|1[0-2])\\1(?:0[1-9]|[12]\\d|3[01])(?!\\d)(?:[T ]\\d\\d:\\d\\d(?::\\d\\d(?:\\.\\d+)?)?)?',
  '(?<!\\d)(?:0[1-9]|[12]\\d|3[01])([ -])(?:0[1-9]|1[0-2])\\2(?:19|20)\\d\\d(?!\\d)',
].join('|'), 'gi');
// Values that say where a write goes (`taskId`, `company_id`, `key`). Masking one would send the write astray.
const ITEM8_ROUTE_KEY_RE = /(?:(?:^|[_-])(?:id|uuid|identifier|key)s?|[a-z\d](?:Id|ID|Uuid|UUID|Identifier|Key)s?)$/;
const item8Number = (digits) => digits.replace(/^0+(?=\d)/, '');
const ITEM8_TAIL_PAIR_RE = new RegExp(`([\\n|,;:([]\\s*)((?:\\p{L}\\.|${ITEM8_WORD})[ \\t]+${ITEM8_WORD})(\\W*)$`, 'u');

// The tool a call runs is an instruction, not saved text: masking it would lose the whole save. An unknown tool saves
// nothing, so only a plain identifier beside `arguments`, at the top of the call, is left as it is.
function item8ToolCall(value) {
  const call = value?.method === 'tools/call' ? value.params : value;
  return call && typeof call === 'object' && call.arguments && typeof call.arguments === 'object'
    && typeof call.name === 'string' && call.name.length <= 64 && ITEM8_TOOL_NAME_RE.test(call.name) ? call : null;
}

function item8Blocked(text) {
  return checkPatientData(text, { tier: 'paperclip_write' }).blocked;
}

function item8Texts(value, key = '', out = [], depth = 0) {
  if (depth > 64) throw new Error('item8_payload_too_deep');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    out.push({ key, text: String(value) });
  } else if (Array.isArray(value)) {
    for (const item of value) item8Texts(item, key, out, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) item8Texts(v, k, out, depth + 1);
  }
  return out;
}

const item8Words = (text) => [...text.matchAll(/\p{L}[\p{L}'’]+/gu)].map((m) => ({
  start: m.index, end: m.index + m[0].length, word: m[0].toLowerCase().replace(/['’]s?$/, ''),
}));
const item8PairKey = (a, b) => (a < b ? `${a} ${b}` : `${b} ${a}`);

// Names the original fields pair with an identifier, as word pairs that match in any case and in either order. One word
// may be an ordinary one (a surname such as West); a pair of two ordinary words is a heading, not a name.
function item8KnownNames(texts) {
  const verdicts = new Map();
  const isNameWord = (word) => {
    if (!verdicts.has(word)) {
      const w = word.charAt(0).toUpperCase() + word.slice(1);
      verdicts.set(word, item8Blocked(`${w} ${w} UMRN Z0000000`));
    }
    return verdicts.get(word);
  };
  const pairs = new Set();
  const add = (run) => {
    const words = item8Words(run).map(({ word }) => word).slice(0, 12);
    words.forEach((a, i) => words.slice(i + 1).forEach((b) => {
      if (a !== b && (isNameWord(a) || isNameWord(b))) pairs.add(item8PairKey(a, b));
    }));
  };
  const countRuns = (text) => {
    const runs = new Map();
    for (const m of [...text.matchAll(ITEM8_CAPITAL_RUN_RE), ...text.matchAll(ITEM8_LABELLED_RUN_RE)]) {
      const run = m[1] ?? m[0];
      runs.set(run, (runs.get(run) ?? 0) + 1);
    }
    return runs;
  };
  for (const { key, text } of texts) {
    if (ITEM8_NAME_KEY_RE.test(key)) add(text.slice(0, 200));
    // In a long field only a name close to a number counts; a short field (a title) can pair with any other field.
    const near = text.length <= 200 ? new Map()
      : countRuns(redactPatientData(text, { tier: 'paperclip_write', replacement: ITEM8_MARK }).text);
    for (const [run, count] of countRuns(text)) {
      if ((near.get(run) ?? 0) < count) add(run);
    }
  }
  return pairs;
}

function item8MaskKnown(text, known) {
  if (!known.size) return text;
  const words = item8Words(text);
  let out = '';
  let cursor = 0;
  // Only spacing, punctuation or a middle initial may sit between the two words.
  const isPair = (a, b) => Boolean(b) && b.start - a.end <= 12 && known.has(item8PairKey(a.word, b.word))
    && /^[\s,_.\-\u200B-\u200F\u2060\uFEFF]+(?:\p{L}\.?\s+)?$/u.test(text.slice(a.end, b.start));
  for (let i = 0; i < words.length; i += 1) {
    const { start } = words[i];
    if (!isPair(words[i], words[i + 1])) continue;
    while (isPair(words[i], words[i + 1])) i += 1; // a name of three or more words goes whole
    out += text.slice(cursor, start) + PATIENT_MASK;
    cursor = words[i].end;
  }
  return out + text.slice(cursor);
}

function item8WithProbes(text, offset) {
  let out = ITEM8_PROBE;
  let cursor = 0;
  const boundary = /[^\p{L}\p{N}_'’-]/gu;
  for (;;) {
    boundary.lastIndex = cursor + (cursor === 0 && offset ? offset : ITEM8_PROBE_STEP);
    const m = boundary.lastIndex < text.length ? boundary.exec(text) : null;
    if (!m) return out + text.slice(cursor) + ITEM8_PROBE;
    out += text.slice(cursor, m.index) + ITEM8_PROBE;
    cursor = m.index;
  }
}

const item8Redact = (text, offset, spec) => redactPatientData(item8WithProbes(text, offset), { tier: 'paperclip_write', spec, replacement: PATIENT_MASK })
  .text.replace(ITEM8_PROBE_RE, '');

// Every whole number in `text`, with spaces or hyphens between its digit groups ignored. A run starts and ends on a
// digit group, so part of a longer number is never one. UUIDs, task ids, dates, commit ids and decimals are left out.
function item8DigitRuns(text) {
  const plain = text.replace(ITEM8_NOT_NUMBER_RE, (id) => '|'.repeat(id.length));
  const groups = [...plain.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, digits: m[0] }));
  const joined = (i) => i > 0 && i < groups.length && ITEM8_DIGIT_GAP_RE.test(plain.slice(groups[i - 1].end, groups[i].start));
  const runs = [];
  groups.forEach(({ start }, i) => {
    const before = plain.slice(Math.max(0, start - 40), start);
    if (/(?:\d\p{L}+|(?<![\p{L}\d])(?!bed)[a-f]{2,}|(?<!\d)0\.)$/iu.test(before)) return;
    let digits = '';
    for (let j = i; j < groups.length && (j === i || joined(j)); j += 1) {
      digits += groups[j].digits;
      if (digits.length > 16) break;
      if (digits.length >= 5 && !/^\p{L}/u.test(plain.slice(groups[j].end, groups[j].end + 2))) {
        runs.push({ start, end: groups[j].end, number: item8Number(digits), length: digits.length, first: !joined(i) });
      }
    }
  });
  return runs;
}

// The hospital numbers in the original fields: each one the shared filter marks, and each value of an identifier field.
function item8KnownNumbers(texts) {
  const numbers = new Set();
  const count = (runs) => runs.reduce((map, { number }) => map.set(number, (map.get(number) ?? 0) + 1), new Map());
  for (const { key, text } of texts) {
    const runs = item8DigitRuns(text).filter(({ first }) => first);
    if (!runs.length) continue;
    if (ITEM8_ID_KEY_RE.test(key)) runs.forEach(({ number }) => numbers.add(number));
    const all = count(runs);
    for (const offset of [0, ITEM8_PROBE_STEP / 2]) {
      // cutDosesSpec: a dose masked whole beside a number is not a hospital number, so the same dose elsewhere stays whole.
      const left = count(item8DigitRuns(item8Redact(text, offset, cutDosesSpec())));
      for (const { number, length } of runs) {
        if (length >= 6 && (left.get(number) ?? 0) < all.get(number)) numbers.add(number);
      }
    }
  }
  return numbers;
}

function item8MaskNumbers(text, numbers) {
  if (!numbers.size) return text;
  let out = '';
  let cursor = 0;
  for (const { start, end, number } of item8DigitRuns(text)) {
    if (start < cursor || !numbers.has(number)) continue;
    out += text.slice(cursor, start) + PATIENT_MASK;
    cursor = end;
  }
  return out + text.slice(cursor);
}

function item8MaskText(text, known, beforeLabelledId, spec) {
  if (text.includes(ITEM8_MARK)) throw new Error('item8_reserved_character');
  let out = item8MaskKnown(text, known).replace(ITEM8_TITLED_RE, PATIENT_MASK);
  // Two passes with different probe positions, so a name that one pass splits is whole in the other.
  for (const offset of [0, ITEM8_PROBE_STEP / 2]) {
    out = item8Redact(out, offset, spec);
    if (out.includes(ITEM8_MARK)) throw new Error('item8_probe_not_cleared');
  }
  // An unlabelled lower-case name is known only by the labelled number after it, which can be the next field.
  if (ITEM8_TWO_WORDS_RE.test(out) && item8Blocked(`${out} | UMRN: Z0000000`)) return PATIENT_MASK;
  if (beforeLabelledId) {
    out = out.slice(0, -120) + out.slice(-120).replace(ITEM8_TAIL_PAIR_RE, (all, lead, pair, end) => (
      item8Blocked(`${pair} | UMRN: Z0000000`) ? lead + PATIENT_MASK + end : all));
  }
  return out;
}

/**
 * Mask every likely name and every hospital number in `value`. `originals` is everything the write is read beside (the
 * unmasked payload and any task context); it supplies the known names and is never returned. Throws when a field still
 * holds a name or number afterwards, or when a known hospital number sits in a field that must not change (a routing id,
 * a numeric field, a field name), so the caller withholds the write.
 */
export function maskItem8Payload(value, originals, spec) {
  const texts = item8Texts(originals);
  const known = item8KnownNames(texts);
  const numbers = item8KnownNumbers(texts);
  const beforeLabelledId = texts.some(({ key, text }) => ITEM8_LABELLED_ID_START_RE.test(text)
    || (ITEM8_ID_KEY_RE.test(key) && /\d{5,}/.test(text)));
  const maskText = (text) => item8MaskNumbers(item8MaskText(text, known, beforeLabelledId, spec), numbers);
  const toolCall = item8ToolCall(originals) ?? item8ToolCall(originals?.payload);
  const maskedCall = toolCall && value?.method === 'tools/call' ? value.params : value;
  let changed = false;
  const walk = (v, key = '') => {
    const isNumber = typeof v === 'number' || typeof v === 'bigint';
    if (!ITEM8_ID_KEY_RE.test(key)) {
      if (isNumber && numbers.has(item8Number(String(v).replace('-', '')))) throw new Error('item8_number_in_fixed_field');
      if (typeof v === 'string' && ITEM8_ROUTE_KEY_RE.test(key)
        && (v.includes(PATIENT_MASK) || item8MaskNumbers(v, numbers) !== v)) throw new Error('item8_number_in_fixed_field');
    }
    if (typeof v === 'string' || (isNumber && ITEM8_ID_KEY_RE.test(key))) {
      const text = String(v);
      const masked = ITEM8_ID_KEY_RE.test(key) && /\d{5,}/.test(text) ? PATIENT_MASK : maskText(text);
      if (masked === text) return v;
      if (maskText(masked) !== masked) throw new Error('item8_mask_incomplete');
      changed = true;
      return masked;
    }
    if (Array.isArray(v)) return v.map((item) => walk(item, key));
    if (v && typeof v === 'object') {
      // A field name cannot be masked without changing what the write means, so a name or number in one is refused.
      return Object.fromEntries(Object.entries(v).map(([k, item]) => {
        if (maskText(k) !== k) throw new Error('item8_identifier_in_field_name');
        return [k, toolCall && v === maskedCall && k === 'name' ? toolCall.name : walk(item, k)];
      }));
    }
    return v;
  };
  return { value: walk(value), changed };
}

// True when `now` shows only text that `earlier` shows, in the same order.
function item8ShowsNoMore(now, earlier) {
  const pieces = earlier.split(PATIENT_MASK);
  let piece = 0;
  let from = 0;
  for (const part of now.split(PATIENT_MASK)) {
    if (!part) continue;
    let at = -1;
    for (; piece < pieces.length; piece += 1, from = 0) {
      at = pieces[piece].indexOf(part, from);
      if (at >= 0) break;
    }
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

function item8Safest(now, earlier) {
  if (typeof now === 'string') return typeof earlier === 'string' && !item8ShowsNoMore(now, earlier) ? earlier : now;
  if (Array.isArray(now)) return now.map((item, i) => item8Safest(item, earlier[i]));
  if (now && typeof now === 'object') {
    return Object.fromEntries(Object.entries(now).map(([k, v]) => [k, item8Safest(v, earlier[k])]));
  }
  return now;
}

// Masking a whole dose can take part of a spaced hospital number after it, and the rest is then no longer known as one.
// So each field is also masked with doses left as they fall, and that version is used where the first shows anything it
// hides. A payload that version cannot clear is withheld, as before.
function item8MaskWrite(payload, masked, originals) {
  const spec = cutDosesSpec();
  const before = redactObjectPatientData(payload, { maskCore: false, spec });
  const earlier = maskItem8Payload(before.changed ? before.value : payload, originals, spec);
  let latest;
  try {
    latest = maskItem8Payload(masked.changed ? masked.value : payload, originals);
  } catch {
    return earlier;
  }
  return { value: item8Safest(latest.value, earlier.value), changed: latest.changed || earlier.changed };
}
// --- end Item 8 whole-payload masking

/**
 * Item 8 route outcome using existing shared filter patterns unchanged:
 * - Bank/card, TFN, Medicare, and passport stay blocked for EVERY caller. Secrets stay blocked for every caller except a
 *   verified own agent while paperclip_secret_filter is off (Josh #12, 23 Dec 2026; the default).
 * - With paperclip_privacy_filter on, verified allowlisted own-agent routes mask name+UMRN and return the rest (fail
 *   closed if unmaskable).
 * - Unknown, unlisted, expired, public, free, or unverifiable callers have patient-bearing items hidden.
 * - While paperclip_privacy_filter is off (the default), a verified own agent's patient text passes unmasked. Every
 *   other caller keeps the checks above, and the shared core refusals still apply to everyone.
 * - `options.context` is task text the write is read beside (its description). It is never returned, and secrets or
 *   identity numbers in it do not count against the write; a name or number in the write that pairs with it does.
 */
export function applyItem8RoutePolicy(payload, callerAuth, options = {}) {
  // Switches (Josh #12, 23 Dec 2026, Paperclip has no filter): paperclip_secret_filter and paperclip_privacy_filter act
  // only for a verified own agent. Every other caller keeps the secret block through outbound_secret_filter, a hard
  // line, and the patient checks below, whatever the switches say.
  const caller = classifyItem8Caller(callerAuth, options);
  const secretGuard = isFilterEnabled(caller.ownAgent ? "paperclip_secret_filter" : "outbound_secret_filter");
  const secretsIn = (text) => (secretGuard ? detectSecrets(text) : []);
  const joined = typeof payload === "string" ? payload : collectStrings(payload).map((e) => e.text).join("\n");
  const secretHits = secretsIn(joined);
  if (secretHits.length > 0) {
    return { allowed: false, hidden: true, masked: false, outcome: "blocked_secret", value: null, reasons: secretHits };
  }
  const phiRes = checkPaperclipPhiTier(payload);
  const masked = redactObjectPatientData(payload, { maskCore: false });
  const coreReasons = [...new Set([...(phiRes.canonicalReasons || []), ...(masked.reasons || [])])];
  if (hasCoreNonPatientReason(coreReasons)) {
    return { allowed: false, hidden: true, masked: false, outcome: "blocked_core", value: null, reasons: coreReasons };
  }
  if (caller.ownAgent && !isFilterEnabled("paperclip_privacy_filter")) {
    return {
      allowed: true,
      hidden: false,
      masked: false,
      outcome: "pass_filter_off",
      callerId: caller.callerId,
      value: payload,
      reasons: [],
    };
  }
  let hasPatientData = Boolean(!phiRes.allowed || masked.blocked || masked.changed);
  let final = null;
  let pairedWithContext = false;
  if (options.context !== undefined && options.context !== null) {
    const beside = checkPaperclipPhiTier({ payload, context: options.context });
    pairedWithContext = (beside.umrnHits.length > 0 && beside.nameHits.length > 0)
      || beside.canonicalReasons.includes("paperclip_umrn_and_name")
      || beside.canonicalReasons.some((r) => typeof r === "string" && r.startsWith("canonical_filter_"));
  }
  if (hasPatientData || pairedWithContext) {
    try {
      final = item8MaskWrite(payload, masked, { payload, context: options.context });
    } catch {
      hasPatientData = true; // could not be cleared: withheld below
    }
    if (pairedWithContext && (final?.changed || phiRes.umrnHits.length > 0 || phiRes.nameHits.length > 0)) hasPatientData = true;
  }
  if (!hasPatientData) {
    return { allowed: true, hidden: false, masked: false, outcome: "pass_clean", value: payload, reasons: [] };
  }
  if (!caller.ownAgent) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: "hidden_unverified_caller",
      callerReason: caller.reason,
      value: null,
      reasons: coreReasons.length ? coreReasons : [phiRes.reason],
    };
  }
  if (!final || masked.blocked || !(masked.changed || (pairedWithContext && phiRes.allowed && final.changed))) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: "blocked_unmaskable",
      value: null,
      reasons: coreReasons.length ? coreReasons : [phiRes.reason],
    };
  }
  const postJoined = typeof final.value === "string"
    ? final.value
    : collectStrings(final.value).map((e) => e.text).join("\n");
  const postSecrets = secretsIn(postJoined);
  const postPhi = checkPaperclipPhiTier(final.value);
  if (postSecrets.length > 0 || !postPhi.allowed) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: "blocked_unmaskable",
      value: null,
      reasons: [...new Set([...postSecrets, ...(postPhi.canonicalReasons || [postPhi.reason])])],
    };
  }
  return {
    allowed: true,
    hidden: false,
    masked: true,
    outcome: "masked_own_agent",
    callerId: caller.callerId,
    value: final.value,
    reasons: masked.reasons.length ? masked.reasons : ["paperclip_umrn_and_name"],
  };
}

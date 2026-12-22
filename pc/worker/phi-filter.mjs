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
  hasCoreNonPatientReason,
  PAPERCLIP_WRITE_TIER,
  redactObjectPatientData,
} from "./vendor/patient-filter.mjs";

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

/**
 * Item 8 route outcome using existing shared filter patterns unchanged:
 * - Secrets, bank/card, TFN, Medicare, and passport stay blocked for EVERY caller.
 * - Verified allowlisted own-agent routes mask name+UMRN and return the rest (fail closed if unmaskable).
 * - Unknown, unlisted, expired, public, free, or unverifiable callers have patient-bearing items hidden.
 */
export function applyItem8RoutePolicy(payload, callerAuth, options = {}) {
  const joined = typeof payload === "string" ? payload : collectStrings(payload).map((e) => e.text).join("\n");
  const secretHits = detectSecrets(joined);
  if (secretHits.length > 0) {
    return { allowed: false, hidden: true, masked: false, outcome: "blocked_secret", value: null, reasons: secretHits };
  }
  const phiRes = checkPaperclipPhiTier(payload);
  const masked = redactObjectPatientData(payload, { maskCore: false });
  const coreReasons = [...new Set([...(phiRes.canonicalReasons || []), ...(masked.reasons || [])])];
  if (hasCoreNonPatientReason(coreReasons)) {
    return { allowed: false, hidden: true, masked: false, outcome: "blocked_core", value: null, reasons: coreReasons };
  }
  const hasPatientData = Boolean(!phiRes.allowed || masked.blocked || masked.changed);
  if (!hasPatientData) {
    return { allowed: true, hidden: false, masked: false, outcome: "pass_clean", value: payload, reasons: [] };
  }
  const caller = classifyItem8Caller(callerAuth, options);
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
  if (masked.blocked || !masked.changed) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: "blocked_unmaskable",
      value: null,
      reasons: coreReasons.length ? coreReasons : [phiRes.reason],
    };
  }
  const postJoined = typeof masked.value === "string"
    ? masked.value
    : collectStrings(masked.value).map((e) => e.text).join("\n");
  const postSecrets = detectSecrets(postJoined);
  const postPhi = checkPaperclipPhiTier(masked.value);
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
    value: masked.value,
    reasons: masked.reasons,
  };
}

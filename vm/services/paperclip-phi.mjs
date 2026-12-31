// Shared Paperclip Option A PHI filter, strict store_send egress redaction,
// and secret token detection (Node 24 ESM, zero external deps).

import { existsSync } from 'node:fs';
import { isFilterEnabled } from './filter-switches.mjs';

// Josh's filter switches on the Paperclip VM (filter-switches.mjs, hot reload). The detectors below never read them;
// each place that refuses a run decides with paperclipSwitchOn().
export const PAPERCLIP_SWITCHES_PATH = '/etc/paperclip/filter-switches.json';

export function paperclipSwitchOn(name) {
  return isFilterEnabled(name, PAPERCLIP_SWITCHES_PATH);
}

// Load the canonical filter from the same ./vendor/patient-filter.mjs layout
// as paperclip-guard-proxy.mjs (/opt/paperclip/services/vendor/ on the VM, or
// staged by CI). Fall back to the single tracked copy at pc/worker/vendor/
// only when running from an unstaged repository checkout; fail closed (throw
// on import) if neither exists.
const localVendorUrl = new URL('./vendor/patient-filter.mjs', import.meta.url);
const repoVendorUrl = new URL('../../pc/worker/vendor/patient-filter.mjs', import.meta.url);
const {
  checkObjectCoreContent,
  checkPatientData,
  cutDosesSpec,
  hasCoreNonPatientReason,
  PATIENT_MASK,
  redactObjectPatientData,
  redactPatientData,
} = await import(
  (existsSync(localVendorUrl) ? localVendorUrl : repoVendorUrl).href,
);
if (
  typeof checkObjectCoreContent !== 'function' ||
  typeof checkPatientData !== 'function' ||
  typeof cutDosesSpec !== 'function' ||
  typeof hasCoreNonPatientReason !== 'function' ||
  typeof redactObjectPatientData !== 'function' ||
  typeof redactPatientData !== 'function' ||
  typeof PATIENT_MASK !== 'string'
) {
  throw new Error('Vendored patient-filter.mjs missing required exports');
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;

// --- UMRN / MRN patterns (Option A) ---
// Matches bare A1234567 (1 letter + 7 digits) even with underscore/hyphen boundaries (e.g. filenames)
const BARE_UMRN_RE = /(?:^|[^A-Za-z0-9])[A-Za-z]\d{7}(?=$|[^A-Za-z0-9])/g;
const LABELLED_UMRN_RE =
  /\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#_-]?\s*[A-Za-z]?\d{6,8}\b/gi;

// --- Name-like signals for Option A Paperclip tier ---
// 1. Labelled names (case-insensitive, e.g. "patient: jane citizen", "Re: Jane Smith", "From: jane citizen")
//    A hyphen glued to the label and then a letter is a word prefix ("Re-run the tests", "re-check"), not a label.
const LABELLED_NAME_RE =
  /\b(?:patient(?:\s*name)?|pt|name|client|surname|given\s+name|re|from|dear|attn)\s*(?!-[A-Za-z\u00c0-\u024f])[:#-]+\s*[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24}(?:\s+[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24}){1,2}\b/gi;

// A Re: heading can introduce a task instead of a person. Match only the
// heading's own candidate, leaving explicit name labels and other matches in play.
const TOOL_LIST_ITEM = String.raw`[A-Za-z][A-Za-z0-9_-]*`;
const TOOL_LIST = String.raw`${TOOL_LIST_ITEM}(?:[ \t]*,[ \t]*${TOOL_LIST_ITEM})+`;
const RE_TOOL_LIST_HEADING_RE = new RegExp(
  String.raw`[Rr][Ee][ \t]*:[ \t]*(?:Check|List|Test|Verify|Review)[ \t]+(?:agents?|connectors?|tools?)[ \t]*(?:\([ \t]*${TOOL_LIST}[ \t]*\)|\[[ \t]*${TOOL_LIST}[ \t]*\])`,
  'y',
);

// 2. Titled names ("Mrs Jane Citizen", "Re Mrs Jane Citizen", "Dr. John Smith")
const TITLED_NAME_RE =
  /\b(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof)\.?\s+[A-Za-z][A-Za-z'’-]{1,24}(?:\s+[A-Za-z][A-Za-z'’-]{1,24}){1,2}\b/gi;

// 3. SURNAME, Given ("CITIZEN, Jane")
const SURNAME_FIRST_RE = /\b[A-Z]{2,20},\s*[A-Z][a-z'’-]{1,20}\b/g;

// 4. Unlabelled capitalised name pair ("Jane Citizen") or underscore/hyphen-separated filename pair ("Citizen_Jane", "Citizen-Jane")
const UNLABELLED_PAIR_RE =
  /(?:^|[^A-Za-z0-9])([A-Z][a-z'’-]{1,24})[ _-]+([A-Z][a-z'’-]{1,24})(?=$|[^A-Za-z0-9])/g;

// Common non-person capitalised bigrams to avoid false positives on standalone prose
const NON_NAME_WORDS = new Set([
  'WA', 'Health', 'Paperclip', 'Cloud', 'Hetzner', 'Execution', 'Policy',
  'Tool', 'Gateway', 'Needs', 'Josh', 'Perth', 'Western', 'Australia',
  'North', 'South', 'East', 'West', 'Mental', 'Unit', 'Ward', 'Flow',
  'Psych', 'Sift', 'Caring', 'Contacts', 'Edge', 'Hub', 'Local', 'Host',
  'Node', 'Service', 'Worker', 'Guard', 'Proxy', 'Lease', 'Sidecar',
  'Orphan', 'Reconciler', 'Modern', 'Standby', 'Telegram', 'Crosswalk',
  'Supermemory', 'Notion', 'GitHub', 'Pull', 'Request', 'Claude', 'Codex',
  'Gemini', 'OpenClaw', 'Hermes', 'Monday', 'Tuesday', 'Wednesday',
  'Thursday', 'Friday', 'Saturday', 'Sunday', 'January', 'February',
  'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December', 'Form', 'Act', 'Review', 'Approved',
  'Status', 'Done', 'Todo', 'Backlog', 'Blocked', 'Urgent', 'Normal',
  'Clinical', 'Summary', 'Discharge', 'Referral', 'Triage', 'Note',
]);

// --- Strict store_send patterns ---
const STORE_SEND_PATTERNS = [
  { id: 'labelled_umrn_mrn', re: /\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#_-]?\s*[A-Z]?\d{5,10}\b/gi },
  { id: 'medicare_number', re: /\bmedicare(?:\s*(?:no\.?|num|number|#|id|card))?\s*[:#-]?\s*[2-6]\d{3}[\s-]?\d{5}[\s-]?\d(?:[\s/-]?\d)?\b/gi },
  { id: 'ihi_number', re: /\b(?:IHI\s*(?:no\.?|number|#)?\s*[:#-]?\s*)?800360(?:[\s-]?\d{4}){2}[\s-]?\d{2}\b/gi },
  { id: 'ndis_id', re: /\bNDIS\s*(?:participant\s*)?(?:no\.?|number|id|#)?\s*[:#-]?\s*\d{9}\b/gi },
  { id: 'dva_id', re: /\bDVA\s*(?:(?:file|card)\s*)?(?:no\.?|number|id|#)?\s*[:#-]?\s*[A-Z]{1,2}\d{5,8}[A-Z]?\b/gi },
  { id: 'mha_patient_id', re: /\bMHA\s*(?:order\s+ref|order\s+no\.?|order\s+number|id|no\.?|number|order|ref)\s*[:#-]?\s*[A-Z0-9-]{4,14}\b/gi },
];

const CLINICAL_DETAIL_RE =
  /\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\s+state\s+exam|risk\s+assessment|triage\s+note|discharge\s+summary|referral\s+letter)\b/i;
const WA_HEALTH_TEXT_RE = /\b(?:wa\s+health|health\.wa\.gov\.au)\b/i;

const DOB_RE =
  /\b(?:DOB|D\.O\.B\.?|date\s+of\s+birth)\s*[:#-]?\s*(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/i;

// --- Secret token patterns ---
const SECRET_PLACEHOLDER_RE =
  /^(?:\[REDACTED(?::[^\]]+)?\]|\[[^\]]{0,}removed\]|<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\}|\$[A-Za-z_][A-Za-z0-9_]{0,}|%[A-Za-z_][A-Za-z0-9_]{0,}%|(?:your|example|placeholder|replace|insert|changeme|redacted|dummy|sample|fake|test)(?:[-_ ].{0,})?|password|passwd|token|api[-_]?key|secret|xxx+|\*+|\.+|•+)$/i;
const SECRET_REFERENCE_VALUE_RE =
  /^(?:(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|env|secrets|vars|config|settings|self|this|ctx|context|req|request|args|options|opts|params)\b[.[(]|[A-Za-z_$][\w$.]{0,}\()|^(?:loaded|stored|read|fetched|managed|configured|resolved|sourced|injected|retrieved|pulled|kept|held|saved|defined|set|provided)_(?:from|in|by|via|at|into|on)_/i;
const SECRET_STORE_REF_RE =
  /^(?:op:\/\/.+|[A-Za-z][\w.-]{0,}(?:\/[A-Za-z][\w.-]{0,}){0,}\/[A-Z][A-Z0-9]{0,}(?:_[A-Z0-9]+)+)$/;
const NON_SECRET_ASSIGN_NAME_RE =
  /(?:^|[_-])(?:page|next|prev|previous|cursor|continuation|sync|resume|csrf|xsrf|max|min|num|count)[_-]?token$/i;

function unquoteSecretValue(raw) {
  return (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
    ? raw.slice(1, -1)
    : raw;
}

// Plain words joined by _ or - ("refreshed", "none-configured") are prose, not credentials.
function hasSecretEntropyShape(val) {
  return (
    /\d/.test(val) ||
    /[^A-Za-z0-9_\s-]/.test(val) ||
    (/[a-z]/.test(val) && /[A-Z]/.test(val)) ||
    // Long unseparated run ("correcthorsebatterystaple") is a passphrase, not prose.
    (val.length >= 16 && !/[\s_-]/.test(val))
  );
}

function isSecretAssignmentMatch(m, text) {
  // Recover the full variable name (any length) by scanning back from the keyword: keeps the regex linear.
  let nameStart = m.index;
  while (nameStart > 0 && /[A-Za-z0-9_-]/.test(text[nameStart - 1])) nameStart -= 1;
  if (NON_SECRET_ASSIGN_NAME_RE.test(text.slice(nameStart, m.index + m[1].length))) return false;
  const raw = m[2];
  // Prose that quotes a label with its separator (e.g. `"password:" lines and "token:"`) closes the quote right after `:`/`=`.
  const quote = raw[0] === '"' || raw[0] === "'" ? raw[0] : '';
  if (quote && nameStart > 0 && text[nameStart - 1] === quote) {
    const sepAndQuote = m[0].slice(m[1].length, m[1].length + 2);
    if (sepAndQuote === `:${quote}` || sepAndQuote === `=${quote}`) return false;
  }
  const val = unquoteSecretValue(raw);
  return (
    val.length >= 8 &&
    hasSecretEntropyShape(val) &&
    !SECRET_PLACEHOLDER_RE.test(val) &&
    !SECRET_REFERENCE_VALUE_RE.test(val) &&
    !SECRET_STORE_REF_RE.test(val)
  );
}

const SECRET_PATTERNS = [
  { id: 'openai_or_anthropic_key', re: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g },
  { id: 'supermemory_key', re: /sm_[A-Za-z0-9_-]{20,}/g },
  { id: 'github_token', re: /gh[pousr]_[A-Za-z0-9_]{20,}/g },
  { id: 'github_fine_grained_pat', re: /github_pat_[A-Za-z0-9_]{20,}/g },
  { id: 'slack_token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'slack_app_token', re: /xapp-[A-Za-z0-9-]{10,}/g },
  { id: 'aws_access_key', re: /(?:AKIA|ASIA)[A-Z0-9]{16}/g },
  { id: 'google_api_key', re: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'onepassword_service_account', re: /ops_[A-Za-z0-9_+/=-]{40,}/g },
  { id: 'supabase_secret_key', re: /sb_secret_[A-Za-z0-9_-]{16,}/g },
  { id: 'stripe_key', re: /(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { id: 'gitlab_pat', re: /glpat-[A-Za-z0-9_-]{20,}/g },
  { id: 'huggingface_token', re: /hf_[A-Za-z0-9]{20,}/g },
  { id: 'npm_token', re: /npm_[A-Za-z0-9]{30,}/g },
  { id: 'pypi_token', re: /pypi-[A-Za-z0-9_-]{30,}/g },
  { id: 'paperclip_api_key', re: /\bpcp_[A-Za-z0-9_-]{6,}\b/g },
  { id: 'pem_private_key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { id: 'cli_secret_flag', re: /--(?:password|passwd|token|api[-_]?key|access[-_]?token|auth[-_]?token|secret|client[-_]?secret|private[-_]?key)(?:\s*=\s*|\s+)[^\s,;'"`<>]{6,}/gi },
  {
    id: 'secret_assignment',
    re: /((?:api[_-]?key|access[_-]?key[_-]?id|secret[_-]?access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|pwd|secret|client[_-]?secret|private[_-]?key))["']?[ \t]*[:=][ \t]*("(?:[^"\\\n]|\\.){0,}"|'(?:[^'\\\n]|\\.){0,}'|[^\s,;"'`<>]+)/gi,
    keep: isSecretAssignmentMatch,
  },
];

export function normalizeForScan(text) {
  return String(text ?? '').replace(ZERO_WIDTH_RE, '');
}

const EXPLICIT_NAME_KEYS = new Set([
  'patient', 'patientname', 'patient_name', 'name', 'surname', 'givenname', 'given_name', 'client', 'pt',
]);
const EXPLICIT_UMRN_KEYS = new Set(['umrn', 'mrn', 'urn']);

/**
 * Flatten any JSON payload into a list of labelled strings so cross-field
 * combinations like { title: "Jane Citizen", body: "UMRN A1234567" } are
 * evaluated together as one payload.
 */
export function collectPayloadText(value, keyPath = [], out = []) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const str = String(value);
    const lastKey = keyPath.length ? String(keyPath[keyPath.length - 1]) : '';
    const normKey = lastKey.toLowerCase();
    if (EXPLICIT_NAME_KEYS.has(normKey)) {
      out.push(`patient: ${str}`);
    } else if (EXPLICIT_UMRN_KEYS.has(normKey)) {
      out.push(`UMRN: ${str}`);
    } else {
      out.push(str);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectPayloadText(value[i], keyPath, out);
    }
    return out;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      collectPayloadText(v, [...keyPath, k], out);
    }
    return out;
  }
  return out;
}

// Admin comments carry UUID-shaped ids (run, issue, company, request) and JOSA-nnn task ids. A UUID segment such as
// "a1234567" looks like a bare UMRN (letter + 7 digits), so those two shapes are removed before the BARE check only.
// Any 8-4-4-4-12 hex token is treated as a UUID, including nil/non-RFC ids, EXCEPT one whose first group is itself
// UMRN-shaped (letter A-F + 7 digits) and which is not a real RFC 4122/9562 UUID (version 1-8, variant 8-b): that is how
// a bare UMRN could be hidden ("A1234567-0000-0000-0000-000000000000"), so it stays visible to the bare check.
// Paperclip's own ids are RFC v4/v7, so they are still exempt. The labelled check still sees the full text.
const UUID_RE = /(?<![a-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![a-z0-9])/gi;
const RFC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UMRN_SHAPED_GROUP_RE = /^[a-f]\d{7}-/i;
export function stripUuidIds(text) {
  return text.replace(UUID_RE, (id) => (UMRN_SHAPED_GROUP_RE.test(id) && !RFC_UUID_RE.test(id) ? id : ' '));
}
const JOSA_ID_RE = /\bJOSA-\d{1,6}\b/g;
// A short git commit id (letter + 7 digits) is NOT exempted: it cannot be told apart from a real lowercase UMRN next to a
// name, so it stays blocked (review of PR 112). Write commit ids with more than 8 characters or in a code field.
// A lowercase letter+7-digit token straight after a git word ("merge e6836968", "commit: a1234567", "head e6836968")
// is a short commit id, not a UMRN. Only that exact shape is dropped. An uppercase token, or one with no git word
// before it, still counts, and a labelled UMRN ("UMRN a1234567") is checked separately and never dropped.
const GIT_SHA_CUE_RE = /\b(?:commit|commits|committed|merge|merged|sha|sha1|head|hash|rev|revision)(?:[ \t]+(?:commit|id|as|is|at|to))?[ \t]*[:#=@]?[ \t]*([A-Za-z]\d{7})(?![A-Za-z0-9])/gi;
function stripGitShaIds(text) {
  return text.replace(GIT_SHA_CUE_RE, (whole, id) => (/^[a-f]\d{7}$/.test(id) ? whole.slice(0, whole.length - id.length) + ' ' : whole));
}

function hasUmrnSignal(rawText) {
  const text = stripGitShaIds(rawText);
  BARE_UMRN_RE.lastIndex = 0;
  LABELLED_UMRN_RE.lastIndex = 0;
  // Union, never narrower: the 291 behaviour (every UUID-shaped token stripped) OR the stricter text that keeps a
  // UMRN-headed non-RFC token. Either one finding a bare UMRN is a signal (review of PR 301).
  const allStripped = text.replace(UUID_RE, ' ').replace(JOSA_ID_RE, ' ');
  const strict = stripUuidIds(text).replace(JOSA_ID_RE, ' ');
  if (BARE_UMRN_RE.test(allStripped)) return true;
  BARE_UMRN_RE.lastIndex = 0;
  return BARE_UMRN_RE.test(strict) || LABELLED_UMRN_RE.test(rawText);
}

// 5. Filename-style tokens carrying a UMRN plus two or more word segments in any case
//    ("referral-jane-citizen-A1234567.pdf", "citizen_jane_A1234567"). Generic document words are ignored.
const FILENAME_TOKEN_RE = /[A-Za-z0-9]+(?:[_.-][A-Za-z0-9]+){2,}/g;
const FILENAME_GENERIC_WORDS = new Set([
  'referral', 'letter', 'scan', 'scanned', 'pdf', 'doc', 'docx', 'txt', 'jpg', 'jpeg', 'png', 'tif', 'tiff',
  'report', 'form', 'copy', 'final', 'draft', 'umrn', 'mrn', 'urn', 'discharge', 'summary', 'note', 'notes',
  'clinical', 'review', 'mha', 'mental', 'health', 'wa', 'ward', 'unit', 'admission', 'transfer', 'result',
  'results', 'path', 'pathology', 'bloods', 'ecg', 'xray', 'ct', 'mri', 'v1', 'v2', 'v3', 'signed', 'updated',
  'new', 'old', 'attachment', 'file', 'image', 'page', 'pages', 'eform', 'email', 'msg', 'eml', 'html', 'xlsx', 'csv',
]);
function hasFilenameNameSignal(text) {
  FILENAME_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = FILENAME_TOKEN_RE.exec(text)) !== null) {
    const token = m[0];
    const parts = token.split(/[_.-]+/);
    const hasUmrn = parts.some((p) => /^[A-Za-z]\d{7}$/.test(p) || /^\d{6,8}$/.test(p));
    if (!hasUmrn) continue;
    const words = parts.filter(
      (p) => /^[A-Za-zÀ-ɏ']{2,24}$/.test(p) && !FILENAME_GENERIC_WORDS.has(p.toLowerCase())
        && !NON_NAME_WORDS.has(p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()),
    );
    if (words.length >= 2) return true;
  }
  return false;
}

function hasNameSignal(text) {
  LABELLED_NAME_RE.lastIndex = 0;
  for (const match of text.matchAll(LABELLED_NAME_RE)) {
    RE_TOOL_LIST_HEADING_RE.lastIndex = match.index;
    if (!RE_TOOL_LIST_HEADING_RE.test(text)) return 'labelled_name';
  }

  TITLED_NAME_RE.lastIndex = 0;
  if (TITLED_NAME_RE.test(text)) return 'titled_name';

  SURNAME_FIRST_RE.lastIndex = 0;
  if (SURNAME_FIRST_RE.test(text)) return 'surname_first_name';

  if (hasFilenameNameSignal(text)) return 'filename_name_pair';

  UNLABELLED_PAIR_RE.lastIndex = 0;
  let m;
  while ((m = UNLABELLED_PAIR_RE.exec(text)) !== null) {
    const first = m[1];
    const second = m[2];
    if (!NON_NAME_WORDS.has(first) && !NON_NAME_WORDS.has(second)) {
      return 'unlabelled_name_pair';
    }
  }
  return null;
}

/**
 * Evaluate Option A `paperclip` PHI tier on a payload (string or JSON object).
 * Routes through the canonical ai-rules core filter (`checkObjectCoreContent`)
 * while keeping local heuristics in force (tighten-only: blocked if either
 * the canonical filter or the local check blocks). Fails closed on canonical
 * filter errors or malformed verdicts.
 */
export function checkPaperclipPhi(payload, { canonicalCheck = checkObjectCoreContent } = {}) {
  let canonical;
  try {
    canonical = canonicalCheck(payload ?? '');
  } catch {
    canonical = { blocked: true, reasons: ['canonical_filter_error'] };
  }
  if (canonical === null || typeof canonical !== 'object' || typeof canonical.blocked !== 'boolean') {
    canonical = { blocked: true, reasons: ['canonical_filter_malformed'] };
  }
  const canonicalBlocked = canonical.blocked;
  const canonicalReasons = Array.isArray(canonical.reasons)
    ? canonical.reasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];

  const joined = normalizeForScan(
    typeof payload === 'string' ? payload : collectPayloadText(payload).join('\n'),
  );
  const hasText = Boolean(joined.trim());
  const umrn = hasText && hasUmrnSignal(joined);
  const nameKind = hasText ? hasNameSignal(joined) : null;
  const localBlocked = Boolean(umrn && nameKind);

  if (localBlocked || canonicalBlocked) {
    const reasons = [];
    if (localBlocked) reasons.push(`umrn_and_${nameKind}`);
    if (canonicalBlocked) {
      if (!localBlocked) {
        reasons.push(...(canonicalReasons.length ? canonicalReasons : ['canonical_filter_blocked']));
      } else {
        for (const r of canonicalReasons) {
          if (r !== 'paperclip_umrn_and_name') reasons.push(r);
        }
      }
    }
    return {
      blocked: true,
      tier: 'paperclip',
      reasons: [...new Set(reasons)],
    };
  }
  return { blocked: false, tier: 'paperclip', reasons: [] };
}

/**
 * Detect provider secrets, Paperclip API keys, PEM keys, CLI secret flags, or labelled secret assignments.
 */
export function checkSecrets(payload) {
  const joined = normalizeForScan(
    typeof payload === 'string' ? payload : collectPayloadText(payload).join('\n'),
  );
  const reasons = [];
  for (const { id, re, keep } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (!keep) {
      if (re.test(joined)) reasons.push(id);
    } else {
      for (const m of joined.matchAll(re)) {
        if (keep(m, joined)) {
          reasons.push(id);
          break;
        }
      }
    }
  }
  return {
    blocked: reasons.length > 0,
    reasons,
  };
}

// Clinical words alone don't hold a message: something in it must also point at a person. The name rules above decide
// what a likely name is; this is the wider "could be a person" test, used only beside clinical words. It holds on any
// capitalised word that isn't a listed ordinary, clinical, medicine or place word ("Jane was admitted", "JC admitted"),
// initials, a hospital-style number, a birth date, or an unlisted word straight before "was admitted" and the like.
const ORDINARY_WORDS = new Set(`
a about access act action active add added adding after agent agents alert alerts all also an and any app are as ask at audit
australia australian automation backlog backup be because been before block blocked blocks both build but by call can case
caring change changed changes check checked checklist checks claude clean clear close closed code codex comment comments
complete completed config contacts copy could create created cron current daily data date deploy did do doc docs document
documents does done draft drafts edge either error errors every example failed file files filter finish finished fix fixed
flow for form found friday from full gateway gemini get github guard guide guideline guidelines guides had has have health
help here hermes hold hub if implementation important in index info into is issue it item items its job keep last later
library link links list local log look make many mental message messages missing monday more most must need needed needs new
next no none normal not note notes notion now of off old on once one only open or orders other our out owner page paperclip
pass passed paused pending perth plan please policy prepare process progress project proposed protocol proxy psych published
question questions queue read ready reason recommendation reference reminder remove rename repair replace report reports
request requested research result results review reviewed reviews rewrite rule rules run same saturday search section see
send sent service services set short should show sift since so some source sources start started status step still stop
subject such summaries summary sunday table task tasks telegram template templates test tests text than that the their them
then there these they thing this those through thursday title to today todo tomorrow topic true tuesday under unit until
update updated updates urgent use used using version ward was we wednesday week weekly were western what when where whether
which while who why with work worker works would write yes yesterday you your
january february march july september october november december
admission admissions admitted adult adults antidepressant antipsychotic antipsychotics assessment assessments bipolar blood
care clinic clinical clinician clinicians community consumer consumers criteria delirium dementia depot depression diagnosed
diagnosis diagnostic discharge discharged disorder dosage dose doses doctor doctors dosing drug drugs emergency exam
hospital hospitals inpatient inpatients involuntary letter letters level levels mania medication medications medicine medicines
mood monitoring nurse nurses nursing outpatient outpatients patient patients people person persons prescribed prescribing
prescription psychiatric psychiatrist psychiatrists psychiatry psychosis psychotic referral referrals relapse risk
schizophrenia screening side effects staff state suicidal suicide symptoms toxicity treatment triage voluntary
aripiprazole clozapine diazepam haloperidol lamotrigine lithium lorazepam olanzapine paliperidone quetiapine risperidone
sertraline valproate ziprasidone
adhd api awst cbt ci cto dsm ecg ect ed fbc gp icd icu josa mha mse nsw ocr pbs pc pdf pr prs ptsd qa qld rag sa tga ui url
vm wa
`.trim().split(/\s+/));
// Listed words that are also given names or surnames: they still count as a person straight before "was admitted".
const ALSO_NAMES = new Set(['claude', 'gemini', 'hermes', 'link', 'page', 'perth', 'ward']);
const LOOSE_WORD_RE = /\p{L}[\p{L}\p{M}'’]*/gu;
const INITIALS_RE = /(?<!\p{L})\p{Lu}\.[ \t]*\p{Lu}(?!\p{L})/u;
const BIRTH_WORD_RE = /\b(?:d\.?o\.?b|birth\s*dates?|date\s+of\s+birth|born)\b/i;
const HOSPITAL_STYLE_NUMBER_RE = /(?<![A-Za-z0-9])(?:[A-Za-z]{1,2}[ -]?)?\d(?:[ -]?\d){5,}(?![A-Za-z0-9])/;
const PERSON_EVENT_RE =
  /(\p{L}[\p{L}\p{M}'’]*)[\s,]+(?:(?:is|was|were|has|had|been|being|got|who|now|re-?|recently|previously|newly)[\s,]+){0,4}(?:admitted|readmitted|diagnosed|discharged|prescribed|involuntary|suicidal|psychotic)\b/giu;
// Words a name often follows ("for jane citizen"), used with the start of a line or phrase to spot a lower-case pair.
const NAME_FOLLOWS = new Set(`re regarding about for of with from to and by saw see admit admitted discharged diagnosed
prescribed reviewed review patient patients pt client`.split(/\s+/));
export function hasPossiblePatientSignal(text) {
  const ordinary = (word) => ORDINARY_WORDS.has(word.toLowerCase());
  const numbers = stripGitShaIds(stripUuidIds(text)).replace(JOSA_ID_RE, ' ');
  if (hasUmrnSignal(text) || HOSPITAL_STYLE_NUMBER_RE.test(numbers)) return true;
  if (BIRTH_WORD_RE.test(text) || INITIALS_RE.test(text)) return true;
  let prev = null;
  let opens = false; // the previous word sits where a name usually starts
  for (const m of text.matchAll(LOOSE_WORD_RE)) {
    const word = m[0];
    const unlisted = !ordinary(word);
    if (unlisted && /^\p{Lu}/u.test(word)) return true;
    const gap = prev ? text.slice(prev.end, m.index) : '';
    if (prev && opens && prev.unlisted && unlisted && /^[ \t_]+$/.test(gap)) return true;
    opens = !prev || /[^\s_]|\n/.test(gap) || NAME_FOLLOWS.has(prev.lower);
    prev = { end: m.index + word.length, lower: word.toLowerCase(), unlisted };
  }
  for (const m of text.matchAll(PERSON_EVENT_RE)) {
    if (!ordinary(m[1]) || ALSO_NAMES.has(m[1].toLowerCase())) return true;
  }
  return false;
}

/**
 * Strict `store_send` egress check for anything leaving Paperclip
 * (e.g. 08:30 AWST Telegram digest, Notion, Crosswalk).
 */
export function checkStoreSendEgress(text) {
  const norm = normalizeForScan(text);
  const reasons = [];

  const phi = checkPaperclipPhi(norm);
  if (phi.blocked) reasons.push(...phi.reasons);

  for (const { id, re } of STORE_SEND_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(norm)) reasons.push(id);
  }

  const nameKind = hasNameSignal(norm);
  if (nameKind && DOB_RE.test(norm)) reasons.push('name_plus_dob');
  if (nameKind && CLINICAL_DETAIL_RE.test(norm)) reasons.push('name_plus_clinical_detail');
  if (WA_HEALTH_TEXT_RE.test(norm) || (CLINICAL_DETAIL_RE.test(norm) && (nameKind || hasPossiblePatientSignal(norm)))) {
    reasons.push('wa_health_or_clinical_prose');
  }

  return {
    blocked: reasons.length > 0,
    reasons: [...new Set(reasons)],
  };
}

export const STORE_SEND_REDACTION_STUB = '[WA Health summary redacted — open in Paperclip UI]';

export function redactForStoreSend(text) {
  if (!text) return '';
  const res = checkStoreSendEgress(text);
  if (res.blocked) return STORE_SEND_REDACTION_STUB;
  return String(text);
}

// Item 8: Explicit server-side allowlist of Josh's own agents (never inferred from caller-supplied headers/UA/args).
export const OWN_AGENT_ALLOWLIST = Object.freeze([
  'antigravity',
  'antigravity-local',
  'claude',
  'claude-cli',
  'claude-code',
  'claude-desktop',
  'claude-duet',
  'claude-local',
  'codex',
  'codex-cloud',
  'codex-local',
  'dot',
  'gemini',
  'grok',
  'grok-cli',
  'grokbot',
  'hermes',
  'hermes-cloud',
  'hermes-local',
  'openclaw',
  'openclaw-cloud',
  'openclaw-local',
  'pc-operator',
]);
const OWN_AGENT_ALLOWLIST_SET = new Set(OWN_AGENT_ALLOWLIST);
const TRUSTED_VERIFICATION_METHODS = new Set([
  'bearer_token',
  'oauth_session',
  'cf_access_jwt',
  'upstream_agents_me',
]);
const DENIED_TIERS = new Set(['public', 'free', 'anonymous', 'unlisted', 'search', 'search-only', 'guest', 'external']);

/**
 * Determine whether caller auth proves a verified Josh own-agent route.
 * Never inspects x-edge-client-id, x-agent-name, User-Agent, or tool arguments.
 */
export function classifyItem8Caller(
  callerAuth,
  { allowlist = OWN_AGENT_ALLOWLIST_SET, allowedBoardUserIds = null, nowMs = Date.now() } = {},
) {
  if (!callerAuth || typeof callerAuth !== 'object' || Array.isArray(callerAuth)) {
    return { ownAgent: false, callerId: null, reason: 'missing_auth' };
  }
  if (callerAuth.verified !== true) {
    return { ownAgent: false, callerId: null, reason: 'unverified_caller' };
  }
  const method = typeof callerAuth.verificationMethod === 'string' ? callerAuth.verificationMethod.trim() : '';
  if (!TRUSTED_VERIFICATION_METHODS.has(method)) {
    return { ownAgent: false, callerId: null, reason: 'untrusted_verification_method' };
  }
  if (callerAuth.expired === true) {
    return { ownAgent: false, callerId: null, reason: 'expired_token' };
  }
  if (callerAuth.expiresAt !== undefined && callerAuth.expiresAt !== null) {
    const expMs = typeof callerAuth.expiresAt === 'number'
      ? callerAuth.expiresAt
      : Date.parse(String(callerAuth.expiresAt));
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ownAgent: false, callerId: null, reason: 'expired_token' };
    }
  } else if (callerAuth.nonExpiring !== true) {
    return { ownAgent: false, callerId: null, reason: 'missing_expiry' };
  }
  const tier = typeof callerAuth.tier === 'string' ? callerAuth.tier.trim().toLowerCase() : '';
  if (tier && DENIED_TIERS.has(tier)) {
    return { ownAgent: false, callerId: null, reason: 'denied_tier' };
  }
  const allowedSet = allowlist instanceof Set ? allowlist : new Set(allowlist);
  const agentId = typeof callerAuth.agentId === 'string' ? callerAuth.agentId.trim().toLowerCase() : '';
  if (agentId && allowedSet.has(agentId)) {
    return { ownAgent: true, callerId: agentId, reason: 'allowlisted_own_agent' };
  }
  const role = typeof callerAuth.role === 'string' ? callerAuth.role.trim().toLowerCase() : '';
  const userId = typeof callerAuth.userId === 'string' ? callerAuth.userId.trim() : '';
  if (role === 'board' && userId && allowedBoardUserIds instanceof Set && allowedBoardUserIds.has(userId)) {
    return { ownAgent: true, callerId: `board:${userId}`, reason: 'allowlisted_board_owner' };
  }
  return { ownAgent: false, callerId: agentId || userId || null, reason: 'unlisted_caller' };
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
 */
export function applyItem8RoutePolicy(payload, callerAuth, options = {}) {
  // Switches (Josh #12, 23 Dec 2026, Paperclip has no filter): paperclip_secret_filter and paperclip_privacy_filter act
  // only for a verified own agent. Every other caller keeps the secret block through outbound_secret_filter, a hard
  // line, and the patient checks below, whatever the switches say.
  const caller = classifyItem8Caller(callerAuth, options);
  const secretGuard = paperclipSwitchOn(caller.ownAgent ? 'paperclip_secret_filter' : 'outbound_secret_filter');
  const secretsIn = (value) => (secretGuard ? checkSecrets(value) : { blocked: false, reasons: [] });
  const secretRes = secretsIn(payload);
  if (secretRes.blocked) {
    return { allowed: false, hidden: true, masked: false, outcome: 'blocked_secret', value: null, reasons: secretRes.reasons };
  }
  const phiRes = checkPaperclipPhi(payload);
  const masked = redactObjectPatientData(payload, { maskCore: false });
  const coreReasons = [...new Set([...phiRes.reasons, ...(masked.reasons || [])])];
  if (hasCoreNonPatientReason(coreReasons)) {
    return { allowed: false, hidden: true, masked: false, outcome: 'blocked_core', value: null, reasons: coreReasons };
  }
  if (caller.ownAgent && !paperclipSwitchOn('paperclip_privacy_filter')) {
    return {
      allowed: true,
      hidden: false,
      masked: false,
      outcome: 'pass_filter_off',
      callerId: caller.callerId,
      value: payload,
      reasons: [],
    };
  }
  const hasPatientData = Boolean(phiRes.blocked || masked.blocked || masked.changed);
  if (!hasPatientData) {
    return { allowed: true, hidden: false, masked: false, outcome: 'pass_clean', value: payload, reasons: [] };
  }
  if (!caller.ownAgent) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: 'hidden_unverified_caller',
      callerReason: caller.reason,
      value: null,
      reasons: coreReasons,
    };
  }
  if (masked.blocked || !masked.changed) {
    return { allowed: false, hidden: true, masked: false, outcome: 'blocked_unmaskable', value: null, reasons: coreReasons };
  }
  let value;
  try {
    value = item8MaskWrite(payload, masked, payload).value;
  } catch {
    return { allowed: false, hidden: true, masked: false, outcome: 'blocked_unmaskable', value: null, reasons: coreReasons };
  }
  const postSecret = secretsIn(value);
  const postPhi = checkPaperclipPhi(value);
  if (postSecret.blocked || postPhi.blocked) {
    return {
      allowed: false,
      hidden: true,
      masked: false,
      outcome: 'blocked_unmaskable',
      value: null,
      reasons: [...new Set([...postSecret.reasons, ...postPhi.reasons])],
    };
  }
  return {
    allowed: true,
    hidden: false,
    masked: true,
    outcome: 'masked_own_agent',
    callerId: caller.callerId,
    value,
    reasons: masked.reasons,
  };
}

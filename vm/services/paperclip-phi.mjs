// Shared Paperclip Option A PHI filter, strict store_send egress redaction,
// and secret token detection (Node 24 ESM, zero external deps).

import { existsSync } from 'node:fs';

// Load the canonical filter from the same ./vendor/patient-filter.mjs layout
// as paperclip-guard-proxy.mjs (/opt/paperclip/services/vendor/ on the VM, or
// staged by CI). Fall back to the single tracked copy at pc/worker/vendor/
// only when running from an unstaged repository checkout; fail closed (throw
// on import) if neither exists.
const localVendorUrl = new URL('./vendor/patient-filter.mjs', import.meta.url);
const repoVendorUrl = new URL('../../pc/worker/vendor/patient-filter.mjs', import.meta.url);
const { checkObjectCoreContent } = await import(
  (existsSync(localVendorUrl) ? localVendorUrl : repoVendorUrl).href,
);
if (typeof checkObjectCoreContent !== 'function') {
  throw new Error('Vendored patient-filter.mjs does not export checkObjectCoreContent');
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;

// --- UMRN / MRN patterns (Option A) ---
// Matches bare A1234567 (1 letter + 7 digits) even with underscore/hyphen boundaries (e.g. filenames)
const BARE_UMRN_RE = /(?:^|[^A-Za-z0-9])[A-Za-z]\d{7}(?=$|[^A-Za-z0-9])/g;
const LABELLED_UMRN_RE =
  /\b(?:UMRN|MRN|URN)\s*(?:no\.?|number|#)?\s*[:#_-]?\s*[A-Za-z]?\d{6,8}\b/gi;

// --- Name-like signals for Option A Paperclip tier ---
// 1. Labelled names (case-insensitive, e.g. "patient: jane citizen", "Re: Jane Smith", "From: jane citizen")
const LABELLED_NAME_RE =
  /\b(?:patient(?:\s*name)?|pt|name|client|surname|given\s+name|re|from|dear|attn)\s*[:#-]+\s*[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24}(?:\s+[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24}){1,2}\b/gi;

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
  /\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\s+state\s+exam|risk\s+assessment|triage\s+note|discharge\s+summary|referral\s+letter|wa\s+health|health\.wa\.gov\.au)\b/i;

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
// name, so it stays blocked near one (review of PR 112). See COMMIT_ID_NAME_CHARS for names further away.
function hasUmrnSignal(text) {
  BARE_UMRN_RE.lastIndex = 0;
  LABELLED_UMRN_RE.lastIndex = 0;
  // Union, never narrower: the 291 behaviour (every UUID-shaped token stripped) OR the stricter text that keeps a
  // UMRN-headed non-RFC token. Either one finding a bare UMRN is a signal (review of PR 301).
  const allStripped = text.replace(UUID_RE, ' ').replace(JOSA_ID_RE, ' ');
  const strict = stripUuidIds(text).replace(JOSA_ID_RE, ' ');
  if (BARE_UMRN_RE.test(allStripped)) return true;
  BARE_UMRN_RE.lastIndex = 0;
  return BARE_UMRN_RE.test(strict) || LABELLED_UMRN_RE.test(text);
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
function hasFilenameNameSignal(text, counts) {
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
    if (words.length >= 2 && counts(m.index, token.length)) return true;
  }
  return false;
}

// Git commit ids. A short commit id that is a-f followed by 7 digits ("d6628497") has the shape of a lower-case hospital
// number. When every number in the text has that shape, a possible name counts only within COMMIT_ID_NAME_CHARS of one of
// them, so a long technical note is not refused for two capitalised words elsewhere in it (josh, 22 Dec 2026). The whole
// text still counts, as before, when it mentions a hospital or patient number, a birth date or clinical detail anywhere,
// or when any number is labelled UMRN/MRN/URN, is introduced as a number, record or id, stands alone on a line or in a
// field, sits in a file name, starts with a capital or with any other letter.
const COMMIT_ID_NAME_CHARS = 60;
const COMMIT_ID_RE = /(?<![A-Za-z0-9])[a-f]\d{7}(?![A-Za-z0-9])/g;
const OTHER_BARE_ID_RE = /(?<![A-Za-z0-9])(?![a-f])[A-Za-z]\d{7}(?![A-Za-z0-9])/;
const LONE_ID_RE = /^[^A-Za-z0-9\n]*[a-f]\d{7}[^A-Za-z0-9\n]*$/m;
// "Patient ID:      a1234567", "hospital number on file a1234567", "a1234567 (hospital number)". Any padding is allowed.
// The same labels count on either side of the id, with up to two words between.
const ID_LABEL_WORDS = '(?:hospital|patient|client|record|chart|file|unit|umrn|mrn|urn|u[./]?\\s?r\\.?|hrn|nhi|pid|case|folder|accession|episode|number|num|no|nos|id|ids|identifier|identification|ref|reference)s?';
const INTRODUCED_ID_RE = new RegExp(
  `\\b${ID_LABEL_WORDS}\\b[^A-Za-z0-9]*(?:[A-Za-z]{1,20}[^A-Za-z0-9]+){0,2}[a-f]\\d{7}(?![A-Za-z0-9])`
    + `|(?<![A-Za-z0-9])[a-f]\\d{7}[^A-Za-z0-9]+(?:[A-Za-z]{1,20}[^A-Za-z0-9]+){0,2}${ID_LABEL_WORDS}\\b`,
  'i',
);
// Words for a hospital number anywhere in the text, however far from the id ("Hospital number for the current admission: ...").
const HOSPITAL_NUMBER_WORDS_RE =
  /\b(?:hospitals?|umrns?|mrns?|urns?|(?:medical|unit)[^A-Za-z0-9]+(?:record|number|no)s?|(?:patient|client|record|chart|admission|episode)(?:['’]?s)?[^A-Za-z0-9]+(?:record[^A-Za-z0-9]+)?(?:id|identifier|identification|number|num|no|file|record|chart|reference|ref)s?)\b/i;
const FILENAME_ID_RE = /[A-Za-z0-9][_.-][a-f]\d{7}(?![A-Za-z0-9])|(?<![A-Za-z0-9])[a-f]\d{7}[_.-][A-Za-z0-9]/;
// The match can end inside an accented word ("Contact Zo|ë Citizen"), so the rest of that word comes first.
const NAME_WORDS_AFTER_RE = /^[\p{L}\p{M}'’-]{0,24}(?:[ _-]{1,3}\p{Lu}[\p{L}\p{M}'’-]{0,24}){0,3}/u;
// The match may begin with the separator in front of its first word, so that one character is allowed for at the end.
const NAME_WORDS_BEFORE_RE = /((?:(?<![\p{L}\d])\p{Lu}[\p{L}\p{M}'’-]{0,24}[ _-]{0,3}){1,3})[\p{Lu} _-]?$/u;
// Names the plain pair misses ("Jane O'Brien", "Jane McDonald", "Zoë Citizen"). Used only once a commit id has narrowed the check.
const WIDE_NAME = "(?:\\p{Lu}['’]|Ma?c)?\\p{Lu}[\\p{Ll}\\p{M}'’-]{1,24}";
const WIDE_PAIR_RE = new RegExp(`(?<![\\p{L}\\d])(${WIDE_NAME})[ _-]{1,3}(${WIDE_NAME})(?![\\p{L}\\d])`, 'gu');
// The distance rule is for technical notes only: the text must name git or code work, and must hold no everyday word for a
// person's care, age or birth. Anything clinical or unclear keeps the whole-text check (review of PR 393).
const TECHNICAL_NOTE_RE =
  /\b(?:git(?:hub)?|commit(?:s|ted)?|merged?\s+(?:PRs?|into|to|main)|rebased?|PRs?\s*#?\d+|pull\s+requests?|repo(?:s|sitory|sitories)?|(?:head|base|feature)\s+(?:sha|commit|branch)|npm|[\w-]{1,60}\.(?:mjs|js|ts|tsx|py|sh|ps1|json|ya?ml|sql))\b/i;
const CARE_WORDS_RE = new RegExp(
  '(?<![A-Za-z])(?:' + [
    'born', 'births?', 'birth\\s*(?:date|day)', 'd\\.?\\s?o\\.?\\s?b', 'age[sd]?', 'year[s\\s-]*old', '\\d{1,3}\\s{0,3}(?:yo|y/o|yrs?)', 'gender', 'pronouns?',
    'patients?(?![\\s_-]*(?:filter|data|detail|identif|info|safety|check|privacy|content|name|text|record|word|rule))', 'inpatients?', 'outpatients?', 'clients?\\s+(?:is|was|has|had|reports?|states?|denie[sd])',
    'ward(?![\\s_-]*flow)', 'bed\\s*\\d+', 'admi(?:t|ts|tted|tting|ssions?)', 'discharg(?:e|es|ed|ing)', 'transferred', 'clinics?', 'clinicians?', 'doctors?', 'nurses?', 'nursing', 'GP', 'registrar', 'consultant', 'psychiatrists?', 'psychologists?', 'psychiatric', 'case\\s*(?:manager|worker)s?', 'carers?', 'next\\s+of\\s+kin', 'mother', 'father', 'wife', 'husband', 'daughter', 'son', 'sister', 'brother',
    'was\\s+seen', 'seen\\s+(?:by|in|at|on|for|today|yesterday)', 'appointments?', 'referr(?:al|als|ed)', 'follow[\\s-]*up\\s+(?:with|in|at)', 'present(?:s|ed|ing)\\s+(?:with|to|complaint)', 'complain(?:s|ed|ing)\\s+of', 'consultation',
    'diagnos(?:is|es|ed|e)', 'dx', 'hx', 'rx', 'symptoms?', 'medications?', 'medicines?', 'meds', 'prescri(?:be|bes|bed|bing|ption|ptions)', 'dos(?:e|es|age)', '\\d{1,6}\\s{0,3}(?:mg|mcg|ml|mmol)', 'tablets?', 'injections?', 'depot', 'treatments?', 'treated', 'therap(?:y|ies|ist)', 'allerg(?:y|ies|ic)', 'bloods?', 'pathology', 'x-?ray', 'ECG', 'MRI', 'surgery', 'operation\\s+on', 'procedure\\s+on',
    'depress(?:ed|ion|ive)', 'anxi(?:ety|ous)', 'mani[ac]c?', 'hypomani[ac]c?', 'psychos[ie]s', 'psychotic', 'schizo\\w+', 'bipolar', 'delusions?', 'hallucinat\\w+', 'paranoi[ad]', 'self[\\s-]*harm\\w*', 'overdos(?:e|es|ed)', 'suicid\\w+', 'dementia', 'autis\\w+', 'adhd', 'ptsd', 'eating\\s+disorder', 'substance', 'alcohol', 'pregnan\\w+', 'postnatal', 'perinatal', 'pain', 'illness', 'relapse[ds]?', 'mood', 'sleep(?:s|ing)\\s', 'insomnia',
    'she', 'hers?', 'he\\s+(?:feels|felt|reports|reported|denie[sd]|takes|took|lives|lived|presented|appear(?:s|ed)|remains|became|has\\s+been|(?:is|was)\\s+(?:not|very|in|at))', 'injur\\w+', 'family', 'scripts?\\s+(?:written|for)', 'voices', 'feel(?:s|ing)\\s+(?:low|unsafe|hopeless|sad|worse|better|unwell|sick)', 'hopeless', 'tearful', 'unsafe', 'not\\s+eating', 'harm\\s+to', 'end(?:ing)?\\s+(?:my|their)\\s+life',
    'lives\\s+(?:alone|with|at|in)', 'interpreter\\s+(?:needed|required)', 'wheelchair', 'hostel', 'homeless', 'cannabis', 'drinks\\s+heavily', 'fever', 'cough', 'asthma', 'epilep\\w+', 'diabet\\w+', 'cancer', 'fractur\\w+', 'broken\\s+(?:hip|leg|arm|wrist|ankle)', 'seizures?', 'stroke', 'infection', 'vaccinat\\w+', 'weigh(?:t|s)\\s+\\d{1,3}', '\\d{1,3}\\s?kg',
    'involuntary', 'mental\\s+(?:health\\s+act|state)', 'detained', 'MHA', 'CTO', 'medicare', 'emergency\\s+department', 'ED',
    'clozapine|lithium|olanzapine|risperidone|paliperidone|quetiapine|aripiprazole|haloperidol|valproate|lamotrigine|sertraline|fluoxetine|escitalopram|venlafaxine|mirtazapine|diazepam|lorazepam|methadone|buprenorphine',
  ].join('|') + ')(?![A-Za-z])|(?<!\\d)(?:0?[1-9]|[12]\\d|3[01])[/.-](?:0?[1-9]|1[0-2])[/.-](?:19)?\\d{2}(?!\\d)|(?<!\\d)19\\d\\d(?!\\d)',
  'i',
);
// Field names count too: {"dateOfBirth": ...}, {"presenting_problem": ...}, as real fields or as labels inside pasted text.
const CARE_FIELD_RE = /\b(?:birth|dob|age|sex|gender|patient|diagnos[ei]s|medications?|allerg(?:y|ies)|symptoms?|problem|complaint|history|mental state|ward|bed|admission|admitted|discharge|treatment|clinician|consultant|doctor|referral|referrer|clinical)\b/i;
const FIELD_LABEL_RE = /(?<![A-Za-z])[A-Za-z][A-Za-z ]{0,40}(?=\\*["']?\s{0,3}[:=])/g;
const splitWords = (value) => normalizeForScan(value).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
function hasCareWords(text) {
  const words = splitWords(text);
  return CARE_WORDS_RE.test(text) || CARE_WORDS_RE.test(words)
    || (words.match(FIELD_LABEL_RE) ?? []).some((label) => CARE_FIELD_RE.test(label));
}
function hasCareField(value) {
  if (Array.isArray(value)) return value.some(hasCareField);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, inner]) => CARE_FIELD_RE.test(splitWords(key)) || hasCareField(inner));
}
// Any other label in front of the id ("UR: a1234567", "hrn=a1234567") counts as a record number unless it names a commit.
// The same goes for a field that holds the id, unless it is an ordinary text field.
const COMMIT_LABEL_RE = /\b(?:commits?|sha|head|base|hash|rev|revision|version|build|merged?|main|branch|live|deployed|tip|parent|git|from|to|at|now)$/i;
const TEXT_FIELD_RE = /^(?:title|body|text|content|contents|comment|comments|description|message|messages|note|notes|summary|details?|reason|prompt|instructions|markdown|result|output|reply|params|arguments|args|input)$/i;
// Whitespace, quotes and brackets may stand between the label, its ":" (or "=", "#", "|", "→") and the id, in any amount.
const LABELLED_ID_RE = /(?:[:=#|→>]|\s[-–—]|(?<![\s\\"'*`([{])[^\S\t]*\t)[\s\\"'*`([{]*[a-f]\d{7}(?![A-Za-z0-9])/g;
// A short capital label needs no punctuation: "CRN a1234567".
const CAPITAL_LABEL_RE = /(?<![A-Za-z])(?!(?:SHA|HEAD|PR|CI)\s)[A-Z]{2,6}\.?\s+[a-f]\d{7}(?![A-Za-z0-9])/;
const LABEL_PADDING_RE = /[\s\\"'*`)\]}:=#|→>–—-]/;
function hasLabelledId(words) {
  if (INTRODUCED_ID_RE.test(words) || HOSPITAL_NUMBER_WORDS_RE.test(words) || CAPITAL_LABEL_RE.test(words)) return true;
  for (const { index } of words.matchAll(LABELLED_ID_RE)) {
    let end = index;
    while (end > 0 && LABEL_PADDING_RE.test(words[end - 1])) end -= 1;
    const label = /[A-Za-z][A-Za-z./ ]*$/.exec(words.slice(Math.max(0, end - 40), end))?.[0];
    if (label && !COMMIT_LABEL_RE.test(label)) return true;
  }
  return false;
}
function hasIdField(value, key = '') {
  if (Array.isArray(value)) return value.some((item) => hasIdField(item, key));
  if (value !== null && typeof value === 'object') return Object.entries(value).some(([name, inner]) => hasIdField(inner, name));
  return typeof value === 'string' && key !== '' && normalizeForScan(value).search(COMMIT_ID_RE) !== -1
    && !TEXT_FIELD_RE.test(key) && !COMMIT_LABEL_RE.test(splitWords(key));
}
// Start positions of the commit ids, or null when a possible name anywhere in the text still counts.
function commitIdStarts(text) {
  const bare = stripUuidIds(text);
  LABELLED_UMRN_RE.lastIndex = 0;
  if (LABELLED_UMRN_RE.test(text) || OTHER_BARE_ID_RE.test(bare) || LONE_ID_RE.test(text)
    || hasLabelledId(text) || hasLabelledId(splitWords(text)) || FILENAME_ID_RE.test(bare)
    || CLINICAL_DETAIL_RE.test(text) || hasCareWords(text) || !TECHNICAL_NOTE_RE.test(text)) return null;
  return [...text.matchAll(COMMIT_ID_RE)].map((m) => m.index);
}
// `commitIds` narrows the name-and-number check only. A name beside a birth date or clinical detail counts anywhere.
function hasNameSignal(text, commitIds = null) {
  // Commit ids are sorted: find the first one that is not too far before the name, then check it is not too far after.
  // Capitalised words touching the match belong to the same possible name ("Contact Jane O'Brien"), so measure from their ends.
  const counts = (start, matched) => {
    if (commitIds === null || commitIds.length === 0) return true;
    const before = NAME_WORDS_BEFORE_RE.exec(text.slice(Math.max(0, start - 80), start + 1))?.[1].length ?? 0;
    const after = NAME_WORDS_AFTER_RE.exec(text.slice(start + matched, start + matched + 80))?.[0].length ?? 0;
    const index = start - before;
    const length = before + matched + after;
    let low = 0;
    let high = commitIds.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (commitIds[middle] + 8 < index - COMMIT_ID_NAME_CHARS) low = middle + 1;
      else high = middle;
    }
    return low < commitIds.length && commitIds[low] - (index + length) <= COMMIT_ID_NAME_CHARS;
  };
  // With commit ids, every rejected match is searched again from its second character, so a word before a name cannot
  // hide it ("Contact Jane Citizen": "Contact Jane" may be too far away while "Jane Citizen" is not).
  const narrowed = commitIds !== null && commitIds.length > 0;
  if (narrowed && hasNameSignal(text) === null) return null; // never stricter than the whole-text check
  const found = (re, accept) => {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (counts(match.index, match[0].length) && accept(match)) return true;
      if (narrowed) re.lastIndex = match.index + 1;
    }
    return false;
  };
  if (found(LABELLED_NAME_RE, (match) => {
    RE_TOOL_LIST_HEADING_RE.lastIndex = match.index;
    return !RE_TOOL_LIST_HEADING_RE.test(text);
  })) return 'labelled_name';
  if (found(TITLED_NAME_RE, () => true)) return 'titled_name';
  if (found(SURNAME_FIRST_RE, () => true)) return 'surname_first_name';
  if (hasFilenameNameSignal(text, counts)) return 'filename_name_pair';
  const isName = ([, first, second]) => !NON_NAME_WORDS.has(first) && !NON_NAME_WORDS.has(second);
  if (found(UNLABELLED_PAIR_RE, isName) || (narrowed && found(WIDE_PAIR_RE, isName))) return 'unlabelled_name_pair';
  return null;
}

/**
 * Evaluate Option A `paperclip` PHI tier on a payload (string or JSON object).
 * Routes through the canonical ai-rules core filter (`checkObjectCoreContent`)
 * while keeping local heuristics in force (tighten-only: blocked if either
 * the canonical filter or the local check blocks). Fails closed on canonical
 * filter errors or malformed verdicts. `wholeText` turns the commit id distance rule off.
 */
export function checkPaperclipPhi(payload, { canonicalCheck = checkObjectCoreContent, wholeText = false } = {}) {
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
  const nameKind = hasText ? hasNameSignal(joined, wholeText || hasCareField(payload) || hasIdField(payload) ? null : commitIdStarts(joined)) : null;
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

/**
 * Strict `store_send` egress check for anything leaving Paperclip
 * (e.g. 08:30 AWST Telegram digest, Notion, Crosswalk).
 */
export function checkStoreSendEgress(text) {
  const norm = normalizeForScan(text);
  const reasons = [];

  const phi = checkPaperclipPhi(norm, { wholeText: true }); // outgoing text never gets the commit id distance rule
  if (phi.blocked) reasons.push(...phi.reasons);

  for (const { id, re } of STORE_SEND_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(norm)) reasons.push(id);
  }

  const nameKind = hasNameSignal(norm);
  if (nameKind && DOB_RE.test(norm)) reasons.push('name_plus_dob');
  if (nameKind && CLINICAL_DETAIL_RE.test(norm)) reasons.push('name_plus_clinical_detail');
  if (CLINICAL_DETAIL_RE.test(norm)) reasons.push('wa_health_or_clinical_prose');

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

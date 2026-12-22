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

// A tight hyphen after a label word usually makes one ordinary word ("re-add file", "patient-number filter"), not a
// label. Only these lower-case compounds are skipped; "Re: ...", "Re - ...", "Patient-Jane ..." and any other word
// after the hyphen still count as a labelled name. Matched against the start of a LABELLED_NAME_RE match.
const HYPHENATED_WORD_RE = new RegExp(
  '^(?:[Rr]e-(?:add|appl|arm|authenticat|authoris|authoriz|bas|boot|build|check|clon|connect|creat|deploy|download|enabl|'
    + 'export|fetch|generat|import|index|install|issu|load|merg|open|pair|post|prob|pull|push|queu|read|register|releas|'
    + 'request|resolv|review|run|scan|send|stag|start|sync|test|tri|try|upload|us|validat|vendor|verif)'
    + '(?:e|ed|es|s|y|ied|ies|ing|ning|ation)?'
    + '|(?:[Pp]atient|[Cc]lient|[Nn]ame)-(?:and-number|data|detail|details|facing|filter|identifiable|level|number|numbers|'
    + 'record|records|safety|side(?= rendering)|specific))(?![A-Za-z\u00c0-\u024f\'’-])',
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

// Software words that make a capitalised pair a product or feature ("Windows Search", "Access App", "Claude Opus").
// Kept apart from NON_NAME_WORDS because the scan restarts at the second word after one of these, so
// "Search Jane Citizen" is still read as a name. Only words that are not also used as people's names belong here.
const SOFTWARE_WORDS = new Set([
  'Access', 'Added', 'Admin', 'Agent', 'App', 'Applied', 'Authored', 'Backup', 'Broker', 'Browser', 'Build', 'Changed',
  'Cloudflare', 'Co', 'Commit', 'Config', 'Confirmed', 'Created',
  'Dashboard', 'Database', 'Desktop', 'Deploy', 'Fixed', 'Folder', 'Installed', 'Installer', 'Menu', 'Merged',
  'Opus', 'Plugin', 'Queue', 'Release', 'Removed', 'Restarted', 'Restore', 'Restored', 'Rollback', 'Scheduler', 'Script', 'Search', 'Server', 'Session', 'Settings', 'Startup',
  'Sync', 'Task', 'Undo', 'Update', 'Updated', 'Verified', 'Watchdog', 'Windows', 'Workflow',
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
// name, so it stays blocked (review of PR 112). Write commit ids with more than 8 characters or in a code field.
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
// Words from code, backup and release file names ("before_zt_app_d6628497.json", "phi-filter-a6729040-20261220").
// Only words that are not also used as people's names belong here.
const FILENAME_TECH_WORDS = new Set([
  'adapter', 'adapters', 'after', 'app', 'autonomy', 'backup', 'bak', 'before', 'branch', 'build', 'bundle', 'checkout', 'cloudflare', 'commit',
  'config', 'deploy', 'filter', 'gateway', 'hash', 'hook', 'hooks', 'install', 'js', 'json', 'jsonl', 'log', 'logs',
  'manifest', 'mcp', 'md', 'mjs', 'patch', 'phi', 'plan', 'proxy', 'ps', 'py', 'queue', 'release', 'restore', 'rollback',
  'rules', 'script', 'server', 'sh', 'sha', 'sql', 'staged', 'sync', 'test', 'tests', 'tmp', 'toml', 'ts', 'undo',
  'watchdog', 'yaml', 'yml', 'zip', 'zt',
]);
function hasFilenameNameSignal(text, technical) {
  FILENAME_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = FILENAME_TOKEN_RE.exec(text)) !== null) {
    const token = m[0];
    const parts = token.split(/[_.-]+/);
    const hasUmrn = parts.some((p) => /^[A-Za-z]\d{7}$/.test(p) || /^\d{6,8}$/.test(p));
    if (!hasUmrn) continue;
    const words = parts.filter(
      (p) => /^[A-Za-zÀ-ɏ']{2,24}$/.test(p) && !FILENAME_GENERIC_WORDS.has(p.toLowerCase())
        && !(technical && FILENAME_TECH_WORDS.has(p.toLowerCase()))
        && !NON_NAME_WORDS.has(p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()),
    );
    if (words.length >= 2) return true;
  }
  return false;
}

// The technical-note exceptions below apply only when every number in the text is shaped like a short commit id: a bare
// lower-case a-f followed by 7 digits. That is the shape the canonical filter already skips beside an unlabelled name
// (josh, 19 Dec 2026 core filter). A labelled UMRN/MRN/URN, or a bare id starting with any other letter or a capital,
// turns every exception off.
const LINK_WORDS = new Set([
  'a', 'after', 'and', 'at', 'before', 'by', 'for', 'from', 'hashes', 'id', 'in', 'is', 'job', 'of', 'on', 'or', 'run',
  'the', 'to', 'version', 'was', 'with',
]);
function isTechWord(word) {
  const w = word.toLowerCase();
  return LINK_WORDS.has(w) || FILENAME_TECH_WORDS.has(w) || SOFTWARE_WORDS.has(w.charAt(0).toUpperCase() + w.slice(1));
}
function onlyCommitShapedIds(text) {
  LABELLED_UMRN_RE.lastIndex = 0;
  if (LABELLED_UMRN_RE.test(text)) return false;
  BARE_UMRN_RE.lastIndex = 0; // matchAll starts from lastIndex, and .test() above may have moved it
  const bare = [...stripUuidIds(text).replace(JOSA_ID_RE, ' ').matchAll(BARE_UMRN_RE)];
  return bare.every((m) => /[a-f]\d{7}$/.test(m[0]));
}
// Two ordinary words directly before an id in the same sentence ("re-add jane citizen a1234567") may be a name.
const WORDS_BEFORE_ID_RE = /([A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24})\s+([A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{1,24})[\s,(:]+[a-f]\d{7}(?![A-Za-z0-9])/g;
function hasPlainWordsBeforeId(text) {
  for (const m of text.matchAll(WORDS_BEFORE_ID_RE)) if (!isTechWord(m[1]) && !isTechWord(m[2])) return true;
  return false;
}
function isHyphenatedWord({ 0: match, index }, text) {
  const compound = HYPHENATED_WORD_RE.exec(match);
  if (!compound) return false;
  const sentence = text.slice(index, index + 200).split(/[\n.;]/, 1)[0];
  const rest = match.slice(compound[0].length).trim().split(/\s+/).filter(Boolean);
  return rest.every((w) => /^[a-z]/.test(w) || isTechWord(w)) && !hasPlainWordsBeforeId(sentence);
}

function hasNameSignal(text) {
  const technical = onlyCommitShapedIds(text);
  LABELLED_NAME_RE.lastIndex = 0;
  for (const match of text.matchAll(LABELLED_NAME_RE)) {
    if (technical && isHyphenatedWord(match, text)) continue;
    RE_TOOL_LIST_HEADING_RE.lastIndex = match.index;
    if (!RE_TOOL_LIST_HEADING_RE.test(text)) return 'labelled_name';
  }

  TITLED_NAME_RE.lastIndex = 0;
  if (TITLED_NAME_RE.test(text)) return 'titled_name';

  SURNAME_FIRST_RE.lastIndex = 0;
  if (SURNAME_FIRST_RE.test(text)) return 'surname_first_name';

  if (hasFilenameNameSignal(text, technical)) return 'filename_name_pair';

  UNLABELLED_PAIR_RE.lastIndex = 0;
  let m;
  while ((m = UNLABELLED_PAIR_RE.exec(text)) !== null) {
    const first = m[1];
    const second = m[2];
    if (technical && (SOFTWARE_WORDS.has(first) || SOFTWARE_WORDS.has(second))) {
      // "Agent Sean O'Brien": a further capitalised word that is not a software word may complete a name.
      const next = /^[ _-]+([A-Z][A-Za-z'’-]+)/.exec(text.slice(m.index + m[0].length, m.index + m[0].length + 40));
      if (next && !SOFTWARE_WORDS.has(second) && !SOFTWARE_WORDS.has(next[1]) && !NON_NAME_WORDS.has(next[1])) {
        return 'unlabelled_name_pair';
      }
      UNLABELLED_PAIR_RE.lastIndex = m.index + m[0].length - second.length - 1;
      continue;
    }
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

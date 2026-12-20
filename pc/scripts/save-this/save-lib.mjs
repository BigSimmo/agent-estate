// Plan item "save this" (B16 L3): pure decision functions. No file access, no network, no side effects.
// Lanes follow the estate memory/Drive lanes: personal, work, projects, system (ai-rules `remember` skill, F63/F163).
// Work is a hard line: a work item may only go to the work lane, and a work result is never indexed (F228/F150).
import path from 'node:path';

export const LANES = ['personal', 'work', 'projects', 'system'];
export const MAX_TITLE = 60;
export const MAX_TAGS = 8;

// Folder names match the Drive map (`AI-Agent-Storage\Projects\...`, `Inbox`, `Agent-Ops`). The lane ROOT comes from config.
export const PROJECT_FOLDERS = [
  { folder: 'PsychSift', re: /\bpsych-?sift\b/i },
  { folder: 'Ward-Flow-Synthetic', re: /\bward[- ]?flow\b/i },
  { folder: 'Caring-Contacts', re: /\bcaring[- ]?contacts?\b/i },
];
const DEFAULT_FOLDER = { personal: 'Inbox', work: 'Inbox', projects: 'General', system: 'Agent-Ops' };

// Separator-tolerant and fail closed: "WA Health", "WA-Health", "WA_Health", "wahealth", "health.wa.gov.au", "DoHWA".
const WORK_MARKER = /wa[\s._-]*health|health\.wa\.gov\.au|\bdohwa\b/i;
const WORK_KINDS = new Set(['work-mail', 'work-attachment']);
// `\b` treats "_" as a word character, so the id markers use explicit non-alphanumeric edges.
const PATIENT = [
  /(?<![a-z])(umrn|mrn|dob)(?![a-z])/i, /(?<![a-z])(u\.?m\.r\.n|m\.r\.n|d\.o\.b)\.?(?![a-z])/i,
  /date[\s._-]*of[\s._-]*birth/i,
  /patient\s*:/i, /patient[\s_-]*(name|notes?|record|id|details?)s?/i,
];
const SYSTEM_KINDS = new Set(['agent', 'rule', 'tooling', 'runbook']);
const PERSONAL_KINDS = new Set(['personal', 'recipe', 'receipt', 'travel']);
const SYSTEM_WORDS = /\b(agent|agents|mcp|hook|hooks|estate|paperclip|claude|codex|hermes|ai-rules|runbook|cron|backup)\b/i;
const PROJECT_WORDS = /\b(repo|repository|pull request|pr|branch|sprint)\b/i;
const PERSONAL_WORDS = /\b(recipe|travel|holiday|family|birthday|warranty|receipt|insurance)\b/i;

export class SaveRefusal extends Error {
  constructor(code, message) { super(message); this.name = 'SaveRefusal'; this.code = code; }
}

const clean = v => (typeof v === 'string' ? v : '');
const fields = item => [item.title, item.text, item.source, item.file, ...(Array.isArray(item.tags) ? item.tags : [])].map(clean);
const haystack = item => fields(item).join('\n');
const normHint = item => clean(item.laneHint).trim().toLowerCase();

export const isWorkItem = item =>
  normHint(item) === 'work'
  || WORK_KINDS.has(clean(item.kind).trim().toLowerCase())
  || fields(item).some(f => WORK_MARKER.test(f));

export const hasPatientMarker = item => fields(item).some(f => PATIENT.some(re => re.test(f)));

export function decideLane(item) {
  if (!item || typeof item !== 'object') throw new SaveRefusal('bad-item', 'item must be an object');
  if (hasPatientMarker(item)) return { lane: null, folder: null, reason: 'possible patient detail', refused: true };
  const hint = normHint(item);
  if (hint && !LANES.includes(hint)) throw new SaveRefusal('bad-lane', `unknown lane: ${hint}`);
  if (isWorkItem(item)) {
    if (hint && hint !== 'work') throw new SaveRefusal('work-to-non-work-lane', 'a work item can only be saved to the work lane');
    return { lane: 'work', folder: DEFAULT_FOLDER.work, reason: hint ? 'lane hint (work)' : 'work source or kind' };
  }
  const h = haystack(item);
  const kind = clean(item.kind).toLowerCase();
  let lane = null; let reason = 'unclear';
  if (hint) { lane = hint; reason = `lane hint (${hint})`; }
  else if (PROJECT_FOLDERS.some(p => p.re.test(h))) { lane = 'projects'; reason = 'names a project'; }
  else if (SYSTEM_KINDS.has(kind) || SYSTEM_WORDS.test(h)) { lane = 'system'; reason = 'agent or tooling keywords'; }
  else if (PROJECT_WORDS.test(h)) { lane = 'projects'; reason = 'repository keywords'; }
  else if (PERSONAL_KINDS.has(kind) || PERSONAL_WORDS.test(h)) { lane = 'personal'; reason = 'personal keywords'; }
  if (!lane) return { lane: 'personal', folder: 'Inbox', reason: 'unclear' };
  let folder = DEFAULT_FOLDER[lane];
  if (lane === 'projects') folder = PROJECT_FOLDERS.find(p => p.re.test(h))?.folder ?? folder;
  return { lane, folder, reason };
}

// Perth calendar date (YYYY-MM-DD). The clock is injectable: pass a () => Date or a Date.
export function perthDate(now = () => new Date()) {
  const d = typeof now === 'function' ? now() : now;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Perth', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function makeName(title, date, ext = '') {
  let t = clean(title).replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > MAX_TITLE) t = t.slice(0, MAX_TITLE).trim();
  t = t.replace(/[. ]+$/, '');
  if (!t) t = 'untitled';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(t)) t = `${t}-note`; // Windows reserved device names
  let e = clean(ext).toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (e && !e.startsWith('.')) e = `.${e}`;
  if (e === '.') e = '';
  return `${date ?? perthDate()} ${t}${e}`;
}

export function makeTags(item, lane) {
  const own = (Array.isArray(item?.tags) ? item.tags : []).map(String);
  const kind = clean(item?.kind);
  const all = [lane, kind, ...own]
    .map(t => clean(t).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean);
  return [...new Set(all)].slice(0, MAX_TAGS);
}

// `config` = { lanes: { personal: root, work: root, projects: root, system: root } }. Without a root, targetPath is null.
export function planSave(item, config, now = () => new Date()) {
  const d = decideLane(item);
  if (d.refused) return { refused: true, lane: null, folder: null, name: null, tags: [], targetPath: null, noIndex: false, reason: d.reason };
  const name = makeName(item.title, perthDate(now), item.ext ?? '');
  const root = config?.lanes?.[d.lane];
  return {
    refused: false,
    lane: d.lane,
    folder: d.folder,
    name,
    tags: makeTags(item, d.lane),
    targetPath: typeof root === 'string' && root ? path.join(root, d.folder, name) : null,
    noIndex: d.lane === 'work',
    reason: d.reason,
  };
}

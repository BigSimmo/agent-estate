// Shared zero-dependency two-tier patient data filter (Phase A4, S1a-calibrated).
// Canonical spec: ./sensitive-patterns.json (v2.0.0). Fails closed to embedded v2 spec
// if the JSON file is missing or corrupt.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SPEC_PATH = fileURLToPath(new URL('./sensitive-patterns.json', import.meta.url));

const EMBEDDED_FALLBACK_WA_ROUTING = Object.freeze({
  wa_health_email_regex: '@(?:[\\w-]+\\.)*health\\.wa\\.gov\\.au\\b',
  wa_health_domain_regex: '(?:^|[^\\w.-])(?:[\\w-]+\\.)*health\\.wa\\.gov\\.au\\b',
  wa_health_exchange_dn_regex: '/o=(?:HealthWA|[A-Za-z0-9_-]+)\\b',
  blocked_send_domains: ['agentmail.to'],
  wa_health_prohibited_recipients_regex:
    '(?:^|[\\s<,;\\"\'])([a-z0-9._%+-]*(?:servicedesk|helpdesk|it\\.support|ict|hss|privacy|foi|infogov|governance|postmaster|mailadmin|exchange|cybersecurity|security|records\\.management)[a-z0-9._%+-]*@(?:[\\w-]+\\.)*(?:health\\.wa|wa)\\.gov\\.au)\\b',
});

const EMBEDDED_FALLBACK_SPEC = Object.freeze({
  schema_version: '2.0.0',
  s1a_umrn_slot: {
    s1a_calibrated: true,
    umrn_regex: '\\b(?:UMRN\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*)?[A-Z]\\d{7}\\b',
    umrn_flags: 'i',
    labelled_umrn_regex: '\\b(?:UMRN|MRN|URN)\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*[A-Z]?\\d{6,8}\\b',
    labelled_umrn_flags: 'i',
    patient_name_regex:
      '(?:\\b(?:[Pp]atient|PATIENT|[Pp]t|PT)\\s+[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
    patient_name_flags: '',
    proximity_chars: 240,
    require_both_in_read_tier: true,
  },
  read_tier: {
    mode: 'umrn_and_name_only',
    blanket_wa_health_block: false,
    uses_s1a_slot: true,
  },
  store_send_tier: {
    inherits_read_tier: true,
    blanket_wa_health_block: false,
    patterns: [
      {
        id: 'labelled_umrn_mrn',
        regex: '\\b(?:UMRN|MRN|URN)\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*(?:[A-Z][\\s-]?)?(?:\\d[\\s-]?){4,9}\\d\\b',
        flags: 'i',
      },
      {
        id: 'medicare_number',
        regex:
          '\\b(?:medicare(?:\\s*(?:no\\.?|num|number|#|id|card))?\\s*[:#-]?\\s*)?[2-6]\\d{3}[\\s-]?\\d{5}[\\s-]?\\d(?:[\\s/-]?\\d)?\\b',
        flags: 'i',
        require_keyword_context: '\\bmedicare\\b',
      },
      {
        id: 'ihi_number',
        regex: '\\b(?:IHI\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*)?800360(?:[\\s-]?\\d{4}){2}[\\s-]?\\d{2}\\b',
        flags: 'i',
      },
      {
        id: 'ndis_id',
        regex: '\\bNDIS\\s*(?:participant\\s*)?(?:no\\.?|number|id|#)?\\s*[:#-]?\\s*\\d{9}\\b',
        flags: 'i',
      },
      {
        id: 'dva_id',
        regex: '\\bDVA\\s*(?:(?:file|card)\\s*)?(?:no\\.?|number|id|#)?\\s*[:#-]?\\s*[A-Z]{1,2}\\d{5,8}[A-Z]?\\b',
        flags: 'i',
      },
      {
        id: 'mha_patient_id',
        regex:
          '\\b(?:MHA\\s*(?:order\\s+ref|order\\s+no\\.?|order\\s+number|id|no\\.?|number|order|ref)\\s*[:#-]?\\s*[A-Z0-9-]{4,14}|Form\\s+(?:1[A-D]|2|3[A-D]|4[A-B]|5[A-B]|6[A-D]|7[A-D]|8[A-B]|9|10[A-B]|11[A-B])\\b[^\\n]{0,80}\\b(?:UMRN|DOB|patient\\s*name|surname)\\b)',
        flags: 'i',
      },
    ],
    cooccurrence_rules: [
      {
        id: 'name_plus_dob',
        a_regex:
          '(?:\\b(?:[Pp]atient\\s+[Nn]ame|PATIENT\\s+NAME|[Pp]t\\s+[Nn]ame|PT\\s+NAME|[Cc]lient\\s+[Nn]ame|CLIENT\\s+NAME|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){0,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
        a_flags: '',
        b_regex:
          '\\b(?:DOB|D\\.O\\.B\\.?|date\\s+of\\s+birth)\\s*[:#-]?\\s*(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{2,4})\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'name_plus_clinical_detail',
        a_regex:
          '(?:\\b(?:[Pp]atient\\s+[Nn]ame|PATIENT\\s+NAME|[Pp]t\\s+[Nn]ame|PT\\s+NAME|[Cc]lient\\s+[Nn]ame|CLIENT\\s+NAME|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){0,2}\\b|\\b(?:[Pp]atient|PATIENT|[Pp]t|PT|[Nn]ame|NAME|[Cc]lient|CLIENT|[Rr]e|RE)\\s*[:#-]\\s*[A-Z][a-z\'’-]{1,24}(?:\\s+[A-Z][a-z\'’-]{1,24}){1,2}\\b|\\b(?!(?:CRP|ECG|EEG|EMG|FBC|CBC|LFT|TSH|ANC|WBC|WCC|RBC|ESR|CK|BNP|INR|BMI|GFR|AST|ALT|GGT|LDH|PSA|CT|MRI|PET|MHA|ECT|TMS|NMS|DVT|PE|MI|AF|OSA|COPD|CKD|AKI|UTI|ICU|ED|GP|IV|IM|PO|SC|PRN|BD|TDS|QID|OD|BP|HR|RR|ULN|GCS|UEC|WA|AU|UK|US|USA|NSW|VIC|QLD|SA|NT|ACT|TAS|SOP|PBS|TGA|RANZCP|NMHS|EMHS|SMHS|WACHS|CAHS|RPH|FSH|SCGH|KEMH|PCH|AKG)\\s*,\\s*(?:Echo|Echocardiogram|Troponin|Baseline|Weekly|Monthly|Daily|Repeat|Monitor|Monitoring|Check|Review|Start|Stop|Table|Figure|Appendix|Section|Form|Clozapine|Lithium|Olanzapine|Risperidone|Quetiapine|Haloperidol|Sodium|Potassium|Glucose|Creatinine|Magnesium|Prolactin|Neutrophils|Platelets|Lipids|Thyroid|Renal|Liver|Blood|Pulse|Temp|Temperature|Weight|Height|Oral|Chest|Urine|Serum|Fasting|Metabolic|Physical|Vital)\\b)[A-Z]{2,20},\\s*[A-Z][a-z\'’-]{1,20}\\b)',
        a_flags: '',
        b_regex:
          '\\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\\s+state\\s+exam|risk\\s+assessment|triage\\s+note|discharge\\s+summary|referral\\s+letter|ward\\b|chart\\b)\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'dob_plus_clinical_detail',
        a_regex:
          '\\b(?:DOB|D\\.O\\.B\\.?|date\\s+of\\s+birth)\\s*[:#-]?\\s*(?:\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{2,4})\\b',
        a_flags: 'i',
        b_regex:
          '\\b(?:diagnos(?:is|ed)|schizophrenia|bipolar|psychosis|suicid(?:al|e)|involuntary|inpatient|admitted|discharged|prescribed|clozapine|lithium|olanzapine|risperidone|depot|MSE|mental\\s+state\\s+exam|risk\\s+assessment|triage\\s+note|discharge\\s+summary|referral\\s+letter|ward\\b|chart\\b)\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
      {
        id: 'lowercase_name_plus_umrn',
        a_regex:
          '\\b(?:[Pp]atient(?:\\s*[Nn]ame)?|PATIENT(?:\\s*NAME)?|[Pp]t|PT|name|[Ss]urname|SURNAME|[Gg]iven\\s+[Nn]ame|GIVEN\\s+NAME)\\s*[:#]+\\s*[a-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24}\\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24}(?:\\s+[A-Za-z\u00c0-\u024f][a-z\u00c0-\u024f\'’-]{1,24})?\\b',
        a_flags: '',
        b_regex:
          '\\b(?:UMRN|MRN|URN)?\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*[A-Z]\\d{7}\\b|\\b(?:UMRN|MRN|URN)\\s*(?:no\\.?|number|#)?\\s*[:#-]?\\s*[A-Z]?\\d{6,8}\\b',
        b_flags: 'i',
        proximity_chars: 240,
      },
    ],
  },
});

const EXPLICIT_CLINICAL_KEY_RE =
  /^(?:patient(?:_?name)?|name|surname|given_?name|client|pt|umrn|mrn|urn|dob|date_?of_?birth|medicare(?:_?number)?|ihi|ndis|dva|mha(?:_?(?:ref|order|id|no|number))?)$/i;

function formatClinicalLeaf(keyPath, key, value) {
  if (!key || !EXPLICIT_CLINICAL_KEY_RE.test(key)) return value;
  const label = keyPath.map(part => String(part).replace(/_/g, ' ')).join('.');
  return `${label}: ${value}`;
}

const CHUNK_SIZE = 65536;
const CHUNK_OVERLAP = 512;

let defaultSpecCache = null;
const compiledCache = new WeakMap();

function cloneFallbackSpec() {
  return { ...structuredClone(EMBEDDED_FALLBACK_SPEC), degraded: true };
}

function isValidPatientSpec(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      obj.s1a_umrn_slot &&
      typeof obj.s1a_umrn_slot === 'object' &&
      obj.read_tier &&
      typeof obj.read_tier === 'object' &&
      obj.store_send_tier &&
      typeof obj.store_send_tier === 'object',
  );
}

export function loadPatientSpec(specPath = DEFAULT_SPEC_PATH) {
  const isDefault = specPath === DEFAULT_SPEC_PATH;
  if (isDefault && defaultSpecCache) return defaultSpecCache;
  try {
    const raw = readFileSync(specPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const pf = parsed && typeof parsed === 'object' ? parsed.patient_filter : null;
    if (!isValidPatientSpec(pf)) {
      const fb = cloneFallbackSpec();
      if (isDefault) defaultSpecCache = fb;
      return fb;
    }
    const spec = { ...pf, degraded: false };
    if (isDefault) defaultSpecCache = spec;
    return spec;
  } catch {
    const fb = cloneFallbackSpec();
    if (isDefault) defaultSpecCache = fb;
    return fb;
  }
}

export function loadWaHealthRoutingSpec(specPath = DEFAULT_SPEC_PATH) {
  try {
    const raw = readFileSync(specPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const routing = parsed && typeof parsed === 'object' ? parsed.wa_health_routing_and_send : null;
    if (routing && typeof routing === 'object' && typeof routing.wa_health_prohibited_recipients_regex === 'string') {
      return { ...routing, degraded: false };
    }
  } catch {
    // fall through to embedded fail-closed fallback
  }
  return { ...structuredClone(EMBEDDED_FALLBACK_WA_ROUTING), degraded: true };
}

function toGlobalRegex(pattern, flags = '') {
  const cleanFlags = [...new Set((String(flags || '') + 'g').split(''))].join('');
  return new RegExp(pattern, cleanFlags);
}

function compileSpec(spec) {
  if (compiledCache.has(spec)) return compiledCache.get(spec);
  const slot = spec.s1a_umrn_slot || EMBEDDED_FALLBACK_SPEC.s1a_umrn_slot;
  const store = spec.store_send_tier || EMBEDDED_FALLBACK_SPEC.store_send_tier;
  const compiled = {
    s1aCalibrated: Boolean(slot.s1a_calibrated),
    proximityChars: Number.isFinite(slot.proximity_chars) ? slot.proximity_chars : 240,
    requireBothInReadTier: slot.require_both_in_read_tier !== false,
    umrnRe: toGlobalRegex(slot.umrn_regex, slot.umrn_flags ?? 'i'),
    labelledUmrnRe: slot.labelled_umrn_regex
      ? toGlobalRegex(slot.labelled_umrn_regex, slot.labelled_umrn_flags ?? 'i')
      : null,
    patientNameRe: toGlobalRegex(slot.patient_name_regex, slot.patient_name_flags ?? ''),
    inheritsReadTier: store.inherits_read_tier !== false,
    patterns: (Array.isArray(store.patterns) ? store.patterns : []).map((p) => ({
      id: String(p.id || 'pattern'),
      re: toGlobalRegex(p.regex, p.flags ?? 'i'),
      keywordRe: p.require_keyword_context ? new RegExp(p.require_keyword_context, 'i') : null,
    })),
    cooccurrenceRules: (Array.isArray(store.cooccurrence_rules) ? store.cooccurrence_rules : []).map((r) => ({
      id: String(r.id || 'cooccurrence'),
      aRe: toGlobalRegex(r.a_regex, r.a_flags ?? ''),
      bRe: toGlobalRegex(r.b_regex, r.b_flags ?? 'i'),
      proximityChars: Number.isFinite(r.proximity_chars) ? r.proximity_chars : 240,
    })),
  };
  compiledCache.set(spec, compiled);
  return compiled;
}

function findSpans(regex, text) {
  if (!regex || !text) return [];
  regex.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function spanDistance(a, b) {
  return Math.max(0, Math.max(a[0] - b[1], b[0] - a[1]));
}

function findProximitySpans(spansA, spansB, maxDist) {
  const matched = [];
  if (!spansA.length || !spansB.length) return matched;
  for (const a of spansA) {
    for (const b of spansB) {
      if (spanDistance(a, b) <= maxDist) {
        matched.push(a, b);
      }
    }
  }
  return matched;
}

// --- paperclip_write tier -------------------------------------------------------------------------------
// Owner's decision (10 Dec 2026): a UMRN/MRN number on its own may be written to the Paperclip task ledger,
// but a UMRN/MRN number near a likely person name may not. Name detection here is deliberately broad (it only
// guards writes). Mirrors _PAPERCLIP_* in ./patient_filter.py.
export const PAPERCLIP_WRITE_TIER = 'paperclip_write';
const PAPERCLIP_REASON = 'paperclip_umrn_and_name';
const PAPERCLIP_PROXIMITY_CHARS = 200;

// Case-insensitive literal as character classes, so the capitalised word after it stays case-sensitive.
const ci = (word) => [...word].map((c) => (/[A-Za-z]/.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
const ciPhrase = (phrase) => phrase.split(/\s+/).map(ci).join('\\s+');

// A capitalised word that is not itself an identifier or DOB label ("Re: UMRN 1234567" is not a name).
const PP_NOT_ID = `(?!(?:${['UMRN', 'MRN', 'URN', 'DOB'].map(ci).join('|')})\\b)`;
const PP_CAP_WORD = `${PP_NOT_ID}[A-Z][a-zA-Z'’-]+`;
const PP_TITLES = ['Mr', 'Mrs', 'Ms', 'Miss', 'Mx', 'Master', 'Patient', 'Pt', 'Client', 'Consumer', 'Re'];
const PP_LABELS = [
  'Surname', 'Given name', 'Given', 'First name', 'Last name', 'Family name', 'Full name', 'Patient name', 'Name',
];
const PP_WORD = "(?<![A-Za-z'’-])[A-Z][a-z'’-]{1,24}(?:[A-Z][a-z'’-]{1,24})?(?![A-Za-z])";

const PAPERCLIP_NAME_PATTERNS = [
  // b. title or role word, then a capitalised word
  new RegExp(`\\b(?:${PP_TITLES.map(ci).join('|')})\\b(?:\\s*[.:]\\s*|\\s+)${PP_CAP_WORD}`, 'g'),
  // c. SURNAME, Given
  new RegExp(`\\b${PP_NOT_ID}[A-Z]{2,}\\s*,\\s*[A-Z][a-z'’-]+`, 'g'),
  // d. name labels followed by a capitalised or ALL-CAPS word
  new RegExp(`\\b(?:${PP_LABELS.map(ciPhrase).join('|')})\\b(?:\\s*[:#-]+\\s*|\\s+)${PP_CAP_WORD}`, 'g'),
  // d (DOB-adjacent). a capitalised word directly before DOB
  new RegExp(`\\b${PP_CAP_WORD}(?:\\s*[,(]\\s*|\\s+)(?:${ci('DOB')}|D\\.O\\.B\\.?)(?![A-Za-z])`, 'g'),
];
const PAPERCLIP_CAP_RUN_RE = new RegExp(
  `${PP_WORD}(?:(?:[ \\t\\u00a0]+|[ \\t\\u00a0]*,[ \\t\\u00a0]+)${PP_WORD})+`,
  'g',
);
const PAPERCLIP_WORD_RE = new RegExp(PP_WORD, 'g');
// f. two or more consecutive ALL-CAPS words (hospital labels such as "JANE CITIZEN MRN 123456"); identifier words
// (UMRN, MRN, URN, DOB) never belong to the run.
const PP_CAPS_WORD = `(?<![A-Za-z'’-])${PP_NOT_ID}[A-Z][A-Z'’-]{1,23}(?![A-Za-z])`;
const PAPERCLIP_CAPS_RUN_RE = new RegExp(
  `${PP_CAPS_WORD}(?:(?:[ \\t\\u00a0]+|[ \\t\\u00a0]*,[ \\t\\u00a0]+)${PP_CAPS_WORD})+`,
  'g',
);
const PAPERCLIP_CAPS_WORD_RE = new RegExp(PP_CAPS_WORD, 'g');

const PAPERCLIP_NAME_STOPLIST = new Set(
  (
    // hospital / health-system words
    'Royal Perth Hospital Fiona Stanley Charles Gairdner Sir Graylands Bentley Armadale Rockingham Joondalup ' +
    'Fremantle Midland Health Service Services Mental Emergency Department Ward Clinic Unit Team Community ' +
    'East North South West Metropolitan Western Australia Australian WA Kalamunda Peel Osborne Park Swan ' +
    'Kimberley Pilbara Goldfields Wheatbelt Bunbury Albany Geraldton Kalgoorlie Broome Hospitals Centre ' +
    'Center Program Programme Inpatient Outpatient Acute Adult Older Child Adolescent Youth Forensic ' +
    'Rehabilitation Consultation Liaison Triage Crisis Intake Access Care Medical Nursing Allied Pharmacy ' +
    // months and weekdays
    'January February March April May June July August September October November December ' +
    'Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec ' +
    'Monday Tuesday Wednesday Thursday Friday Saturday Sunday Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun ' +
    // document words
    'Discharge Summary Referral Letter Review Plan Assessment Report Admission Medication Chart Form Note ' +
    'Notes Subject Dear Regards Kind Thanks Thank Hello Hi Email Mail Attachment Appointment Follow Up ' +
    'Handover Audit Import Script Roster Meeting Minutes Agenda Update Request Query Status Result Results ' +
    'Policy Procedure Guideline Guidelines Protocol Template Draft Final Version Page Section Table Figure ' +
    // sentence starters and roles
    'The This That These Those There Here Please Patient Patients Doctor Dr Nurse Consultant Registrar ' +
    'Psychiatrist Clinician Staff Manager Admin Reception See Check Ask Add Fix Run Send Call Also Next ' +
    'Last First New Old All Our Your My We You And But Or For With From Not No Yes If When Then Is Are ' +
    // tech and task-ledger words
    'Paperclip Supabase Railway Cloudflare GitHub Notion Hermes Claude Codex Task Tasks Issue Issues ' +
    'Project Projects Gemini Grok OpenClaw Supermemory Crosswalk Antigravity Cursor Anthropic OpenAI ' +
    'Google Microsoft Outlook Windows Linux Python Node JavaScript TypeScript JSON API MCP Hook Guard ' +
    'Filter Agent Agents Ledger Todo Backlog Progress Done Blocked Open Closed High Medium Low Critical ' +
    'Urgent Priority Bug Feature Test Tests Build Deploy Release Branch Commit Merge Pull Config Setup ' +
    // clinical and tech abbreviations (matched lower-cased, so they also cover ALL-CAPS runs)
    'ED ICU CCU HDU MH MHS EMHS NMHS SMHS WACHS CAHS RPH FSH SCGH KEMH PCH GP NFR NOK MDT ECG MRI CT BP HR IV IM PO PRN BD TDS QID MANE NOCTE STAT TODO FYI ASAP TBC TBA NA OK PDF CSV SQL URL ID IDS UI CI PR PRS'
  )
    .split(/\s+/)
    .map((w) => w.toLowerCase()),
);

// Near-miss views for the Paperclip write tier (PR 278): filenames ("Citizen_Jane_A1234567.pdf"), letter-hyphen-letter
// joins and zero-width characters hide a name from the word patterns. Each view keeps a map back to the original
// offsets, so spans (and any redaction built on them) always point at the original text.
const PAPERCLIP_ZERO_WIDTH_RE = /[​-‏‪-‮⁠﻿]/;
function paperclipViews(text) {
  const views = [{ text, map: null }];
  const chars = [];
  const map = [];
  let changed = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (PAPERCLIP_ZERO_WIDTH_RE.test(ch)) {
      changed = true;
      continue;
    }
    if (ch === '_' || (ch === '-' && /[A-Za-z]/.test(text[i - 1] || '') && /[A-Za-z]/.test(text[i + 1] || ''))) {
      chars.push(' ');
      changed = true;
    } else {
      chars.push(ch);
    }
    map.push(i);
  }
  if (changed) views.push({ text: chars.join(''), map });
  // Zero-width characters can also stand in for a space ("Jane\u200BCitizen"); this view keeps the original length.
  if (/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/.test(text)) {
    views.push({ text: text.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, ' '), map: null });
  }
  return views;
}
function mapViewSpans(spans, map, originalLength) {
  if (!map) return spans;
  return spans.map(([s, e]) => [map[s] ?? originalLength, e > 0 ? (map[e - 1] ?? originalLength - 1) + 1 : 0]);
}

// Lower-case names after a mail or record label ("Fwd: Re: jane citizen", "From: jane citizen <...>").
const PP_LOWER_WORD = "[a-z][a-z'’-]{1,24}";
const PAPERCLIP_LOWER_LABEL_RE = new RegExp(
  `\\b(?:${['Re', 'Fwd', 'Fw', 'From', 'To', 'Dear', 'Attn', 'Patient', 'Pt', 'Client', 'Name', 'Patient name', 'Surname'].map(ciPhrase).join('|')})\\s*[:#-]+[ \\t]*(${PP_LOWER_WORD}(?:[ \\t]+${PP_LOWER_WORD}){1,2})(?![A-Za-z])`,
  'g',
);
function paperclipLowerLabelSpans(text) {
  const spans = [];
  PAPERCLIP_LOWER_LABEL_RE.lastIndex = 0;
  let m;
  while ((m = PAPERCLIP_LOWER_LABEL_RE.exec(text)) !== null) {
    const words = m[1].split(/[ \t]+/);
    // Only two leading words that are neither stoplisted nor identifier labels count as a name.
    const lead = words.slice(0, 2);
    if (lead.every((w) => !isPaperclipStopword(w) && !/^(?:u?mrn|urn|dob)$/i.test(w))) {
      const start = m.index + m[0].length - m[1].length;
      spans.push([start, start + m[1].length]);
    }
  }
  return spans;
}

function isPaperclipStopword(word) {
  const w = word.toLowerCase().replace(/['’]s?$/, '');
  // Plurals of stoplisted words ("Drafts", "Reviews") are stoplisted too.
  return PAPERCLIP_NAME_STOPLIST.has(w) || (w.length > 3 && w.endsWith('s') && PAPERCLIP_NAME_STOPLIST.has(w.slice(0, -1)));
}

function paperclipNameSpans(text) {
  const spans = [];
  for (const rx of PAPERCLIP_NAME_PATTERNS) spans.push(...findSpans(rx, text));
  for (const [start, end] of findSpans(PAPERCLIP_CAP_RUN_RE, text)) {
    // e. two or more capitalised words, not all stoplisted
    const words = text.slice(start, end).match(PAPERCLIP_WORD_RE) || [];
    if (words.some((w) => !isPaperclipStopword(w))) {
      spans.push([start, end]);
    }
  }
  for (const [start, end] of findSpans(PAPERCLIP_CAPS_RUN_RE, text)) {
    // f. two or more ALL-CAPS words, not all stoplisted
    const words = text.slice(start, end).match(PAPERCLIP_CAPS_WORD_RE) || [];
    if (words.some((w) => !isPaperclipStopword(w))) {
      spans.push([start, end]);
    }
  }
  return spans;
}

function normalizeTier(tier) {
  if (tier === 'read') return 'read';
  // 'paperclip' is an older alias for the same tier (PR 278); both mean the Paperclip write filter.
  if (tier === PAPERCLIP_WRITE_TIER || tier === 'paperclip') return PAPERCLIP_WRITE_TIER;
  return 'store_send';
}

function evaluateText(text, tier, spec) {
  const normalizedTier = normalizeTier(tier);
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const c = compileSpec(resolvedSpec);
  const reasons = [];
  const spans = [];

  if (typeof text !== 'string' || !text) {
    return {
      blocked: false,
      tier: normalizedTier,
      reasons,
      spans,
      s1aCalibrated: c.s1aCalibrated,
      degraded: Boolean(resolvedSpec.degraded),
    };
  }

  if (normalizedTier === PAPERCLIP_WRITE_TIER) {
    // A bare identifier is allowed; an identifier with digits near a likely person name is not. This also covers
    // everything the read tier blocks, so it never allows what the read tier would refuse.
    const prox = [];
    for (const view of paperclipViews(text)) {
      const vt = view.text;
      const umrnSpans = [
        ...findSpans(c.umrnRe, vt),
        ...(c.labelledUmrnRe ? findSpans(c.labelledUmrnRe, vt) : []),
      ];
      if (!umrnSpans.length) continue;
      const readNames = findSpans(c.patientNameRe, vt);
      prox.push(...mapViewSpans([
        ...findProximitySpans(umrnSpans, readNames, c.proximityChars),
        ...findProximitySpans(umrnSpans, [...paperclipNameSpans(vt), ...paperclipLowerLabelSpans(vt)], PAPERCLIP_PROXIMITY_CHARS),
      ], view.map, text.length));
    }
    if (prox.length) {
      reasons.push(PAPERCLIP_REASON);
      spans.push(...prox);
    }
  }

  const runRead = normalizedTier === 'read' || (normalizedTier === 'store_send' && c.inheritsReadTier);
  if (runRead) {
    const umrnSpans = [
      ...findSpans(c.umrnRe, text),
      ...(c.labelledUmrnRe ? findSpans(c.labelledUmrnRe, text) : []),
    ];
    if (umrnSpans.length) {
      if (!c.requireBothInReadTier) {
        reasons.push('read_umrn_and_name');
        spans.push(...umrnSpans);
      } else {
        const nameSpans = findSpans(c.patientNameRe, text);
        const prox = findProximitySpans(umrnSpans, nameSpans, c.proximityChars);
        if (prox.length) {
          reasons.push('read_umrn_and_name');
          spans.push(...prox);
        }
      }
    }
  }

  if (normalizedTier === 'store_send') {
    for (const pat of c.patterns) {
      if (pat.keywordRe && !pat.keywordRe.test(text)) continue;
      const found = findSpans(pat.re, text);
      if (found.length) {
        reasons.push(pat.id);
        spans.push(...found);
      }
    }
    for (const rule of c.cooccurrenceRules) {
      const aSpans = findSpans(rule.aRe, text);
      if (!aSpans.length) continue;
      const bSpans = findSpans(rule.bRe, text);
      const prox = findProximitySpans(aSpans, bSpans, rule.proximityChars);
      if (prox.length) {
        reasons.push(rule.id);
        spans.push(...prox);
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    blocked: uniqueReasons.length > 0,
    tier: normalizedTier,
    reasons: uniqueReasons,
    spans,
    s1aCalibrated: c.s1aCalibrated,
    degraded: Boolean(resolvedSpec.degraded),
  };
}

export function checkPatientData(text, { tier = 'store_send', spec } = {}) {
  const res = evaluateText(text, tier, spec);
  return {
    blocked: res.blocked,
    tier: res.tier,
    reasons: res.reasons,
    s1aCalibrated: res.s1aCalibrated,
    degraded: res.degraded,
  };
}

function mergeSpans(spans) {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

export function redactPatientData(
  text,
  { tier = 'store_send', spec, replacement = '[PATIENT_REDACTED]' } = {},
) {
  if (typeof text !== 'string' || !text) {
    return { text: typeof text === 'string' ? text : '', redacted: false, reasons: [] };
  }
  const res = evaluateText(text, tier, spec);
  if (!res.blocked || !res.spans.length) {
    return { text, redacted: false, reasons: [] };
  }
  const merged = mergeSpans(res.spans);
  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  out += text.slice(cursor);
  return { text: out, redacted: true, reasons: res.reasons };
}

// Whole-number fields (`{ mrn: 1234567 }`) are read as text so a numeric UMRN/MRN cannot skip the check.
function asLeafText(value) {
  if (typeof value === 'string') return value;
  if ((typeof value === 'number' && Number.isInteger(value)) || typeof value === 'bigint') return String(value);
  return null;
}

function collectStrings(value, leaves, siblingGroups, seen, depth = 0, keyPath = []) {
  if (depth > 64 || value === null || value === undefined) return;
  if (asLeafText(value) !== null) value = asLeafText(value);
  if (typeof value === 'string') {
    if (value) {
      const parentKey = keyPath.length ? keyPath[keyPath.length - 1] : '';
      leaves.push(formatClinicalLeaf(keyPath, parentKey, value));
    }
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    const parentKey = keyPath.length ? keyPath[keyPath.length - 1] : '';
    const directStrings = [];
    for (const rawItem of value) {
      const item = asLeafText(rawItem) ?? rawItem;
      if (typeof item === 'string' && item) {
        const formatted = formatClinicalLeaf(keyPath, parentKey, item);
        leaves.push(formatted);
        directStrings.push(formatted);
      } else {
        collectStrings(item, leaves, siblingGroups, seen, depth + 1, keyPath);
      }
    }
    if (directStrings.length > 1) siblingGroups.push(directStrings);
    return;
  }

  const directStrings = [];
  for (const [k, rawV] of Object.entries(value)) {
    const nextPath = [...keyPath, k];
    const v = asLeafText(rawV) ?? rawV;
    if (typeof v === 'string' && v) {
      const formatted = formatClinicalLeaf(nextPath, k, v);
      leaves.push(formatted);
      directStrings.push(formatted);
    } else {
      collectStrings(v, leaves, siblingGroups, seen, depth + 1, nextPath);
    }
  }
  if (directStrings.length > 1) siblingGroups.push(directStrings);
}

function* chunkProjection(parts) {
  let buf = '';
  for (const part of parts) {
    const seg = buf ? ` | ${part}` : part;
    if (buf.length + seg.length > CHUNK_SIZE && buf.length > 0) {
      yield buf;
      const tail = buf.slice(Math.max(0, buf.length - CHUNK_OVERLAP));
      buf = tail + ` | ${part}`;
    } else {
      buf += seg;
    }
    while (buf.length > CHUNK_SIZE) {
      yield buf.slice(0, CHUNK_SIZE);
      buf = buf.slice(CHUNK_SIZE - CHUNK_OVERLAP);
    }
  }
  if (buf) yield buf;
}

export function checkObjectPatientData(value, { tier = 'store_send', spec } = {}) {
  const normalizedTier = normalizeTier(tier);
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const c = compileSpec(resolvedSpec);
  const reasons = new Set();

  if (typeof value === 'string') {
    return checkPatientData(value, { tier: normalizedTier, spec: resolvedSpec });
  }

  const leaves = [];
  const siblingGroups = [];
  collectStrings(value, leaves, siblingGroups, new Set(), 0);

  for (const leaf of leaves) {
    const res = evaluateText(leaf, normalizedTier, resolvedSpec);
    for (const r of res.reasons) reasons.add(r);
  }
  for (const group of siblingGroups) {
    for (const chunk of chunkProjection(group)) {
      const res = evaluateText(chunk, normalizedTier, resolvedSpec);
      for (const r of res.reasons) reasons.add(r);
    }
  }
  if (leaves.length > 1) {
    for (const chunk of chunkProjection(leaves)) {
      const res = evaluateText(chunk, normalizedTier, resolvedSpec);
      for (const r of res.reasons) reasons.add(r);
    }
  }

  const list = [...reasons];
  return {
    blocked: list.length > 0,
    tier: normalizedTier,
    reasons: list,
    s1aCalibrated: c.s1aCalibrated,
    degraded: Boolean(resolvedSpec.degraded),
  };
}

// --- One shared write rule, with masking (Josh, 11 Dec 2026) --------------------------------------------------
// "Block out the patient details only, with minimal restriction." Every guarded write (Paperclip, memory, Notion,
// Crosswalk, GitHub, mail drafts and sends outside WA Health, any other tool) uses this one rule: a UMRN/MRN number
// near a likely person name. A bare number or a name on its own passes unchanged. Where the host can rewrite the
// tool call (Claude Code `updatedInput`), only the matched name and number are replaced and the rest of the write
// goes through; hosts that can only allow or deny refuse instead. Mirrors redact_object_patient_data in patient_filter.py.
export const PATIENT_WRITE_TIER = PAPERCLIP_WRITE_TIER;
export const PATIENT_MASK = '[patient details removed]';
const IDENTIFIER_KEY_RE = /^(?:u?mrn|urn|umrn_?(?:no|number)|mrn_?(?:no|number))$/i;
// Fields that hold a person's name outright (`patient_name`, `name`, `full_name`, `patient`).
const NAME_KEY_RE = /^(?:(?:patient|person|client|full|given|first|last|family|sur)[-_ ]?name|name|patient|surname)$/i;

function mapStrings(value, fn, key = '', depth = 0) {
  if (depth > 64) return value;
  if (typeof value === 'string') return fn(value, key);
  if (asLeafText(value) !== null && IDENTIFIER_KEY_RE.test(key)) return fn(asLeafText(value), key);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn, key, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, fn, k, depth + 1);
    return out;
  }
  return value;
}

function maskIdentifiers(text, c, replacement) {
  const spans = [...findSpans(c.umrnRe, text), ...(c.labelledUmrnRe ? findSpans(c.labelledUmrnRe, text) : [])];
  if (!spans.length) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of mergeSpans(spans)) {
    out += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return out + text.slice(cursor);
}

/**
 * Mask patient details in a tool input. Returns { value, changed, blocked, reasons }:
 * - changed=false, blocked=false: nothing matched; use the input as it is.
 * - changed=true, blocked=false: `value` is the input with the name and number masked; send that instead.
 * - blocked=true: masking could not clear it; refuse the call.
 */
export function redactObjectPatientData(value, { tier = PATIENT_WRITE_TIER, spec, replacement = PATIENT_MASK } = {}) {
  const first = checkObjectPatientData(value, { tier, spec });
  if (!first.blocked) return { value, changed: false, blocked: false, reasons: [] };
  const resolvedSpec = isValidPatientSpec(spec) ? spec : loadPatientSpec();
  const c = compileSpec(resolvedSpec);
  // Pass 1: mask the matched name and number inside each text field.
  let out = mapStrings(value, (s) => redactPatientData(s, { tier, spec: resolvedSpec, replacement }).text);
  let res = checkObjectPatientData(out, { tier, spec: resolvedSpec });
  if (res.blocked) {
    // Pass 2: the name and number sit in different fields (title and body, or `name` and `umrn` keys): mask the
    // numbers, and any field that holds the name outright. A name left in free text with no number beside it is
    // allowed by the shared rule (a name alone passes).
    out = mapStrings(out, (s, key) => (IDENTIFIER_KEY_RE.test(key) && /\d{5,}/.test(s)) || (NAME_KEY_RE.test(key) && s.trim())
      ? replacement
      : maskIdentifiers(s, c, replacement));
    res = checkObjectPatientData(out, { tier, spec: resolvedSpec });
  }
  return { value: res.blocked ? value : out, changed: !res.blocked, blocked: res.blocked, reasons: first.reasons };
}

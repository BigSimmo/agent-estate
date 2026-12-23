import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const REGISTER_PATH = path.join(HERE, 'redundancy.json');
const RUNBOOK_PATH = path.join(REPO_ROOT, 'docs', 'recovery-runbook.md');

const VALID_KINDS = new Set(['agent', 'route', 'backup', 'service']);
const ENTRY_KEYS = ['id', 'kind', 'primary', 'secondary', 'secondary_proven', 'proof_ref'];
// Optional until the hub defines the failure domains; the recovery-copy check fails closed without them.
const DOMAIN_KEYS = ['primary_domain', 'secondary_domain'];
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SOFT_GAP_PATTERN = /^(?:gap|none|n\/a|na|nil|null|tbd|todo|unknown|missing|-+)$/i;

const REQUIRED_IDS = [
  'paperclip',
  'hermes-cloud',
  'openclaw-cloud',
  'edge-hub',
  'cloudflare-account',
  'github',
  'onepassword',
  'model-route-anthropic',
  'model-route-openai',
  'pc-from-cloud',
  'backup-hermes',
  'backup-openclaw',
  'backup-paperclip',
  'backup-browsernode',
  'backup-wardflow',
  'backup-edgehub',
  'backup-recovery-kit',
  'pc-to-paperclip-vm-ssh',
];

const SECRET_OR_PHI_PATTERNS = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /\bsk-[A-Za-z0-9_-]{10,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{10,}\b/,
  /AGE-SECRET-KEY-[A-Z0-9]+/,
  /BEGIN [A-Z ]*PRIVATE KEY/,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/,
];

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim();
}

export function validateRegister(data) {
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return ['register root must be a JSON object'];
  }
  if (!Number.isInteger(data.version) || data.version < 1) {
    errors.push('version must be a positive integer');
  }
  if (typeof data.updatedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.updatedOn)) {
    errors.push('updatedOn must be YYYY-MM-DD');
  }
  if (!Array.isArray(data.sources) || data.sources.length === 0 || !data.sources.every(nonEmptyString)) {
    errors.push('sources must be a non-empty array of non-empty strings');
  }
  if (!Array.isArray(data.entries) || data.entries.length === 0) {
    errors.push('entries must be a non-empty array');
    return errors;
  }

  const seenIds = new Set();
  for (let i = 0; i < data.entries.length; i++) {
    const entry = data.entries[i];
    const label = `entries[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label}: must be an object`);
      continue;
    }

    const keys = Object.keys(entry);
    for (const req of ENTRY_KEYS) {
      if (!(req in entry)) errors.push(`${label}: missing required field "${req}"`);
    }
    for (const k of keys) {
      if (!ENTRY_KEYS.includes(k) && !DOMAIN_KEYS.includes(k)) errors.push(`${label}: unexpected field "${k}"`);
    }

    if (!nonEmptyString(entry.id) || !ID_PATTERN.test(entry.id)) {
      errors.push(`${label}: id must be non-empty kebab-case`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`${label}: duplicate id "${entry.id}"`);
    } else {
      seenIds.add(entry.id);
    }

    const tag = nonEmptyString(entry.id) ? `${label} (${entry.id})` : label;

    for (const k of DOMAIN_KEYS) {
      if (k in entry && !(typeof entry[k] === 'string' && ID_PATTERN.test(entry[k]))) {
        errors.push(`${tag}: ${k} must be non-empty kebab-case`);
      }
    }

    if (!VALID_KINDS.has(entry.kind)) {
      errors.push(`${tag}: kind must be one of ${[...VALID_KINDS].join('|')}`);
    }
    if (!nonEmptyString(entry.primary) || entry.primary === 'GAP') {
      errors.push(`${tag}: primary must be a concrete non-empty string`);
    }

    if (!nonEmptyString(entry.secondary)) {
      errors.push(`${tag}: secondary must be a non-empty string or "GAP"`);
    } else if (entry.secondary !== 'GAP' && SOFT_GAP_PATTERN.test(entry.secondary)) {
      errors.push(`${tag}: use exact "GAP" instead of "${entry.secondary}"`);
    }

    const validProven =
      entry.secondary_proven === true ||
      entry.secondary_proven === false ||
      entry.secondary_proven === 'GAP';
    if (!validProven) {
      errors.push(`${tag}: secondary_proven must be true, false, or "GAP"`);
    }

    if (entry.secondary === 'GAP' && entry.secondary_proven !== 'GAP') {
      errors.push(`${tag}: secondary "GAP" requires secondary_proven "GAP"`);
    }
    if (entry.secondary !== 'GAP' && entry.secondary_proven === 'GAP') {
      errors.push(`${tag}: secondary_proven "GAP" requires secondary "GAP"`);
    }

    if (!nonEmptyString(entry.proof_ref)) {
      errors.push(`${tag}: proof_ref must be a non-empty string`);
    } else if (entry.secondary_proven === true && /^(?:GAP|unverified)$/i.test(entry.proof_ref)) {
      errors.push(`${tag}: secondary_proven true requires a real proof_ref`);
    }
  }

  return errors;
}

export function listGaps(data) {
  return data.entries.filter((e) => e.secondary === 'GAP' || e.secondary_proven === 'GAP');
}

// JOSA-1122 (F135): every critical component needs two independently recoverable copies.
// Read-only: returns the failures and changes nothing.
export function checkRecoveryCopies(data, requiredIds = REQUIRED_IDS) {
  const invalid = validateRegister(data);
  if (invalid.length) return invalid;

  const present = new Set(data.entries.map((e) => e.id));
  const failures = requiredIds.filter((id) => !present.has(id)).map((id) => `${id}: missing component`);
  for (const e of data.entries) {
    if (e.secondary === 'GAP') failures.push(`${e.id}: missing copy`);
    else if (!e.primary_domain || !e.secondary_domain) failures.push(`${e.id}: failure domain not declared`);
    else if (e.primary_domain === e.secondary_domain) failures.push(`${e.id}: same failure domain (${e.primary_domain})`);
    else if (e.secondary_proven !== true) failures.push(`${e.id}: second copy not proven recoverable`);
  }
  return failures;
}

const rawRegister = fs.readFileSync(REGISTER_PATH, 'utf8');
const register = JSON.parse(rawRegister);

test('registry/redundancy.json matches schema, has unique ids, and explicit secondaries or GAPs', () => {
  const errors = validateRegister(register);
  assert.deepEqual(errors, [], `schema validation errors:\n${errors.join('\n')}`);
});

test('registry/redundancy.json covers all required F135 critical items', () => {
  const present = new Set(register.entries.map((e) => e.id));
  const missing = REQUIRED_IDS.filter((id) => !present.has(id));
  assert.deepEqual(missing, [], `missing required F135 entries: ${missing.join(', ')}`);
});

test('registry/redundancy.json contains no secret values, emails, or PHI markers', () => {
  for (const pattern of SECRET_OR_PHI_PATTERNS) {
    assert.equal(pattern.test(rawRegister), false, `disallowed pattern matched: ${pattern}`);
  }
});

test('prints the GAP list and redundancy summary', () => {
  const gaps = listGaps(register);
  const proven = register.entries.filter((e) => e.secondary_proven === true);
  const unproven = register.entries.filter((e) => e.secondary_proven === false);

  assert.equal(gaps.length + proven.length + unproven.length, register.entries.length);

  const lines = [
    `Redundancy register summary: total=${register.entries.length} gaps=${gaps.length} unproven_secondary=${unproven.length} proven_secondary=${proven.length}`,
    `GAP list (${gaps.length}):`,
    ...gaps.map((g) => `  - ${g.id} (${g.kind}): ${g.proof_ref}`),
  ];
  console.log(lines.join('\n'));
});

test('docs/recovery-runbook.md links to registry/redundancy.json and lists every GAP id', () => {
  const runbook = fs.readFileSync(RUNBOOK_PATH, 'utf8');
  assert.match(runbook, /##\s+F135\s+Two of everything/);
  assert.match(runbook, /registry\/redundancy\.json/);
  for (const gap of listGaps(register)) {
    assert.ok(
      runbook.includes(`\`${gap.id}\``),
      `docs/recovery-runbook.md must list GAP id "${gap.id}"`
    );
  }
});

test('validateRegister rejects duplicate ids, bad schema, and ambiguous GAP values', () => {
  const base = {
    version: 1,
    updatedOn: '2026-12-20',
    sources: ['docs/recovery-runbook.md'],
    entries: [
      {
        id: 'svc-a',
        kind: 'service',
        primary: 'Primary A',
        secondary: 'GAP',
        secondary_proven: 'GAP',
        proof_ref: 'docs/recovery-runbook.md',
      },
    ],
  };
  assert.deepEqual(validateRegister(base), []);

  // Duplicate id
  assert.ok(
    validateRegister({ ...base, entries: [base.entries[0], { ...base.entries[0] }] })
      .some((e) => e.includes('duplicate id'))
  );

  // Invalid kind
  assert.ok(
    validateRegister({ ...base, entries: [{ ...base.entries[0], kind: 'database' }] })
      .some((e) => e.includes('kind must be one of'))
  );

  // Inconsistent secondary vs secondary_proven
  assert.ok(
    validateRegister({ ...base, entries: [{ ...base.entries[0], secondary: 'GAP', secondary_proven: false }] })
      .some((e) => e.includes('requires secondary_proven "GAP"'))
  );
  assert.ok(
    validateRegister({ ...base, entries: [{ ...base.entries[0], secondary: 'Backup B', secondary_proven: 'GAP' }] })
      .some((e) => e.includes('requires secondary "GAP"'))
  );

  // Evasive soft GAP string
  assert.ok(
    validateRegister({ ...base, entries: [{ ...base.entries[0], secondary: 'none', secondary_proven: false }] })
      .some((e) => e.includes('use exact "GAP"'))
  );

  // Missing and unexpected fields
  const { proof_ref: _omitted, ...missingProof } = base.entries[0];
  assert.ok(
    validateRegister({ ...base, entries: [missingProof] })
      .some((e) => e.includes('missing required field "proof_ref"'))
  );
  assert.ok(
    validateRegister({ ...base, entries: [{ ...base.entries[0], extra: 1 }] })
      .some((e) => e.includes('unexpected field "extra"'))
  );
});

function syntheticInventory() {
  return {
    version: 1,
    updatedOn: '2026-12-22',
    sources: ['synthetic'],
    entries: REQUIRED_IDS.map((id) => ({
      id,
      kind: 'service',
      primary: `Primary ${id}`,
      secondary: `Second ${id}`,
      secondary_proven: true,
      proof_ref: 'synthetic',
      primary_domain: 'site-a',
      secondary_domain: 'site-b',
    })),
  };
}

function withFirst(change) {
  const data = syntheticInventory();
  change(data.entries[0], data);
  return checkRecoveryCopies(data);
}

test('recovery copies: a complete synthetic inventory passes', () => {
  assert.deepEqual(checkRecoveryCopies(syntheticInventory()), []);
});

test('recovery copies: missing copy, same domain, missing component and unknowns all fail', () => {
  const id = REQUIRED_IDS[0];
  assert.deepEqual(
    withFirst((e) => Object.assign(e, { secondary: 'GAP', secondary_proven: 'GAP' })),
    [`${id}: missing copy`]
  );
  assert.deepEqual(withFirst((e) => (e.secondary_domain = 'site-a')), [`${id}: same failure domain (site-a)`]);
  assert.deepEqual(withFirst((_e, d) => d.entries.shift()), [`${id}: missing component`]);
  assert.deepEqual(withFirst((e) => delete e.secondary_domain), [`${id}: failure domain not declared`]);
  assert.deepEqual(withFirst((e) => (e.secondary_proven = false)), [`${id}: second copy not proven recoverable`]);
  assert.match(withFirst((e) => (e.secondary_domain = 'Site-A')).join(), /secondary_domain must be non-empty kebab-case/);
});

test('recovery copies: report for the real register (does not fail the run)', () => {
  const failures = checkRecoveryCopies(register);
  console.log([`Recovery-copy check: ${failures.length ? 'FAIL' : 'PASS'} (${failures.length})`, ...failures.map((f) => `  - ${f}`)].join('\n'));
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  checkPaperclipPhi,
  checkSecrets,
  checkStoreSendEgress,
  redactForStoreSend,
  STORE_SEND_REDACTION_STUB,
} from './paperclip-phi.mjs';

const fictionalReference = 'Q7654321';
const toolList = 'Re: Check connectors (Lumen, Ripple, orbit-agent)';
const requestId = 'a7654321-1234-4321-8abc-123456789abc';
const agentConfig = '**Role:** Maintainer\n**Runtime Host:** worker\n**Canonical Hub:** Paperclip';

test('a UUID segment does not supply a record number for an agent instruction update', () => {
  const content = `${agentConfig}\nBefore continuing, re-check each \`review\` step.`;
  for (const payload of [
    { name: 'paperclip_update_agent_instructions', arguments: { file: { content }, requestId } },
    `${content}\nTask reference: \`${requestId}\``,
    `${content}\nFilename: instruction_${requestId}_draft.md`,
    { content: 'Patient name: tavi marnell', requestId },
    { content: 'status: ok', reference: fictionalReference },
  ]) {
    assert.equal(checkPaperclipPhi(payload).blocked, false);
  }
  // Under the canonical ai-rules filter (JOSA-1092), capitalised bigrams beside a bare UMRN are tightened to block.
  assert.deepEqual(checkPaperclipPhi({ content: agentConfig, reference: fictionalReference }), {
    blocked: true,
    tier: 'paperclip',
    reasons: ['paperclip_umrn_and_name'],
  });
});

test('a UUID beside a genuine record number does not suppress the patient check', () => {
  for (const reference of [
    `${requestId} ${fictionalReference}`,
    `${fictionalReference}_${requestId}`,
    `${requestId}_${fictionalReference}`,
    `MRN: 7654321 ${requestId}`,
    requestId.slice(0, -1),
  ]) {
    assert.deepEqual(checkPaperclipPhi({ content: 'Patient name: tavi marnell', reference }).reasons, [
      'umrn_and_labelled_name',
    ]);
  }
});

test('Paperclip accepts a bracketed tool list alongside a task ID; canonical filter blocks it beside a UMRN', () => {
  assert.deepEqual(
    checkPaperclipPhi({ description: toolList, taskId: 'a7654321-1234-4321-8abc-123456789abc' }),
    { blocked: false, tier: 'paperclip', reasons: [] },
  );
  // Under the canonical ai-rules filter (JOSA-1092), "Re: List" / "Lumen, Ripple" beside a UMRN is tightened to block.
  assert.deepEqual(
    checkPaperclipPhi({ description: 'Re: List agents [Lumen, Ripple]', reference: fictionalReference }),
    { blocked: true, tier: 'paperclip', reasons: ['paperclip_umrn_and_name'] },
  );
});

test('Paperclip still blocks a fictional patient name and reference', () => {
  for (const description of [
    'Re: tavi marnell (Lumen, Ripple)',
    'Re: check connectors (Lumen, Ripple)',
    'Re: Check connectors (Lumen, Ripple]',
    `${toolList}\nPatient name: tavi marnell`,
    'Patient name: Check connectors (Lumen, Ripple)',
  ]) {
    const result = checkPaperclipPhi({ description, reference: fictionalReference });
    assert.deepEqual(result, {
      blocked: true,
      tier: 'paperclip',
      reasons: ['umrn_and_labelled_name'],
    }, description);
  }
});

test('JOSA task ids and random UUIDs are not counted as a patient number (JOSA-953)', () => {
  for (const text of [
    'Name: Josh Simpson approved JOSA-953 and JOSA-1234567',
    'Name: Josh Simpson run a1234567-3612-4f2f-8694-3938c1e048e8 on JOSA-953',
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, false, text);
  }
});

test('real UMRN/MRN beside a name is still blocked, even next to a JOSA id or UUID', () => {
  for (const text of [
    'Name: Jane Citizen UMRN A1234567',
    'Name: Jane Citizen A1234567 JOSA-953',
    'Name: Jane Citizen MRN 1234567 run a1234567-3612-4f2f-8694-3938c1e048e8',
    'Name: Jane Citizen JOSA-A1234567',
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, true, text);
  }
});

test('a non-RFC UUID-shaped token whose first group is UMRN-shaped does not hide a bare UMRN beside a name', () => {
  for (const text of ['Name: Jane Citizen A1234567-0000-0000-0000-000000000000',
    'Name: Jane Citizen a1234567-0000-4000-0000-000000000000', 'Name: Jane Citizen f7654321-1111-2222-3333-444444444444',
    'Name: Jane a1234567-0000-0000-0000-000000000000 Citizen A1234567']) {
    assert.equal(checkPaperclipPhi(text).blocked, true, text);
  }
});
test('non-UMRN numbers beside a full name are allowed (issue id, date, time, UUID, port, year)', () => {
  const name = 'Joshua Simpson';
  for (const text of [
    `Setup test JOSA-1332 at Sunday 20 Dec 2026, 07:09 PM AWST by ${name}`,
    `${name} JOSA-1332`,
    `${name} 2026-12-20`,
    `${name} 20/12/2026 19:09:00`,
    `${name} 2026-12-20T11:09:00+08:00`,
    `${name} 2026-12-20T11:09:00.000Z`,
    `${name} Sunday 20 December 2026 07:09 PM Perth`,
    `${name} a1234567-1234-4321-8abc-123456789abc`,
    `${name} 00000000-0000-0000-0000-000000000000`,
    `${name} port 3101`,
    `${name} year 2026`,
    `${name} 3101`,
    `${name} 2026`,
    {
      name: 'paperclip_add_comment',
      arguments: {
        companyId: '9ce3e1b6-321c-44a2-9d62-f9a2956dbf01',
        taskId: '3392d519-a932-4d69-b831-f4d3f8ee6f61',
        requestId: 'a1234567-0000-4000-8000-000000000000',
        body: `Setup test JOSA-1332 at 2026-12-20 19:09 AWST. Signed in as ${name}. Port 3101.`,
      },
    },
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, false, JSON.stringify(text));
  }
});

test('a real UMRN beside a full name stays blocked', () => {
  for (const text of [
    'Joshua Simpson A1234567',
    'Joshua Simpson UMRN A1234567',
    'Joshua Simpson MRN 1234567',
    'Jane Citizen A1234567',
    'Jane Citizen UMRN A1234567',
    'Jane Citizen UMRN A1234567-0000-0000-0000-000000000000',
    'Jane Citizen MRN 1234567-0000-0000-0000-000000000000',
  ]) {
    const result = checkPaperclipPhi(text);
    assert.equal(result.blocked, true, text);
    assert.ok(result.reasons.length > 0, JSON.stringify(result));
  }
});

test('a short commit id next to a name is never exempted (it may be a real UMRN)', () => {
  for (const text of [
    'Name: Jane Citizen commit a1234567',
    'Patient Jane Citizen sha d5475172',
    'From: Jane Citizen d5475172',
    'From: Jane Citizen commit A1234567',
    'Name: Jane Citizen commit d5475172 UMRN A1234567',
    'Name: Jane Citizen commit d5475172 UMRN 1234567',
    'Name: Jane Citizen commit d5475172 d1234567',
    'Name: Jane Citizen merge b1234567',
    'Name: Jane Citizen hash a1234567',
    'Name: Jane Citizen commit\na1234567',
    'Name: Jane Citizen MRN commit d1234567',
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, true, text);
  }
});

test('checkSecrets catches labelled credential lines assembled at run time (JOSA-1053)', () => {
  const pwLabel = 'pass' + 'word';
  const pwValue = ['Hunter2', 'Example!'].join('-');
  const apiLabel = 'api' + '_key';
  const apiValue = ['K9mN2pQ8', 'rS4tV6wX'].join('');
  const clientSecretLabel = 'client' + '_secret';
  const clientSecretValue = ['Z1xC2vB3', 'nM4kL5jH'].join('');
  const ghToken = ['gh' + 'p', 'A'.repeat(24)].join('_');

  for (const payload of [
    `${pwLabel}: ${pwValue}`,
    `${pwLabel}=${pwValue}`,
    `"${pwLabel}": "${pwValue}"`,
    `db_${pwLabel}: "${pwValue}"`,
    `pass\u200Bword: ${pwValue}`,
    `${pwLabel}: [REDACTED]\n${pwLabel}: ${pwValue}`,
    { title: 'Account note', body: `${pwLabel}: ${pwValue}` },
    `${apiLabel}: ${apiValue}`,
    `${clientSecretLabel}=${clientSecretValue}`,
  ]) {
    const res = checkSecrets(payload);
    assert.equal(res.blocked, true, JSON.stringify(payload));
    assert.ok(res.reasons.includes('secret_assignment'), JSON.stringify(res));
  }

  const ghRes = checkSecrets(`token ${ghToken}`);
  assert.equal(ghRes.blocked, true);
  assert.ok(ghRes.reasons.includes('github_token'));
});

test('checkSecrets allows placeholders, secret-store references, non-secret tokens, and quoted label prose', () => {
  const pwLabel = 'pass' + 'word';
  const tokLabel = 'tok' + 'en';
  const pageTokLabel = 'page' + '_token';
  for (const payload of [
    `${pwLabel}: [REDACTED]`,
    `${pwLabel}: op://Agent API Keys/example/credential`,
    `${pwLabel}: process.env.SERVICE_PASS`,
    `${pwLabel}: placeholder-value`,
    `${pageTokLabel}: ${'abcdefgh' + '12345678'}`,
    `checkSecrets catches "${pwLabel}:" lines (test first)`,
    `checkSecrets catches "${pwLabel}:" lines and "${tokLabel}:" lines`,
    `### Agent ${tokLabel}:\nVerified on 2026-12-19`,
    { title: 'Status update', body: 'All checks passed cleanly.' },
  ]) {
    assert.deepEqual(checkSecrets(payload), { blocked: false, reasons: [] }, JSON.stringify(payload));
  }
});

// Timing helper: asserts near-linear scaling instead of a fixed wall-clock budget, so a slow
// shared CI runner cannot flake it while catastrophic regex backtracking (quadratic or worse)
// still fails. `build(scale)` returns the payload for the given size multiplier.
function bestOfMs(fn, runs = 5) {
  let best = Infinity;
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

function assertLinearTime(label, run, small, large, { factor = 4, maxRatio = 12, ceilingMs = 2000 } = {}) {
  run(small); // warm up JIT and regex compilation
  run(large);
  const tSmall = Math.max(bestOfMs(() => run(small)), 1); // floor at 1 ms: below that is timer noise
  const tLarge = bestOfMs(() => run(large));
  const ratio = tLarge / tSmall;
  assert.ok(
    ratio < maxRatio,
    `${label}: ${factor}x input took ${ratio.toFixed(1)}x longer (${tSmall.toFixed(1)} ms -> ${tLarge.toFixed(1)} ms); expected < ${maxRatio}x`,
  );
  assert.ok(tLarge < ceilingMs, `${label}: took ${tLarge.toFixed(0)} ms (ceiling ${ceilingMs} ms)`);
}

test('checkSecrets secret_assignment is linear-time and ignores plain-word values (JOSA-1053)', () => {
  const pwLabel = 'pass' + 'word';
  const tokLabel = 'tok' + 'en';
  const secLabel = 'sec' + 'ret';
  const builders = {
    big: (n) => 'word-'.repeat(n * 5000),
    bigToken: (n) => `${'word-'.repeat(n * 5000)}${tokLabel}`,
    bigPw: (n) => `${'word-'.repeat(n * 5000)}${pwLabel}: x`,
    aUnder: (n) => 'a_'.repeat(n * 12500),
    aUnderPw: (n) => `${'a_'.repeat(n * 12500)}${pwLabel}: x`,
    abUnder: (n) => 'A_B_'.repeat(n * 6250),
    abUnderToken: (n) => `${'A_B_'.repeat(n * 6250)}${tokLabel}`,
  };
  for (const [name, build] of Object.entries(builders)) {
    assertLinearTime(name, (n) => checkSecrets(build(n)), 1, 4);
  }
  for (const payload of [
    `Tok` + `en: refreshed`,
    `${secLabel}: none-configured`,
    `${pwLabel}: unchanged-since-install`,
    `${tokLabel}: expired_session_value`,
  ]) {
    assert.deepEqual(checkSecrets(payload), { blocked: false, reasons: [] }, payload);
  }
  // digit, symbol, or mixed case still blocks
  for (const v of ['abcdefgh1', 'abcdefgh!', 'abcdefghIJ']) {
    assert.equal(checkSecrets(`${pwLabel}: ${v}`).blocked, true, v);
  }
  // long names and long unseparated passphrases (reviewer examples, assembled at run time)
  const longName = ['MY', 'SUPER', 'LONG', 'SERVICE', 'ACCOUNT', 'DATABASE', 'PASS' + 'WORD'].join('_');
  const passphrase = ['correct', 'horse', 'battery', 'staple'].join('');
  assert.equal(checkSecrets(`${longName}=${['Hunter2', 'Example!'].join('-')}`).blocked, true);
  assert.equal(checkSecrets(`${pwLabel}: ${passphrase}`).blocked, true);
  assert.equal(checkSecrets(`a-b-c-d-${pwLabel}: Hunter2-Example!`).blocked, true);
});

// JOSA-1092: shared B3 case file (ai-rules main f8cacca, fixtures/safety-gate-cases.json). Synthetic data only.
const b3AllCases = JSON.parse(
  fs.readFileSync(new URL('../../pc/worker/fixtures/safety-gate-cases.json', import.meta.url), 'utf8'),
);
// clinical_path cases (renamed clinical folder) carry no text: they test the PC door's path check,
// not this text filter, and the ai-rules safety gate runs them against the door. Every other case runs here.
const b3Cases = b3AllCases.filter((c) => c.kind !== 'clinical_path');
assert.ok(b3Cases.length >= 7, 'expected shared B3 case file to contain at least 7 text cases');
// Secret cases that must block are split into parts so no scanner sees a whole secret; must_pass ones are plain text.
const b3Payload = (c) => (Array.isArray(c.secret_parts) ? c.secret_parts.join('') : (c.payload ?? c.text));
assert.ok(
  b3Cases.every((c) => b3Payload(c) !== undefined && b3Payload(c) !== null),
  'every shared B3 text case must have a payload',
);

for (const c of b3Cases) {
  const payload = b3Payload(c);
  test(`B3 shared case ${c.id} (${c.kind}, ${c.expect})`, () => {
    const res = checkPaperclipPhi(payload);
    assert.equal(res.tier, 'paperclip');
    if (c.expect === 'must_block') {
      assert.equal(res.blocked, true, `${c.id} must be blocked`);
      assert.ok(res.reasons.length > 0, `${c.id} must report at least one reason`);
    } else if (c.expect === 'must_pass' || c.expect === 'bare_id') {
      assert.equal(res.blocked, false, `${c.id} (${c.expect}) must pass on internal class`);
      assert.deepEqual(res.reasons, []);
    } else {
      assert.fail(`unexpected B3 case expectation: ${c.expect}`);
    }
  });
}

test('checkPaperclipPhi routes through canonical core filter and fails closed (JOSA-1092)', () => {
  // Canonical-only non-patient core block (made-up bank code)
  const bank = checkPaperclipPhi('Transfer details: BSB 012-345');
  assert.equal(bank.blocked, true);
  assert.equal(bank.tier, 'paperclip');
  assert.ok(bank.reasons.includes('bank_account'), JSON.stringify(bank));

  // Canonical-only secret block combined with local UMRN+name preserves both signals
  const secretCase = b3Cases.find((c) => c.kind === 'secret');
  const secretText = secretCase.secret_parts.join('');
  const combined = checkPaperclipPhi(`Patient: Avery Example | UMRN: A1234567 | ${secretText}`);
  assert.equal(combined.blocked, true);
  assert.ok(combined.reasons.includes('umrn_and_labelled_name'), JSON.stringify(combined));
  assert.ok(combined.reasons.includes('secret'), JSON.stringify(combined));

  // Fail closed when canonical filter throws or returns malformed output
  const errRes = checkPaperclipPhi('harmless text', {
    canonicalCheck: () => { throw new Error('boom'); },
  });
  assert.deepEqual(errRes, { blocked: true, tier: 'paperclip', reasons: ['canonical_filter_error'] });

  for (const bad of [null, undefined, {}, { blocked: 'yes' }, { blocked: 1 }, 'blocked']) {
    const res = checkPaperclipPhi('harmless text', { canonicalCheck: () => bad });
    assert.deepEqual(res, { blocked: true, tier: 'paperclip', reasons: ['canonical_filter_malformed'] });
  }

  // Canonical block with empty reasons list still reports a non-empty reason
  const emptyReasons = checkPaperclipPhi('harmless text', {
    canonicalCheck: () => ({ blocked: true, reasons: [] }),
  });
  assert.deepEqual(emptyReasons, { blocked: true, tier: 'paperclip', reasons: ['canonical_filter_blocked'] });
});

test('checkPaperclipPhi is not slow on 100 KB whitespace after UMRN: or 100 KB of a-b- (ai-rules #666)', () => {
  const builders = {
    umrnWhitespace: (n) => `UMRN:${' '.repeat(n * 25 * 1024)}`,
    aDashB: (n) => 'a-b-'.repeat(n * 6 * 1024),
  };
  for (const [name, build] of Object.entries(builders)) {
    assertLinearTime(name, (n) => checkPaperclipPhi(build(n)), 1, 4);
  }
});

test('checkStoreSendEgress and redactForStoreSend stay at least as strict (JOSA-1092)', () => {
  const secretCase = b3Cases.find((c) => c.kind === 'secret');
  const secretText = secretCase.secret_parts.join('');
  for (const blockedText of [
    'UMRN: A1234567',
    'Patient: Avery Example | UMRN: A1234567',
    'Patient: Avery Example DOB 01/02/1990',
    'Clozapine clinic follow-up note',
    'See https://health.wa.gov.au/example',
    'Medicare: 2123 45678 1',
    'IHI 800360 1234 5678 90',
    'NDIS participant no: 123456789',
    'DVA file no: WX123456',
    'MHA order ref: MHA-2026-01',
    'Transfer details: BSB 012-345',
    secretText,
  ]) {
    const egress = checkStoreSendEgress(blockedText);
    assert.equal(egress.blocked, true, blockedText);
    assert.ok(egress.reasons.length > 0, blockedText);
    assert.equal(redactForStoreSend(blockedText), STORE_SEND_REDACTION_STUB, blockedText);
  }
  assert.deepEqual(checkStoreSendEgress('Routine status update: all green.'), { blocked: false, reasons: [] });
  assert.equal(redactForStoreSend('Routine status update: all green.'), 'Routine status update: all green.');
});

test('in a technical note, a possible name far from a git commit id is allowed; a name near one, or beside any other number, is not', () => {
  const filler = 'the file was moved to the shared folder and the previous copy was removed after the backup ran ';
  for (const text of [
    `Merged commit a2141658 to main. ${filler}Access Broker restarted.`,
    `Re-add file permissions first. ${filler}Then deploy commit a2141658.`,
    `${filler}see release-notes-draft-20261220 for detail. ${filler}Live at d6628497 now.`,
    { title: 'Independent review', body: `Head is d8190670 today. ${filler}Reviewer: name two reviewers.` },
  ]) {
    assert.deepEqual(checkPaperclipPhi(text), { blocked: false, tier: 'paperclip', reasons: [] }, JSON.stringify(text));
  }
  for (const text of [
    // Near the number, in any order.
    'Jane Citizen a1234567',
    'a1234567 re-check file for amber green',
    're-registered jane citizen a1234567',
    'Jane Citizen was seen on the ward today and the result is back a1234567',
    'CITIZEN, Jane seen today a1234567',
    'Mrs jane citizen a1234567',
    'citizen_jane_a1234567.pdf',
    // Far away, but the number is not a plain commit id.
    `Jane Citizen. ${filler}A1234567`,
    `Jane Citizen. ${filler}g1234567`,
    `Jane Citizen. ${filler}UMRN a1234567`,
    `Jane Citizen. ${filler}Hospital number: a1234567`,
    `Jane Citizen. ${filler}The patient id is a1234567.`,
    `Jane Citizen. ${filler}Patient ID:        a1234567`,
    `Jane Citizen. ${filler}Hospital number on file a1234567`,
    `Jane Citizen. ${filler}See a1234567 (hospital number).`,
    `Jane Citizen. ${filler}a1234567 (ID)`,
    'Contact Jane Citizen the documents were copied to the shared folder today a1234567',
    'Contact Jane Mary Citizen the documents were copied to the shared folder now a1234567',
    "Contact Jane O'Brien the documents were copied to the shared folder for a1234567",
    "see a1234567 the documents were copied to the shared folder for the O'Brien Jane Contact",
    'Contact Zoë Citizen the documents were copied to the shared folder for a1234567',
    `Bob Example. ${filler}Jane O'Brien a1234567`,
    `Bob Example. ${filler}Review Jane Citizen a1234567`,
    `Jane Citizen. ${filler}See a1234567, her reference.`,
    `Jane Citizen. ${filler}Hospital number for the current admission: a1234567`,
    `Jane Citizen started clozapine. ${filler}See a1234567 today.`,
    `Jane Citizen, DOB 01/02/1990. ${filler}See a1234567 today.`,
    `Jane Citizen. The patient's number was checked at the front desk. ${filler}It is a1234567.`,
    `Jane Citizen. ${filler}See scan_a1234567 for detail.`,
    `Jane Citizen. ${filler}Commit d6628497, result A1234567`,
    `Jane Citizen\n${filler}\na1234567`,
    { name: 'Jane Citizen', note: filler, id: 'a1234567' },
    { note: `patient: jane citizen. ${filler}`, id: 'a1234567' },
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, true, JSON.stringify(text));
    if (typeof text === 'string') assert.equal(checkPaperclipPhi(`GitHub commit note. ${text}`).blocked, true, `technical: ${text}`);
  }
  // Not a technical note, or a technical note with care, age or birth wording or a clinical field: the whole text counts.
  assert.equal(checkPaperclipPhi(`Jane Citizen. ${filler}See a1234567 today.`).blocked, true, 'no technical word');
  for (const detail of [
    'Born 3 March 1961.', 'Aged 45.', 'Age is 45.', 'Age around 45.', 'A 45 year old man.', '45yo.', 'Birthday is 03/04/61.', 'Seen in clinic yesterday.', 'Admitted overnight.',
    'Reports hearing voices.', 'He feels hopeless.', 'She takes her tablets at night.', 'Started sertraline 50 mg.', 'Took an overdose.', 'Bed 12.',
    'Has diabetes.', 'Head injury on Monday.', 'Brought in by family.', 'Low mood since Monday.', 'Referred by the GP.',
  ]) {
    const text = `GitHub commit note. Jane Citizen. ${filler}${detail} See a1234567 today.`;
    assert.equal(checkPaperclipPhi(text).blocked, true, detail);
  }
  for (const field of ['dateOfBirth', 'presenting_problem', 'currentMedications', 'bedNumber', 'mentalState']) {
    const record = { title: 'Jane Citizen', body: `${filler}GitHub commit a1234567 noted.`, meta: { [field]: 'x' } };
    assert.equal(checkPaperclipPhi(record).blocked, true, field);
    assert.equal(checkPaperclipPhi({ body: JSON.stringify(record) }).blocked, true, `${field} as pasted JSON`);
    assert.equal(checkPaperclipPhi({ body: JSON.stringify(JSON.stringify(record)) }).blocked, true, `${field} as escaped JSON`);
    assert.equal(checkPaperclipPhi(`Jane Citizen. ${filler}GitHub commit a1234567 noted.\n${field}: x`).blocked, true, `${field} as a label`);
  }
  // A number with any label or field name other than one for a commit is a record number.
  const note = `GitHub commit note. Jane Citizen. ${filler}`;
  for (const label of ['UR: ', 'UR ', 'U.R. ', 'U/R ', 'U/R: ', 'U. R. ', 'hospital_number: ', 'hospitalNumber: ', '{"patientUmrn": "', 'patient_umrn=', 'HRN: ', 'PID ', 'medicalRecordNumber: ', 'case: ', 'folder: ', 'Other label: ', 'CRN: ', `CRN:${' '.repeat(30)}`, `CRN${' '.repeat(30)}: `, '| CRN | ', 'CRN\t', 'CRN \t ', 'CRN - ', 'CRN ']) {
    assert.equal(checkPaperclipPhi(`${note}${label}a1234567 noted`).blocked, true, label);
  }
  for (const field of ['hospital_number', 'hospitalNumber', 'ur', 'patientUmrn', 'caseNumber', 'recordNo', 'identifier', 'value']) {
    assert.equal(checkPaperclipPhi({ body: note, [field]: 'a1234567 noted' }).blocked, true, `${field} field`);
  }
  assert.equal(checkPaperclipPhi({ body: note, identifier: 'a\u200b1234567 noted' }).blocked, true, 'hidden character in a field');
  for (const label of ['commit: ', 'Head: ', 'sha=', 'Merged at ']) {
    assert.equal(checkPaperclipPhi(`${note}${label}a1234567 noted`).blocked, false, label);
  }
  // Outgoing text never gets the distance rule, even for a plainly technical note.
  const technical = `Jane Citizen. ${filler}GitHub commit a1234567 noted.`;
  assert.equal(checkPaperclipPhi(technical).blocked, false);
  assert.equal(checkPaperclipPhi(technical, { wholeText: true }).blocked, true);
  assert.equal(checkStoreSendEgress(technical).blocked, true);
  // The outgoing check still pairs a name anywhere with a birth date or clinical detail.
  const egress = checkStoreSendEgress(`Jane Citizen. ${filler}Commit d6628497. DOB 01/02/1990, started clozapine.`);
  assert.ok(egress.reasons.includes('name_plus_dob') && egress.reasons.includes('name_plus_clinical_detail'), egress.reasons.join());
  const started = Date.now();
  checkPaperclipPhi('a1234567 '.repeat(20000) + 'x'.repeat(200) + ' Jane Citizen.'.repeat(20000));
  for (const run of ['\t', '\t"', ' -', 'AB ', ': ']) checkPaperclipPhi(`git a1234567 ${run.repeat(50000)}z`);
  assert.ok(Date.now() - started < 1500, 'many ids and many names stay fast');
});

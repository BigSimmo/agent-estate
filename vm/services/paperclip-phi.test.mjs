import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyItem8RoutePolicy,
  checkPaperclipPhi,
  checkSecrets,
  checkStoreSendEgress,
  hidePrivate,
  OWN_AGENT_ALLOWLIST,
  redactForStoreSend,
} from './paperclip-phi.mjs';

// These tests cover the masking itself, so they run with josh's Paperclip patient switch on (its default is off).
const switchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-switch-'));
process.env.JOSH_FILTER_SWITCHES_PATH = path.join(switchDir, 'filter-switches.json');
fs.writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: true }));
test.after(() => fs.rmSync(switchDir, { recursive: true, force: true }));

const fictionalReference = 'Q7654321';
const toolList = 'Re: Check connectors (Lumen, Ripple, orbit-agent)';
const requestId = 'a7654321-1234-4321-8abc-123456789abc';
const agentConfig = '**Role:** Maintainer\n**Runtime Host:** worker\n**Canonical Hub:** Paperclip';

const H = '[patient number hidden]';
const hiddenNumber = { blocked: true, tier: 'paperclip', reasons: ['hidden_number'] };
const nothing = { blocked: false, tier: 'paperclip', reasons: [] };

test('a UUID segment does not supply a record number for an agent instruction update', () => {
  const content = `${agentConfig}\nBefore continuing, re-check each \`review\` step.`;
  for (const payload of [
    { name: 'paperclip_update_agent_instructions', arguments: { file: { content }, requestId } },
    `${content}\nTask reference: \`${requestId}\``,
    `${content}\nFilename: instruction_${requestId}_draft.md`,
    { content: 'Patient name: tavi marnell', requestId },
    { content: 'status: ok', reference: fictionalReference },
    { content: agentConfig, reference: fictionalReference },
  ]) {
    assert.equal(checkPaperclipPhi(payload).blocked, false);
    assert.deepEqual(hidePrivate(payload).value, payload);
  }
});

test('a UUID beside a genuine record number does not suppress the patient check', () => {
  assert.deepEqual(hidePrivate(`MRN: 7654321 ${requestId}`).value, `MRN: ${H} ${requestId}`);
  // Without a label the code is not a patient number under the light rule.
  for (const reference of [
    `${requestId} ${fictionalReference}`,
    `${fictionalReference}_${requestId}`,
    `${requestId}_${fictionalReference}`,
    requestId.slice(0, -1),
  ]) {
    const payload = { content: 'Patient name: tavi marnell', reference };
    assert.deepEqual(checkPaperclipPhi(payload), nothing, reference);
    assert.deepEqual(hidePrivate(payload).value, payload);
  }
});

test('Paperclip accepts a bracketed tool list alongside a task ID, with or without an unlabelled code', () => {
  assert.deepEqual(checkPaperclipPhi({ description: toolList, taskId: requestId }), nothing);
  assert.deepEqual(checkPaperclipPhi({ description: 'Re: List agents [Lumen, Ripple]', reference: fictionalReference }), nothing);
});

test('Paperclip passes a fictional patient name and unlabelled reference, and hides a labelled one', () => {
  for (const description of [
    'Re: tavi marnell (Lumen, Ripple)',
    'Re: check connectors (Lumen, Ripple)',
    'Re: Check connectors (Lumen, Ripple]',
    `${toolList}\nPatient name: tavi marnell`,
    'Patient name: Check connectors (Lumen, Ripple)',
  ]) {
    const payload = { description, reference: fictionalReference };
    assert.deepEqual(checkPaperclipPhi(payload), nothing, description);
    const labelled = { description: `${description}\nUMRN: ${fictionalReference}` };
    assert.deepEqual(checkPaperclipPhi(labelled), hiddenNumber, description);
    assert.deepEqual(hidePrivate(labelled).value, { description: `${description}\nUMRN: ${H}` });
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

// Each case is [text, what should come out].
const expectHidden = (cases) => {
  for (const [text, out] of cases) {
    assert.equal(hidePrivate(text).value, out, text);
    assert.equal(checkPaperclipPhi(text).blocked, out !== text, text);
  }
};

test('labelled UMRN/MRN beside a name is hidden, even next to a JOSA id or UUID; unlabelled codes pass', () => {
  expectHidden([
    ['Name: Jane Citizen UMRN A1234567', `Name: Jane Citizen UMRN ${H}`],
    ['Name: Jane Citizen MRN 1234567 run a1234567-3612-4f2f-8694-3938c1e048e8', `Name: Jane Citizen MRN ${H} run a1234567-3612-4f2f-8694-3938c1e048e8`],
    ['Name: Jane Citizen A1234567 JOSA-953', 'Name: Jane Citizen A1234567 JOSA-953'],
    ['Name: Jane Citizen JOSA-A1234567', 'Name: Jane Citizen JOSA-A1234567'],
  ]);
});

test('a non-RFC UUID-shaped token with a UMRN-shaped first group passes unlabelled, and a labelled number is hidden', () => {
  for (const text of ['Name: Jane Citizen A1234567-0000-0000-0000-000000000000',
    'Name: Jane Citizen a1234567-0000-4000-0000-000000000000', 'Name: Jane Citizen f7654321-1111-2222-3333-444444444444']) {
    expectHidden([[text, text]]);
  }
  expectHidden([['Name: Jane a1234567-0000-0000-0000-000000000000 Citizen UMRN A1234567',
    `Name: Jane a1234567-0000-0000-0000-000000000000 Citizen UMRN ${H}`]]);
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

test('a labelled UMRN beside a full name is hidden', () => {
  expectHidden([
    ['Joshua Simpson UMRN A1234567', `Joshua Simpson UMRN ${H}`],
    ['Joshua Simpson MRN 1234567', `Joshua Simpson MRN ${H}`],
    ['Jane Citizen UMRN A1234567', `Jane Citizen UMRN ${H}`],
    ['Joshua Simpson A1234567', 'Joshua Simpson A1234567'],
    ['Jane Citizen A1234567', 'Jane Citizen A1234567'],
  ]);
});

test('a labelled number beside a UUID is still hidden', () => {
  for (const text of [
    'Jane Citizen UMRN A1234567 00000000-0000-0000-0000-000000000000',
    'Jane Citizen MRN 1234567 00000000-0000-0000-0000-000000000000',
  ]) {
    assert.doesNotMatch(hidePrivate(text).value, /1234567/, text);
  }
});

test('a short commit id next to a name passes unless it is labelled or follows a patient word', () => {
  expectHidden([
    ['Name: Jane Citizen commit a1234567', 'Name: Jane Citizen commit a1234567'],
    ['From: Jane Citizen d5475172', 'From: Jane Citizen d5475172'],
    // A code written just before "UMRN" with no colon after the label counts as labelled too.
    ['Name: Jane Citizen commit d5475172 UMRN A1234567', `Name: Jane Citizen commit ${H} UMRN ${H}`],
    ['Name: Jane Citizen commit d5475172 UMRN: A1234567', `Name: Jane Citizen commit d5475172 UMRN: ${H}`],
    ['Name: Jane Citizen MRN commit d1234567', 'Name: Jane Citizen MRN commit d1234567'],
  ]);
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
  // Compare CPU time so scheduler delays do not distort the ratio. Keep the wall clock ceiling.
  const usage = process.cpuUsage;
  let cpu = Infinity;
  let wall = Infinity;
  for (let i = 0; i < runs; i += 1) {
    const before = usage();
    const t0 = performance.now();
    fn();
    wall = Math.min(wall, performance.now() - t0);
    const { user, system } = usage(before);
    cpu = Math.min(cpu, (user + system) / 1000);
  }
  return { cpu, wall };
}

// process.cpuUsage() can advance only once per clock tick (about 15.6 ms on Windows), which is
// coarser than these runs: a 4 ms run reads 0 and a 17 ms run reads 15.6, a false 15x ratio.
// Use CPU time only where it is fine-grained; otherwise compare wall time as before.
const cpuClockIsFine = (() => {
  let prev = process.cpuUsage();
  let step = Infinity;
  const t0 = performance.now();
  for (let seen = 0; seen < 20 && performance.now() - t0 < 50;) {
    const now = process.cpuUsage();
    const delta = now.user + now.system - (prev.user + prev.system);
    if (delta > 0) { step = Math.min(step, delta); prev = now; seen += 1; }
  }
  return step <= 100; // microseconds
})();

function assertLinearTime(label, run, small, large, { factor = 4, maxRatio = 12, ceilingMs = 2000 } = {}) {
  run(small); // warm up JIT and regex compilation
  run(large);
  const clock = cpuClockIsFine ? 'cpu' : 'wall';
  const tSmall = Math.max(bestOfMs(() => run(small))[clock], 1); // floor at 1 ms: below that is timer noise
  const measured = bestOfMs(() => run(large));
  const tLarge = measured[clock];
  const { wall } = measured;
  const ratio = tLarge / tSmall;
  assert.ok(
    ratio < maxRatio,
    `${label}: ${factor}x input took ${ratio.toFixed(1)}x longer ${clock} time (${tSmall.toFixed(1)} ms -> ${tLarge.toFixed(1)} ms); expected < ${maxRatio}x`,
  );
  assert.ok(wall < ceilingMs, `${label}: took ${wall.toFixed(0)} ms (ceiling ${ceilingMs} ms)`);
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

// Under the light rule "bare_id" cases are hidden too, and "must_block" means the number or secret is hidden.
for (const c of b3Cases) {
  const payload = b3Payload(c);
  test(`B3 shared case ${c.id} (${c.kind}, ${c.expect})`, () => {
    const res = checkPaperclipPhi(payload);
    assert.equal(res.tier, 'paperclip');
    const out = JSON.stringify(hidePrivate(payload).value);
    if (c.expect === 'must_block' || c.expect === 'bare_id') {
      assert.equal(res.blocked, true, `${c.id} must have something hidden`);
      assert.ok(res.reasons.length > 0, `${c.id} must report at least one reason`);
      const sensitive = c.sensitive ?? c.secret_parts.slice(c.sensitive_from).join('');
      assert.ok(!out.includes(sensitive), out);
      if (c.sensitive_name) assert.ok(out.includes(c.sensitive_name), out);
    } else if (c.expect === 'must_pass') {
      assert.equal(res.blocked, false, `${c.id} must pass`);
      assert.deepEqual(res.reasons, []);
      assert.deepEqual(hidePrivate(payload).value, payload);
    } else {
      assert.fail(`unexpected B3 case expectation: ${c.expect}`);
    }
  });
}

test('checkPaperclipPhi flags only the three hidden kinds', () => {
  assert.deepEqual(checkPaperclipPhi('Transfer details: BSB 012-345'), nothing);
  const secretCase = b3Cases.find((c) => c.kind === 'secret');
  const secretText = secretCase.secret_parts.join('');
  const text = `Patient: Avery Example | UMRN: A1234567 | ${secretText}`;
  assert.deepEqual([...checkPaperclipPhi(text).reasons].sort(), ['hidden_number', 'hidden_secret']);
  const out = hidePrivate(text).value;
  assert.ok(out.startsWith(`Patient: Avery Example | UMRN: ${H} | `), out);
  assert.ok(out.includes('[password hidden]') && !out.includes(secretText), out);
  assert.deepEqual(checkPaperclipPhi('Medicare: 2123 45678 1'), { blocked: true, tier: 'paperclip', reasons: ['hidden_medicare'] });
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

test('checkStoreSendEgress and redactForStoreSend follow the light rule', () => {
  const secretCase = b3Cases.find((c) => c.kind === 'secret');
  const secretText = secretCase.secret_parts.join('');
  for (const [text, out] of [
    ['UMRN: A1234567', `UMRN: ${H}`],
    ['Patient: Avery Example | UMRN: A1234567', `Patient: Avery Example | UMRN: ${H}`],
    ['Medicare: 2123 45678 1', 'Medicare: [Medicare number hidden]'],
  ]) {
    assert.equal(checkStoreSendEgress(text).blocked, true, text);
    assert.equal(redactForStoreSend(text), out, text);
  }
  assert.equal(checkStoreSendEgress(secretText).blocked, true);
  assert.ok(redactForStoreSend(secretText).includes('[password hidden]'));
  assert.ok(!redactForStoreSend(secretText).includes(secretText));
  for (const text of [
    'Patient: Avery Example DOB 01/02/1990',
    'Clozapine clinic follow-up note: 12.5 mg nocte',
    'See https://health.wa.gov.au/example',
    'IHI 800360 1234 5678 90',
    'NDIS participant no: 123456789',
    'DVA file no: WX123456',
    'MHA order ref: MHA-2026-01',
    'Routine status update: all green.',
  ]) {
    assert.deepEqual(checkStoreSendEgress(text), { blocked: false, reasons: [] }, text);
    assert.equal(redactForStoreSend(text), text);
  }
});

test('Item 8: 1 synthetic record across 5 callers — only listed signed-in own agent gets masked text', () => {
  const nowMs = Date.parse('2026-12-22T03:00:00Z');
  const future = nowMs + 60 * 60 * 1000;
  const past = nowMs - 60 * 60 * 1000;
  const record = {
    note: 'Patient: Test Person UMRN: Z9999999. Follow up plan unchanged.',
  };
  assert.ok(OWN_AGENT_ALLOWLIST.includes('hermes-cloud'));

  // Every caller gets the same answer: the number is hidden and the rest arrives.
  const signedIn = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: future };
  for (const caller of [
    signedIn,
    { ...signedIn, agentId: 'external-unlisted-bot' },
    null,
    { ...signedIn, expiresAt: past },
    { verified: false, verificationMethod: 'header', agentId: 'hermes-cloud', expiresAt: future,
      headers: { 'x-edge-client-id': 'hermes-cloud', 'x-agent-name': 'hermes-cloud', 'user-agent': 'hermes-cloud' } },
  ]) {
    const res = applyItem8RoutePolicy(record, caller, { nowMs });
    assert.equal(res.allowed, true);
    assert.equal(res.hidden, false);
    assert.equal(res.masked, true);
    assert.equal(res.outcome, 'masked');
    assert.deepEqual(res.value, { note: `Patient: Test Person UMRN: ${H}. Follow up plan unchanged.` });
  }

  // Medicare numbers and keys are hidden; bank and tax file numbers pass.
  for (const [note, out] of [
    ['Medicare: 2123 45678 1', 'Medicare: [Medicare number hidden]'],
    ['api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345', 'api_key = [password hidden]'],
    ['Transfer BSB 012-345', 'Transfer BSB 012-345'],
    ['TFN: 123 456 782', 'TFN: 123 456 782'],
  ]) {
    const res = applyItem8RoutePolicy({ note }, signedIn, { nowMs });
    assert.equal(res.allowed, true, note);
    assert.deepEqual(res.value, { note: out });
  }
});

test('Item 8: a saved write loses both the name and the number, whichever fields or distance separate them', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const filler = 'Slept well and ate breakfast with no concerns raised by staff overnight. '.repeat(6);
  const name = 'Test Person is settled. Plan unchanged.';
  const number = 'Review of UMRN Z9999999';
  const mustSave = [
    { title: number, description: name },
    { title: 'Test Person', description: number },
    { description: number, comment: name },
    { description: name, comment: number },
    { comments: [{ body: number }, { body: name }] },
    { comments: [{ body: name }, { body: number }] },
    { name: 'noop_note', arguments: { title: number, description: name } },
    { title: 'TEST PERSON', description: number },
    { title: 'jane citizen', description: 'UMRN: Z9999999' },
    { title: "Mary-Ann O'Brien", description: number },
    { description: `Patient: Test Person, UMRN: Z9999999. ${filler}Test Person left. ${filler}Z9999999 filed, test person seen.` },
    { patient: { name: 'jane citizen', umrn: 9999999 }, note: 'Later jane citizen was settled.' },
  ];
  // Only the labelled number changes; names and every other word stay.
  const expected = (payload) => JSON.parse(JSON.stringify(payload)
    .replace(/(UMRN:? )Z9999999/g, `$1${H}`).replace(`"umrn":9999999`, `"umrn":"${H}"`));
  for (const payload of mustSave) {
    const res = applyItem8RoutePolicy(payload, caller);
    assert.equal(res.outcome, 'masked', JSON.stringify(payload));
    const out = JSON.stringify(res.value);
    assert.ok(out.includes(H), out);
    assert.doesNotMatch(out, /UMRN:? Z9999999|"umrn":9999999/, out);
    if (!JSON.stringify(payload).includes('Z9999999 filed')) assert.deepEqual(res.value, expected(payload));
    assert.deepEqual(Object.keys(res.value), Object.keys(payload));
  }
  // A name used as a field name is not one of the three kinds, so the write goes on.
  const keyed = applyItem8RoutePolicy({ 'Test Person': 'Seen', note: 'Test Person UMRN Z9999999' }, caller);
  assert.deepEqual([keyed.allowed, keyed.value], [true, { 'Test Person': 'Seen', note: `Test Person UMRN ${H}` }]);
  // Ids, status words and clinical prose come through unchanged.
  const id = '11111111-1111-4111-8111-111111111111';
  const kept = applyItem8RoutePolicy({ issueId: id, status: 'in_progress', priority: 2, description: `${PAIR_TEXT} ${filler}` }, caller);
  assert.equal(kept.value.issueId, id);
  assert.equal(kept.value.status, 'in_progress');
  assert.equal(kept.value.priority, 2);
  assert.ok(kept.value.description.includes(filler.trim()));
});
const PAIR_TEXT = 'Patient: Test Person, UMRN: Z9999999.';

test('Item 8: one hospital number is masked the same way in every text field', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const labelled = 'Test Person MRN 1234567 seen today.';
  for (const payload of [
    { title: labelled, description: 'See chart ref 1234567 for the plan.' },
    { title: 'See chart ref 1234567 for the plan.', description: labelled },
    { title: 'Daily note', items: [{ meta: { lines: ['ok', ['chart ref 1234567.']] } }], description: labelled },
    { title: labelled, description: 'chart 123-4567, chart 123 4567, (1234567), scan_1234567.pdf, ref1234567, bed1234567, 1234567/2' },
    { title: 'Test Person MRN 123-4567 seen.', description: 'chart ref 1234567' },
    { title: 'Test Person MRN 1234567 5 mg given.', description: 'chart ref 1234567' },
    { title: 'Test Person umrn z1234567 seen.', description: 'chart ref 1234567 and Z 123 4567' },
    { patient: { name: 'Test Person', mrn: 1234567 }, description: 'chart ref 1234567' },
    { title: 'Test Person MRN 0123456 seen.', description: 'chart ref 123456' },
    { name: 'noop_note', arguments: { taskId: 'JOSA-12', title: labelled, body: 'chart ref 1234567' } },
  ]) {
    const res = applyItem8RoutePolicy(payload, caller);
    assert.equal(res.outcome, 'masked', JSON.stringify(payload));
    // The labelled occurrence is hidden; unlabelled repeats ("chart ref ...") pass unchanged.
    const expected = JSON.parse(JSON.stringify(payload)
      .replace(/((?:MRN|umrn) )(?:1234567|123-4567|0123456|z1234567)/g, `$1${H}`).replace('"mrn":1234567', `"mrn":"${H}"`));
    assert.deepEqual(res.value, expected);
    assert.notDeepEqual(res.value, payload);
  }
});

test('Item 8: other numbers, dates and ids are unchanged when a hospital number is masked', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const check = (number, rest) => {
    const res = applyItem8RoutePolicy({ title: `Test Person MRN ${number} seen.`, ...rest }, caller);
    assert.equal(res.outcome, 'masked', number);
    assert.deepEqual(res.value, { title: `Test Person MRN ${H} seen.`, ...rest });
  };
  check('1234567', {
    companyId: '11111111-1111-4111-8111-111111111111', taskId: 'JOSA-1234', status: 'in_progress', priority: 2, size: 12345678,
    description: 'Order 12345678 and 91234567, count 1234568, dose 1000 units, 0.1234567, commit ab1234567 and 1234567abc.',
  });
  check('12345678', { runId: '12345678-1234-4234-8234-123456789012', description: 'Run 12345678-1234-4234-8234-123456789012 done.' });
  check('20261222', { dueDate: '2026-12-22', description: 'Due 2026-12-22, seen 22-12-2026, at 2026-12-22T10:00:00.000Z.' });
  check('202612', { description: 'Due 2026-12-22.' });
  check('123456', { taskId: 'JOSA-123456', description: 'Filed under JOSA-123456 today.' });
  check('123 4500', { description: 'Dose 4500 units.' });
});

test('Item 8: a fixed field holding an unlabelled copy of a hidden number no longer refuses the write', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const title = 'Test Person MRN 1234567 seen.';
  const hidden = `Test Person MRN ${H} seen.`;
  for (const rest of [
    { taskId: '1234567' }, { company_id: 'c-1234567' }, { issueIds: ['x', '1234567'] }, { chart: 1234567 }, { nested: { 'ref 1234567': 'x' } },
    { taskId: 'Z1234567' },
  ]) {
    for (const [payload, out] of [
      [{ title, ...rest }, { title: hidden, ...rest }],
      [{ name: 'noop_note', arguments: { ...rest, title } }, { name: 'noop_note', arguments: { ...rest, title: hidden } }],
    ]) {
      const res = applyItem8RoutePolicy(payload, caller);
      assert.equal(res.allowed, true, JSON.stringify(payload));
      assert.deepEqual(res.value, out);
    }
  }
});

test('false alarm: a long task description with "Re-run" and short commit ids is not patient data', () => {
  const desc = [
    '1. Merge #581 (merge e6836968) and #578 (merged as a1d45197).',
    '2. Re-run the failing tests on the VM, then re-check sign-in.',
    '3. Head commit: c0123456. Revert to sha b7654321 if health fails.',
    '4. From the review: keep the 20 s read timeout.',
  ].join('\n');
  const verdict = checkPaperclipPhi(desc);
  assert.equal(verdict.blocked, false, verdict.reasons.join(','));
});

test('real patient records next to the new exemptions have the labelled number hidden', () => {
  for (const [record, out] of [
    ['Patient: Jane Citizen, UMRN A1234567, admitted today.', `Patient: Jane Citizen, UMRN ${H}, admitted today.`],
    ['Name: Jane Citizen\nUMRN: A1234567', `Name: Jane Citizen\nUMRN: ${H}`],
    ['Patient: Jane Citizen\nUMRN a1234567', `Patient: Jane Citizen\nUMRN ${H}`],
    ['Re: Jane Citizen A1234567 discharge', 'Re: Jane Citizen A1234567 discharge'],
    ['Re - Jane Citizen A1234567 discharge', 'Re - Jane Citizen A1234567 discharge'],
    ['Patient: Jane Citizen\nmerge A1234567', 'Patient: Jane Citizen\nmerge A1234567'],
    ['Patient: Jane Citizen\nnote a1234567', 'Patient: Jane Citizen\nnote a1234567'],
  ]) {
    assert.equal(hidePrivate(record).value, out, record);
  }
});

test('a Medicare number is hidden with spaces, dots or none, and the dose beside it is unchanged', () => {
  for (const number of ['2123 45670 1', '2123.45670.1', '2123456701']) {
    assert.match(hidePrivate(`Medicare ${number}, olanzapine 10 mg`).value, /^(?:Medicare )?\[Medicare number hidden\], olanzapine 10 mg$/, number);
  }
});

test('a labelled Medicare number deep inside nested data is hidden', () => {
  let value = { b: 'Medicare: 2123 45678 1' };
  for (let i = 0; i < 70; i++) value = { a: value };
  const out = JSON.stringify(hidePrivate(value).value);
  assert.ok(!out.includes('45678'));
  assert.ok(out.includes('[Medicare number hidden]'));
});

test('a password written with bold or code marks is hidden', () => {
  for (const [label, value] of [['**password:**', 'correcthorsebattery'], ['`secret`:', '`Zebra-Quartz-Lamp!`'], ['**token:**', 'hunter2-Example']]) {
    const out = hidePrivate(`${label} ${value}`).value;
    assert.ok(!out.includes(value.replace(/`/g, '')), out);
    assert.ok(out.includes('[password hidden]'), out);
  }
});

test('a Medicare number written with dots is hidden in text and in a named field', () => {
  for (const input of ['Medicare 2345.67890.1', { medicare: '2345.67890.1' }, { medicare_number: '2345.67890.1/2' }, '{"medicare":"2345.67890.1"}']) {
    const out = JSON.stringify(hidePrivate(input).value);
    assert.ok(!out.includes('67890'), out);
    assert.ok(out.includes('[Medicare number hidden]'), out);
  }
  assert.deepEqual(hidePrivate({ medicare: 'yes', version: '2345.67890.1', dose: '12.5 mg' }).value, { medicare: 'yes', version: '2345.67890.1', dose: '12.5 mg' });
});

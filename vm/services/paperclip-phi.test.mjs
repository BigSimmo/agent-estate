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
  OWN_AGENT_ALLOWLIST,
  redactForStoreSend,
  STORE_SEND_REDACTION_STUB,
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
  // A lone bank code is held again (31 Dec 2026).
  const bank = checkPaperclipPhi('Transfer details: BSB 012-345');
  assert.equal(bank.blocked, true, JSON.stringify(bank));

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
    'See https://health.wa.gov.au/example',
    'Medicare: 2123 45678 1',
    'IHI 800360 1234 5678 90',
    'NDIS participant no: 123456789',
    'DVA file no: WX123456',
    'MHA order ref: MHA-2026-01',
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

test('Item 8: 1 synthetic record across 5 callers — only listed signed-in own agent gets masked text', () => {
  const nowMs = Date.parse('2026-12-22T03:00:00Z');
  const future = nowMs + 60 * 60 * 1000;
  const past = nowMs - 60 * 60 * 1000;
  const record = {
    note: 'Patient: Test Person UMRN: Z9999999. Follow up plan unchanged.',
  };
  assert.ok(OWN_AGENT_ALLOWLIST.includes('hermes-cloud'));

  // 1. Listed signed-in own agent -> masked text returned
  const ok = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: 'bearer_token',
    agentId: 'hermes-cloud',
    expiresAt: future,
  }, { nowMs });
  assert.equal(ok.allowed, true);
  assert.equal(ok.hidden, false);
  assert.equal(ok.masked, true);
  assert.equal(ok.outcome, 'masked_own_agent');
  assert.ok(ok.value.note.includes('Follow up plan unchanged.'));
  assert.ok(!ok.value.note.includes('Z9999999'));
  assert.ok(!ok.value.note.includes('Test Person'));

  // 2. Unlisted signed-in agent -> hidden
  const unlisted = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: 'bearer_token',
    agentId: 'external-unlisted-bot',
    expiresAt: future,
  }, { nowMs });
  assert.equal(unlisted.allowed, false);
  assert.equal(unlisted.hidden, true);
  assert.equal(unlisted.value, null);

  // 3. No token -> hidden
  const none = applyItem8RoutePolicy(record, null, { nowMs });
  assert.equal(none.allowed, false);
  assert.equal(none.hidden, true);
  assert.equal(none.value, null);

  // 4. Expired token -> hidden
  const expired = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: 'bearer_token',
    agentId: 'hermes-cloud',
    expiresAt: past,
  }, { nowMs });
  assert.equal(expired.allowed, false);
  assert.equal(expired.hidden, true);
  assert.equal(expired.value, null);

  // 5. Forged header -> hidden
  const forged = applyItem8RoutePolicy(record, {
    verified: false,
    verificationMethod: 'header',
    agentId: 'hermes-cloud',
    headers: {
      'x-edge-client-id': 'hermes-cloud',
      'x-agent-name': 'hermes-cloud',
      'user-agent': 'hermes-cloud',
    },
    expiresAt: future,
  }, { nowMs });
  assert.equal(forged.allowed, false);
  assert.equal(forged.hidden, true);
  assert.equal(forged.value, null);

  // Secrets, and lone Medicare, bank and TFN numbers (held again 31 Dec 2026), stay blocked even for caller #1.
  const listed = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: future };
  for (const blockedPayload of [
    { note: 'Medicare: 2123 45678 1' },
    { note: 'Transfer BSB 012-345' },
    { note: 'TFN: 123 456 782' },
    { note: 'api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345' },
  ]) {
    const res = applyItem8RoutePolicy(blockedPayload, listed, { nowMs });
    assert.equal(res.allowed, false, JSON.stringify(blockedPayload));
    assert.equal(res.hidden, true, JSON.stringify(blockedPayload));
    assert.equal(res.value, null, JSON.stringify(blockedPayload));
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
  for (const payload of mustSave) {
    const res = applyItem8RoutePolicy(payload, caller);
    assert.equal(res.outcome, 'masked_own_agent', JSON.stringify(payload));
    assert.doesNotMatch(JSON.stringify(res.value), /test person|jane|citizen|mary|brien|9999999/i);
    assert.deepEqual(Object.keys(res.value), Object.keys(payload));
  }
  // A field name cannot be masked, so an identifier in one is refused.
  const keyed = applyItem8RoutePolicy({ 'Test Person': 'Seen', note: 'Test Person UMRN Z9999999' }, caller);
  assert.equal(keyed.allowed, false);
  assert.equal(keyed.value, null);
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
    assert.equal(res.outcome, 'masked_own_agent', JSON.stringify(payload));
    assert.doesNotMatch(JSON.stringify(res.value).replace(/[ -]/g, ''), /123456|testperson/i, JSON.stringify(payload));
    assert.equal(res.value.name, payload.name);
    assert.equal(res.value.arguments?.taskId, payload.arguments?.taskId);
  }
});

test('Item 8: other numbers, dates and ids are unchanged when a hospital number is masked', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const check = (number, rest) => {
    const res = applyItem8RoutePolicy({ title: `Test Person MRN ${number} seen.`, ...rest }, caller);
    assert.equal(res.outcome, 'masked_own_agent', number);
    assert.deepEqual({ ...res.value, title: null }, { title: null, ...rest });
  };
  check('1234567', {
    companyId: '11111111-1111-4111-8111-111111111111', taskId: 'JOSA-1234', status: 'in_progress', priority: 2, size: 12345678,
    description: 'Order 12345678 and 91234567, count 1234568, dose 1000 units, 0.1234567, commit ab1234567 and 1234567abc.',
  });
  check('12345678', { runId: '12345678-1234-4234-8234-123456789012', description: 'Run 12345678-1234-4234-8234-123456789012 done.' });
  check('20261222', { dueDate: '2026-12-22', description: 'Due 2026-12-22, seen 22-12-2026, at 2026-12-22T10:00:00.000Z.' });
  check('202612', { description: 'Due 2026-12-22.' });
  check('123456', { taskId: 'JOSA-123456', description: 'Filed under JOSA-123456 today.' });
  check('123 45000', { description: 'Dose 45000 units.' });
});

test('Item 8: a write is refused when a fixed field holds a masked hospital number', () => {
  const caller = { verified: true, verificationMethod: 'bearer_token', agentId: 'hermes-cloud', expiresAt: Date.now() + 60_000 };
  const title = 'Test Person MRN 1234567 seen.';
  for (const rest of [
    { taskId: '1234567' }, { company_id: 'c-1234567' }, { issueIds: ['x', '1234567'] }, { chart: 1234567 }, { nested: { 'ref 1234567': 'x' } },
    { taskId: 'Z1234567' },
  ]) {
    for (const payload of [{ title, ...rest }, { name: 'noop_note', arguments: { ...rest, title } }]) {
      const res = applyItem8RoutePolicy(payload, caller);
      assert.equal(res.allowed, false, JSON.stringify(payload));
      assert.equal(res.value, null);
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

test('still blocks: real patient records next to the new exemptions', () => {
  for (const record of [
    'Patient: Jane Citizen, UMRN A1234567, admitted today.',
    'Name: Jane Citizen\nUMRN: A1234567',
    'Re: Jane Citizen A1234567 discharge',
    'Re - Jane Citizen A1234567 discharge',
    'Patient: Jane Citizen\nmerge A1234567',
    'Patient: Jane Citizen\nUMRN a1234567',
    'Patient: Jane Citizen\nnote a1234567',
  ]) {
    assert.equal(checkPaperclipPhi(record).blocked, true, record);
  }
});

test('clinical words alone do not hold a message; anything that could be a person still does', () => {
  for (const clean of [
    'Clozapine clinic follow-up note',
    'clozapine review',
    'Discharge summary template',
    'Update the lithium monitoring guideline',
    'Patients were admitted as involuntary inpatients',
    'JOSA-1234: Review the clozapine page',
    'Add the schizophrenia topic to the library',
  ]) {
    assert.deepEqual(checkStoreSendEgress(clean), { blocked: false, reasons: [] }, clean);
    assert.equal(redactForStoreSend(clean), clean);
  }
  for (const held of [
    'Jane was admitted', 'Jane Citizen was admitted', 'JANE CITIZEN admitted', 'CITIZEN, Jane discharged',
    'Jane clozapine level low', 'JC admitted overnight', 'J.C. discharged', 'jane citizen was admitted with psychosis',
    're jane citizen, discharge summary', 'see jane citizen clozapine review', 'inpatient for jane citizen', 'jane citizen: clozapine started', 'jane_citizen admitted', 'Ja\u200bne admitted',
    'J\u0430ne admitted', 'April Ward was diagnosed with bipolar', 'May was discharged', 'Will was admitted',
    'Claude was admitted', 'Ward was discharged', 'Discharge summary for O\u2019Brien', 'Clozapine review.\nJane\nstable',
    'A1234567 admitted', 'a1234567 clozapine', 'triage note 1234567', 'A 12 345 678 inpatient', 'born 1990, admitted',
    'please ask jane citizen whether clozapine helps', 'clozapine started yesterday jane citizen 1 feb 1990', 'inpatient jane 2123  45678  1',
    'clozapine 1.234.567', 'clozapine 123\u2013456\u20137', 'clozapine 123\u00a0456\u00a07', 'jane inpatient 01/02/1990', 'jane inpatient 01.02.1990',
    'jane inpatient 0400.111.222', 'jane inpatient, 1 February 1990', 'jane inpatient, feb 1st 1990',
    'DOB 01/02/1990 admitted', 'admitted, date of birth 1 Feb 1990', 'WA Health triage note', 'WA Health roster',
  ]) {
    assert.equal(checkStoreSendEgress(held).blocked, true, held);
  }
});

test('a name with a number, a birth date or a label is caught for surnames that are places, words or like a medicine', () => {
  const people = ['Jane Citizen', 'John Perth', 'Jessica Ward', 'April West', 'Paul Lithgow', 'Ada Valpro', 'Claude Page', 'Mark Albany'];
  for (const name of people) {
    for (const text of [`Patient: ${name} UMRN A1234567`, `Patient: ${name} DOB 01/02/1990`, `Patient: ${name} admitted`]) {
      assert.equal(checkStoreSendEgress(text).blocked, true, text);
    }
    assert.equal(checkPaperclipPhi(`Patient: ${name} UMRN A1234567`).blocked, true, name);
  }
});

test('the possible-person check stays fast on long text', () => {
  for (const unit of ['a ', 'was ', 'jane ', '1 ', "for ", 'J.', '  ', 'x was,']) {
    const started = performance.now();
    checkStoreSendEgress(`clozapine ${unit.repeat(50_000 / unit.length)}`);
    assert.ok(performance.now() - started < 3000, unit);
  }
});

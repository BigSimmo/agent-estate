import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPaperclipPhi, checkSecrets } from './paperclip-phi.mjs';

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
    { content: agentConfig, reference: fictionalReference },
  ]) {
    assert.equal(checkPaperclipPhi(payload).blocked, false);
  }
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

test('Paperclip accepts a bracketed tool list alongside a task ID or standalone reference', () => {
  for (const payload of [
    { description: toolList, taskId: 'a7654321-1234-4321-8abc-123456789abc' },
    { description: 'Re: List agents [Lumen, Ripple]', reference: fictionalReference },
  ]) {
    assert.deepEqual(checkPaperclipPhi(payload), { blocked: false, tier: 'paperclip', reasons: [] });
  }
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
    'Name: Jane Citizen a1234567-0000-0000-0000-000000000000',
    'Name: Jane Citizen JOSA-A1234567',
  ]) {
    assert.equal(checkPaperclipPhi(text).blocked, true, text);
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

test('checkSecrets secret_assignment is linear-time and ignores plain-word values (JOSA-1053)', () => {
  const pwLabel = 'pass' + 'word';
  const tokLabel = 'tok' + 'en';
  const secLabel = 'sec' + 'ret';
  const big = 'word-'.repeat(20000);
  const aUnder = 'a_'.repeat(50000);
  const abUnder = 'A_B_'.repeat(25000);
  for (const payload of [big, `${big}${tokLabel}`, `${big}${pwLabel}: x`, aUnder, `${aUnder}${pwLabel}: x`, abUnder, `${abUnder}${tokLabel}`]) {
    const t0 = performance.now();
    checkSecrets(payload);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `took ${ms.toFixed(1)} ms for ${payload.length} chars`);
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

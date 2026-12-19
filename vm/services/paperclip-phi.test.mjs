import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPaperclipPhi } from './paperclip-phi.mjs';

const fictionalReference = 'Q7654321';
const toolList = 'Re: Check connectors (Lumen, Ripple, orbit-agent)';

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

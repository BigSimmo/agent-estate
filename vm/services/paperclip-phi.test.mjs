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

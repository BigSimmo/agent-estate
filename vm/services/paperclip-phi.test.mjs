import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPaperclipPhi } from './paperclip-phi.mjs';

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

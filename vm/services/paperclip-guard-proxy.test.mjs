import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textHasValidProof } from './paperclip-guard-proxy.mjs';

test('export preserves the guard validator decisions', () => {
  const cases = [
    [null, false, false, false],
    ['ACK', false, false, false],
    ['[PROOF] done', false, false, false],
    ['[PROOF] command=check exit_code=1', false, false, false],
    ['[PROOF] exit_code=0', false, false, false],
    ['[PROOF] command=check\nexit_code=0', false, false, false],
    ['[PROOF] command=check exit_code=0', false, true, false],
    ['[PROOF] command=check verified_at=2026-12-13', false, true, false],
    ['[PROOF] pr_merged_url=example', false, false, true],
    ['[PROOF] [github-webhook]', false, false, true],
    ['[PROOF] pr_merged_url=example', true, true, false],
    ['[PROOF] [github-webhook]\r\n[PROOF] command=check exit_code=0', false, true, false],
  ];
  for (const [body, allowWebhookProof, valid, forgedWebhookProof] of cases) {
    assert.deepEqual(textHasValidProof(body, { allowWebhookProof }), { valid, forgedWebhookProof }, String(body));
  }
});

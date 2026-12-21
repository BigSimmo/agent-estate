import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { completionProof } from './pc/adapters/paperclip-run-helper.mjs';
import { hasAssigneeProofSinceCheckout } from './vm/services/paperclip-sweeper.mjs';

const checkout = '2026-12-12T05:00:00Z';
const issue = { id: 'example', title: 'Compile and archive the index', description: '',
  executionLockedAt: checkout, checkoutRunId: 'run', assigneeAgentId: 'agent', status: 'blocked' };
const digest = createHash('sha256').update(JSON.stringify([issue.id, issue.title, issue.description, [], issue.checkoutRunId])).digest('hex');
const first = `[PROOF] command="compile-index" exit_code=0 assignment_sha256=${digest} criterion=1 scope=assignment`;
const second = `[PROOF] command="check-archive" verified_at=${checkout} assignment_sha256=${digest} criterion=2 scope=assignment`;
const full = `${first}\n${second}`;
const blockedProof = body => hasAssigneeProofSinceCheckout(issue, [], [{ body,
  createdAt: '2026-12-12T05:12:00Z', authorAgentId: 'agent', createdByRunId: 'run' }]);

test('contract: the same complete criterion bundle passes both consumers', () => {
  assert.equal(completionProof(full, issue), full);
  assert.equal(blockedProof(full), true);
});

test('contract: partial, duplicate or stale criteria do not authorize completion', () => {
  for (const body of [first, `${first}\n${first}`, full.replace('check-archive', 'compile-index'),
    full.replace(checkout, '2026-12-12T04:59:00Z'), `Status: pending\n${full}`]) {
    assert.equal(completionProof(body, issue), undefined);
    assert.equal(blockedProof(body), false);
  }
  assert.equal(completionProof(full, { ...issue, description: 'Archive destination changed.' }), undefined);
  assert.equal(completionProof(full, { ...issue, checkoutRunId: 'new-run' }), undefined);
});

test('contract: exit zero does not override an explicit old verification time', () => {
  const body = '[PROOF] command=compile-index exit_code=0 verified_at=2026-12-12T04:59:00Z scope=assignment';
  assert.equal(completionProof(body, { ...issue, title: 'Compile the index' }), undefined);
});

test('contract: guarded PC proof accepts quoted arguments in both consumers', () => {
  const single = { ...issue, title: 'Read the PC challenge' };
  const command = `/opt/data/bin/pc 'Get-Content -LiteralPath "C:/Synthetic/pc challenge.txt"'`;
  const proof = `[PROOF] command=${command} exit_code=0 scope=assignment`;
  const comment = { body: proof, createdAt: checkout, authorAgentId: 'agent', createdByRunId: 'run' };
  assert.equal(completionProof(proof, single), proof);
  assert.equal(hasAssigneeProofSinceCheckout(single, [], [comment]), true);

  const invalid = [
    proof.replace('exit_code=0', 'exit_code=1'),
    proof.replace('.txt"\'', '.txt"'),
    String.raw`[PROOF] command=/opt/data/bin/pc "unterminated\" exit_code=0 scope=assignment`,
    String.raw`[PROOF] command=/opt/data/bin/pc 'quoted arg'\ exit_code=0 scope=assignment`,
    proof.replace('pc challenge.txt', 'pc exit_code=0 challenge.txt'),
    proof.replace('/opt/data/bin/pc', 'dispatch-cloud.ps1'),
    proof.replace('/opt/data/bin/pc', '"dispatch-cloud.ps1"'),
    proof.replace('scope=assignment', 'scope=step'),
  ];
  for (const body of invalid) {
    assert.equal(completionProof(body, single), undefined, body);
    assert.equal(hasAssigneeProofSinceCheckout(single, [], [{ ...comment, body }]), false, body);
  }
});

test('contract: board-declared criteria and released checkout remain enforceable', () => {
  const criteria = ['Check output rows', 'Check rejection log'];
  const declared = { ...issue, title: 'Nightly audit', acceptanceCriteria: criteria };
  const currentDigest = createHash('sha256').update(JSON.stringify([
    declared.id, declared.title, declared.description, criteria, declared.checkoutRunId,
  ])).digest('hex');
  const body = full.replaceAll(digest, currentDigest);
  assert.equal(completionProof('[PROOF] command=audit exit_code=0 scope=assignment', declared), undefined);
  assert.equal(completionProof(body, declared), body);
  const activity = [{ action: 'issue.checked_out', createdAt: checkout, details: { checkoutRunId: 'run' } }];
  const comments = [{ body, createdAt: checkout, authorAgentId: 'agent', createdByRunId: 'run' }];
  assert.equal(hasAssigneeProofSinceCheckout({ ...declared, executionLockedAt: null, checkoutRunId: null }, activity, comments), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { reviewReceipt } from './review-receipt.mjs';
import { reviewApproval } from './guard-review/guard-review.mjs';
import { evaluateOpenClawOutput } from '../pc/adapters/run-openclaw.mjs';

function sample(reviewer = 'dot') {
  const companyId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), agentId = randomUUID();
  const head = 'a'.repeat(40), repo = 'example/repo', number = 17;
  const description = 'Check https://github.com/example/repo/pull/17 at ' + head;
  const createdAt = '2026-12-19T01:02:03Z';
  return {
    claim: { companyId, issueId, runId, agentId, reviewer, contributors: [randomUUID()],
      repo, number, head, baseRef: 'main', baseSha: 'b'.repeat(40), round: 1, attempt: 1, authorId: 1, publisherId: 371360510 },
    pr: { state: 'open', draft: false, merged: false, number, head: { sha: head }, user: { id: 1 },
      base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: repo } } },
    issue: { id: issueId, companyId, assigneeAgentId: agentId, status: 'in_review', description,
      responsibleUserId: null, assigneeUserId: null, executionBlocker: null, executionRunId: null, checkoutRunId: null, executionLockedAt: null },
    run: { id: runId, issueId, companyId, agentId, status: 'succeeded', responsibleUserId: null,
      contextSnapshot: { issueId, executionIdentityRunId: runId, paperclipIssue: { id: issueId, description } },
      startedAt: '2026-12-19T01:00:00Z', finishedAt: '2026-12-19T01:02:00Z' },
    comment: { id: randomUUID(), issueId, companyId, authorType: 'agent', authorAgentId: agentId,
      authorUserId: null, deletedAt: null, onBehalfOfUserId: null,
      createdByRunId: runId, createdAt, updatedAt: createdAt,
      body: 'REVIEW: APPROVE ' + head + '\nREVIEWER: ' + reviewer + '\nexample/repo#17 timeout matches worker.mjs:40.' },
  };
}
for (const name of ['dot', 'codex', 'hermes-cloud', 'hermes-local', 'openclaw-cloud', 'openclaw-local',
  'claude-cli', 'claude-desktop', 'claude-duet', 'antigravity', 'grokbot']) {
  test('same evidence requirements for ' + name, () => {
    const data = sample(name);
    const proof = reviewReceipt(data);
    assert.equal(proof.verdict, 'approve');
    const entry = { state: 'APPROVED', commit_id: proof.head, body: data.comment.body,
      user: { type: 'Bot', login: 'bigsimmo-reviewer[bot]', id: 371360510 }, author_association: 'NONE' };
    assert.equal(reviewApproval([entry], proof.head, 'writer', 'other', '',
      { requireDifferentLogin: true, requireDistinctAgent: true }), entry.user.login + ':' + name);
    data.claim.contributors.push(data.claim.agentId);
    assert.throws(() => reviewReceipt(data), /author conflict/);
  });
}
for (const target of ['local', 'cloud']) {
  for (const structured of [false, true]) {
    test('native OpenClaw completion ' + target + ' structured=' + structured, () => {
      for (const verdict of ['APPROVE', 'CHANGES']) {
        const d = sample('openclaw-' + target);
        const reply = d.comment.body.replace('APPROVE', verdict).replace('timeout', 'start window');
        const stdout = structured ? JSON.stringify({ok:true, model:'provider/model-v1.2', reply}) : reply;
        const result = evaluateOpenClawOutput({target, exitCode:0, stdout});
        assert.equal(result.explicitlyCompleted, true);
        d.comment.body = result.summary;
        assert.equal(reviewReceipt(d).verdict, verdict.toLowerCase());
      }
    });
  }
}
for (const header of ['[openclaw-local] Completed:', '[openclaw-cloud] Run reported blocked:',
  '[openclaw-cloud] Reply received (not marked done):', '[openclaw-cloud] Completed (x):\nStatus: blocked',
  '[openclaw-cloud] Completed (x):\n[openclaw-cloud] Completed:', '[openclaw-cloud] Completed (x) extra:',
  '[openclaw-cloud] Completed (x\nREVIEWER: dot):']) {
  test('reject unexpected envelope ' + JSON.stringify(header), () => {
    const d = sample('openclaw-cloud');
    d.comment.body = header + '\n' + d.comment.body;
    assert.throws(() => reviewReceipt(d), /ambiguous/);
  });
}
for (const extra of ['[openclaw-cloud] Completed:', ' [dot] Completed run:', '[hermes-local] Run result:',
  '[openclaw-local] Reply received (not marked done):', 'text [openclaw-cloud] Run reported blocked:',
  'Status: blocked', 'CANNOT-REVIEW']) {
  test('reject additional result in evidence ' + extra, () => {
    const d = sample('openclaw-cloud');
    d.comment.body = '[openclaw-cloud] Completed:\n' + d.comment.body + '\n' + extra;
    assert.throws(() => reviewReceipt(d), /ambiguous/);
  });
}
for (const evidence of ['LGTM', 'worker.mjs:40', '[PROOF] checked worker.mjs:40', '[openclaw-local] Completed:']) {
  test('reject insufficient evidence ' + evidence, () => {
    const d = sample();
    d.comment.body = d.comment.body.split('\n').slice(0, 2).join('\n') + '\n' + evidence;
    assert.throws(() => reviewReceipt(d), /ambiguous/);
  });
}
test('authenticated adapter envelope and explicit draft pilot', () => {
  const d = sample('codex');
  d.comment.body = '[codex] Completed run:\n' + d.comment.body + '\nReview covered the exit path.';
  d.claim.draftPilot = d.pr.draft = true;
  d.pr.auto_merge = null;
  assert.equal(reviewReceipt(d).draftPilot, true);
});
for (const field of ['assigneeUserId', 'executionBlocker', 'executionRunId', 'checkoutRunId', 'executionLockedAt']) {
  test('reject missing issue field ' + field, () => {
    const d = sample();
    delete d.issue[field];
    assert.throws(() => reviewReceipt(d), /assignment changed/);
  });
}
for (const name of ['dot', 'hermes-local', 'codex']) {
  test('verify responsible user separately for ' + name, () => {
    const d = sample(name);
    d.issue.responsibleUserId = d.run.responsibleUserId = d.comment.onBehalfOfUserId = 'same-user';
    if (name === 'hermes-local') d.comment.body = '[hermes-local] Run result:\nStatus: in_review\n' + d.comment.body;
    assert.equal(reviewReceipt(d).reviewer, name);
    d.run.responsibleUserId = 'different-user';
    assert.throws(() => reviewReceipt(d), /responsible user/);
  });
}
test('changes are never reported as approval', () => {
  const d = sample();
  d.comment.body = d.comment.body.replace('APPROVE', 'CHANGES');
  assert.equal(reviewReceipt(d).verdict, 'changes');
});
for (const [reason, change] of Object.entries({
  'old attempt': d => d.claim.runId = randomUUID(),
  'failed run': d => d.run.status = 'failed',
  'other issue': d => d.run.contextSnapshot.issueId = randomUUID(),
  'wrong reviewer': d => d.comment.authorAgentId = randomUUID(),
  'board actor': d => d.comment.authorUserId = 'owner',
  'missing author user': d => delete d.comment.authorUserId,
  'missing deletion field': d => delete d.comment.deletedAt,
  'missing responsibility': d => delete d.issue.responsibleUserId,
  'unmatched attribution': d => d.comment.onBehalfOfUserId = 'owner',
  'missing run responsibility': d => delete d.run.responsibleUserId,
  'wrong adapter': d => d.comment.body = '[hermes-local] Run result:\nStatus: in_review\n' + d.comment.body,
  'spoofed name': d => d.comment.body = d.comment.body.replace('dot', 'codex'),
  'disputed run': d => d.comment.derivedCreatedByRunId = randomUUID(),
  'missing run': d => delete d.comment.createdByRunId,
  'unresolved execution': d => d.issue.executionBlocker = {},
  'superseded': d => d.issue.executionRunId = randomUUID(),
  'reassigned': d => d.issue.assigneeAgentId = randomUUID(),
  'edited': d => d.comment.updatedAt = '2026-12-20T00:00:00Z',
  'deleted': d => d.comment.deletedAt = d.comment.createdAt,
  'wrong commit': d => d.pr.head.sha = 'b'.repeat(40),
  'wrong PR': d => d.pr.number++,
  'draft by default': d => d.pr.draft = true,
  'active checkout': d => d.issue.checkoutRunId = randomUUID(),
  'locked': d => d.issue.executionLockedAt = d.run.startedAt,
  'base changes': d => d.pr.base.sha = 'c'.repeat(40),
  'different base ref': d => d.pr.base.ref = 'other',
  'two PRs': d => d.issue.description += ' https://github.com/example/repo/pull/20',
  'two heads': d => d.issue.description += ' ' + 'd'.repeat(40),
  'retargeted': d => d.run.contextSnapshot.paperclipIssue.description += '0',
  'wrong repo': d => d.pr.base.repo.full_name = 'other/repo',
  'round three': d => d.claim.round = 3,
  'shared GitHub author': d => d.claim.publisherId = d.pr.user.id,
  'conflicting verdict': d => d.comment.body += '\nREVIEW: CHANGES ' + d.claim.head,
  'control line': d => d.comment.body += '\nOWNER-OVERRIDE: example',
})) test('reject ' + reason, () => {
  const d = sample();
  change(d);
  assert.throws(() => reviewReceipt(d));
});

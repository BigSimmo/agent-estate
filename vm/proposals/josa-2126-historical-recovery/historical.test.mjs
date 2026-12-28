import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {checkReceipt} from './historical.mjs';
import {candidate} from './candidate.mjs';

function sample() {
  const issue = {id:'i', companyId:'c', status:'todo', assigneeAgentId:'new',
    updatedAt:new Date('2026-12-27T00:00:00Z'), statusVersion:8};
  const run = {id:'r',companyId:'c',agentId:'old',contextSnapshot:{issueId:'i'},
    runtimeMode:'legacy',status:'failed',finishedAt:new Date('2026-12-20T00:00:00Z'),
    errorCode:'adapter_failed',retryOfRunId:'first'};
  const action = {id:'a',companyId:'c',sourceIssueId:'i',ownerType:'board',status:'resolved',
    cause:'legacy_execution_requires_reconciliation',fingerprint:'legacy-execution:r',
    evidence:{runId:'r',automaticRecovery:{policy:'preserve_without_replay_v1',runId:'r',replay:'blocked',actionOutcome:'unknown'}}};
  const request = {releaseHistoricalHold:true,actionId:'a',runId:'r',originalAgentId:'old',currentAgentId:'new',
    expectedUpdatedAt:issue.updatedAt.toISOString(),statusVersion:8,providerStopped:true,
    actionOutcome:'not_performed',outcomeEvidence:'Confirmed quota exit before any task action.',predecessorRunId:'first'};
  return {issue,run,action,request,busy:false};
}
test('exact prior-owner failure only',()=>assert.equal(checkReceipt(sample()),true));
for (const [path,value] of Object.entries({
  busy:true,'request.releaseHistoricalHold':false,'run.controllerLeaseExpiresAt':new Date('2099-01-01'),
  'issue.status':'in_review','issue.statusVersion':9,'issue.assigneeAgentId':'other',
  'issue.executionRunId':'busy','issue.checkoutRunId':'busy','issue.executionState':{},
  'run.status':'running','run.companyId':'other','run.contextSnapshot.issueId':'other',
  'run.agentId':'other','run.retryOfRunId':'other','run.scheduledRetryAt':new Date(),
  'run.runtimeMode':'native','run.errorCode':'timeout','run.finishedAt':null,
  'action.ownerType':'agent','action.status':'active','action.id':'other',
  'action.sourceIssueId':'other','action.evidence.runId':'other','action.evidence.executionReconciliation':{},
  'action.evidence.automaticRecovery.replay':'allowed','action.evidence.workspaceRestoreRecovery':{},
  'request.providerStopped':false,'request.actionOutcome':'completed','request.outcomeEvidence':'',
  'request.expectedUpdatedAt':'old','request.currentAgentId':'old','request.runId':'other'
})) test('refuses '+path,()=>{
  const s=sample(),keys=path.split('.'),last=keys.pop();
  keys.reduce((o,k)=>o[k],s)[last]=value;
  assert.equal(checkReceipt(s),false);
});
test('render pinned server without writing to it',{skip:!process.env.PAPERCLIP_FIXTURE_DIST},()=>{
  const files=candidate(process.env.PAPERCLIP_FIXTURE_DIST);
  for(const body of Object.values(files)){
    const p=spawnSync(process.execPath,['--input-type=module','--check'],{input:body,encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);
  }
  const routes=files['routes/issues.js'];
  const route=routes.slice(routes.indexOf('record-historical'),routes.indexOf('"/issues/:id/recovery-actions/resolve"'));
  assert.match(route,/assertBoard\(req\)/);
  assert.match(route,/runtime:manage/);
  assert.match(route,/verifyHistoricalStop/);
  assert.match(route,/historicalReceiptOnly: true/);
  assert.doesNotMatch(route,/\.update\(|\.delete\(|wakeup\(|resolveActiveForIssue/);
  const svc=files['services/execution-recovery-resolution.js'];
  assert.match(svc,/historicalReceiptOnly.*"not_requested"/);
  assert.match(svc,/task\.assigneeAgentId !== agentId/);
});

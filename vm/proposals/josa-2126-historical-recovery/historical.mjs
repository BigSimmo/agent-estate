// Server-only policy for a *settled* legacy failure. No retry or issue mutation.
export function checkReceipt({ issue, run, action, request: q, busy }) {
  if (!issue || !run || !action || busy || q.releaseHistoricalHold !== true) return false;
  if (run.controllerLeaseExpiresAt != null && !(run.controllerLeaseExpiresAt <= new Date())) return false;
  const e = action.evidence;
  return issue.status === 'todo' && issue.assigneeAgentId === q.currentAgentId &&
    issue.assigneeUserId == null && issue.executionState == null &&
    !issue.checkoutRunId && !issue.executionRunId && !issue.executionLockedAt &&
    issue.updatedAt.toISOString() === q.expectedUpdatedAt && issue.statusVersion === q.statusVersion &&
    run.id === q.runId && run.companyId === issue.companyId &&
    run.agentId === q.originalAgentId && run.agentId !== q.currentAgentId &&
    run.contextSnapshot?.issueId === issue.id && (!run.issueId || run.issueId === issue.id) &&
    !run.nativeIssueId && run.runtimeMode === 'legacy' && run.status === 'failed' &&
    run.errorCode === 'adapter_failed' && !!run.finishedAt && run.finishedAt < issue.updatedAt &&
    !run.scheduledRetryAt && run.retryOfRunId === q.predecessorRunId &&
    action.id === q.actionId && action.companyId === issue.companyId &&
    action.sourceIssueId === issue.id && action.status === 'resolved' && action.ownerType === 'board' &&
    action.cause === 'legacy_execution_requires_reconciliation' &&
    action.fingerprint === 'legacy-execution:' + run.id &&
    e?.runId === run.id && e.automaticRecovery?.replay === 'blocked' &&
    e.automaticRecovery.policy === 'preserve_without_replay_v1' && e.automaticRecovery.runId === run.id &&
    e.automaticRecovery.actionOutcome === 'unknown' &&
    !['executionReconciliation', 'workspaceRestoreFailure', 'workspaceRestoreRecovery',
      'systemRecovery', 'continuationDeliveryOwner'].some(k => k in e) &&
    q.providerStopped === true && q.actionOutcome === 'not_performed' &&
    typeof q.outcomeEvidence === 'string' && q.outcomeEvidence.trim().length >= 20;
}

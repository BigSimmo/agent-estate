import { reviewRecoveryBoundary } from './paperclip-recovery-boundary.mjs';

const zeroCounts = ['inFlightAdmissions', 'queued', 'running', 'terminalUncollected',
  'activeLeases', 'unknownRuns'];

// Read-only entry point for a rollback operator. No execution or restore capability.
// Adapters must be independently administered; the recovery set cannot choose them.
export async function preflightWorkerRollback(input) {
  const { readDrain, readHold, ...evidence } = input ?? {};
  if (typeof readDrain !== 'function' || typeof readHold !== 'function') {
    return { decision: 'hold', reason: 'rollback_authority_unavailable' };
  }
  return reviewRecoveryBoundary({ ...evidence, readHold: async () => {
    // Repeat the authenticated, read-only readiness check at every hold observation,
    // including the final observation after the one-use challenge is consumed.
    const response = await readDrain();
    const snapshot = response?.json;
    if (response?.status !== 200 || snapshot?.ok !== true || snapshot.sidecarIdle !== true ||
        snapshot.bootReconciliationPending !== false || !zeroCounts.every(key => snapshot[key] === 0)) {
      return null;
    }
    return readHold();
  } });
}

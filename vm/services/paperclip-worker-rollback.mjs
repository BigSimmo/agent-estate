import { reviewRecoveryBoundary } from './paperclip-recovery-boundary.mjs';
import { get } from 'node:http';

// Bind only to the installed loopback observer. No proxy, redirect, poll or legacy status fallback.
export async function readLocalDrain(token, port = 3102) {
  if (typeof token !== 'string' || !token.trim() || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const response = await new Promise((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/worker-leases/drain-readiness', agent: false,
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }, resolve).on('error', reject);
    });
    if (response.statusCode !== 200 || response.headers['cache-control'] !== 'no-store') {
      response.destroy();
      return null;
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 16384) return null;
      chunks.push(chunk);
    }
    return { status: 200, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch { return null; }
}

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

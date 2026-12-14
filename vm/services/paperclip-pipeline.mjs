import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeCoverage } from './paperclip-coverage.mjs';
import { evaluatePaperclipMonitor } from './paperclip-monitor.mjs';
import { reconcileShadow } from './paperclip-shadow.mjs';
import { routes } from './paperclip-starts.mjs';

const exporter = fileURLToPath(new URL('./paperclip-starts.mjs', import.meta.url));

function readQueue(file) {
  if (typeof file !== 'string' || !isAbsolute(file)) return null;
  try {
    // Use the read-only exporter so a missing or invalid queue is not created or repaired.
    return JSON.parse(execFileSync(process.execPath, [exporter, 'export', file], {
      encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
    }));
  } catch {
    return null;
  }
}

/**
 * Offline validation only. `startFeed` supplies the local collection envelope
 * (since, observedAt, complete, coveredRoutes); rows come only from `queueFile`.
 * Supply independently observed `receipts`, `issues` and `runs` for the same
 * company, using the coverage and shadow feed contracts. No feed is fetched or
 * inferred from another. Receipt coverage and issue/run health are separate.
 * `startProof` confirms collection only when each route has at least one
 * declaration in the requested window and all declarations and receipts match.
 * Measured zero is useful telemetry but is not positive collection proof.
 * This is not a shadow health verdict or proof of release.
 * Optional `monitoring: {sweep, digest}` supplies separate completion receipts
 * and intervals; starts and board receipts never prove a sweep or a digest ran.
 * `recoveryCandidates` are exact matches on covered routes in the request
 * window, for readback via openStarts().deliver(), never for replaying a write.
 */
export function validatePipeline({ queueFile, since, through, startFeed, receipts, issues, runs, monitoring }, nowMs) {
  const rows = startFeed ? readQueue(queueFile) : null;
  const starts = rows && { ...startFeed, rows };
  let shadowStarts = null;
  if (starts) {
    const from = Date.parse(starts.since);
    const inScope = rows.filter(row => !(Date.parse(row.startedAt) < from));
    const linked = inScope.filter(row => row.issueId !== null);
    shadowStarts = {
      ...starts,
      // Unresolved links are incomplete evidence, not proof that a run lacked a start.
      complete: starts.complete === true && linked.length === inScope.length,
      rows: linked.map(({ eventId, issueId, runId, agentId, startedAt, route }) =>
        ({ eventId, issueId, runId, agentId, startedAt, route })),
    };
  }
  const coverageResult = analyzeCoverage({ since, through, starts, receipts }, nowMs);
  const routeProofs = Object.fromEntries(routes.map(route => {
    const { status, declared, unconfirmed, unmatchedReceipts } = coverageResult.coverage.routes[route];
    if (status !== 'measured') return [route, 'unknown'];
    if (unconfirmed !== 0 || unmatchedReceipts !== 0) return [route, 'receipt-mismatch'];
    return [route, declared > 0 ? 'confirmed' : 'no-start'];
  }));
  return {
    ...coverageResult,
    startProof: { status: routes.every(route => routeProofs[route] === 'confirmed') ? 'confirmed' : 'unconfirmed',
      routes: routeProofs },
    shadow: reconcileShadow({ expectedRoutes: routes, starts: shadowStarts, issues, runs }, nowMs),
    ...(monitoring === undefined ? {} : { monitor: evaluatePaperclipMonitor({ ...monitoring, nowMs }) }),
  };
}

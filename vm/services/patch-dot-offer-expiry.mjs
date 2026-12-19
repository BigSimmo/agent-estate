import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const expiryCode = "dot_offer_unaccepted";
const unblock = "Dot did not accept this offer before it expired. Reassign the task to a suitable agent, or explicitly retry when Dot is ready to accept it.";

// This overlay targets the 2026.1207.0 server distribution. Build the complete
// candidate in staging so a changed upstream anchor cannot cause a partial deploy.
export const replacements = {
  "native-runtime/native-session-executor.js": [
    ['import { agents } from "@paperclipai/db";', 'import { agents, dotRunnerAssignments, dotRunnerOperations } from "@paperclipai/db";'],
    ['                const updated = await tx\n                    .update(nativeRunFinalizations)',
      `                let offerUnaccepted = false;
                if (phase === "terminal_failure" &&
                    input.execution.provider.kind === "openai_dot" &&
                    error instanceof NativeProviderTerminalFailure &&
                    error.providerCode === "dot_assignment_expired") {
                    // The runner also uses this code when an accepted lease expires.
                    // An accept can reach the runner before its receipt updates the
                    // offer. Treat an unresolved accept as a possible real failure.
                    const offers = await tx.select({
                        acceptedAt: dotRunnerAssignments.acceptedAt,
                        acceptBy: dotRunnerAssignments.acceptBy,
                        acceptancePossible: sql \`exists (
                            select 1 from \${dotRunnerOperations}
                            where \${dotRunnerOperations.companyId} = \${dotRunnerAssignments.companyId}
                              and \${dotRunnerOperations.assignmentId} = \${dotRunnerAssignments.id}
                              and \${dotRunnerOperations.command}->>'action' = 'accept'
                              and coalesce(\${dotRunnerOperations.outcome}->>'status', '') <> 'rejected'
                        )\`,
                    }).from(dotRunnerAssignments).where(and(
                        eq(dotRunnerAssignments.runId, input.execution.binding.runId),
                        eq(dotRunnerAssignments.companyId, input.execution.binding.companyId),
                        eq(dotRunnerAssignments.agentId, input.execution.binding.agentId),
                    )).limit(2);
                    offerUnaccepted = offers.length === 1 &&
                        offers[0].acceptedAt === null &&
                        offers[0].acceptancePossible === false &&
                        offers[0].acceptBy instanceof Date && offers[0].acceptBy <= now;
                }
                const settledFailureCode = offerUnaccepted ? "${expiryCode}" : failureCode;
                const updated = await tx
                    .update(nativeRunFinalizations)`],
    ['\n                    failureCode,\n                    failureDetail: outputRedactor.redact({',
      '\n                    failureCode: settledFailureCode,\n                    failureDetail: outputRedactor.redact({'],
    ['\n                        nextAction: providerLimit', `\n                        nextAction: offerUnaccepted ? ${JSON.stringify(unblock)} : providerLimit`],
    ['                        ? NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE\n                        : sourceFailureCode,',
      `                        ? NATIVE_OWNERSHIP_UNVERIFIED_ERROR_CODE
                        : offerUnaccepted ? "${expiryCode}" : sourceFailureCode,`],
    ['                if (updatedRun &&\n                    runBeforeWrite',
      '                if (!offerUnaccepted && updatedRun &&\n                    runBeforeWrite'],
    ['{ status: recoveryProjection.issueStatus }, tx);',
      `{ status: recoveryProjection.issueStatus,
                        ...(offerUnaccepted ? { unblockDescriptor: { owner: "board", action: ${JSON.stringify(unblock)} } } : {}),
                    }, tx);`],
    ['                    cause: recoveryProjection.recoveryActionCause,',
      '                    cause: settledFailureCode,'],
    ['\n                    nextAction: providerLimit', `\n                    nextAction: offerUnaccepted ? ${JSON.stringify(unblock)} : providerLimit`],
  ],
  "continuation-cause.js": [
    ['    "approval_required", "formal_approval_unavailable",',
      `    "approval_required", "formal_approval_unavailable", "${expiryCode}",`],
  ],
  "heartbeat/run-completion.js": [
    ['            keepIdleOnFailure: Boolean(nonRetryablePreflightFailureCode(err)) ||\n                isWorkspaceSyncConflictFailure(thrownMessage),',
      `            keepIdleOnFailure: nativeTerminalFailureCode === "${expiryCode}" ||
                Boolean(nonRetryablePreflightFailureCode(err)) ||
                isWorkspaceSyncConflictFailure(thrownMessage),`],
  ],
  "heartbeat/agent-status.js": [
    ['const [lastRun] = await tx.select({ status: heartbeatRuns.status, error: heartbeatRuns.error })',
      'const [lastRun] = await tx.select({ status: heartbeatRuns.status, error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode })'],
    ['const nextStatus = settledStatus(lastRun?.status);',
      `const nextStatus = settledStatus(lastRun?.status, lastRun?.errorCode === "${expiryCode}");`],
  ],
};

export function patchService(name, source) {
  for (const [before, after] of replacements[name]) {
    if (source.split(before).length !== 2) throw new Error(`Unexpected anchor in ${name}: ${before}`);
    source = source.replace(before, () => after);
  }
  return source;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [serverDir, stagingDir] = process.argv.slice(2);
  if (!serverDir || !stagingDir || resolve(serverDir) === resolve(stagingDir)) {
    throw new Error("Usage: node patch-dot-offer-expiry.mjs <server-package-dir> <new-staging-dir>");
  }
  const version = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8")).version;
  if (version !== "2026.1207.0") throw new Error(`Unsupported Paperclip server version: ${version}`);
  const candidates = Object.keys(replacements).map(name =>
    [name, patchService(name, readFileSync(join(serverDir, "dist/services", name), "utf8"))]);
  mkdirSync(stagingDir);
  for (const [name, content] of candidates) {
    const target = join(stagingDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { flag: "wx" });
  }
}

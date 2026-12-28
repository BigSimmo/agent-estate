// Render a review candidate in memory. No host writes or network operations.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => readFileSync(new URL(name, import.meta.url),'utf8').replaceAll('\r\n','\n');
function replaceOnce(text, anchor, replacement) {
  if (text.split(anchor).length !== 2) throw Error('Unexpected server layout: '+anchor);
  return text.replace(anchor, () => replacement);
}
export function candidate(dist) {
  const service = readFileSync(join(dist,'services/execution-recovery-resolution.js'),'utf8');
  const routes = readFileSync(join(dist,'routes/issues.js'),'utf8');
  if (hash(service)!=='92e089518e755f465e423416af00174e7ec292311f83f4dbcae73839dae5d689' ||
      !['bbbfd0f1ac76b9c71bc64e381173a75f46e4867b233cab434eb97c48799d1927',
        '504bcee0a60a2dab4e3f992b0069b7daaf667256b938369779493918e2338726'].includes(hash(routes)))
    throw Error('Unsupported server revision');
  const before = '    for (const pid of checkLocalProcesses ? [';
  const after = '    if (!repairOnly)\n        await buildExecutionContinuation(';
  const start = service.indexOf(before), end = service.indexOf(after,start);
  if (start<0 || end<=start) throw Error('Cannot locate stop checks');
  const checks = service.slice(start,end);
  // Retain the original validation call and share the native process and lease checks.
  const helper = `\nasync function verifyStop(db, companyId, run, checkLocalProcesses) {
${checks}}
export async function verifyHistoricalStop(db, companyId, run) {
    if (hasRequiredWorkspaceRecovery(run.resultJson) || hasWorkspaceRestoreFailure(run.resultJson))
        throw conflict("Workspace recovery must be completed separately.");
    await verifyStop(db, companyId, run, true);
}\n`;
  let updated = replaceOnce(service, checks, '    await verifyStop(db, companyId, run, checkLocalProcesses);\n');
  // A historical receipt cannot schedule delivery or touch a native finalization.
  const notify = updated.indexOf('        await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionContinuation);',
    updated.indexOf('export async function markExecutionReconciliation('));
  const receipt = updated.indexOf('        const [source] = await tx',notify);
  if (notify<0 || receipt<=notify) throw Error('Cannot locate delivery boundary');
  const effects = updated.slice(notify,receipt);
  updated = replaceOnce(updated,effects,
    '        if (!options?.historicalReceiptOnly) {\n'+effects+'        }\n');
  updated = replaceOnce(updated,'                automaticRecovery: undefined,',
    '                ...(options?.historicalReceiptOnly ? { priorAutomaticRecovery: action.evidence.automaticRecovery } : {}),\n'+
    '                automaticRecovery: undefined,');
  updated = replaceOnce(updated,'continuationDelivery: options?.workspaceRepairOnly',
    'continuationDelivery: options?.historicalReceiptOnly || options?.workspaceRepairOnly');
  updated = replaceOnce(updated,'if (!source || options?.workspaceRepairOnly ||',
    'if (!source || options?.historicalReceiptOnly || options?.workspaceRepairOnly ||');
  const anchor = '    router.post("/issues/:id/recovery-actions/resolve",';
  const imports = 'import { checkReceipt } from "../services/historical.mjs";\n'+
    'import { verifyHistoricalStop } from "../services/execution-recovery-resolution.js";\n';
  return {
    'routes/issues.js': imports + replaceOnce(routes,anchor,read('route.js.inc')+'\n'+anchor),
    'services/execution-recovery-resolution.js': updated + helper,
    'services/historical.mjs': read('historical.mjs')
  };
}

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = (value) => createHash('sha256').update(value).digest('hex');
class PublicationHold extends Error {}

// Run after the native job has collected and staged its screened Hub edition.
// The installed publisher owns privacy, ESTOP, workspace access and revision checks.
export function publishFleetCheckin(hubDir, runCommand, threadId) {
  if (!threadId?.trim()) throw new PublicationHold('A native Codex thread is required');
  const receiptName = `publication-${hash(threadId).slice(0, 16)}.json`;
  const receiptPath = join(hubDir, receiptName);
  if (existsSync(receiptPath)) throw new PublicationHold('This run already has a receipt');

  const run = (command, args) => {
    try {
      return runCommand(command, args, hubDir).trim();
    } catch {
      const step = command === 'node' ? args[1] : args.at(-1);
      throw new PublicationHold(`Installed Hub step failed (${step})`);
    }
  };
  const readStage = () => readFileSync(join(hubDir, 'documents.json'));
  const stage = readStage();
  const digest = hash(stage);
  const reference = hash(JSON.parse(stage).overview).slice(0, 12);
  const checked = JSON.parse(run('node', ['publish-hub.mjs', '--check']));
  if (checked.digest !== digest || checked.accessChecks !== 4) {
    throw new PublicationHold('Screened edition or access checks did not match');
  }

  run('python', ['-B', 'native_publication.py', 'preflight']);
  if (!stage.equals(readStage())) throw new PublicationHold('Staged edition changed after screening');
  const publication = run('node', ['publish-hub.mjs', '--publish', digest]);
  const live = JSON.parse(publication.split(/\r?\n/).at(-1));
  if (live.verified !== 12 || live.reference !== reference || live.snapshot !== `${checked.stamp} Perth`) {
    throw new PublicationHold('Published edition failed readback');
  }

  run('python', ['-B', 'native_publication.py', 'confirm']);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (receipt.run !== threadId || receipt.verified !== 12 || receipt.reference !== reference) {
    throw new PublicationHold('Native receipt failed verification');
  }
  return { snapshot: live.snapshot, reference, verified: live.verified, receipt: receiptName };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [hubDir] = process.argv.slice(2);
    if (process.argv.length !== 3 || !isAbsolute(hubDir)) {
      throw new PublicationHold('Usage: node publish-fleet-checkin.mjs <absolute Hub directory>');
    }
    const runCommand = (command, args, cwd) => execFileSync(command, args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 1_800_000, windowsHide: true,
    });
    console.log(JSON.stringify(publishFleetCheckin(hubDir, runCommand, process.env.CODEX_THREAD_ID)));
  } catch (error) {
    console.error(error instanceof PublicationHold ? error.message : 'Publication evidence was unreadable.');
    console.error('Keep the prior baseline and reconcile any live writes before retrying.');
    process.exitCode = 1;
  }
}

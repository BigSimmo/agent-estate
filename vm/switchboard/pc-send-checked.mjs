import { spawnSync } from 'node:child_process';
import { agentForReader, isAgentId } from './agents.mjs';

const root = 'C:\\Program Files\\SwitchboardTrial';
const guard = root + '\\SwitchboardGuard.exe';
const loadInstalledSender = () => import('./release1/vm/switchboard/pc-send.mjs');

export function checkedStop(reader, launch = spawnSync) {
  return agent => {
    if (!agentForReader(reader) || !isAgentId(agent)) return true;
    try {
      // The desktop verifies both agents. The argument identifies this reader's channel.
      const result = launch(guard, ['query', reader], {
        cwd: root, windowsHide: true, shell: false, stdio: 'ignore', timeout: 6_000,
        env: { SystemRoot: process.env.SystemRoot },
      });
      return result?.status !== 0 || Boolean(result.error || result.signal);
    } catch {
      return true;
    }
  };
}

export async function runCheckedSender(args, input, {
  loadSender = loadInstalledSender, launch, now, makeClient, load,
} = {}) {
  const { runScheduledSender } = await loadSender();
  return runScheduledSender(args, input, { stopped: checkedStop(args[0], launch), now, makeClient, load });
}

if (import.meta.main) {
  try {
    if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24') throw Error('Unsupported runtime');
    process.stdin.on('error', () => {});
    const { sampleLoad, slotLine } = await loadInstalledSender();
    const line = await slotLine(() => runCheckedSender(process.argv.slice(2), process.stdin, { load: sampleLoad }));
    if (line !== null) {
      process.stdout.on('error', () => {});
      await new Promise((resolve, reject) => {
        process.stdout.write(line, error => error ? reject(error) : resolve());
      });
    }
  } catch {
    process.exitCode = 2;
  }
}

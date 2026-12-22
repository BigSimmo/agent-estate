import { lstatSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { localStop, scrubPcEnv } from './pc-line.mjs';
import { runSender } from './trial-sender.mjs';

const guardDir = new URL('../../guards/', import.meta.url);
const tokenLength = 43;
const maxElapsedMs = 110_000;
const directions = [null, 'hermes-local->openclaw-cloud', 'openclaw-cloud->hermes-local'];
const statuses = new Set(['answered', 'unresolved', 'cancelled', 'unconfirmed']);

export function senderStop(env, estopStatus, checkAgentPause, stat = lstatSync) {
  const { HERMES_ESTOP_PATH: estopPath, HERMES_AGENT_PAUSE_DIR: pauseDir } = env;
  for (const value of [estopPath, pauseDir]) {
    if (typeof value !== 'string' || !/^[A-Za-z]:\\/.test(value) || /[:"<>|?*\x00-\x1f]/.test(value.slice(3)) ||
        path.normalize(value) !== value || value.endsWith('\\')) throw Error('Invalid stop path');
  }
  const stopped = localStop(
    options => estopStatus({ ...options, estopPath }),
    options => checkAgentPause({ ...options, pauseDir }),
  );
  // Missing markers are valid only within the configured, accessible state roots.
  return agent => {
    try {
      if (!stat(path.dirname(estopPath)).isDirectory() || !stat(path.dirname(pauseDir)).isDirectory()) return true;
      try { if (!stat(pauseDir).isDirectory()) return true; }
      catch (error) { if (error?.code !== 'ENOENT') return true; }
      return stopped(agent);
    } catch { return true; }
  };
}

async function readCredential(input) {
  const prefix = Buffer.alloc(tokenLength + 1);
  let used = 0;
  try {
    for await (const chunk of input) {
      if (!Buffer.isBuffer(chunk) || used + chunk.length > prefix.length) throw Error('Invalid credential frame');
      used += chunk.copy(prefix, used);
    }
    const token = prefix.toString('latin1', 0, tokenLength);
    if (used !== prefix.length || prefix[tokenLength] !== 10 || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw Error('Invalid credential frame');
    }
    return token;
  } finally {
    prefix.fill(0);
  }
}

function isElapsed(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxElapsedMs;
}

export function receiptLine(result, sender, trialStart) {
  const { id, index, direction, status, elapsedMs, startMs, endMs } = result;
  if (!Number.isSafeInteger(index) || index < 0 || index >= 50 || index % 2 !== sender % 2 ||
      id !== `trial-${trialStart}-${index}` || direction !== directions[sender] || !statuses.has(status) ||
      !isElapsed(elapsedMs) || (startMs !== undefined && !isElapsed(startMs)) ||
      (endMs !== undefined && !isElapsed(endMs)) ||
      (status === 'answered' && (!isElapsed(startMs) || !isElapsed(endMs) || startMs > endMs))) {
    throw Error('Invalid trial receipt');
  }
  return JSON.stringify({ id, index, direction, status, elapsedMs, startMs, endMs }) + '\n';
}

export async function runScheduledSender(args, input, { stopped, now, makeClient }) {
  try {
    const [reader, start] = args;
    const startMs = Number(start);
    if (args.length !== 2 || (reader !== '1' && reader !== '2') || !Number.isSafeInteger(startMs) ||
        startMs <= 0 || String(startMs) !== start) {
      throw Error('Invalid schedule');
    }
    const index = Number(reader);
    let credentialFailed = false;
    const result = await runSender({
      index, startMs, stopped, now, makeClient,
      async readKey() {
        try { return await readCredential(input); }
        catch { credentialFailed = true; throw Error('Invalid credential frame'); }
      },
    });
    if (credentialFailed) throw Error('Invalid credential frame');
    return result === null ? null : receiptLine(result, index, startMs);
  } finally {
    input.destroy();
  }
}

if (import.meta.main) {
  try {
    if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24') throw Error('Unsupported runtime');
    scrubPcEnv(process.env);
    const { estopStatus } = await import(new URL('protect-ward-flow.mjs', guardDir));
    const { checkAgentPause } = await import(new URL('hardstops.mjs', guardDir));
    const stopped = senderStop(process.env, estopStatus, checkAgentPause);
    process.stdin.on('error', () => {});
    const line = await runScheduledSender(process.argv.slice(2), process.stdin, { stopped });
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

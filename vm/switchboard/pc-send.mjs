import { guardedStop, sampleLoad, scrubPcEnv } from './pc-line.mjs';
import { agentForReader, isValidDirection } from './agents.mjs';
import { runSender } from './trial-sender.mjs';
import { slotRecord, validRecord } from './trial.mjs';

export { guardedStop as senderStop, sampleLoad };

const guardDir = new URL('../../guards/', import.meta.url);
const tokenLength = 43;
const maxElapsedMs = 110_000;
const legacyDirections = [null, 'hermes-local->openclaw-cloud', 'openclaw-cloud->hermes-local'];
const statuses = new Set(['answered', 'answered_wrong', 'unresolved', 'cancelled', 'unconfirmed']);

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

export function receiptLine(result, sender, trialStart) {
  const record = slotRecord(result);
  const from = typeof sender === 'number' && Number.isInteger(sender) ? agentForReader(sender) : null;
  const expectedLegacy = sender === 1 || sender === 2 ? legacyDirections[sender] : null;
  if (!from || !isValidDirection(record.direction) || !record.direction.startsWith(from + '->') ||
      (expectedLegacy !== null && (record.index % 2 !== sender % 2 || record.direction !== expectedLegacy)) ||
      !statuses.has(result.status) ||
      (result.endMs !== undefined && !(result.endMs >= 0 && result.endMs <= maxElapsedMs)) ||
      !validRecord(record, record.index, trialStart, { allowAnyDirection: sender >= 3 })) throw Error('Invalid trial receipt');
  return JSON.stringify(record) + '\n';
}

// Exactly one line for an owned slot, including one that failed before it could send.
export async function slotLine(run) {
  try { return await run(); }
  catch (error) {
    if (typeof error?.line === 'string') return error.line;
    throw error;
  }
}

export async function runScheduledSender(args, input, { stopped, now, makeClient, load }) {
  try {
    const [reader, start] = args;
    const startMs = Number(start);
    if (args.length !== 2 || typeof reader !== 'string' || !/^[1-9]$/.test(reader) || !Number.isSafeInteger(startMs) ||
        startMs <= 0 || String(startMs) !== start) {
      throw Error('Invalid schedule');
    }
    const index = Number(reader);
    let credentialFailed = false;
    const result = await runSender({
      index, startMs, stopped, now, makeClient, load,
      async readKey() {
        try { return await readCredential(input); }
        catch { credentialFailed = true; throw Error('Invalid credential frame'); }
      },
    });
    const line = result === null ? null : receiptLine(result, index, startMs);
    // The caller still owes the slot its record, so the error carries it.
    if (credentialFailed) throw Object.assign(Error('Invalid credential frame'), { line });
    return line;
  } finally {
    input.destroy();
  }
}

if (import.meta.main) {
  try {
    if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24') throw Error('Unsupported runtime');
    scrubPcEnv(process.env);
    let stopped = () => undefined;
    try {
      const { estopStatus } = await import(new URL('protect-ward-flow.mjs', guardDir));
      const { checkAgentPause } = await import(new URL('hardstops.mjs', guardDir));
      stopped = guardedStop(process.env, estopStatus, checkAgentPause);
    } catch { /* Guards that cannot load leave the stop unreadable, which blocks the slot. */ }
    process.stdin.on('error', () => {});
    const line = await slotLine(() =>
      runScheduledSender(process.argv.slice(2), process.stdin, { stopped, load: sampleLoad }));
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

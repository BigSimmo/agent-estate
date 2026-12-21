import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const endpoint = 'https://switchboard-test.joshsimpson.workers.dev/mcp';
const version = '2026-07-28';
const roles = ['openclaw-cloud', 'hermes-local'];
const slotMs = 48 * 60 * 60 * 1000 / 50;
// This standalone reader can resume once after the Worker's 50-second wait.
const waitLimitMs = 110_000;
const terminal = new Set(['answered', 'unresolved', 'cancelled']);

export function trialSlot(role, startMs, nowMs) {
  const direction = roles.indexOf(role);
  if (!Number.isSafeInteger(startMs) || startMs <= 0 || !Number.isSafeInteger(nowMs)) return null;
  const index = Math.floor((nowMs - startMs) / slotMs);
  if (index < 0 || index >= 50 || index % 2 !== direction) return null;
  return {
    index,
    request_id: 'trial-' + startMs + '-' + index,
    to: roles[1 - direction],
    question: 'Synthetic trial question. A test shelf has ' + (index + 11) +
      ' blue blocks and ' + (index + 3) + ' green blocks. How many blocks are on the shelf?',
  };
}

export function makeAsk(token, fetchRequest = fetch) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Invalid trial credential');
  }
  return async (args, signal) => {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('TLS verification required');
    const response = await fetchRequest(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': version,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'ask',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: args.request_id,
        method: 'tools/call',
        params: {
          name: 'ask',
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (body?.jsonrpc !== '2.0' || body.id !== args.request_id || body.error || body.result?.isError) return null;
    return body.result?.structuredContent;
  };
}

export async function runTrial({
  enabled = false, role, startMs, now = Date.now, stopped, ask,
  pause = signal => delay(500, undefined, { signal }),
}) {
  if (enabled !== true) return null;
  const began = now();
  const slot = trialSlot(role, startMs, began);
  if (!slot) return null;
  const { index, ...args } = slot;
  const result = {
    id: args.request_id,
    index,
    direction: role + '->' + args.to,
    status: 'unconfirmed',
  };

  const signal = AbortSignal.timeout(waitLimitMs);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await stopped(role) !== false || await stopped(args.to) !== false || signal.aborted) break;
      let receipt;
      try {
        receipt = await ask(args, AbortSignal.any([signal, AbortSignal.timeout(54_000)]));
      } catch (error) {
        if (attempt || signal.aborted || !(error instanceof TypeError || error?.name === 'TimeoutError')) break;
        await pause(signal);
        continue;
      }
      if (signal.aborted || receipt?.request_id !== args.request_id) break;
      if (terminal.has(receipt.status)) {
        if (receipt.status === 'answered' && (receipt.by !== args.to || receipt.level !== 'A' ||
            typeof receipt.answer !== 'string' || !receipt.answer.trim() ||
            !Number.isSafeInteger(receipt.startMs) || !Number.isSafeInteger(receipt.endMs) ||
            receipt.startMs < 0 || receipt.startMs > receipt.endMs || receipt.endMs > waitLimitMs)) break;
        result.status = receipt.status;
        for (const key of ['startMs', 'endMs']) {
          const time = receipt[key];
          if (Number.isSafeInteger(time) && time >= 0 && time <= waitLimitMs) result[key] = time;
        }
        break;
      }
      if (receipt.status !== 'waiting' || attempt === 1) break;
      await pause(signal);
    }
  } catch {
    // Network, stop checks and malformed responses can only leave an unconfirmed receipt.
  }
  result.elapsedMs = Math.min(waitLimitMs, Math.max(0, now() - began));
  return result;
}

async function readLocalStop() {
  const rules = join(process.env.USERPROFILE, 'ai-rules');
  const [{ localStop }, { estopStatus }, { checkAgentPause }] = await Promise.all([
    import('./pc-line.mjs'),
    import(pathToFileURL(join(rules, 'protect-ward-flow.mjs')).href),
    import(pathToFileURL(join(rules, 'hardstops.mjs')).href),
  ]);
  return localStop(estopStatus, checkAgentPause);
}

async function main() {
  const { values } = parseArgs({
    options: { send: { type: 'boolean' }, role: { type: 'string' }, 'start-ms': { type: 'string' } },
  });
  if (!values.send) return;
  const role = values.role;
  const startMs = Number(values['start-ms']);
  if (!roles.includes(role) || !Number.isSafeInteger(startMs) || startMs <= 0) throw new Error('Invalid trial options');
  const token = process.env.SWITCHBOARD_AGENT_TOKEN;
  delete process.env.SWITCHBOARD_AGENT_TOKEN;
  for (const key of Object.keys(process.env)) if (/^OP_/i.test(key)) delete process.env[key];
  let checkStop;
  let ask;
  const result = await runTrial({
    enabled: true, role, startMs,
    stopped: async agent => {
      checkStop ??= await readLocalStop();
      return checkStop(agent);
    },
    ask: (args, signal) => {
      ask ??= makeAsk(token);
      return ask(args, signal);
    },
  });
  if (result) process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.exitCode = 2; });
}

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { AGENT_IDS, isAgentId, isValidDirection } from './agents.mjs';

const endpoint = 'https://switchboard-test.joshsimpson.workers.dev/mcp';
const version = '2026-07-28';
const roles = ['openclaw-cloud', 'hermes-local'];
const slotMs = 48 * 60 * 60 * 1000 / 50;
// This standalone reader can resume once after the Worker's 50-second wait.
const waitLimitMs = 110_000;
const terminal = new Set(['answered', 'unresolved', 'cancelled']);
const notSentReasons = new Set(['window_closed', 'stopped', 'stop_unreadable', 'credential_failed', 'client_failed']);
// The exchange's own fixed reasons and refusals, plus the last four made here. Anything else becomes
// 'unlisted', so that no free text can reach a record.
const unresolvedReasons = new Set([
  'limited', 'signed out', 'host full', 'did not start', 'refused by filter', 'timeout', 'overloaded',
  'load unknown', 'host unavailable', 'too long', 'line down', 'line closed', 'revoked', 'delivery unknown',
  'answer timeout', 'stopped', 'host stopped', 'withdrawn', 'blocked', 'text expired',
  'Switchboard is off', 'rate limited', 'depth limit', 'recipient unavailable or not allowed',
  'invalid question or refused by filter', 'request id already used for a different question',
  'invalid arguments', 'invalid request id', 'invalid_call', 'invalid_body', 'unknown_sender', 'unauthorized',
  'stop unavailable', 'disabled', 'board_unavailable', 'forbidden', 'forbidden_origin', 'not_found',
  'cancelled', 'unconfirmed', 'still waiting', 'unlisted',
].map(slug));

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

function unresolvedReason(reason) {
  const name = typeof reason === 'string' ? slug(reason) : '';
  return unresolvedReasons.has(name) ? name : 'unlisted';
}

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

// The sum of the two counts in the slot's question.
function answersSlot(index, answer) {
  return (answer.match(/\d+(?:[.,]\d+)*/g) ?? []).includes(String(2 * index + 14));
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
    if (!response.ok) return { refused: (await response.json().catch(() => null))?.error };
    const body = await response.json();
    if (body?.jsonrpc !== '2.0' || body.id !== args.request_id || body.error) return null;
    if (body.result?.isError) return { refused: body.result.structuredContent?.error };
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
  // Until a question may have left, the outcome is 'not sent' with one of the fixed reasons.
  let asked = false;
  result.notSent = 'stop_unreadable';
  const blocked = async agent => {
    const state = await stopped(agent);
    if (state !== false && !asked) {
      result.notSent = state === true ? 'stopped' : notSentReasons.has(state) ? state : 'stop_unreadable';
    }
    return state !== false;
  };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await blocked(role) || await blocked(args.to) || signal.aborted) break;
      let receipt;
      asked = true;
      delete result.notSent;
      try {
        receipt = await ask(args, AbortSignal.any([signal, AbortSignal.timeout(54_000)]));
      } catch (error) {
        if (attempt === 0 && notSentReasons.has(error?.notSent)) {
          result.notSent = error.notSent;
          break;
        }
        if (attempt || signal.aborted || !(error instanceof TypeError || error?.name === 'TimeoutError')) break;
        await pause(signal);
        continue;
      }
      if (receipt && Object.hasOwn(receipt, 'refused')) {
        result.status = 'unresolved';
        result.reason = receipt.refused;
        break;
      }
      if (signal.aborted || receipt?.request_id !== args.request_id) break;
      if (terminal.has(receipt.status)) {
        if (receipt.status === 'answered' && (receipt.by !== args.to || receipt.level !== 'A' ||
            typeof receipt.answer !== 'string' || !receipt.answer.trim() ||
            !Number.isSafeInteger(receipt.startMs) || !Number.isSafeInteger(receipt.endMs) ||
            receipt.startMs < 0 || receipt.startMs > receipt.endMs || receipt.endMs > waitLimitMs)) break;
        result.status = receipt.status === 'answered' && !answersSlot(index, receipt.answer)
          ? 'answered_wrong' : receipt.status;
        if (receipt.status === 'answered') delete result.reason;
        else result.reason = receipt.reason ?? receipt.status;
        for (const key of ['startMs', 'endMs']) {
          const time = receipt[key];
          if (Number.isSafeInteger(time) && time >= 0 && time <= waitLimitMs) result[key] = time;
        }
        break;
      }
      if (receipt.status !== 'waiting') break;
      result.reason = 'still waiting';
      if (attempt === 1) break;
      await pause(signal);
    }
  } catch {
    // Network, stop checks and malformed responses can only leave an unconfirmed receipt.
  }
  result.elapsedMs = Math.min(waitLimitMs, Math.max(0, now() - began));
  return result;
}

// The one record kept for a slot: ids, sizes, times and states only.
// spawned_ms is when the answering process existed, not when the model replied.
export function slotRecord({ id, index, direction, status, reason, notSent, elapsedMs, startMs, endMs, load }) {
  const answered = status === 'answered' || status === 'answered_wrong';
  return {
    id, index, direction,
    status: notSent ? `not_sent:${notSent}` : answered ? status : `unresolved:${unresolvedReason(reason ?? status)}`,
    elapsedMs, spawned_ms: startMs, answered_ms: answered ? endMs : undefined,
    cpu_pct: load?.cpu_pct, free_mb: load?.free_mb,
  };
}

export function validRecord(record, index, startMs, { allowAnyDirection = false } = {}) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  const { id, direction, status, elapsedMs, spawned_ms, answered_ms, cpu_pct, free_mb, ...extra } = record;
  const from = roles[index % 2];
  const directionOk = allowAnyDirection
    ? isValidDirection(direction)
    : direction === `${from}->${roles[1 - index % 2]}`;
  const within = (value, limit) => Number.isSafeInteger(value) && value >= 0 && value <= limit;
  const optional = (value, limit) => value === undefined || within(value, limit);
  const [kind, reason, ...rest] = typeof status === 'string' ? status.split(':') : [];
  const answered = status === 'answered' || status === 'answered_wrong';
  return within(index, 49) && Object.keys(extra).join() === 'index' && extra.index === index &&
    id === `trial-${startMs}-${index}` && directionOk && rest.length === 0 &&
    (answered || kind === 'unresolved' && unresolvedReasons.has(reason) || kind === 'not_sent' && notSentReasons.has(reason)) &&
    within(elapsedMs, waitLimitMs) && optional(spawned_ms, waitLimitMs) && optional(answered_ms, waitLimitMs) &&
    (answered ? spawned_ms <= answered_ms : answered_ms === undefined) &&
    optional(cpu_pct, 100) && optional(free_mb, 2 ** 30);
}

// files[index] is the text of that slot's record file, or undefined when there is none.
export function reconcile(files, startMs) {
  const report = { planned: 50, answered: 0, answered_wrong: 0, unresolved: {}, not_sent: {}, missing: [], invalid: [], slots: [] };
  for (let index = 0; index < 50; index++) {
    const text = files[index];
    if (text === undefined || text === '') {
      report.missing.push(index);
      continue;
    }
    let record;
    // JSON.parse also refuses a second record in the same file.
    try { record = JSON.parse(text); } catch { /* Counted as invalid below. */ }
    if (!validRecord(record, index, startMs)) {
      report.invalid.push(index);
      continue;
    }
    const [kind, reason] = record.status.split(':');
    if (reason) report[kind][reason] = (report[kind][reason] ?? 0) + 1;
    else report[kind]++;
    report.slots.push(record);
  }
  report.complete = report.missing.length === 0 && report.invalid.length === 0;
  return report;
}

async function readSlots(directory) {
  return Promise.all(Array.from({ length: 50 }, async (_, index) => {
    try {
      return await readFile(join(directory, `slot-${index}.json`), 'utf8');
    } catch (error) {
      // An unreadable file is a fault to look at, not proof that the slot never ran.
      return error?.code === 'ENOENT' ? undefined : 'unreadable';
    }
  }));
}

async function readLocalStop() {
  const rules = join(process.env.USERPROFILE, 'ai-rules');
  const [{ desktopStop }, { estopStatus }, { checkAgentPause }] = await Promise.all([
    import('./pc-line.mjs'),
    import(pathToFileURL(join(rules, 'protect-ward-flow.mjs')).href),
    import(pathToFileURL(join(rules, 'hardstops.mjs')).href),
  ]);
  return desktopStop(process.env, estopStatus, checkAgentPause);
}

async function main() {
  const { values } = parseArgs({
    options: { reconcile: { type: 'string' }, send: { type: 'boolean' }, role: { type: 'string' }, 'start-ms': { type: 'string' } },
  });
  if (values.reconcile !== undefined) {
    const startMs = Number(values['start-ms']);
    if (values.send || !Number.isSafeInteger(startMs) || startMs <= 0) throw new Error('Invalid trial options');
    const report = reconcile(await readSlots(values.reconcile), startMs);
    process.stdout.write(JSON.stringify(report) + '\n');
    if (!report.complete) process.exitCode = 3;
    return;
  }
  if (!values.send) return;
  const role = values.role;
  const startMs = Number(values['start-ms']);
  if (!isAgentId(role) || !Number.isSafeInteger(startMs) || startMs <= 0) throw new Error('Invalid trial options');
  if (!roles.includes(role)) {
    throw new Error(`No scheduled alternating slot defined for ${role} (known agents: ${AGENT_IDS.join(', ')})`);
  }
  const token = process.env.SWITCHBOARD_AGENT_TOKEN;
  delete process.env.SWITCHBOARD_AGENT_TOKEN;
  for (const key of Object.keys(process.env)) if (/^OP_/i.test(key)) delete process.env[key];
  const { sampleLoad } = await import('./pc-line.mjs');
  const load = await sampleLoad();
  let checkStop;
  let ask;
  const result = await runTrial({
    enabled: true, role, startMs,
    stopped: async agent => {
      checkStop ??= await readLocalStop();
      return checkStop(agent);
    },
    ask: (args, signal) => {
      try { ask ??= makeAsk(token); }
      catch { throw Object.assign(new Error('Invalid trial credential'), { notSent: 'credential_failed' }); }
      return ask(args, signal);
    },
  });
  if (result) process.stdout.write(JSON.stringify(slotRecord({ ...result, load })) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.exitCode = 2; });
}

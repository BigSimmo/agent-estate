'use strict';

// ESTOP guard for the OpenClaw Windows Browser node (the `openclaw node` host run by
// BrowserNode/supervisor.py). Loaded with `node --require estop-guard.cjs openclaw.mjs ...`;
// the OpenClaw launcher forwards --require to the worker, so the guard runs in both processes.
//
// Every action the cloud gateway routes to this PC node (system.run, file.*, dir.*, browser.*,
// screen.*, canvas.*, ...) arrives as one `node.invoke.request` event frame on the gateway
// WebSocket. Before the node host sees that frame, the guard asks the shared ai-rules parser
// (`node <ai-rules>/scripts/estop.mjs check --json`, the same expiry rules as the agent hooks):
//   exit 0           -> no active stop (none, released, or lapsed): the frame passes unchanged
//   exit 10          -> active stop: refused
//   exit 3           -> corrupt or tampered ESTOP: refused
//   anything else    -> (crash, timeout, unknown exit): asked once more, then refused (fail closed). A busy PC can
//                       take over 15 s to start node. Both tries together never take longer than 30 s.
//   missing script   -> refused (fail closed)
// A refused request is answered with `node.invoke.result` ok:false, code ESTOP_ACTIVE, and the
// frame is renamed to `node.invoke.estop_refused` (same seq, so the client sees no sequence gap)
// which the node host ignores. If the guard cannot attach to the WebSocket class it exits the
// process, so the node never runs unguarded.
//
// Paths: HERMES_ESTOP_PATH picks the ESTOP file (read by estop.mjs); HERMES_ESTOP_CHECK_SCRIPT
// overrides the estop.mjs location (default C:\Users\joshs\ai-rules\scripts\estop.mjs). The
// supervisor strips OPENCLAW_* variables, so no setting uses that prefix.

const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CHECK_SCRIPT = 'C:\\Users\\joshs\\ai-rules\\scripts\\estop.mjs';
const REFUSED_EVENT = 'node.invoke.estop_refused';
const ERROR_CODE = 'ESTOP_ACTIVE';
const CHECK_TIMEOUT_MS = 10000; // first try
const CHECK_TOTAL_MS = 30000; // both tries
const GUARD_MARK = Symbol.for('agent-estate.openclaw.estopGuard');

function resolveCheckScript(env = process.env) {
  const configured = String(env.HERMES_ESTOP_CHECK_SCRIPT ?? '').trim();
  return configured || DEFAULT_CHECK_SCRIPT;
}

function childEnv(env) {
  const out = { ...env };
  // The check is a plain node script; never let loader options from the node host leak in.
  delete out.NODE_OPTIONS;
  delete out.NODE_PATH;
  return out;
}

function shortReason(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Ask the shared ai-rules ESTOP parser whether node actions may run.
 * Returns { blocked: boolean, reason: string }. Fails closed on every error path.
 */
function checkEstop({
  env = process.env,
  script = resolveCheckScript(env),
  nodePath = process.execPath,
  timeoutMs = CHECK_TIMEOUT_MS,
  totalMs = CHECK_TOTAL_MS,
  spawn = spawnSync,
} = {}) {
  let exists = false;
  try { exists = fs.statSync(script).isFile(); } catch { exists = false; }
  if (!exists) return { blocked: true, reason: `ESTOP check script not found (${script}); failing closed` };
  const startedMs = performance.now();
  const first = askOnce({ env, script, nodePath, timeoutMs, spawn });
  if (!first.unanswered) return first;
  const leftMs = Math.floor(totalMs - (performance.now() - startedMs));
  if (leftMs < 1) return { blocked: true, reason: first.reason };
  const { blocked, reason } = askOnce({ env, script, nodePath, timeoutMs: leftMs, spawn });
  return { blocked, reason };
}

/** One question to the parser. `unanswered` marks a check that ended without a clear yes or no. */
function askOnce({ env, script, nodePath, timeoutMs, spawn }) {
  const unanswered = (reason) => ({ blocked: true, reason, unanswered: true });
  let res;
  try {
    res = spawn(nodePath, [script, 'check', '--json'], {
      env: childEnv(env),
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
  } catch (error) {
    return unanswered(`ESTOP check could not start (${shortReason(error?.message)}); failing closed`);
  }
  if (res.error) return unanswered(`ESTOP check failed (${shortReason(res.error.message)}); failing closed`);
  let parsed = null;
  try { parsed = JSON.parse(String(res.stdout ?? '').trim().split(/\r?\n/).pop() || 'null'); } catch { parsed = null; }
  const detail = shortReason(parsed?.reason);
  if (res.status === 0 && parsed && parsed.blocked === false) return { blocked: false, reason: '' };
  if (res.status === 10) return { blocked: true, reason: detail || 'Emergency stop is active' };
  if (res.status === 3) return { blocked: true, reason: detail || 'ESTOP file is corrupt or tampered' };
  const how = res.signal ? `signal ${res.signal}` : `exit ${res.status}`;
  const reason = `ESTOP check gave no clear answer (${how}); failing closed`;
  return parsed?.blocked === true ? { blocked: true, reason } : unanswered(reason);
}

function frameText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return null;
}

/**
 * Decide what to do with one inbound gateway frame.
 * Returns null to pass it through, or { command, reason, rewritten, result } to refuse it.
 */
function inspectFrame(data, check = checkEstop) {
  const text = frameText(data);
  if (text === null || !text.includes('node.invoke.request')) return null;
  let frame;
  try { frame = JSON.parse(text); } catch { return null; }
  if (!frame || typeof frame !== 'object' || frame.type !== 'event' || frame.event !== 'node.invoke.request') return null;
  let verdict;
  try { verdict = check(); } catch (error) {
    verdict = { blocked: true, reason: `ESTOP check threw (${shortReason(error?.message)}); failing closed` };
  }
  if (verdict && verdict.blocked === false) return null;
  const reason = shortReason(verdict?.reason) || 'Emergency stop is active';
  const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
  const id = typeof payload.id === 'string' && payload.id.trim() ? payload.id : null;
  const nodeId = typeof payload.nodeId === 'string' && payload.nodeId.trim() ? payload.nodeId : null;
  const command = typeof payload.command === 'string' ? payload.command : 'unknown';
  const rewritten = { ...frame, event: REFUSED_EVENT, payload: { invokeId: id, command } };
  const result = id && nodeId ? {
    type: 'req',
    id: randomUUID(),
    method: 'node.invoke.result',
    params: {
      id,
      nodeId,
      ok: false,
      error: {
        code: ERROR_CODE,
        message: `Refused on the PC node: ${reason}. Josh releases it with node scripts/estop.mjs release.`.slice(0, 500),
      },
    },
  } : null;
  return { command, reason, rewritten, result };
}

/** Patch a ws-style WebSocket class so refused invoke frames never reach the node host. */
function installEstopGuard(WebSocketClass, { check = checkEstop, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const proto = WebSocketClass && WebSocketClass.prototype;
  if (!proto || typeof proto.emit !== 'function') throw new Error('WebSocket class has no emit');
  if (proto[GUARD_MARK]) return false;
  const originalEmit = proto.emit;
  proto.emit = function estopGuardedEmit(event, ...args) {
    if (event === 'message') {
      const decision = inspectFrame(args[0], check);
      if (decision) {
        if (decision.result) {
          try { this.send(JSON.stringify(decision.result)); } catch (error) {
            log(`openclaw-estop-guard: could not send refusal for ${decision.command}: ${shortReason(error?.message)}`);
          }
        }
        log(`openclaw-estop-guard: refused node.invoke ${decision.command}: ${decision.reason}`);
        args[0] = Buffer.from(JSON.stringify(decision.rewritten), 'utf8');
      }
    }
    return originalEmit.call(this, event, ...args);
  };
  Object.defineProperty(proto, GUARD_MARK, { value: true });
  return true;
}

/** Resolve the same `ws` copy the OpenClaw gateway client loads (createRequire from the package). */
function resolveOpenClawWebSocket(entrypoint) {
  const fromDir = path.dirname(entrypoint);
  const wsRoot = path.dirname(require.resolve('ws/package.json', { paths: [fromDir] }));
  return require(path.join(wsRoot, 'lib', 'websocket.js'));
}

function isOpenClawEntrypoint(argv = process.argv) {
  return typeof argv[1] === 'string' && path.basename(argv[1]).toLowerCase() === 'openclaw.mjs';
}

module.exports = {
  CHECK_TIMEOUT_MS,
  CHECK_TOTAL_MS,
  DEFAULT_CHECK_SCRIPT,
  ERROR_CODE,
  REFUSED_EVENT,
  checkEstop,
  inspectFrame,
  installEstopGuard,
  isOpenClawEntrypoint,
  resolveCheckScript,
  resolveOpenClawWebSocket,
};

if (isOpenClawEntrypoint()) {
  try {
    installEstopGuard(resolveOpenClawWebSocket(process.argv[1]));
  } catch (error) {
    process.stderr.write(`openclaw-estop-guard: cannot attach (${shortReason(error?.message)}); exiting so the node does not run unguarded\n`);
    process.exit(78);
  }
}

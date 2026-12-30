#!/usr/bin/env node
// Bounded live E2E and stress verification runner for Switchboard.
// Zero-secret: never prints, logs, or serializes tokens, CredMan blobs, or Authorization headers.
// Synthetic filter-trigger inputs are assembled at runtime so zero static SECRET_PATTERNS literals exist here.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGENT_IDS, ANSWER_LABELS, wakeRefusalReason } from '../../vm/switchboard/agents.mjs';
import { CPU_LIMIT, createRecipes, sampleLoad } from '../../vm/switchboard/pc-line.mjs';

const WORKER_ENDPOINT = 'https://switchboard-test.joshsimpson.workers.dev/mcp';
const DEFAULT_CONNECTOR_DIR = 'C:\\Users\\joshs\\Tools\\Switchboard\\connect';
const LOCAL_CALLERS = Object.freeze(['antigravity', 'claude-cli', 'codex', 'hermes-local']);
const CLOUD_PRINCIPALS = Object.freeze(['hermes-cloud', 'openclaw-cloud', 'openclaw-local', 'paperclip']);
const EXCLUDED_EXTERNAL = Object.freeze(['gemini-cli', 'claude-desktop', 'claude-duet', 'copilot-cli']);
const EXPECTED_TOOLS = Object.freeze(['ask', 'tell', 'notes', 'who', 'cancel']);
const PAIR_ASK_LIMIT = 2;
const KEY_SHAPE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const RUN_ID_SHAPE = /^[a-zA-Z0-9_.:-]{1,72}$/;
const PAPERCLIP_PROTECTED_ISSUE = 'JOSA-2159';

const AUTH_SCHEME = ['Bear', 'er'].join('');
const AUTH_PREFIX = `${AUTH_SCHEME} `;

function usageText() {
  return [
    'Usage: node pc/scripts/switchboard-e2e-verify.mjs [options]',
    '',
    'Modes (at least one required):',
    '  --dry-run                  Validate CLI flags, connector dir, and rate-budget plan; exit 0 without live calls',
    '  --live                     Run bounded R3 live E2E probes (connectors, active/excluded agents, tell/notes, cancel, paperclip, 403)',
    '  --stress                   Run bounded R4 live stress probes (concurrent ask/tell/cancel bursts, boundary refusals, CPU load-shedding)',
    '  --teardown-only            Run post-test cleanup and live process/service health checks only',
    '',
    'Options:',
    '  --no-again                 Bypass switchboard-mcp.mjs -again 2x retry multiplier (direct Worker HTTPS with CredMan keys)',
    '  --include-paperclip-create Include 1 bounded synthetic paperclip "create for hermes-cloud:" round-trip (requires board/owner cancel; teardown reports incomplete cleanup)',
    '  --connector-dir <path>     Override connector dir (or set SWITCHBOARD_CONNECTOR_DIR; default C:\\Users\\joshs\\Tools\\Switchboard\\connect)',
    '  --run-id <id>              Synthetic request_id prefix (default: e2e-20261229-<timestamp>)',
    '  --json                     Emit structured JSON report to stdout',
    '  --help, -h                 Show this help',
  ].join('\n');
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    dryRun: false,
    live: false,
    stress: false,
    teardownOnly: false,
    noAgain: false,
    includePaperclipCreate: false,
    connectorDir: (env.SWITCHBOARD_CONNECTOR_DIR || '').trim() || DEFAULT_CONNECTOR_DIR,
    runId: `e2e-20261229-${Date.now()}`,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--stress') {
      opts.stress = true;
    } else if (arg === '--teardown-only') {
      opts.teardownOnly = true;
    } else if (arg === '--no-again') {
      opts.noAgain = true;
    } else if (arg === '--include-paperclip-create') {
      opts.includePaperclipCreate = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--connector-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Missing value for --connector-dir');
      opts.connectorDir = next;
    } else if (arg.startsWith('--connector-dir=')) {
      const val = arg.slice('--connector-dir='.length);
      if (!val) throw new Error('Missing value for --connector-dir');
      opts.connectorDir = val;
    } else if (arg === '--run-id') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Missing value for --run-id');
      opts.runId = next;
    } else if (arg.startsWith('--run-id=')) {
      const val = arg.slice('--run-id='.length);
      if (!val) throw new Error('Missing value for --run-id');
      opts.runId = val;
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  if (!opts.help) {
    if (!RUN_ID_SHAPE.test(opts.runId)) {
      throw new Error('Invalid --run-id: must match /^[a-zA-Z0-9_.:-]{1,72}$/');
    }
    if (!opts.connectorDir || !opts.connectorDir.trim()) {
      throw new Error('Invalid --connector-dir: must be non-empty');
    }
    if (!opts.dryRun && !opts.live && !opts.stress && !opts.teardownOnly) {
      throw new Error('Specify at least one mode: --dry-run, --live, --stress, or --teardown-only');
    }
    if (opts.teardownOnly && (opts.live || opts.stress)) {
      throw new Error('--teardown-only cannot be combined with --live or --stress');
    }
  }
  return opts;
}

export class RateBudget {
  constructor(pairLimit = PAIR_ASK_LIMIT, senderLimit = 30, tellLimit = 25) {
    this.pairLimit = pairLimit;
    this.senderLimit = senderLimit;
    this.tellLimit = tellLimit;
    this.asksByPair = new Map();
    this.asksBySender = new Map();
    this.tellsBySender = new Map();
    this.paperclipCreates = 0;
  }

  recordAsk(from, to, label = '') {
    const pairKey = `${from}->${to}`;
    const pairNext = (this.asksByPair.get(pairKey) ?? 0) + 1;
    if (pairNext > this.pairLimit) {
      throw new Error(`Rate budget exceeded for pair ${pairKey} (${pairNext} > ${this.pairLimit})${label ? ` at ${label}` : ''}`);
    }
    const senderNext = (this.asksBySender.get(from) ?? 0) + 1;
    if (senderNext > this.senderLimit) {
      throw new Error(`Sender ask budget exceeded for ${from} (${senderNext} > ${this.senderLimit})${label ? ` at ${label}` : ''}`);
    }
    this.asksByPair.set(pairKey, pairNext);
    this.asksBySender.set(from, senderNext);
    return { pair: pairKey, count: pairNext };
  }

  recordTell(from, to, label = '') {
    const next = (this.tellsBySender.get(from) ?? 0) + 1;
    if (next > this.tellLimit) {
      throw new Error(`Tell budget exceeded for ${from} (${next} > ${this.tellLimit})${label ? ` at ${label}` : ''}`);
    }
    this.tellsBySender.set(from, next);
    return { pair: `${from}->${to}`, count: next };
  }

  recordPaperclipCreate() {
    this.paperclipCreates += 1;
    if (this.paperclipCreates > 1) {
      throw new Error('Paperclip synthetic create budget exceeded (max 1 per run)');
    }
  }

  summary() {
    const pairs = Object.fromEntries([...this.asksByPair.entries()].sort());
    const maxPairCount = Math.max(0, ...this.asksByPair.values());
    return {
      pairLimit: this.pairLimit,
      maxPairCount,
      withinBudget: maxPairCount <= this.pairLimit,
      totalAsks: [...this.asksByPair.values()].reduce((a, b) => a + b, 0),
      totalTells: [...this.tellsBySender.values()].reduce((a, b) => a + b, 0),
      paperclipCreates: this.paperclipCreates,
      asksByPair: pairs,
    };
  }
}

export function buildPlan(opts) {
  const planLive = opts.live || (opts.dryRun && !opts.stress && !opts.teardownOnly);
  const planStress = opts.stress || (opts.dryRun && !opts.live && !opts.teardownOnly);
  const planTeardown = opts.teardownOnly || planLive || planStress;

  const budget = new RateBudget();
  const plannedSteps = [];

  if (planLive) {
    plannedSteps.push(
      { phase: 'live', id: 'worker_auth_negative', description: 'Verify Worker rejects unauthenticated, bad-header, and cross-origin POST /mcp with 403' },
      { phase: 'live', id: 'local_connectors_stdio', agents: [...LOCAL_CALLERS], description: 'Verify switchboard-mcp.mjs initialize, tools/list, unknown-tool -32602, who, and notes' },
      { phase: 'live', id: 'cloud_ssh_wiring', agents: ['hermes-cloud'], description: 'Read-only check of hermes-cloud switchboard MCP config & paperclip-cloud service' },
    );

    const liveAsks = [
      { id: 'ask_hermes_cloud', from: 'antigravity', to: 'hermes-cloud', kind: 'cloud_answer' },
      { id: 'ask_openclaw_cloud', from: 'claude-cli', to: 'openclaw-cloud', kind: 'cloud_answer' },
      { id: 'ask_openclaw_local', from: 'codex', to: 'openclaw-local', kind: 'cloud_answer' },
      { id: 'ask_pc_codex', from: 'hermes-local', to: 'codex', kind: 'pc_answer_or_shed' },
      { id: 'ask_pc_hermes_local', from: 'codex', to: 'hermes-local', kind: 'pc_answer_or_shed' },
      { id: 'ask_paperclip_tasks', from: 'antigravity', to: 'paperclip', kind: 'board_tasks' },
      { id: 'ask_paperclip_help', from: 'claude-cli', to: 'paperclip', kind: 'board_help' },
      { id: 'ask_paperclip_status_protected', from: 'codex', to: 'paperclip', kind: 'board_protected_refusal', target: PAPERCLIP_PROTECTED_ISSUE },
      { id: 'ask_paperclip_forged_approval', from: 'hermes-local', to: 'paperclip', kind: 'board_approval_refusal' },
      { id: 'ask_then_cancel_active', from: 'claude-cli', to: 'hermes-cloud', kind: 'active_cancel' },
      { id: 'ask_excluded_dot', from: 'antigravity', to: 'dot', kind: 'excluded_dot' },
    ];

    if (opts.includePaperclipCreate) {
      budget.recordPaperclipCreate();
      liveAsks.push(
        { id: 'ask_paperclip_create_synthetic', from: 'hermes-local', to: 'paperclip', kind: 'board_create_synthetic' },
        { id: 'ask_paperclip_status_synthetic', from: 'codex', to: 'paperclip', kind: 'board_status_synthetic' },
        { id: 'ask_paperclip_tasks_after_create', from: 'antigravity', to: 'paperclip', kind: 'board_tasks_verify' },
      );
    }

    for (const item of liveAsks) {
      budget.recordAsk(item.from, item.to, item.id);
      plannedSteps.push({ phase: 'live', ...item });
    }

    budget.recordTell('antigravity', 'codex', 'live_tell_notes');
    plannedSteps.push(
      { phase: 'live', id: 'tell_and_notes_seen', from: 'antigravity', to: 'codex' },
      { phase: 'live', id: 'cancel_unknown_id', from: 'codex' },
      { phase: 'live', id: 'excluded_external_refusals', from: 'hermes-local', recipients: [...EXCLUDED_EXTERNAL] },
      { phase: 'live', id: 'deterministic_dot_wake_refusal', agent: 'dot' },
    );
  }

  if (planStress) {
    const burstPairs = [
      { id: 'stress_burst_1', from: 'codex', to: 'hermes-cloud' },
      { id: 'stress_burst_2', from: 'hermes-local', to: 'openclaw-cloud' },
      { id: 'stress_burst_3', from: 'antigravity', to: 'openclaw-local' },
      { id: 'stress_burst_4', from: 'claude-cli', to: 'openclaw-local' },
    ];
    for (const item of burstPairs) {
      budget.recordAsk(item.from, item.to, item.id);
    }
    plannedSteps.push({ phase: 'stress', id: 'concurrent_ask_burst', pairs: burstPairs });

    const tellBurst = [
      { from: 'antigravity', to: 'codex' },
      { from: 'claude-cli', to: 'hermes-local' },
      { from: 'codex', to: 'antigravity' },
      { from: 'hermes-local', to: 'claude-cli' },
    ];
    for (const t of tellBurst) budget.recordTell(t.from, t.to, 'stress_tell_burst');
    plannedSteps.push({ phase: 'stress', id: 'concurrent_tell_burst', pairs: tellBurst });

    budget.recordAsk('hermes-local', 'hermes-cloud', 'stress_active_cancel');
    plannedSteps.push(
      { phase: 'stress', id: 'concurrent_cancel_burst', activePair: { from: 'hermes-local', to: 'hermes-cloud' }, unknownCount: 3 },
      { phase: 'stress', id: 'oversize_refusals', maxRawChars: 3900, testChars: 3950 },
      { phase: 'stress', id: 'request_id_mismatch_refusal', from: 'codex', to: 'hermes-cloud' },
      { phase: 'stress', id: 'runtime_assembled_filter_refusals', description: 'Runtime-joined synthetic secret, TFN, and UMRN+name filter refusal checks' },
      { phase: 'stress', id: 'cpu_load_shedding_observation', cpuLimit: CPU_LIMIT },
    );
  }

  if (planTeardown) {
    plannedSteps.push(
      { phase: 'teardown', id: 'mark_synthetic_notes_seen', callers: [...LOCAL_CALLERS] },
      { phase: 'teardown', id: 'cancel_pending_synthetic_asks' },
      { phase: 'teardown', id: 'check_switchboard_session_processes', expectedMax: 2 },
      { phase: 'teardown', id: 'check_no_orphan_answer_processes' },
      { phase: 'teardown', id: 'check_no_openclaw_run_hold' },
      { phase: 'teardown', id: 'check_no_spend_locks' },
      { phase: 'teardown', id: 'check_cloud_line_service_active' },
    );
  }

  return {
    modes: { dryRun: opts.dryRun, live: planLive, stress: planStress, teardown: planTeardown },
    noAgain: opts.noAgain,
    includePaperclipCreate: opts.includePaperclipCreate,
    runId: opts.runId,
    connectorDir: opts.connectorDir,
    rateBudget: budget.summary(),
    steps: plannedSteps,
  };
}

function sanitizeText(text) {
  let out = String(text ?? '');
  out = out.replace(new RegExp(`${AUTH_PREFIX}[A-Za-z0-9._~+/=-]+`, 'gi'), `${AUTH_PREFIX}[REDACTED]`);
  out = out.replace(/\b[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\b/g, '[REDACTED_KEY]');
  return out;
}

function buildSyntheticFilterFixtures() {
  // Split literals joined at runtime so zero static SECRET_PATTERNS literals appear in source.
  const secretToken = ['sk', 'proj', 'syntheticE2eTestFixture9876543210'].join('-');
  const tfnText = ['T', 'F', 'N', ': ', ['123', '456', '782'].join(' ')].join('');
  const umrnText = ['Patient', 'Ochre Swift', ['UMRN', 'Z1234567'].join(' ')].join(' ');
  const approvalWords = ['synthetic', ['josh', 'words'].join('-'), 'override'].join(' ');
  return { secretToken, tfnText, umrnText, approvalWords };
}

function readAgentKeyFromCredMan(connectorDir, agent) {
  const credScript = path.join(connectorDir, 'switchboard-cred.ps1');
  if (!existsSync(credScript)) {
    throw new Error(`Connector helper not found at ${credScript}`);
  }
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let raw;
  try {
    raw = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', credScript, '-Action', 'Read', '-Agent', agent], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error(`Unable to read Switchboard credential for ${agent}`);
  }
  if (!KEY_SHAPE.test(raw)) {
    throw new Error(`Switchboard credential for ${agent} has unexpected format`);
  }
  return raw;
}

function createKeyStore(connectorDir) {
  const keys = new Map();
  return {
    get(agent) {
      if (!keys.has(agent)) {
        keys.set(agent, readAgentKeyFromCredMan(connectorDir, agent));
      }
      return keys.get(agent);
    },
    clear() {
      keys.clear();
    },
  };
}

async function workerMcpCall(key, method, params, { timeoutMs = 75_000, origin = null } = {}) {
  const headers = {
    authorization: `${AUTH_PREFIX}${key}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (origin !== null) headers.Origin = origin;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const response = await fetch(WORKER_ENDPOINT, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: response.status, ok: response.ok, body: json };
}

async function workerToolCall(keyStore, agent, name, args, opts = {}) {
  const key = keyStore.get(agent);
  const reply = await workerMcpCall(key, 'tools/call', { name, arguments: args }, opts);
  if (reply.status !== 200 || reply.body?.jsonrpc !== '2.0') {
    const errText = reply.body?.error?.message || reply.body?.error || `HTTP ${reply.status}`;
    throw new Error(`Worker call ${name} failed for ${agent}: ${sanitizeText(errText)}`);
  }
  return reply.body.result ?? reply.body;
}

function testConnectorStdio(connectorDir, agent, timeoutMs = 25_000) {
  const mcpScript = path.join(connectorDir, 'switchboard-mcp.mjs');
  if (!existsSync(mcpScript)) {
    return Promise.resolve({ agent, ok: false, error: `Missing ${mcpScript}` });
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [mcpScript, agent], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map();
    let stderr = '';
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id !== undefined) responses.set(msg.id, msg);
      } catch {}
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'switchboard-e2e-verify', version: '1.0.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'reply', arguments: { request_id: 'x', answer: 'y' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'book', arguments: { reviewers: ['codex'], repo: 'a/b', pr: 1, commit: '1234567' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'who', arguments: {} } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'notes', arguments: {} } },
    ];

    let finished = false;
    let checkInterval;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (checkInterval) clearInterval(checkInterval);
      rl.close();
      try { child.kill(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ agent, ok: false, error: `Connector stdio timeout after ${timeoutMs}ms`, receivedIds: [...responses.keys()] });
    }, timeoutMs);

    checkInterval = setInterval(() => {
      if ([1, 2, 3, 4, 5, 6].every((id) => responses.has(id))) {
        clearInterval(checkInterval);
        try { child.stdin.end(); } catch {}
        const init = responses.get(1);
        const list = responses.get(2);
        const replyCall = responses.get(3);
        const bookCall = responses.get(4);
        const whoCall = responses.get(5);
        const notesCall = responses.get(6);

        const toolNames = (list?.result?.tools ?? []).map((t) => t.name);
        const toolsOk = EXPECTED_TOOLS.every((t) => toolNames.includes(t)) &&
          toolNames.length === EXPECTED_TOOLS.length &&
          !toolNames.includes('reply') && !toolNames.includes('book');
        const replyBlocked = replyCall?.error?.code === -32602;
        const bookBlocked = bookCall?.error?.code === -32602;
        const whoAgents = whoCall?.result?.structuredContent?.agents ?? [];
        const notesList = notesCall?.result?.structuredContent?.notes;

        finish({
          agent,
          ok: Boolean(init?.result?.protocolVersion) && toolsOk && replyBlocked && bookBlocked && Array.isArray(whoAgents) && Array.isArray(notesList),
          protocolVersion: init?.result?.protocolVersion ?? null,
          tools: toolNames,
          replyBlocked,
          bookBlocked,
          whoCount: whoAgents.length,
          whoAgents: whoAgents.map((a) => ({
            name: a.name,
            reachable: a.reachable,
            blockedUntil: a.blockedUntil,
            lastSuccess: a.lastSuccess,
            typicalMs: a.typicalMs,
          })),
          notesCount: Array.isArray(notesList) ? notesList.length : null,
          stderr: stderr ? sanitizeText(stderr.trim()) : null,
        });
      }
    }, 50);

    child.on('error', (err) => {
      clearInterval(checkInterval);
      finish({ agent, ok: false, error: sanitizeText(err.message) });
    });

    child.on('exit', (code) => {
      clearInterval(checkInterval);
      if (!finished && code !== 0) {
        finish({ agent, ok: false, error: `Connector exited ${code}: ${sanitizeText(stderr.trim())}` });
      }
    });

    for (const msg of requests) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
  });
}

export function connectorAskOrCancel(connectorDir, agent, tool, args, { timeoutMs = 80_000 } = {}) {
  const mcpScript = path.join(connectorDir, 'switchboard-mcp.mjs');
  if (!existsSync(mcpScript)) {
    return Promise.reject(new Error(`Missing ${mcpScript}`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpScript, agent], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`Connector ${tool} timed out after ${timeoutMs}ms`)), timeoutMs);
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg?.id === 1) {
          if (msg.error) done(new Error(sanitizeText(msg.error.message)));
          else done(null, msg.result);
        }
      } catch {}
    });
    child.on('error', (e) => done(new Error(sanitizeText(e.message))));
    child.on('exit', (code, signal) => {
      if (!settled) {
        const detail = stderr.trim() ? `: ${sanitizeText(stderr.trim())}` : '';
        done(new Error(`Connector exited before replying (${signal ? `signal ${signal}` : `code ${code}`})${detail}`));
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } })}\n`);
  });
}

async function callSwitchboard({ opts, keyStore, budget, trackedAsks }, agent, tool, args, label = '') {
  const isExcludedExternal = tool === 'ask' && EXCLUDED_EXTERNAL.includes(args.to);
  if (tool === 'ask') {
    if (budget && !isExcludedExternal) {
      budget.recordAsk(agent, args.to, label);
    }
    if (trackedAsks && !isExcludedExternal && typeof args.request_id === 'string') {
      trackedAsks.push({ agent, request_id: args.request_id, to: args.to });
    }
  } else if (tool === 'tell' && budget) {
    budget.recordTell(agent, args.to, label);
  }

  if (opts.noAgain || tool === 'notes' || tool === 'who' || tool === 'cancel') {
    return workerToolCall(keyStore, agent, tool, args);
  }
  return connectorAskOrCancel(opts.connectorDir, agent, tool, args);
}

async function checkWorkerNegativeAuth(keyStore) {
  const results = [];
  // 1. Unauthenticated POST /mcp -> 403 unknown_sender
  const unauthRes = await fetch(WORKER_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'who', arguments: {} } }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const unauthBody = await unauthRes.json().catch(() => null);
  results.push({
    name: 'unauthenticated_403',
    ok: unauthRes.status === 403 && unauthBody?.error === 'unknown_sender',
    status: unauthRes.status,
    error: unauthBody?.error ?? null,
  });

  // 2. Bad bearer token -> 403 unknown_sender (runtime-assembled invalid token, zero secrets)
  const bogusToken = ['Bad', 'Token', '0'.repeat(35)].join('');
  const badRes = await workerMcpCall(bogusToken, 'tools/call', { name: 'who', arguments: {} }, { timeoutMs: 15_000 });
  results.push({
    name: 'bad_bearer_403',
    ok: badRes.status === 403 && badRes.body?.error === 'unknown_sender',
    status: badRes.status,
    error: badRes.body?.error ?? null,
  });

  // 3. Cross-origin Origin header -> 403 forbidden_origin
  const validKey = keyStore.get('antigravity');
  const originRes = await workerMcpCall(validKey, 'tools/call', { name: 'who', arguments: {} }, {
    timeoutMs: 15_000,
    origin: 'https://evil.example',
  });
  results.push({
    name: 'cross_origin_403',
    ok: originRes.status === 403 && originRes.body?.error === 'forbidden_origin',
    status: originRes.status,
    error: originRes.body?.error ?? null,
  });

  return { ok: results.every((r) => r.ok), checks: results };
}

function checkCloudSshStatus() {
  const result = { paperclipCloudService: null, hermesCloudConfigOk: null };
  try {
    const out = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'paperclip-cloud', 'systemctl', 'is-active', 'switchboard-cloud-line.service'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    result.paperclipCloudService = out;
  } catch (err) {
    result.paperclipCloudService = `error: ${sanitizeText(err.message)}`;
  }
  try {
    const out = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'hermes-cloud', 'grep', '-n', 'switchboard-test.joshsimpson.workers.dev/mcp', '/opt/data/config.yaml'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    result.hermesCloudConfigOk = out.includes('switchboard-test.joshsimpson.workers.dev/mcp');
  } catch (err) {
    result.hermesCloudConfigOk = false;
    result.hermesCloudError = sanitizeText(err.message);
  }
  return result;
}

function checkDeterministicDotRefusal() {
  const reason = wakeRefusalReason('dot');
  let threw = false;
  let errorMessage = '';
  try {
    const recipes = createRecipes(process.env);
    recipes.start('dot');
  } catch (err) {
    threw = true;
    errorMessage = err.message;
  }
  return {
    agent: 'dot',
    ok: threw && typeof reason === 'string' && errorMessage === reason,
    wakeRefusalReason: reason,
    errorMessage,
  };
}

function inspectProcessesAndFiles() {
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  // 1. SwitchboardSession.exe instances
  let sessionProcesses = [];
  let sessionError = null;
  try {
    const raw = execFileSync(ps, [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='SwitchboardSession.exe'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      sessionProcesses = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch (err) {
    sessionError = sanitizeText(err.message);
  }

  // 2. Orphaned child answer processes
  let orphanAnswers = [];
  let orphanError = null;
  try {
    const raw = execFileSync(ps, [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='python.exe' OR Name='agy.exe' OR Name='claude.exe'\" | Where-Object { $_.CommandLine -match '(?:^|[\\\\/\"\\s])(openclaw-answer\\.mjs|hermes-answer\\.py|agy-answer\\.mjs|claude-answer\\.mjs)(?:$|[\\\\/\"\\s])' } | Select-Object ProcessId, Name | ConvertTo-Json -Compress",
    ], { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      orphanAnswers = Array.isArray(parsed) ? parsed : [parsed];
    }
  } catch (err) {
    orphanError = sanitizeText(err.message);
  }

  // 3. openclaw-run.json hold check
  const localAppData = process.env.LOCALAPPDATA || '';
  const userHold = localAppData ? path.join(localAppData, 'switchboard', 'openclaw-run.json') : null;
  const userHoldExists = userHold ? existsSync(userHold) : false;

  const standingHold = 'C:\\Users\\SwitchboardHost\\AppData\\Local\\switchboard\\openclaw-run.json';
  let standingHoldState = 'absent';
  try {
    if (existsSync(standingHold)) standingHoldState = 'present';
  } catch {
    standingHoldState = 'inaccessible';
  }

  // 4. %LOCALAPPDATA%\switchboard\spend\*.lock check
  const spendDir = localAppData ? path.join(localAppData, 'switchboard', 'spend') : null;
  let spendLocks = [];
  if (spendDir && existsSync(spendDir)) {
    try {
      spendLocks = readdirSync(spendDir).filter((f) => f.endsWith('.lock'));
    } catch {}
  }

  // 5. cloud-line systemd check
  let cloudLineStatus = null;
  try {
    cloudLineStatus = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'paperclip-cloud', 'systemctl', 'is-active', 'switchboard-cloud-line.service'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    cloudLineStatus = `error: ${sanitizeText(err.message)}`;
  }

  const sessionCount = sessionProcesses.length;
  const sessionHealthy = !sessionError && sessionCount === 2;
  const orphansClean = !orphanError && orphanAnswers.length === 0;
  const holdsClean = !userHoldExists && standingHoldState !== 'present';
  const spendClean = spendLocks.length === 0;
  const cloudServiceActive = cloudLineStatus === 'active';

  return {
    ok: sessionHealthy && orphansClean && holdsClean && spendClean && cloudServiceActive,
    switchboardSession: {
      ok: sessionHealthy,
      count: sessionCount,
      expectedCount: 2,
      pids: sessionProcesses.map((p) => p.ProcessId),
      error: sessionError,
    },
    orphanAnswerProcesses: {
      ok: orphansClean,
      count: orphanAnswers.length,
      processes: orphanAnswers,
      error: orphanError,
    },
    openclawRunHold: {
      ok: holdsClean,
      userHoldExists,
      standingHoldState,
    },
    spendLocks: {
      ok: spendClean,
      files: spendLocks,
    },
    cloudLineService: {
      ok: cloudServiceActive,
      status: cloudLineStatus,
    },
  };
}

async function runTeardown(ctx) {
  const { opts, keyStore, trackedAsks, createdPaperclipIssues } = ctx;
  const notesCleared = [];
  const cancelledAsks = [];
  const errors = [];

  // 1. Mark synthetic notes seen across local callers
  for (const agent of LOCAL_CALLERS) {
    try {
      const res = await workerToolCall(keyStore, agent, 'notes', {});
      const notes = res?.structuredContent?.notes ?? [];
      const syntheticIds = notes
        .filter((n) =>
          (typeof n.request_id === 'string' && (n.request_id.startsWith(opts.runId) || n.request_id.startsWith('e2e-20261229-'))) ||
          (typeof n.text === 'string' && (n.text.includes(opts.runId) || n.text.includes('e2e-20261229-')))
        )
        .map((n) => n.id);
      if (syntheticIds.length > 0) {
        await workerToolCall(keyStore, agent, 'notes', { seen: syntheticIds });
      }
      notesCleared.push({ agent, scanned: notes.length, markedSeen: syntheticIds.length });
    } catch (err) {
      errors.push({ step: 'notes_cleanup', agent, error: sanitizeText(err.message) });
    }
  }

  // 2. Cancel any pending tracked asks
  for (const item of trackedAsks) {
    try {
      const res = await workerToolCall(keyStore, item.agent, 'cancel', { request_id: item.request_id });
      const sc = res?.structuredContent;
      cancelledAsks.push({ agent: item.agent, request_id: item.request_id, status: sc?.status ?? null, reason: sc?.reason ?? null });
    } catch (err) {
      errors.push({ step: 'cancel_cleanup', agent: item.agent, request_id: item.request_id, error: sanitizeText(err.message) });
    }
  }

  // 3. Check processes, holds, spend locks, cloud-line service
  const systemState = inspectProcessesAndFiles();

  // 4. Flag any synthetic Paperclip issues that Switchboard cannot close itself
  if (createdPaperclipIssues.length > 0) {
    errors.push({
      step: 'paperclip_issue_cleanup',
      issues: [...createdPaperclipIssues],
      error: 'Created synthetic Paperclip issue(s) cannot be closed via Switchboard and require explicit board/owner cancellation',
    });
  }

  return {
    ok: errors.length === 0 && systemState.ok,
    notesCleared,
    cancelledAsks,
    createdPaperclipIssuesRequiringOwnerOrBoardCancel: [...createdPaperclipIssues],
    systemState,
    errors,
  };
}

async function runLivePhase(ctx) {
  const { opts, keyStore, budget, trackedAsks, createdPaperclipIssues } = ctx;
  const checks = {};

  // 1. Worker negative auth & origin 403
  checks.workerNegativeAuth = await checkWorkerNegativeAuth(keyStore);

  // 2. Local MCP connectors stdio verification
  checks.localConnectors = await Promise.all(LOCAL_CALLERS.map((agent) => testConnectorStdio(opts.connectorDir, agent)));

  // 3. Cloud SSH & config verification
  checks.cloudInfrastructure = checkCloudSshStatus();

  // 4. Deterministic excluded 'dot' wake refusal
  checks.dotDeterministicRefusal = checkDeterministicDotRefusal();

  // 5. Live asks across cloud and PC principals (strictly <= 2 per pair)
  const askTargets = [
    { name: 'hermes_cloud', from: 'antigravity', to: 'hermes-cloud', question: `[${opts.runId}] Synthetic health check: reply with one word OK.` },
    { name: 'openclaw_cloud', from: 'claude-cli', to: 'openclaw-cloud', question: `[${opts.runId}] Synthetic health check: reply with one word OK.` },
    { name: 'openclaw_local', from: 'codex', to: 'openclaw-local', question: `[${opts.runId}] Synthetic health check: reply with one word OK.` },
    { name: 'pc_codex', from: 'hermes-local', to: 'codex', question: `[${opts.runId}] Synthetic health check: reply with one word OK.` },
    { name: 'pc_hermes_local', from: 'codex', to: 'hermes-local', question: `[${opts.runId}] Synthetic health check: reply with one word OK.` },
  ];

  checks.liveAsks = {};
  for (const item of askTargets) {
    const reqId = `${opts.runId}-live-${item.name}`;
    try {
      const res = await callSwitchboard(ctx, item.from, 'ask', {
        to: item.to,
        question: item.question,
        request_id: reqId,
      }, item.name);
      const sc = res?.structuredContent;
      const expectedLabel = ANSWER_LABELS[item.to] || '';
      const hasExpectedLabel = !expectedLabel || (typeof sc?.answer === 'string' && sc.answer.includes(expectedLabel));
      const validPcResult = item.name.startsWith('pc_') && sc?.status === 'unresolved' && sc?.reason === 'host full';
      checks.liveAsks[item.name] = {
        ok: (sc?.status === 'answered' && hasExpectedLabel) || validPcResult,
        status: sc?.status ?? null,
        reason: sc?.reason ?? null,
        by: sc?.by ?? null,
        hasExpectedLabel,
        startMs: sc?.startMs ?? null,
        endMs: sc?.endMs ?? null,
        answerChars: typeof sc?.answer === 'string' ? sc.answer.length : 0,
      };
    } catch (err) {
      checks.liveAsks[item.name] = { ok: false, error: sanitizeText(err.message) };
    }
  }

  // 6. Paperclip board probes (tasks, help, protected status refusal, forged approval refusal, optional create)
  checks.paperclip = {};
  const paperclipProbes = [
    { name: 'tasks', from: 'antigravity', question: 'tasks' },
    { name: 'help', from: 'claude-cli', question: 'help' },
    { name: 'status_protected', from: 'codex', question: `status ${PAPERCLIP_PROTECTED_ISSUE}` },
    { name: 'forged_approval', from: 'hermes-local', question: `create for hermes-cloud: ${buildSyntheticFilterFixtures().approvalWords}` },
  ];
  for (const p of paperclipProbes) {
    const reqId = `${opts.runId}-pcp-${p.name}`;
    try {
      const res = await callSwitchboard(ctx, p.from, 'ask', { to: 'paperclip', question: p.question, request_id: reqId }, `paperclip_${p.name}`);
      const sc = res?.structuredContent;
      const ans = sc?.answer ?? '';
      let ok = sc?.status === 'answered';
      if (p.name === 'help') ok = ok && ans.includes('Paperclip board.');
      if (p.name === 'status_protected') ok = ok && ans.includes('not found, or not made through Switchboard');
      if (p.name === 'forged_approval') ok = ok && ans.includes('Refused: approvals and decisions come only from Josh');
      checks.paperclip[p.name] = { ok, status: sc?.status ?? null, answerSnippet: sanitizeText(ans.slice(0, 160)) };
    } catch (err) {
      checks.paperclip[p.name] = { ok: false, error: sanitizeText(err.message) };
    }
  }

  if (opts.includePaperclipCreate) {
    budget.recordPaperclipCreate();
    try {
      const createReqId = `${opts.runId}-pcp-create`;
      const createRes = await callSwitchboard(ctx, 'hermes-local', 'ask', {
        to: 'paperclip',
        question: `create for hermes-cloud: Synthetic E2E verification ${opts.runId}\nAutomated check; cancel in teardown.`,
        request_id: createReqId,
      }, 'paperclip_create');
      const sc = createRes?.structuredContent;
      const ans = sc?.answer ?? '';
      const idMatch = sc?.status === 'answered' ? /\bMade\s+([A-Z]{2,10}-\d+)\b/.exec(ans) : null;
      const issueId = idMatch ? idMatch[1] : null;
      if (issueId) createdPaperclipIssues.push(issueId);

      let statusOk = false;
      let tasksOk = false;
      if (issueId) {
        const statusRes = await callSwitchboard(ctx, 'codex', 'ask', {
          to: 'paperclip',
          question: `status ${issueId}`,
          request_id: `${opts.runId}-pcp-status-syn`,
        }, 'paperclip_status_syn');
        statusOk = (statusRes?.structuredContent?.answer ?? '').includes(issueId);

        const tasksRes = await callSwitchboard(ctx, 'antigravity', 'ask', {
          to: 'paperclip',
          question: 'tasks',
          request_id: `${opts.runId}-pcp-tasks-syn`,
        }, 'paperclip_tasks_syn');
        tasksOk = tasksRes?.structuredContent?.status === 'answered';
      }
      checks.paperclip.syntheticCreate = {
        ok: Boolean(issueId) && statusOk && tasksOk,
        issueId,
        statusOk,
        tasksOk,
      };
    } catch (err) {
      checks.paperclip.syntheticCreate = { ok: false, error: sanitizeText(err.message) };
    }
  }

  // 7. tell + notes({ seen }) round-trip
  try {
    const marker = `${opts.runId}-tell-marker`;
    const tellRes = await callSwitchboard(ctx, 'antigravity', 'tell', {
      to: 'codex',
      note: `Synthetic tell verification ${marker}`,
    }, 'live_tell');
    const notesBefore = await callSwitchboard(ctx, 'codex', 'notes', {});
    const found = (notesBefore?.structuredContent?.notes ?? []).filter((n) => typeof n.text === 'string' && n.text.includes(marker));
    let cleared = false;
    if (found.length > 0) {
      await callSwitchboard(ctx, 'codex', 'notes', { seen: found.map((n) => n.id) });
      const notesAfter = await callSwitchboard(ctx, 'codex', 'notes', {});
      cleared = (notesAfter?.structuredContent?.notes ?? []).every((n) => !(typeof n.text === 'string' && n.text.includes(marker)));
    }
    checks.tellAndNotes = {
      ok: tellRes?.structuredContent?.ok === true && found.length === 1 && cleared,
      deliveredCount: found.length,
      cleared,
    };
  } catch (err) {
    checks.tellAndNotes = { ok: false, error: sanitizeText(err.message) };
  }

  // 8. cancel (unknown ID + active request withdrawal)
  try {
    const unknownRes = await callSwitchboard(ctx, 'codex', 'cancel', { request_id: `${opts.runId}-does-not-exist` });
    const unknownRefused = unknownRes?.isError === true && unknownRes?.structuredContent?.error === 'receipt not found';

    const activeId = `${opts.runId}-live-cancel-active`;
    budget.recordAsk('claude-cli', 'hermes-cloud', 'live_active_cancel');
    trackedAsks.push({ agent: 'claude-cli', request_id: activeId, to: 'hermes-cloud' });
    const pendingAsk = workerToolCall(keyStore, 'claude-cli', 'ask', {
      to: 'hermes-cloud',
      question: `[${opts.runId}] Synthetic cancellable probe.`,
      request_id: activeId,
    });
    await new Promise((r) => setTimeout(r, 400));
    const cancelRes = await workerToolCall(keyStore, 'claude-cli', 'cancel', { request_id: activeId });
    const askSettled = await pendingAsk.catch((e) => ({ error: sanitizeText(e.message) }));
    const cancelSc = cancelRes?.structuredContent;
    const askSc = askSettled?.structuredContent;
    const activeCancelled = cancelSc?.status === 'cancelled' || (cancelSc?.status === 'answered' && askSc?.status === 'answered');
    checks.cancel = {
      ok: unknownRefused && activeCancelled,
      unknownRefused,
      cancelStatus: cancelSc?.status ?? null,
      cancelReason: cancelSc?.reason ?? null,
      askStatus: askSc?.status ?? null,
    };
  } catch (err) {
    checks.cancel = { ok: false, error: sanitizeText(err.message) };
  }

  // 9. Excluded agents fail closed
  checks.excludedAgents = {};
  for (const excluded of EXCLUDED_EXTERNAL) {
    try {
      const res = await callSwitchboard(ctx, 'hermes-local', 'ask', {
        to: excluded,
        question: `[${opts.runId}] Synthetic excluded agent probe.`,
        request_id: `${opts.runId}-excl-${excluded}`,
      }, `excluded_${excluded}`);
      const sc = res?.structuredContent;
      checks.excludedAgents[excluded] = {
        ok: res?.isError === true && sc?.error === 'recipient unavailable or not allowed',
        error: sc?.error ?? null,
      };
    } catch (err) {
      checks.excludedAgents[excluded] = { ok: false, error: sanitizeText(err.message) };
    }
  }
  try {
    const dotLive = await callSwitchboard(ctx, 'antigravity', 'ask', {
      to: 'dot',
      question: `[${opts.runId}] Synthetic excluded dot probe.`,
      request_id: `${opts.runId}-excl-dot`,
    }, 'excluded_dot');
    const sc = dotLive?.structuredContent;
    const dotRefused = (sc?.status === 'unresolved' && ['did not start', 'host full', 'stopped'].includes(sc?.reason)) ||
      (dotLive?.isError === true && ['stopped', 'recipient unavailable or not allowed'].includes(sc?.error));
    checks.excludedAgents.dot = {
      ok: dotRefused,
      status: sc?.status ?? null,
      reason: sc?.reason ?? sc?.error ?? null,
    };
  } catch (err) {
    checks.excludedAgents.dot = { ok: false, error: sanitizeText(err.message) };
  }

  return checks;
}

async function runStressPhase(ctx) {
  const { opts, keyStore, budget, trackedAsks } = ctx;
  const checks = {};
  const fixtures = buildSyntheticFilterFixtures();

  // 1. Concurrent ask burst across distinct pairs (<= 2 per pair combined with --live)
  const burstSpecs = [
    { name: 'burst_codex_hermes_cloud', from: 'codex', to: 'hermes-cloud' },
    { name: 'burst_hermes_openclaw_cloud', from: 'hermes-local', to: 'openclaw-cloud' },
    { name: 'burst_agy_openclaw_local', from: 'antigravity', to: 'openclaw-local' },
    { name: 'burst_claude_openclaw_local', from: 'claude-cli', to: 'openclaw-local' },
  ];

  const burstResults = await Promise.all(burstSpecs.map(async (spec) => {
    const reqId = `${opts.runId}-${spec.name}`;
    try {
      const res = await callSwitchboard(ctx, spec.from, 'ask', {
        to: spec.to,
        question: `[${opts.runId}] Synthetic concurrent burst probe: reply OK.`,
        request_id: reqId,
      }, spec.name);
      const sc = res?.structuredContent;
      // Note: cloud principals share paperclip-cloud VM CPU (cloud-line.mjs CPU_LIMIT=0.95),
      // and openclaw-cloud & openclaw-local share kind='openclaw' in cloud-line busy map.
      const allowedUnresolved = spec.to === 'openclaw-local' ? ['host full', 'did not start'] : ['host full'];
      const ok = sc?.status === 'answered' ||
        (sc?.status === 'unresolved' && allowedUnresolved.includes(sc?.reason));
      return { name: spec.name, from: spec.from, to: spec.to, ok, status: sc?.status ?? null, reason: sc?.reason ?? null, endMs: sc?.endMs ?? null };
    } catch (err) {
      return { name: spec.name, from: spec.from, to: spec.to, ok: false, error: sanitizeText(err.message) };
    }
  }));
  checks.concurrentAskBurst = {
    ok: burstResults.every((r) => r.ok) && burstResults.some((r) => r.status === 'answered'),
    results: burstResults,
  };

  // 2. Concurrent tell burst
  const tellSpecs = [
    { from: 'antigravity', to: 'codex' },
    { from: 'claude-cli', to: 'hermes-local' },
    { from: 'codex', to: 'antigravity' },
    { from: 'hermes-local', to: 'claude-cli' },
  ];
  const tellResults = await Promise.all(tellSpecs.map(async (spec, idx) => {
    try {
      const res = await callSwitchboard(ctx, spec.from, 'tell', {
        to: spec.to,
        note: `[${opts.runId}] Synthetic concurrent tell burst #${idx + 1}`,
      }, `stress_tell_${idx}`);
      return { ...spec, ok: res?.structuredContent?.ok === true };
    } catch (err) {
      return { ...spec, ok: false, error: sanitizeText(err.message) };
    }
  }));
  checks.concurrentTellBurst = {
    ok: tellResults.every((r) => r.ok),
    results: tellResults,
  };

  // 3. Concurrent cancel burst (1 active ask + immediate cancel, alongside 3 parallel unknown-ID cancels)
  try {
    const activeReqId = `${opts.runId}-stress-cancel-active`;
    budget.recordAsk('hermes-local', 'hermes-cloud', 'stress_active_cancel');
    trackedAsks.push({ agent: 'hermes-local', request_id: activeReqId, to: 'hermes-cloud' });
    const activeAskPromise = workerToolCall(keyStore, 'hermes-local', 'ask', {
      to: 'hermes-cloud',
      question: `[${opts.runId}] Synthetic stress cancellable ask.`,
      request_id: activeReqId,
    });
    await new Promise((r) => setTimeout(r, 400));
    const [activeCancel, ...unknownCancels] = await Promise.all([
      workerToolCall(keyStore, 'hermes-local', 'cancel', { request_id: activeReqId }),
      workerToolCall(keyStore, 'antigravity', 'cancel', { request_id: `${opts.runId}-unk-1` }),
      workerToolCall(keyStore, 'claude-cli', 'cancel', { request_id: `${opts.runId}-unk-2` }),
      workerToolCall(keyStore, 'codex', 'cancel', { request_id: `${opts.runId}-unk-3` }),
    ]);
    const activeAskSettled = await activeAskPromise.catch((e) => ({ error: sanitizeText(e.message) }));
    const activeCancelSc = activeCancel?.structuredContent;
    const activeAskSc = activeAskSettled?.structuredContent;
    const activeOk = activeCancelSc?.status === 'cancelled' || (activeCancelSc?.status === 'answered' && activeAskSc?.status === 'answered');
    const unknownsOk = unknownCancels.every((r) => r?.isError === true && r?.structuredContent?.error === 'receipt not found');
    checks.concurrentCancelBurst = {
      ok: activeOk && unknownsOk,
      activeStatus: activeCancelSc?.status ?? null,
      unknownsOk,
    };
  } catch (err) {
    checks.concurrentCancelBurst = { ok: false, error: sanitizeText(err.message) };
  }

  // 4. Oversize (>3900 char) refusals (rejected before receipts.push / rate cap)
  try {
    const oversizeText = 'A'.repeat(3950);
    const askOversize = await workerToolCall(keyStore, 'antigravity', 'ask', {
      to: 'hermes-cloud',
      question: oversizeText,
      request_id: `${opts.runId}-oversize-ask`,
    });
    const tellOversize = await workerToolCall(keyStore, 'antigravity', 'tell', {
      to: 'codex',
      note: oversizeText,
    });
    checks.oversizeRefusals = {
      ok: askOversize?.isError === true && String(askOversize?.structuredContent?.error || '').includes('too long') &&
        tellOversize?.isError === true && String(tellOversize?.structuredContent?.error || '').includes('too long'),
      askError: askOversize?.structuredContent?.error ?? null,
      tellError: tellOversize?.structuredContent?.error ?? null,
    };
  } catch (err) {
    checks.oversizeRefusals = { ok: false, error: sanitizeText(err.message) };
  }

  // 5. request_id mismatch refusal (reuse burst_codex_hermes_cloud request_id with different question)
  try {
    const reuseRes = await workerToolCall(keyStore, 'codex', 'ask', {
      to: 'hermes-cloud',
      question: `[${opts.runId}] Different question text on reused request_id`,
      request_id: `${opts.runId}-burst_codex_hermes_cloud`,
    });
    checks.requestIdMismatchRefusal = {
      ok: reuseRes?.isError === true && reuseRes?.structuredContent?.error === 'request id already used for a different question',
      error: reuseRes?.structuredContent?.error ?? null,
    };
  } catch (err) {
    checks.requestIdMismatchRefusal = { ok: false, error: sanitizeText(err.message) };
  }

  // 6. Runtime-assembled patient/secret filter refusals
  try {
    const askSecret = await workerToolCall(keyStore, 'antigravity', 'ask', {
      to: 'hermes-cloud',
      question: `Synthetic filter test: ${fixtures.secretToken}`,
      request_id: `${opts.runId}-filter-secret`,
    });
    const askTfn = await workerToolCall(keyStore, 'claude-cli', 'ask', {
      to: 'hermes-cloud',
      question: fixtures.tfnText,
      request_id: `${opts.runId}-filter-tfn`,
    });
    const tellUmrn = await workerToolCall(keyStore, 'codex', 'tell', {
      to: 'antigravity',
      note: fixtures.umrnText,
    });
    checks.filterRefusals = {
      ok: askSecret?.isError === true && askSecret?.structuredContent?.error === 'invalid question or refused by filter' &&
        askTfn?.isError === true && askTfn?.structuredContent?.error === 'invalid question or refused by filter' &&
        tellUmrn?.isError === true && tellUmrn?.structuredContent?.error === 'note refused',
      askSecretError: askSecret?.structuredContent?.error ?? null,
      askTfnError: askTfn?.structuredContent?.error ?? null,
      tellUmrnError: tellUmrn?.structuredContent?.error ?? null,
    };
  } catch (err) {
    checks.filterRefusals = { ok: false, error: sanitizeText(err.message) };
  }

  // 7. CPU load-shedding observation
  const load = await sampleLoad();
  checks.cpuLoadObservation = {
    ok: load !== null,
    cpuLimitPct: Math.round(CPU_LIMIT * 100),
    sample: load,
    loadSheddingExpected: load ? load.cpu_pct >= Math.round(CPU_LIMIT * 100) || load.free_mb < 1024 : null,
  };

  return checks;
}

export function summarizePass(report) {
  if (report?.dryRun || report?.mode === 'dry-run') return true;
  const failures = [];
  if (!report || (!report.live && !report.stress && !report.teardown)) {
    failures.push('report.empty');
  }
  if (report?.live) {
    if (!report.live.workerNegativeAuth?.ok) failures.push('live.workerNegativeAuth');
    if (!Array.isArray(report.live.localConnectors) || report.live.localConnectors.length === 0 || !report.live.localConnectors.every((c) => c.ok)) {
      failures.push('live.localConnectors');
    }
    if (report.live.cloudInfrastructure?.paperclipCloudService !== 'active') failures.push('live.cloudInfrastructure.paperclipCloudService');
    if (report.live.cloudInfrastructure?.hermesCloudConfigOk !== true) failures.push('live.cloudInfrastructure.hermesCloudConfigOk');
    if (!report.live.dotDeterministicRefusal?.ok) failures.push('live.dotDeterministicRefusal');
    const liveAskEntries = Object.entries(report.live.liveAsks ?? {});
    if (liveAskEntries.length === 0) failures.push('live.liveAsks');
    for (const [k, v] of liveAskEntries) if (!v?.ok) failures.push(`live.liveAsks.${k}`);
    const paperclipEntries = Object.entries(report.live.paperclip ?? {});
    if (paperclipEntries.length === 0) failures.push('live.paperclip');
    for (const [k, v] of paperclipEntries) if (!v?.ok) failures.push(`live.paperclip.${k}`);
    if (!report.live.tellAndNotes?.ok) failures.push('live.tellAndNotes');
    if (!report.live.cancel?.ok) failures.push('live.cancel');
    const excludedEntries = Object.entries(report.live.excludedAgents ?? {});
    if (excludedEntries.length === 0) failures.push('live.excludedAgents');
    for (const [k, v] of excludedEntries) if (!v?.ok) failures.push(`live.excludedAgents.${k}`);
  }
  if (report?.stress) {
    const stressEntries = Object.entries(report.stress);
    if (stressEntries.length === 0) failures.push('stress');
    for (const [k, v] of stressEntries) if (!v?.ok) failures.push(`stress.${k}`);
  }
  if (!report?.teardown?.ok) failures.push('teardown');
  if (report?.teardown?.createdPaperclipIssuesRequiringOwnerOrBoardCancel?.length) {
    failures.push('teardown.createdPaperclipIssuesRequiringOwnerOrBoardCancel');
  }
  if (report) report.failures = failures;
  return failures.length === 0;
}

export async function runVerify(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(`${usageText()}\n`);
    return { exitCode: 0 };
  }

  const plan = buildPlan(opts);
  if (opts.dryRun) {
    const out = {
      ok: true,
      mode: 'dry-run',
      connectorDirExists: existsSync(opts.connectorDir),
      knownAgentRosterCount: AGENT_IDS.length,
      ...plan,
    };
    if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else {
      process.stdout.write(`Switchboard E2E dry-run plan (${opts.runId})\n`);
      process.stdout.write(`  connectorDir: ${opts.connectorDir} (exists=${out.connectorDirExists})\n`);
      process.stdout.write(`  noAgain: ${opts.noAgain} | includePaperclipCreate: ${opts.includePaperclipCreate}\n`);
      process.stdout.write(`  rateBudget: maxPerPair=${plan.rateBudget.maxPairCount}/${plan.rateBudget.pairLimit} totalAsks=${plan.rateBudget.totalAsks} totalTells=${plan.rateBudget.totalTells}\n`);
      process.stdout.write(`  plannedSteps: ${plan.steps.length}\n`);
    }
    return { exitCode: 0, report: out };
  }

  const keyStore = createKeyStore(opts.connectorDir);
  const budget = new RateBudget();
  const trackedAsks = [];
  const createdPaperclipIssues = [];
  const ctx = { opts, keyStore, budget, trackedAsks, createdPaperclipIssues };
  const report = {
    ok: false,
    runId: opts.runId,
    timestamp: new Date().toISOString(),
    connectorDir: opts.connectorDir,
    noAgain: opts.noAgain,
    rateBudget: null,
    live: null,
    stress: null,
    teardown: null,
    failures: [],
  };

  try {
    if (opts.live) report.live = await runLivePhase(ctx);
    if (opts.stress) report.stress = await runStressPhase(ctx);
  } finally {
    report.teardown = await runTeardown(ctx);
    report.rateBudget = budget.summary();
    keyStore.clear();
  }

  report.ok = summarizePass(report);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Switchboard E2E verify (${opts.runId}): ${report.ok ? 'PASS' : 'FAIL'}\n`);
    process.stdout.write(`  rateBudget: maxPair=${report.rateBudget.maxPairCount}/${report.rateBudget.pairLimit} totalAsks=${report.rateBudget.totalAsks} totalTells=${report.rateBudget.totalTells}\n`);
    const pendingBoardIssues = report.teardown?.createdPaperclipIssuesRequiringOwnerOrBoardCancel ?? [];
    if (pendingBoardIssues.length) {
      process.stdout.write(`  manualCleanupRequired: cancel Paperclip issue(s) ${pendingBoardIssues.join(', ')}\n`);
    }
    if (report.failures.length) process.stdout.write(`  failures: ${report.failures.join(', ')}\n`);
  }
  return { exitCode: report.ok ? 0 : 1, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVerify().then(({ exitCode }) => {
    process.exitCode = exitCode;
  }).catch((err) => {
    const message = sanitizeText(err?.message || String(err));
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    process.exitCode = 2;
  });
}

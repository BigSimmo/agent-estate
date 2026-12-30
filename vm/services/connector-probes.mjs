#!/usr/bin/env node
// Composio & parallel-search connector probes with strict secret redaction (F12).
// Never logs or emits API keys, key prefixes with chars, Bearer headers, or long opaque tokens.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export const COMPOSIO_DEFAULT_URL = 'https://connect.composio.dev/mcp';
export const HUB_AGENT_ID = 'connector-probes';
export const DEFAULT_CHECKIN_KEY_FILE = '/run/paperclip-secrets/edge-hub-checkin.key';
const DEFAULT_TIMEOUT_MS = 10_000;
const HUB_TIMEOUT_MS = 5000;

const TOKEN_PATTERNS = [
  /Authorization\s*:\s*Bearer\s+[^\s"',;]+/gi,
  /\bBearer\s+[^\s"',;]+/gi,
  /\b(?:ck|ak|sk|ps|pcp|ghp|gho|github_pat)_[A-Za-z0-9._-]+/gi,
  /\b(?:sk|ps|xox[abp])-[A-Za-z0-9._-]+/gi,
  /[A-Za-z0-9+/_=-]{32,}/g,
];

class InputError extends Error {}

function readKeyFile(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function safeHost() {
  return os.hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63) || 'unknown';
}

function errorClassOf(err) {
  if (!err) return 'ERROR';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'TIMEOUT';
  return 'EXCEPTION';
}

export function redactText(input, extraSecrets = []) {
  let out = String(input ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(TOKEN_PATTERNS[0], 'Authorization: Bearer [redacted]');
  out = out.replace(TOKEN_PATTERNS[1], 'Bearer [redacted]');
  out = out.replace(TOKEN_PATTERNS[2], '[redacted]');
  out = out.replace(TOKEN_PATTERNS[3], '[redacted]');
  out = out.replace(TOKEN_PATTERNS[4], '[redacted]');
  return out;
}

export function redactValue(value, extraSecrets = []) {
  if (typeof value === 'string') return redactText(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, extraSecrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, extraSecrets);
    }
    return out;
  }
  return value;
}

// Classify key type in memory only; never return the key or its raw prefix characters.
function classifyComposioKey(key) {
  if (!key) return 'missing';
  if (key.startsWith('ck_')) return 'consumer';
  if (key.startsWith('ak_')) return 'api_key';
  return 'unknown';
}

async function parseMcpPayload(res) {
  const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const text = await res.text();
  if (!text.trim()) return null;
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try { return JSON.parse(dataLines[i]); } catch { /* skip non-JSON frame */ }
    }
    throw new Error('unparseable_sse_response');
  }
  return JSON.parse(text);
}

export async function probeComposio({
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowFn = Date.now,
} = {}) {
  const apiKey = String(env.COMPOSIO_API_KEY || '').trim();
  const url = String(env.COMPOSIO_MCP_URL || COMPOSIO_DEFAULT_URL).trim();
  if (!apiKey) {
    return { name: 'composio', status: 'unconfigured', keyType: 'missing', httpStatus: null, toolCount: null, latencyMs: null, error: null };
  }
  const keyType = classifyComposioKey(apiKey);
  const secrets = [apiKey];
  const started = nowFn();
  const baseHeaders = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  let httpStatus = null;
  try {
    const initRes = await fetchFn(url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'agent-estate-probe', version: '1.0.0' },
        },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    httpStatus = initRes.status;
    if (!initRes.ok) {
      const body = await initRes.text().catch(() => '');
      const snippet = body ? `: ${body.slice(0, 160)}` : '';
      return {
        name: 'composio',
        status: 'fail',
        keyType,
        httpStatus,
        toolCount: null,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`initialize HTTP_${httpStatus}${snippet}`, secrets),
      };
    }
    const initJson = await parseMcpPayload(initRes);
    if (initJson?.error) {
      return {
        name: 'composio',
        status: 'fail',
        keyType,
        httpStatus,
        toolCount: null,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`initialize RPC_ERROR: ${String(initJson.error.message || initJson.error.code || 'unknown').slice(0, 160)}`, secrets),
      };
    }

    const sessionId = initRes.headers?.get?.('mcp-session-id');
    const sessionHeaders = sessionId ? { ...baseHeaders, 'mcp-session-id': sessionId } : baseHeaders;
    const notifRes = await fetchFn(url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (![200, 202, 204, 405].includes(notifRes.status)) {
      httpStatus = notifRes.status;
      const body = await notifRes.text().catch(() => '');
      const snippet = body ? `: ${body.slice(0, 160)}` : '';
      return {
        name: 'composio',
        status: 'fail',
        keyType,
        httpStatus,
        toolCount: null,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`notifications/initialized HTTP_${httpStatus}${snippet}`, secrets),
      };
    }
    await notifRes.arrayBuffer().catch(() => {});

    const listRes = await fetchFn(url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    httpStatus = listRes.status;
    if (!listRes.ok) {
      const body = await listRes.text().catch(() => '');
      const snippet = body ? `: ${body.slice(0, 160)}` : '';
      return {
        name: 'composio',
        status: 'fail',
        keyType,
        httpStatus,
        toolCount: null,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`tools/list HTTP_${httpStatus}${snippet}`, secrets),
      };
    }
    const listJson = await parseMcpPayload(listRes);
    if (listJson?.error) {
      return {
        name: 'composio',
        status: 'fail',
        keyType,
        httpStatus,
        toolCount: null,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`tools/list RPC_ERROR: ${String(listJson.error.message || listJson.error.code || 'unknown').slice(0, 160)}`, secrets),
      };
    }
    const tools = listJson?.result?.tools;
    return {
      name: 'composio',
      status: Array.isArray(tools) ? 'ok' : 'fail',
      keyType,
      httpStatus,
      toolCount: Array.isArray(tools) ? tools.length : null,
      latencyMs: Math.max(0, nowFn() - started),
      error: Array.isArray(tools) ? null : 'tools/list missing tools array',
    };
  } catch (err) {
    return {
      name: 'composio',
      status: 'fail',
      keyType,
      httpStatus,
      toolCount: null,
      latencyMs: Math.max(0, nowFn() - started),
      error: redactText(`${errorClassOf(err)}: ${String(err?.message || err).slice(0, 160)}`, secrets),
    };
  }
}

export async function probeParallelSearch({
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowFn = Date.now,
} = {}) {
  const url = String(env.PARALLEL_SEARCH_PROBE_URL || '').trim();
  const apiKey = String(env.PARALLEL_SEARCH_API_KEY || '').trim();
  const method = String(env.PARALLEL_SEARCH_PROBE_METHOD || 'GET').trim().toUpperCase();
  if (!url || !apiKey) {
    return {
      name: 'parallel-search',
      status: 'unconfigured',
      configuredUrl: Boolean(url),
      configuredKey: Boolean(apiKey),
      httpStatus: null,
      latencyMs: null,
      error: null,
    };
  }
  const secrets = [apiKey];
  const started = nowFn();
  try {
    const res = await fetchFn(url, {
      method: method === 'POST' ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const snippet = body ? `: ${body.slice(0, 160)}` : '';
      return {
        name: 'parallel-search',
        status: 'fail',
        configuredUrl: true,
        configuredKey: true,
        httpStatus: res.status,
        latencyMs: Math.max(0, nowFn() - started),
        error: redactText(`HTTP_${res.status}${snippet}`, secrets),
      };
    }
    await res.body?.cancel?.();
    return {
      name: 'parallel-search',
      status: 'ok',
      configuredUrl: true,
      configuredKey: true,
      httpStatus: res.status,
      latencyMs: Math.max(0, nowFn() - started),
      error: null,
    };
  } catch (err) {
    return {
      name: 'parallel-search',
      status: 'fail',
      configuredUrl: true,
      configuredKey: true,
      httpStatus: null,
      latencyMs: Math.max(0, nowFn() - started),
      error: redactText(`${errorClassOf(err)}: ${String(err?.message || err).slice(0, 160)}`, secrets),
    };
  }
}

export async function runConnectorProbes({
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowFn = Date.now,
} = {}) {
  const [composio, parallelSearch] = await Promise.all([
    probeComposio({ env, fetchFn, timeoutMs, nowFn }),
    probeParallelSearch({ env, fetchFn, timeoutMs, nowFn }),
  ]);
  const probes = [composio, parallelSearch];
  let status = 'ok';
  if (probes.some((p) => p.status === 'fail')) status = 'fail';
  else if (probes.some((p) => p.status === 'unconfigured')) status = 'unconfigured';
  const secrets = [env.COMPOSIO_API_KEY, env.PARALLEL_SEARCH_API_KEY].filter(Boolean);
  return redactValue({
    ok: status === 'ok',
    status,
    checkedAt: new Date(nowFn()).toISOString(),
    probes,
  }, secrets);
}

export function buildHubNote(report, extraSecrets = []) {
  const parts = report.probes.map((p) => {
    if (p.name === 'composio' && p.status === 'ok') {
      return `composio=ok(${p.keyType},tools=${p.toolCount ?? 'n/a'})`;
    }
    if (p.name === 'composio' && p.status === 'fail') {
      return `composio=fail(${p.keyType}${p.httpStatus ? `,HTTP_${p.httpStatus}` : ''})`;
    }
    return `${p.name}=${p.status}`;
  });
  return redactText(parts.join(' '), extraSecrets).slice(0, 200);
}

export async function reportHub(report, { env = process.env, fetchFn = globalThis.fetch, keyFile } = {}) {
  const url = String(env.EDGE_HUB_CHECKIN_URL || '').trim();
  const key = String(env.EDGE_HUB_CHECKIN_KEY || readKeyFile(keyFile ?? env.EDGE_HUB_CHECKIN_KEY_FILE ?? DEFAULT_CHECKIN_KEY_FILE)).trim();
  if (!url || !key) return { sent: false, reason: 'unconfigured' };
  const extraSecrets = [env.COMPOSIO_API_KEY, env.PARALLEL_SEARCH_API_KEY, key].filter(Boolean);
  const hubStatus = report.status === 'ok' ? 'ok' : (report.status === 'fail' ? 'fail' : 'warn');
  const payload = {
    agent: HUB_AGENT_ID,
    kind: 'service',
    status: hubStatus,
    lane: 'system',
    interval_min: 120,
    host: safeHost(),
    note: buildHubNote(report, extraSecrets),
  };
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    await res.body?.cancel?.();
    if (!res.ok) return { sent: false, reason: `HTTP_${res.status}` };
    return { sent: true, status: res.status };
  } catch (err) {
    return { sent: false, reason: redactText(errorClassOf(err), extraSecrets) };
  }
}

export function parseArgs(argv) {
  const opts = { reportHub: false, requireConfigured: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--report-hub') opts.reportHub = true;
    else if (a === '--require-configured') opts.requireConfigured = true;
    else if (a === '--json') continue;
    else if (a === '--timeout-ms') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 100 || val > 60_000) {
        throw new InputError('--timeout-ms must be an integer between 100 and 60000');
      }
      opts.timeoutMs = val;
    } else {
      throw new InputError(`unknown argument: ${a}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const report = await runConnectorProbes({ timeoutMs: opts.timeoutMs });
  if (opts.reportHub) {
    report.hubCheckin = await reportHub(report);
  }
  const secrets = [process.env.COMPOSIO_API_KEY, process.env.PARALLEL_SEARCH_API_KEY, process.env.EDGE_HUB_CHECKIN_KEY].filter(Boolean);
  console.log(JSON.stringify(redactValue(report, secrets), null, 2));
  const exitFail = report.status === 'fail' || (opts.requireConfigured && report.status !== 'ok');
  process.exit(exitFail ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

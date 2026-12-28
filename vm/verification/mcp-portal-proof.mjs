#!/usr/bin/env node
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const DEFAULT_URL = "https://mcp-portal.joshsimpson.me/mcp";
const DEFAULT_INTERVAL_SEC = 300;
const DEFAULT_DURATION_MIN = 60;
const DEFAULT_MAX_P95_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const MAX_TOOLS_LIST_PAGES = 20;

const USAGE = `Usage: node vm/verification/mcp-portal-proof.mjs [options]

Options:
  --url <url>                  MCP portal endpoint (default: ${DEFAULT_URL})
  --interval-sec <seconds>     Delay between rounds in seconds (default: ${DEFAULT_INTERVAL_SEC})
  --duration-min <minutes>     Total run duration in minutes (default: ${DEFAULT_DURATION_MIN})
  --probe-tools <csv>          Read-only tool names to call each round (comma-separated or repeatable; refuses mail_*)
  --probe-args <json>          JSON object of arguments (shared object or { "<tool>": { ... } } map; default: {})
  --expect-servers <csv>       Expected upstream server names present every round (comma-separated or repeatable)
  --out <path>                 Path to write JSON proof report
  --request-timeout-ms <ms>    Per-request HTTP timeout in ms (default: ${DEFAULT_REQUEST_TIMEOUT_MS})
  --reuse-session              Initialize one MCP session up front (logged separately) and reuse it across steady-state rounds
  -h, --help                   Show this help message

Required environment variables (never printed):
  CF_ACCESS_CLIENT_ID          Cloudflare Access service token Client ID
  CF_ACCESS_CLIENT_SECRET      Cloudflare Access service token Client Secret
`;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCsvFlag(rawValue, flagName) {
  if (typeof rawValue !== "string" || rawValue.trim() === "") {
    throw new Error(`${flagName} requires a non-empty value`);
  }
  const parts = rawValue.split(",");
  const parsed = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`${flagName} contains an empty item`);
    }
    parsed.push(trimmed);
  }
  return parsed;
}

function parsePositiveNumber(rawValue, flagName) {
  if (typeof rawValue !== "string" || rawValue.trim() === "") {
    throw new Error(`${flagName} requires a positive number`);
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${flagName} must be a positive finite number`);
  }
  return num;
}

export function parseArgs(argv) {
  const config = {
    url: DEFAULT_URL,
    intervalSec: DEFAULT_INTERVAL_SEC,
    durationMin: DEFAULT_DURATION_MIN,
    probeTools: [],
    probeArgs: {},
    expectServers: [],
    out: null,
    maxP95Ms: DEFAULT_MAX_P95_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    reuseSession: false,
    help: false
  };

  const probeToolsSet = new Set();
  const expectServersSet = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      config.help = true;
      return config;
    }
    if (token === "--reuse-session") {
      config.reuseSession = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    let flag = token;
    let value;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      value = argv[i];
    }

    switch (flag) {
      case "--url": {
        let parsedUrl;
        try {
          parsedUrl = new URL(value);
        } catch {
          throw new Error(`Invalid --url: ${value}`);
        }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          throw new Error(`--url must use http or https protocol`);
        }
        config.url = parsedUrl.toString();
        break;
      }
      case "--interval-sec":
        config.intervalSec = parsePositiveNumber(value, "--interval-sec");
        break;
      case "--duration-min":
        config.durationMin = parsePositiveNumber(value, "--duration-min");
        break;
      case "--probe-tools":
        for (const item of parseCsvFlag(value, "--probe-tools")) {
          if (!probeToolsSet.has(item)) {
            probeToolsSet.add(item);
            config.probeTools.push(item);
          }
        }
        break;
      case "--probe-args": {
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch (err) {
          throw new Error(`Invalid --probe-args JSON: ${err.message}`);
        }
        if (!isPlainObject(parsed)) {
          throw new Error("--probe-args must be a JSON object");
        }
        config.probeArgs = parsed;
        break;
      }
      case "--expect-servers":
        for (const item of parseCsvFlag(value, "--expect-servers")) {
          if (!expectServersSet.has(item)) {
            expectServersSet.add(item);
            config.expectServers.push(item);
          }
        }
        break;
      case "--out":
        if (typeof value !== "string" || value.trim() === "") {
          throw new Error("--out requires a non-empty file path");
        }
        config.out = value;
        break;
      case "--request-timeout-ms":
        config.requestTimeoutMs = parsePositiveNumber(value, "--request-timeout-ms");
        break;
      case "--reuse-session": {
        const normalized = String(value).trim().toLowerCase();
        if (normalized === "true" || normalized === "1") {
          config.reuseSession = true;
        } else if (normalized === "false" || normalized === "0") {
          config.reuseSession = false;
        } else {
          throw new Error(`Invalid value for --reuse-session: ${value} (expected true or false)`);
        }
        break;
      }
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  const plannedRounds = Math.floor((config.durationMin * 60) / config.intervalSec + 1e-9);
  if (!Number.isFinite(plannedRounds) || plannedRounds < 1) {
    throw new Error(
      `Invalid schedule: --duration-min (${config.durationMin}) and --interval-sec (${config.intervalSec}) produce fewer than 1 round`
    );
  }
  config.plannedRounds = plannedRounds;
  return config;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function findProhibitedMailTool(probeTools, expectServers = []) {
  const normalizedServers = [];
  for (const server of expectServers) {
    if (!server) continue;
    normalizedServers.push(server);
    const underscored = server.replace(/-/g, "_");
    if (underscored !== server) normalizedServers.push(underscored);
    const hyphenated = server.replace(/_/g, "-");
    if (hyphenated !== server) normalizedServers.push(hyphenated);
  }

  for (const tool of probeTools) {
    if (/^mail_/i.test(tool) || /(?:__|[:/.])mail_/i.test(tool)) {
      return tool;
    }
    for (const prefix of normalizedServers) {
      const re = new RegExp(`^${escapeRegExp(prefix)}[_:\\/.-]mail_`, "i");
      if (re.test(tool)) {
        return tool;
      }
    }
  }
  return null;
}

export function createRedactor(secrets) {
  const values = [];
  for (const raw of secrets) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    values.push(raw);
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw) values.push(encoded);
  }
  values.sort((a, b) => b.length - a.length);
  return function redact(input) {
    if (typeof input !== "string" || values.length === 0) return input;
    let out = input;
    for (const secret of values) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  };
}

export function resolveToolArguments(toolName, probeTools, probeArgs) {
  if (!isPlainObject(probeArgs)) return {};
  const keys = Object.keys(probeArgs);
  if (keys.length === 0) return {};
  const toolSet = new Set(probeTools);
  const looksLikePerToolMap = keys.every((k) => toolSet.has(k) && isPlainObject(probeArgs[k]));
  if (looksLikePerToolMap) {
    return probeArgs[toolName] ?? {};
  }
  return probeArgs;
}

export function extractServerForTool(tool, expectServers = []) {
  if (!isPlainObject(tool)) return "unknown";

  const explicit =
    tool.server ??
    tool.serverId ??
    tool.server_id ??
    tool.upstream ??
    tool._meta?.server ??
    tool._meta?.serverId ??
    tool._meta?.server_id ??
    tool._meta?.upstream ??
    tool.annotations?.server;
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return explicit.trim();
  }

  const name = typeof tool.name === "string" ? tool.name.trim() : "";
  if (!name) return "unknown";

  const sortedExpected = [...expectServers].sort((a, b) => b.length - a.length);
  for (const server of sortedExpected) {
    const candidates = new Set([server, server.replace(/-/g, "_"), server.replace(/_/g, "-")]);
    for (const candidate of candidates) {
      if (
        name === candidate ||
        name.startsWith(`${candidate}__`) ||
        name.startsWith(`${candidate}_`) ||
        name.startsWith(`${candidate}:`) ||
        name.startsWith(`${candidate}/`) ||
        name.startsWith(`${candidate}.`) ||
        name.startsWith(`${candidate}-`)
      ) {
        return server;
      }
    }
  }

  const structuredDelims = ["__", ":", "/", "."];
  let earliestIdx = -1;
  for (const delim of structuredDelims) {
    const idx = name.indexOf(delim);
    if (idx > 0 && (earliestIdx === -1 || idx < earliestIdx)) {
      earliestIdx = idx;
    }
  }
  if (earliestIdx > 0) {
    return name.slice(0, earliestIdx);
  }

  const underscoreIdx = name.indexOf("_");
  if (underscoreIdx > 0) {
    return name.slice(0, underscoreIdx);
  }

  return "unknown";
}

export function summarizeServers(tools, expectServers = []) {
  const serverToolCounts = {};
  for (const tool of tools) {
    const server = extractServerForTool(tool, expectServers);
    serverToolCounts[server] = (serverToolCounts[server] || 0) + 1;
  }
  const serversPresent = Object.keys(serverToolCounts).sort();
  const missingServers = expectServers.filter((server) => !(serverToolCounts[server] > 0));
  return { serversPresent, serverToolCounts, missingServers };
}

export function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const index = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[index];
}

function parseSseJsonRpc(rawText, expectedId) {
  const blocks = rawText.split(/\r?\n\r?\n/);
  const messages = [];
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (isPlainObject(parsed)) {
        messages.push(parsed);
      }
    } catch {
      // Ignore non-JSON SSE keepalive/comment frames
    }
  }
  if (messages.length === 0) {
    return null;
  }
  const matched = messages.find((m) => m.id === expectedId);
  if (matched) return matched;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if ("result" in messages[i] || "error" in messages[i]) {
      return messages[i];
    }
  }
  return messages[messages.length - 1];
}

function extractMcpToolErrorText(result) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) {
    return "MCP tool returned isError=true";
  }
  const textParts = result.content
    .filter((item) => isPlainObject(item) && typeof item.text === "string")
    .map((item) => item.text.trim())
    .filter(Boolean);
  if (textParts.length === 0) return "MCP tool returned isError=true";
  return textParts.join(" ").slice(0, 200);
}

export async function mcpRpcCall({ url, method, params, id, headers, timeoutMs, redact }) {
  const started = performance.now();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const latencyMs = Number((performance.now() - started).toFixed(2));
    return {
      ok: false,
      httpStatus: null,
      authRefused: false,
      latencyMs,
      sessionId: null,
      result: null,
      error: redact(`Network/timeout error on ${method}: ${err?.message || String(err)}`)
    };
  }

  const httpStatus = response.status;
  const sessionId = response.headers.get("mcp-session-id") || null;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();

  let rawText = "";
  try {
    rawText = await response.text();
  } catch (err) {
    const latencyMs = Number((performance.now() - started).toFixed(2));
    return {
      ok: false,
      httpStatus,
      authRefused: httpStatus === 401 || httpStatus === 403,
      latencyMs,
      sessionId,
      result: null,
      error: redact(`Failed reading HTTP ${httpStatus} body on ${method}: ${err?.message || String(err)}`)
    };
  }

  const latencyMs = Number((performance.now() - started).toFixed(2));
  const safeSnippet = redact(rawText.replace(/\s+/g, " ").trim().slice(0, 200));

  if (httpStatus === 401 || httpStatus === 403) {
    return {
      ok: false,
      httpStatus,
      authRefused: true,
      latencyMs,
      sessionId,
      result: null,
      error: `HTTP ${httpStatus} auth refused on ${method}${safeSnippet ? `: ${safeSnippet}` : ""}`
    };
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    const location = redact(response.headers.get("location") || "");
    return {
      ok: false,
      httpStatus,
      authRefused: true,
      latencyMs,
      sessionId,
      result: null,
      error: `HTTP ${httpStatus} redirect (likely Access auth wall) on ${method}${location ? ` -> ${location}` : ""}`
    };
  }

  if (httpStatus < 200 || httpStatus >= 300) {
    return {
      ok: false,
      httpStatus,
      authRefused: false,
      latencyMs,
      sessionId,
      result: null,
      error: `HTTP ${httpStatus} on ${method}${safeSnippet ? `: ${safeSnippet}` : ""}`
    };
  }

  let parsed = null;
  if (contentType.includes("text/event-stream")) {
    parsed = parseSseJsonRpc(rawText, id);
    if (!parsed) {
      return {
        ok: false,
        httpStatus,
        authRefused: false,
        latencyMs,
        sessionId,
        result: null,
        error: `Malformed SSE response on ${method}: no JSON-RPC payload found`
      };
    }
  } else {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const looksHtml = /<!doctype html|<html/i.test(rawText);
      return {
        ok: false,
        httpStatus,
        authRefused: looksHtml,
        latencyMs,
        sessionId,
        result: null,
        error: looksHtml
          ? `Received HTML instead of JSON-RPC on ${method} (possible Cloudflare Access login page)`
          : `Invalid JSON response on ${method}${safeSnippet ? `: ${safeSnippet}` : ""}`
      };
    }
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      httpStatus,
      authRefused: false,
      latencyMs,
      sessionId,
      result: null,
      error: `Unexpected non-object JSON-RPC payload on ${method}`
    };
  }

  if (parsed.error) {
    const code = parsed.error.code ?? "unknown";
    const msg = redact(String(parsed.error.message ?? "JSON-RPC error"));
    return {
      ok: false,
      httpStatus,
      authRefused: false,
      latencyMs,
      sessionId,
      result: null,
      error: `JSON-RPC error (${code}) on ${method}: ${msg}`
    };
  }

  if (!("result" in parsed)) {
    return {
      ok: false,
      httpStatus,
      authRefused: false,
      latencyMs,
      sessionId,
      result: null,
      error: `JSON-RPC response missing result on ${method}`
    };
  }

  return {
    ok: true,
    httpStatus,
    authRefused: false,
    latencyMs,
    sessionId,
    result: parsed.result,
    error: null
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runProof(config, env = process.env, { log = console.log } = {}) {
  const clientId = typeof env.CF_ACCESS_CLIENT_ID === "string" ? env.CF_ACCESS_CLIENT_ID.trim() : "";
  const clientSecret = typeof env.CF_ACCESS_CLIENT_SECRET === "string" ? env.CF_ACCESS_CLIENT_SECRET.trim() : "";

  const missingEnv = [];
  if (!clientId) missingEnv.push("CF_ACCESS_CLIENT_ID");
  if (!clientSecret) missingEnv.push("CF_ACCESS_CLIENT_SECRET");
  if (missingEnv.length > 0) {
    return {
      exitCode: 2,
      refused: true,
      refusalReason: `Missing required environment variable(s): ${missingEnv.join(", ")}`,
      report: null
    };
  }

  const prohibitedMailTool = findProhibitedMailTool(config.probeTools, config.expectServers);
  if (prohibitedMailTool) {
    return {
      exitCode: 2,
      refused: true,
      refusalReason: `Refusing to run: probe tool "${prohibitedMailTool}" starts with mail_ (mail tools stay on the gateway until the portal proof passes)`,
      report: null
    };
  }

  const redact = createRedactor([clientId, clientSecret]);
  const startedAt = new Date().toISOString();
  const rounds = [];
  const allCallLatenciesMs = [];
  let abortedOnAuthRefusal = false;
  let rpcId = 1;

  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "CF-Access-Client-Id": clientId,
    "CF-Access-Client-Secret": clientSecret
  };

  let sessionInit = null;
  let reusedSessionHeaders = baseHeaders;
  let skipRounds = false;

  if (config.reuseSession) {
    const initCall = await mcpRpcCall({
      url: config.url,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mcp-portal-proof", version: "1.0.0" }
      },
      id: rpcId++,
      headers: baseHeaders,
      timeoutMs: config.requestTimeoutMs,
      redact
    });

    sessionInit = {
      ok: initCall.ok,
      httpStatus: initCall.httpStatus,
      latencyMs: initCall.latencyMs,
      authRefused: initCall.authRefused,
      sessionIdPresent: Boolean(initCall.sessionId),
      error: initCall.error
    };

    log(
      redact(
        `[PROOF] session_init ok=${initCall.ok} http_status=${initCall.httpStatus ?? "ERR"} ` +
          `latency_ms=${initCall.latencyMs} session_id_present=${Boolean(initCall.sessionId)}` +
          (initCall.error ? ` error=${JSON.stringify(initCall.error)}` : "")
      )
    );

    if (initCall.authRefused) {
      abortedOnAuthRefusal = true;
      skipRounds = true;
    } else if (!initCall.ok) {
      skipRounds = true;
    } else if (initCall.sessionId) {
      reusedSessionHeaders = { ...baseHeaders, "Mcp-Session-Id": initCall.sessionId };
    }
  }

  for (let roundNumber = 1; !skipRounds && roundNumber <= config.plannedRounds; roundNumber += 1) {
    const roundStartedAt = new Date().toISOString();
    const roundStartPerf = performance.now();
    const errors = [];
    let sessionId = null;

    let initOk = true;
    let initRecord;
    let sessionHeaders = reusedSessionHeaders;
    let roundAuthRefused = false;
    let roundHttpStatus = null;

    if (config.reuseSession) {
      initRecord = {
        ok: true,
        httpStatus: sessionInit.httpStatus,
        latencyMs: 0,
        reused: true,
        error: null
      };
    } else {
      const initCall = await mcpRpcCall({
        url: config.url,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "mcp-portal-proof", version: "1.0.0" }
        },
        id: rpcId++,
        headers: baseHeaders,
        timeoutMs: config.requestTimeoutMs,
        redact
      });
      allCallLatenciesMs.push(initCall.latencyMs);

      initOk = initCall.ok;
      initRecord = {
        ok: initCall.ok,
        httpStatus: initCall.httpStatus,
        latencyMs: initCall.latencyMs,
        error: initCall.error
      };
      roundAuthRefused = initCall.authRefused;
      roundHttpStatus = initCall.httpStatus;
      sessionId = initCall.sessionId;
      sessionHeaders = sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : baseHeaders;
    }

    let toolsListRecord = {
      ok: false,
      httpStatus: null,
      latencyMs: 0,
      toolCount: null,
      error: null
    };
    let toolCount = null;
    let serversPresent = [];
    let serverToolCounts = {};
    let missingServers = [...config.expectServers];
    const probeCalls = [];

    if (!initOk) {
      errors.push(initRecord.error);
      toolsListRecord.error = "Skipped because initialize failed";
    } else {
      // Paginated tools/list
      const allTools = [];
      let cursor = undefined;
      let listOk = true;
      let listLatencyMs = 0;
      let listHttpStatus = null;
      let listError = null;

      for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
        const listCall = await mcpRpcCall({
          url: config.url,
          method: "tools/list",
          params: cursor ? { cursor } : {},
          id: rpcId++,
          headers: sessionHeaders,
          timeoutMs: config.requestTimeoutMs,
          redact
        });
        allCallLatenciesMs.push(listCall.latencyMs);
        listLatencyMs = Number((listLatencyMs + listCall.latencyMs).toFixed(2));
        listHttpStatus = listCall.httpStatus;
        if (listCall.authRefused) roundAuthRefused = true;
        if (roundHttpStatus === null || (listCall.httpStatus !== 200 && roundHttpStatus === 200)) {
          roundHttpStatus = listCall.httpStatus;
        }
        if (!listCall.ok) {
          listOk = false;
          listError = listCall.error;
          break;
        }
        if (!isPlainObject(listCall.result) || !Array.isArray(listCall.result.tools)) {
          listOk = false;
          listError = "tools/list result.tools is not an array";
          break;
        }
        allTools.push(...listCall.result.tools);
        if (typeof listCall.result.nextCursor === "string" && listCall.result.nextCursor.length > 0) {
          cursor = listCall.result.nextCursor;
        } else {
          cursor = undefined;
          break;
        }
      }

      if (listOk && cursor !== undefined) {
        listOk = false;
        listError = `tools/list pagination exceeded ${MAX_TOOLS_LIST_PAGES} pages`;
      }

      toolsListRecord = {
        ok: listOk,
        httpStatus: listHttpStatus,
        latencyMs: listLatencyMs,
        toolCount: listOk ? allTools.length : null,
        error: listError
      };

      if (!listOk) {
        errors.push(listError);
      } else {
        toolCount = allTools.length;
        const serverSummary = summarizeServers(allTools, config.expectServers);
        serversPresent = serverSummary.serversPresent;
        serverToolCounts = serverSummary.serverToolCounts;
        missingServers = serverSummary.missingServers;
        if (missingServers.length > 0) {
          errors.push(`Missing expected upstream server(s): ${missingServers.join(", ")}`);
        }
      }

      // Probe tool calls (still run if initialize succeeded and not auth refused)
      if (!roundAuthRefused) {
        for (const toolName of config.probeTools) {
          const toolArgs = resolveToolArguments(toolName, config.probeTools, config.probeArgs);
          const callRes = await mcpRpcCall({
            url: config.url,
            method: "tools/call",
            params: { name: toolName, arguments: toolArgs },
            id: rpcId++,
            headers: sessionHeaders,
            timeoutMs: config.requestTimeoutMs,
            redact
          });
          allCallLatenciesMs.push(callRes.latencyMs);
          if (callRes.authRefused) roundAuthRefused = true;
          if (roundHttpStatus === null || (callRes.httpStatus !== 200 && roundHttpStatus === 200)) {
            roundHttpStatus = callRes.httpStatus;
          }

          let probeOk = callRes.ok;
          let probeError = callRes.error;
          if (probeOk && isPlainObject(callRes.result) && callRes.result.isError === true) {
            probeOk = false;
            probeError = redact(`Probe tool "${toolName}" returned isError=true: ${extractMcpToolErrorText(callRes.result)}`);
          }

          probeCalls.push({
            tool: toolName,
            ok: probeOk,
            httpStatus: callRes.httpStatus,
            latencyMs: callRes.latencyMs,
            error: probeError
          });
          if (!probeOk) {
            errors.push(probeError);
          }
          if (roundAuthRefused) break;
        }
      }
    }

    const roundLatencyMs = Number((performance.now() - roundStartPerf).toFixed(2));
    const roundFinishedAt = new Date().toISOString();

    const roundRecord = {
      round: roundNumber,
      startedAt: roundStartedAt,
      finishedAt: roundFinishedAt,
      httpStatus: roundHttpStatus,
      latencyMs: roundLatencyMs,
      toolCount,
      serversPresent,
      serverToolCounts,
      missingServers,
      authRefused: roundAuthRefused,
      initialize: initRecord,
      toolsList: toolsListRecord,
      probeCalls,
      errors
    };
    rounds.push(roundRecord);

    const probesSucceeded = probeCalls.filter((c) => c.ok).length;
    log(
      redact(
        `[PROOF] round=${roundNumber}/${config.plannedRounds} http_status=${roundHttpStatus ?? "ERR"} ` +
          `latency_ms=${roundLatencyMs} tool_count=${toolCount ?? "ERR"} ` +
          `servers=${serversPresent.length ? serversPresent.join(",") : "none"} ` +
          `missing_servers=${missingServers.length ? missingServers.join(",") : "none"} ` +
          `init=${initRecord.reused ? "reused" : initRecord.ok ? "ok" : "fail"} tools_list=${toolsListRecord.ok ? "ok" : "fail"} ` +
          `probes=${probesSucceeded}/${config.probeTools.length} errors=${errors.length}`
      )
    );

    if (roundAuthRefused) {
      abortedOnAuthRefusal = true;
      break;
    }

    if (roundNumber < config.plannedRounds) {
      await sleep(config.intervalSec * 1000);
    }
  }

  const finishedAt = new Date().toISOString();
  const report = evaluateRun({
    config,
    rounds,
    allCallLatenciesMs,
    abortedOnAuthRefusal,
    startedAt,
    finishedAt,
    sessionInit
  });

  const serializedReport = redact(`${JSON.stringify(report, null, 2)}\n`);
  if (config.out) {
    mkdirSync(dirname(config.out), { recursive: true });
    writeFileSync(config.out, serializedReport, { encoding: "utf8", mode: 0o600 });
  }

  log(
    redact(
      `[PROOF] mcp_portal_proof status=${report.passed ? "PASS" : "FAIL"} ` +
        `rounds=${report.summary.roundsCompleted}/${report.summary.roundsPlanned} ` +
        `init=${report.checks.initializeAllPassed.succeeded}/${report.checks.initializeAllPassed.total} ` +
        `tools_list=${report.checks.toolsListAllPassed.succeeded}/${config.plannedRounds} ` +
        `p95_ms=${report.summary.p95LatencyMs ?? "ERR"} max_p95_ms=${config.maxP95Ms} ` +
        `request_p95_ms=${report.checks.p95LatencyUnderThreshold.callP95Ms ?? "ERR"} ` +
        (config.reuseSession ? `reuse_session=true cold_init_ms=${sessionInit?.latencyMs ?? "ERR"} ` : "") +
        `missing_server_rounds=${report.checks.expectedServersPresentEveryRound.missingByRound.length} ` +
        `auth_refused=${report.summary.authRefused}` +
        (config.out ? ` out=${config.out}` : "") +
        (report.failureReasons.length > 0 ? ` reasons=${JSON.stringify(report.failureReasons)}` : "")
    )
  );

  for (const s of report.summary.steps) {
    log(redact(`[PROOF] timing step=${JSON.stringify(s.step)} count=${s.count} median_ms=${s.medianMs} max_ms=${s.maxMs}`));
  }

  return {
    exitCode: report.passed ? 0 : 1,
    refused: false,
    refusalReason: null,
    report
  };
}

// p95LatencyMs is the time of a whole round: every request below, one after another.
// In --reuse-session mode, cold initialize runs once up front and is logged separately from steady-state rounds.
// This breaks it down per request so a slow run shows which part was slow. It does not affect pass or fail.
export function summarizeSteps(rounds, sessionInit = null) {
  const samples = new Map();
  const add = (step, latencyMs) => {
    if (!samples.has(step)) samples.set(step, []);
    samples.get(step).push(latencyMs);
  };
  if (sessionInit) {
    add("initialize", sessionInit.latencyMs);
  }
  for (const r of rounds) {
    if (!sessionInit) {
      add("initialize", r.initialize.latencyMs);
    }
    if (r.initialize.ok) add("tools/list", r.toolsList.latencyMs);
    for (const c of r.probeCalls) add(`tools/call ${c.tool}`, c.latencyMs);
  }
  return [...samples].map(([step, values]) => ({
    step,
    count: values.length,
    medianMs: computePercentile(values, 50),
    maxMs: Math.max(...values)
  }));
}

export function evaluateRun({
  config,
  rounds,
  allCallLatenciesMs = [],
  abortedOnAuthRefusal = false,
  startedAt,
  finishedAt,
  sessionInit = null
}) {
  const reuseSession = Boolean(config.reuseSession);
  const planned = config.plannedRounds;
  const completed = rounds.length;
  const initTotal = reuseSession ? 1 : planned;
  const initSucceeded = reuseSession
    ? (sessionInit?.ok ? 1 : 0)
    : rounds.filter((r) => r.initialize.ok).length;
  const toolsListSucceeded = rounds.filter((r) => r.toolsList.ok).length;

  const minProbeRequired = Math.ceil((planned * 11) / 12);
  const perTool = {};
  let probeToolsPassed = true;
  for (const toolName of config.probeTools) {
    const succeeded = rounds.filter((r) => r.probeCalls.some((c) => c.tool === toolName && c.ok)).length;
    const passed = succeeded >= minProbeRequired;
    if (!passed) probeToolsPassed = false;
    perTool[toolName] = {
      succeeded,
      total: planned,
      minRequired: minProbeRequired,
      passed
    };
  }

  const roundLatencies = rounds.map((r) => r.latencyMs);
  const p95Ms = computePercentile(roundLatencies, 95);
  const maxMs = roundLatencies.length > 0 ? Math.max(...roundLatencies) : null;
  const callP95Ms = computePercentile(allCallLatenciesMs, 95);
  const p95Passed = p95Ms !== null && p95Ms < config.maxP95Ms;

  const missingByRound = [];
  if (config.expectServers.length > 0) {
    for (const r of rounds) {
      if (!r.toolsList.ok || r.missingServers.length > 0) {
        missingByRound.push({
          round: r.round,
          missingServers: r.missingServers
        });
      }
    }
  }
  const expectedServersPassed =
    completed === planned &&
    (config.expectServers.length === 0 || missingByRound.length === 0);

  const allRoundsCompletedPassed = completed === planned;
  const initAllPassed = reuseSession
    ? initSucceeded === 1
    : completed === planned && initSucceeded === planned;
  const toolsListAllPassed = completed === planned && toolsListSucceeded === planned;

  const failureReasons = [];
  if (abortedOnAuthRefusal) {
    failureReasons.push("Authentication/authorization refused by portal");
  }
  if (!allRoundsCompletedPassed) {
    failureReasons.push(`Completed ${completed}/${planned} rounds`);
  }
  if (!initAllPassed) {
    if (reuseSession) {
      failureReasons.push(
        `session initialize failed${sessionInit?.error ? ` (${sessionInit.error})` : ""}`
      );
    } else {
      failureReasons.push(`initialize succeeded in ${initSucceeded}/${planned} rounds (required ${planned}/${planned})`);
    }
  }
  if (!toolsListAllPassed) {
    failureReasons.push(`tools/list succeeded in ${toolsListSucceeded}/${planned} rounds (required ${planned}/${planned})`);
  }
  if (!probeToolsPassed) {
    for (const [toolName, stat] of Object.entries(perTool)) {
      if (!stat.passed) {
        failureReasons.push(
          `probe tool "${toolName}" succeeded in ${stat.succeeded}/${stat.total} rounds (required >= ${stat.minRequired})`
        );
      }
    }
  }
  if (!p95Passed) {
    failureReasons.push(`p95 latency ${p95Ms ?? "N/A"}ms is not under ${config.maxP95Ms}ms`);
  }
  if (!expectedServersPassed && config.expectServers.length > 0) {
    if (missingByRound.length > 0) {
      const missingSummary = missingByRound
        .map((m) => `round ${m.round}: ${m.missingServers.join(",") || "tools/list failed"}`)
        .join("; ");
      failureReasons.push(`expected upstream server(s) missing (${missingSummary})`);
    } else {
      failureReasons.push(`expected upstream server(s) not verified (completed ${completed}/${planned} rounds)`);
    }
  }

  const passed =
    allRoundsCompletedPassed &&
    initAllPassed &&
    toolsListAllPassed &&
    probeToolsPassed &&
    p95Passed &&
    expectedServersPassed;

  const toolCounts = rounds.map((r) => r.toolCount).filter((v) => typeof v === "number");
  const serversSeen = [...new Set(rounds.flatMap((r) => r.serversPresent))].sort();

  return {
    schemaVersion: 1,
    startedAt,
    finishedAt,
    targetUrl: config.url,
    config: {
      intervalSec: config.intervalSec,
      durationMin: config.durationMin,
      plannedRounds: planned,
      probeTools: config.probeTools,
      expectServers: config.expectServers,
      maxP95Ms: config.maxP95Ms,
      requestTimeoutMs: config.requestTimeoutMs,
      reuseSession
    },
    sessionInit: reuseSession ? sessionInit : null,
    passed,
    checks: {
      allRoundsCompleted: {
        passed: allRoundsCompletedPassed,
        completed,
        planned
      },
      initializeAllPassed: {
        passed: initAllPassed,
        succeeded: initSucceeded,
        total: initTotal,
        ...(reuseSession ? { mode: "reuse-session" } : {})
      },
      toolsListAllPassed: {
        passed: toolsListAllPassed,
        succeeded: toolsListSucceeded,
        total: planned
      },
      probeToolsThreshold: {
        passed: probeToolsPassed,
        minRequired: minProbeRequired,
        total: planned,
        perTool
      },
      p95LatencyUnderThreshold: {
        passed: p95Passed,
        p95Ms,
        thresholdMs: config.maxP95Ms,
        maxMs,
        callP95Ms
      },
      expectedServersPresentEveryRound: {
        passed: expectedServersPassed,
        expectServers: config.expectServers,
        missingByRound
      }
    },
    failureReasons,
    summary: {
      roundsCompleted: completed,
      roundsPlanned: planned,
      authRefused: abortedOnAuthRefusal || Boolean(sessionInit?.authRefused) || rounds.some((r) => r.authRefused),
      coldInitializeMs: reuseSession && sessionInit ? sessionInit.latencyMs : null,
      p95LatencyMs: p95Ms,
      maxLatencyMs: maxMs,
      minToolCount: toolCounts.length > 0 ? Math.min(...toolCounts) : null,
      maxToolCount: toolCounts.length > 0 ? Math.max(...toolCounts) : null,
      serversSeen,
      steps: summarizeSteps(rounds, reuseSession ? sessionInit : null)
    },
    rounds
  };
}

async function main() {
  let config;
  try {
    config = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[PROOF] mcp_portal_proof status=REFUSED reason=${JSON.stringify(err.message)}`);
    console.error(`Error: ${err.message}`);
    process.exitCode = 2;
    return;
  }

  if (config.help) {
    process.stdout.write(USAGE);
    process.exitCode = 0;
    return;
  }

  const outcome = await runProof(config, process.env);
  if (outcome.refused) {
    console.error(`[PROOF] mcp_portal_proof status=REFUSED reason=${JSON.stringify(outcome.refusalReason)}`);
    console.error(`Error: ${outcome.refusalReason}`);
  }
  process.exitCode = outcome.exitCode;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const entryPath = resolve(process.argv[1]);
  if (selfPath === entryPath) return true;
  if (process.platform === "win32" && selfPath.toLowerCase() === entryPath.toLowerCase()) {
    return true;
  }
  try {
    return realpathSync(selfPath) === realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    const redact = createRedactor([
      process.env.CF_ACCESS_CLIENT_ID || "",
      process.env.CF_ACCESS_CLIENT_SECRET || ""
    ]);
    console.error(redact(`Fatal error: ${err?.message || String(err)}`));
    process.exitCode = 1;
  });
}

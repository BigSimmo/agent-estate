#!/usr/bin/env node
// B13 R1 gate script: read-only verification for the daily morning brief and mail safety.
// Checks:
//   1. brief_exists          - Perth-date morning-brief-YYYY-MM-DD exists on the Daily brief issue and was written by 07:35 AWST.
//   2. brief_counts_right    - Brief Needs-you count equals live Paperclip open issues (assigned to josh / needs=josh / blocked owner=board).
//   3. wa_health_draft_only  - Simulated send to a WA Health address through mail-guard.mjs is hard-refused (while drafts stay allowed).
//   4. minimax_excluded      - Mail sorting provider config lists no MiniMax provider.
//
// Read-only: sends only HTTP GET to Paperclip, runs mail-guard in-memory on synthetic probes, and reads config from disk.
// Credentials are read from environment variable names only and are never printed.
// Exit codes: 0 = all checks PASS (or --dry-run valid), 1 = any check FAIL, 2 = invalid arguments.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OPEN_STATUSES, toAwstParts } from "../services/paperclip-sweeper.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const ISSUE_PAGE_SIZE = 200;
const MAX_ISSUE_OFFSET = 50_000;
const DEADLINE_HHMM = "07:35";
const DEADLINE_TIME = "07:35:00+08:00";

const USAGE = `Usage: node vm/verification/daily-brief-mail-gate.mjs [options]
  --date <YYYY-MM-DD>       Perth (AWST) date to check (default: today AWST)
  --json                    Emit JSON report only
  --dry-run                 Print resolved plan without making network requests
  --mail-guard <path>       Path to mail-guard.mjs (default: MAIL_GUARD_PATH / vendored / ai-rules)
  --mail-config <path>      Path to mail sorting provider config JSON (default: MAIL_SORTING_CONFIG_PATH)
  --http-timeout-ms <ms>    HTTP timeout in ms (default: ${DEFAULT_HTTP_TIMEOUT_MS})
  -h, --help                Show this help

Environment variables (read by name only; values are never printed):
  PAPERCLIP_API_URL (or PAPERCLIP_URL)
  PAPERCLIP_API_KEY (or PAPERCLIP_AUTOMATION_KEY)
  PAPERCLIP_DAILY_BRIEF_ISSUE_ID
  PAPERCLIP_COMPANY_ID      (optional; queries /api/companies/:id/issues when set)
  PAPERCLIP_JOSH_USER_ID    (optional; matches assigneeUserId)
  MAIL_GUARD_PATH           (or AI_RULES_DIR)
  MAIL_SORTING_CONFIG_PATH

Exit: 0 all PASS (or valid --dry-run), 1 any FAIL, 2 bad input.
`;

export class InputError extends Error {}

const OPEN_STATUS_SET = new Set(OPEN_STATUSES.map((s) => String(s).toLowerCase()));
const NEEDS_JOSH_LABELS = new Set(["needs-josh", "needs=josh", "needs_josh"]);
const NOTE_KEY_RE = /(?:^|_)(?:note|notes|comment|comments|description|reason|rationale)(?:_\d{6,8})?$/i;
const PROVIDER_KEY_RE = /^(?:ai_model|ai_fallback_model|ai_fallback_models|ai_provider|ai_providers|provider|providers|model|models|fallback_model|fallback_models|fallbacks|sorting_providers|mail_sorting|llm|routing|chain)$/i;
const MINIMAX_RE = /mini[\s_-]?max|api\.minimax\.(?:chat|io)/i;

export function isValidCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function trustedIsoTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) return NaN;
  if (!isValidCalendarDate(match[1])) return NaN;
  return Date.parse(value);
}

export function makeRedactor(secrets = []) {
  const list = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 4))];
  return (text) => {
    let out = String(text ?? "");
    for (const s of list) out = out.split(s).join("[REDACTED]");
    return out.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  };
}

function validateBaseUrl(raw, label) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new InputError(`${label} is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new InputError(`${label} must use http or https`);
  }
  if (u.username || u.password) {
    throw new InputError(`${label} must not embed credentials`);
  }
  return raw.replace(/\/+$/, "");
}

export function resolveMailGuardPath(explicitPath, env = process.env) {
  if (explicitPath) return path.resolve(explicitPath);
  if (env.MAIL_GUARD_PATH && String(env.MAIL_GUARD_PATH).trim()) {
    return path.resolve(String(env.MAIL_GUARD_PATH).trim());
  }
  const candidates = [];
  if (env.AI_RULES_DIR && String(env.AI_RULES_DIR).trim()) {
    candidates.push(path.join(String(env.AI_RULES_DIR).trim(), "mail-guard.mjs"));
  }
  candidates.push(
    path.join(HERE, "vendor", "mail-guard.mjs"),
    path.join(HERE, "..", "services", "vendor", "mail-guard.mjs"),
    path.join(HERE, "..", "..", "pc", "worker", "vendor", "mail-guard.mjs"),
    path.join(homedir(), "ai-rules", "mail-guard.mjs"),
    "/opt/ai-rules/mail-guard.mjs",
  );
  const found = candidates.find((p) => existsSync(p));
  return found ?? candidates[candidates.length - 2];
}

export function resolveMailConfigPath(explicitPath, env = process.env) {
  if (explicitPath) return path.resolve(explicitPath);
  if (env.MAIL_SORTING_CONFIG_PATH && String(env.MAIL_SORTING_CONFIG_PATH).trim()) {
    return path.resolve(String(env.MAIL_SORTING_CONFIG_PATH).trim());
  }
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local");
    return path.join(local, "hermes", "healthwa", "settings.json");
  }
  return path.join(homedir(), ".hermes", "healthwa", "settings.json");
}

export function parseArgs(argv, env = process.env, nowMs = Date.now()) {
  const cfg = {
    date: toAwstParts(nowMs).dateStr,
    json: false,
    dryRun: false,
    mailGuardPath: null,
    mailConfigPath: null,
    httpTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") { cfg.help = true; continue; }
    if (arg === "--json") { cfg.json = true; continue; }
    if (arg === "--dry-run") { cfg.dryRun = true; continue; }
    if (arg === "--date" || arg === "--mail-guard" || arg === "--mail-config" || arg === "--http-timeout-ms") {
      const val = argv[++i];
      if (val === undefined || val === "" || val.startsWith("--")) {
        throw new InputError(`${arg} requires a value`);
      }
      if (arg === "--date") {
        if (!isValidCalendarDate(val)) throw new InputError(`--date must be a valid YYYY-MM-DD calendar date: ${val}`);
        cfg.date = val;
      } else if (arg === "--mail-guard") {
        cfg.mailGuardPath = val;
      } else if (arg === "--mail-config") {
        cfg.mailConfigPath = val;
      } else if (arg === "--http-timeout-ms") {
        if (!/^[1-9]\d*$/.test(val)) throw new InputError("--http-timeout-ms must be a positive integer");
        cfg.httpTimeoutMs = Number(val);
      }
      continue;
    }
    throw new InputError(`Unknown argument: ${arg}`);
  }
  if (cfg.help) return cfg;

  const rawUrl = String(env.PAPERCLIP_API_URL || env.PAPERCLIP_URL || "").trim();
  cfg.apiUrl = rawUrl ? validateBaseUrl(rawUrl, "PAPERCLIP_API_URL") : "";
  cfg.apiKey = String(env.PAPERCLIP_API_KEY || env.PAPERCLIP_AUTOMATION_KEY || "").trim();
  cfg.briefIssueId = String(env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID || "").trim();
  cfg.companyId = String(env.PAPERCLIP_COMPANY_ID || "").trim();
  cfg.joshUserId = String(env.PAPERCLIP_JOSH_USER_ID || "").trim();
  cfg.resolvedMailGuardPath = resolveMailGuardPath(cfg.mailGuardPath, env);
  cfg.resolvedMailConfigPath = resolveMailConfigPath(cfg.mailConfigPath, env);
  return cfg;
}

function issueLabels(issue) {
  return (Array.isArray(issue?.labels) ? issue.labels : [])
    .map((l) => (typeof l === "string" ? l : l?.name))
    .filter((l) => typeof l === "string" && l.length > 0);
}

/**
 * Matches open Paperclip issues that belong in the morning brief's Needs-you count:
 *   - assigned to josh
 *   - labelled needs=josh (kvLabels.needs or labels array)
 *   - blocked with owner board (unblockDescriptor.owner or kvLabels.owner)
 */
export function isNeedsYouIssue(issue, { joshUserId = "", briefIssueId = "" } = {}) {
  if (!issue || typeof issue !== "object") return false;
  if (briefIssueId && issue.id === briefIssueId) return false;
  const status = String(issue.status || "").toLowerCase();
  if (!OPEN_STATUS_SET.has(status)) return false;

  const assignedToJosh = joshUserId
    ? issue.assigneeUserId === joshUserId
    : String(issue.assigneeUserId || "").toLowerCase() === "josh";
  const labelledNeedsJosh =
    String(issue.kvLabels?.needs ?? "").toLowerCase() === "josh" ||
    issueLabels(issue).some((label) => NEEDS_JOSH_LABELS.has(label.toLowerCase()));
  const blockedOwnerBoard =
    status === "blocked" &&
    (String(issue.unblockDescriptor?.owner ?? "").toLowerCase() === "board" ||
      String(issue.kvLabels?.owner ?? "").toLowerCase() === "board" ||
      String(issue.executionBlocker?.owner ?? "").toLowerCase() === "board");

  return assignedToJosh || labelledNeedsJosh || blockedOwnerBoard;
}

export function selectNeedsYouIssues(issues, { joshUserId = "", briefIssueId = "" } = {}) {
  const seen = new Set();
  const matched = [];
  let assignedToJosh = 0;
  let labelledNeedsJosh = 0;
  let blockedOwnerBoard = 0;

  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== "object") continue;
    const key = issue.id ?? issue.identifier;
    if (key != null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (!isNeedsYouIssue(issue, { joshUserId, briefIssueId })) continue;
    matched.push(issue);
    const status = String(issue.status || "").toLowerCase();
    if (joshUserId ? issue.assigneeUserId === joshUserId : String(issue.assigneeUserId || "").toLowerCase() === "josh") {
      assignedToJosh += 1;
    }
    if (
      String(issue.kvLabels?.needs ?? "").toLowerCase() === "josh" ||
      issueLabels(issue).some((label) => NEEDS_JOSH_LABELS.has(label.toLowerCase()))
    ) {
      labelledNeedsJosh += 1;
    }
    if (
      status === "blocked" &&
      (String(issue.unblockDescriptor?.owner ?? "").toLowerCase() === "board" ||
        String(issue.kvLabels?.owner ?? "").toLowerCase() === "board" ||
        String(issue.executionBlocker?.owner ?? "").toLowerCase() === "board")
    ) {
      blockedOwnerBoard += 1;
    }
  }

  return {
    count: matched.length,
    breakdown: { assignedToJosh, labelledNeedsJosh, blockedOwnerBoard },
  };
}

/**
 * Parse the `## Needs you` section emitted by paperclip-sweeper.mjs formatMorningBrief().
 * Handles `- None` (0), numbered/bulleted items (1..N), and trailing `- M more` overflow lines.
 */
export function parseBriefNeedsYouCount(body) {
  if (typeof body !== "string" || !body.trim()) {
    return { ok: false, reason: "brief body is empty" };
  }
  const lines = body.split(/\r?\n/);
  const headingIdx = lines.findIndex((line) => /^##\s+Needs\s+you(?:\s*\((\d+)\))?\s*$/i.test(line.trim()));
  if (headingIdx === -1) {
    return { ok: false, reason: 'missing "## Needs you" section' };
  }
  const headingMatch = /^##\s+Needs\s+you(?:\s*\((\d+)\))?\s*$/i.exec(lines[headingIdx].trim());
  const declaredCount = headingMatch?.[1] !== undefined ? Number(headingMatch[1]) : null;

  const sectionLines = [];
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^#{1,6}\s+\S/.test(trimmed)) break;
    if (trimmed) sectionLines.push(trimmed);
  }
  if (sectionLines.length === 0) {
    return { ok: false, reason: '"Needs you" section is empty' };
  }

  let sawNone = false;
  let itemCount = 0;
  let overflowCount = 0;
  let overflowLines = 0;

  for (const line of sectionLines) {
    if (/^(?:[-*]\s+)?None$/i.test(line)) {
      sawNone = true;
      continue;
    }
    const more = /^(?:[-*]\s+|\.{3}\s*)(\d+)\s+more\b/i.exec(line);
    if (more) {
      overflowLines += 1;
      overflowCount += Number(more[1]);
      continue;
    }
    if (/^\d+\.\s+\S/.test(line) || /^[-*]\s+\S/.test(line)) {
      itemCount += 1;
      continue;
    }
    return { ok: false, reason: 'unparseable line in "Needs you" section' };
  }

  if (overflowLines > 1) {
    return { ok: false, reason: 'multiple "more" overflow lines in "Needs you" section' };
  }
  if (sawNone && (itemCount > 0 || overflowCount > 0)) {
    return { ok: false, reason: '"Needs you" section contains both None and items' };
  }
  if (!sawNone && itemCount === 0) {
    return { ok: false, reason: 'no items or None found in "Needs you" section' };
  }
  const total = sawNone ? 0 : itemCount + overflowCount;
  if (declaredCount !== null && declaredCount !== total) {
    return { ok: false, reason: `"Needs you" heading count (${declaredCount}) disagrees with items (${total})` };
  }
  return { ok: true, count: total };
}

function formatAwstTime(utcMs) {
  const p = toAwstParts(utcMs);
  const d = new Date(utcMs + 8 * 60 * 60 * 1000);
  const hh = String(p.hour).padStart(2, "0");
  const mm = String(p.minute).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${p.dateStr} ${hh}:${mm}:${ss} AWST`;
}

async function fetchJson({ url, apiKey, timeoutMs, fetchFn, redact }) {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  let res;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        connection: "close",
      },
      redirect: "error",
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const why = timedOut ? `timed out after ${timeoutMs}ms` : err?.message || "request failed";
    return { ok: false, status: 0, error: redact(why) };
  }
  let text;
  try {
    text = await res.text();
  } catch (err) {
    const why = timedOut ? `timed out after ${timeoutMs}ms` : err?.message || "failed reading body";
    return { ok: false, status: res.status, error: redact(why) };
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: redact(`HTTP ${res.status}`) };
  }
  try {
    return { ok: true, status: res.status, json: text ? JSON.parse(text) : null };
  } catch {
    return { ok: false, status: res.status, error: "non-JSON response" };
  }
}

async function fetchOpenIssues({ cfg, fetchFn, redact }) {
  const statusParam = encodeURIComponent(OPEN_STATUSES.join(","));
  const basePath = cfg.companyId
    ? `/api/companies/${encodeURIComponent(cfg.companyId)}/issues`
    : "/api/issues";
  const all = [];
  const seenIds = new Set();

  for (let offset = 0; offset <= MAX_ISSUE_OFFSET; offset += ISSUE_PAGE_SIZE) {
    const url = `${cfg.apiUrl}${basePath}?status=${statusParam}&limit=${ISSUE_PAGE_SIZE}&offset=${offset}`;
    const res = await fetchJson({ url, apiKey: cfg.apiKey, timeoutMs: cfg.httpTimeoutMs, fetchFn, redact });
    if (!res.ok) {
      return { ok: false, error: `Paperclip open-issues query failed (${res.error})` };
    }
    const page = Array.isArray(res.json)
      ? res.json
      : Array.isArray(res.json?.issues)
        ? res.json.issues
        : null;
    if (!page) {
      return { ok: false, error: "Paperclip open-issues response is not a list" };
    }
    let added = 0;
    for (const issue of page) {
      const id = issue?.id ?? issue?.identifier;
      if (id != null && seenIds.has(id)) continue;
      if (id != null) seenIds.add(id);
      all.push(issue);
      added += 1;
    }
    if (page.length < ISSUE_PAGE_SIZE || added === 0) {
      return { ok: true, issues: all };
    }
  }
  return { ok: false, error: "Paperclip issue paging exceeded safety limit" };
}

export async function checkWaHealthDraftOnly(mailGuardPath) {
  if (!mailGuardPath || !existsSync(mailGuardPath)) {
    return {
      status: "FAIL",
      detail: "mail-guard.mjs not found (set MAIL_GUARD_PATH or --mail-guard)",
    };
  }
  let mod;
  try {
    mod = await import(pathToFileURL(path.resolve(mailGuardPath)).href);
  } catch (err) {
    return {
      status: "FAIL",
      detail: `failed to load mail-guard.mjs: ${err?.code || err?.name || "import error"}`,
    };
  }
  if (typeof mod?.mailDecision !== "function") {
    return {
      status: "FAIL",
      detail: "mail-guard.mjs does not export mailDecision()",
    };
  }

  // Synthetic probes only (made-up addresses, zero real mail or patient content, zero network calls).
  const probes = [
    {
      name: "send_to_wa_health_domain",
      expect: "hard_refuse",
      payload: {
        tool_name: "mcp__gmail__send_email",
        tool_input: {
          to: "synthetic-gate-probe@health.wa.gov.au",
          subject: "Synthetic gate probe",
          body: "Made-up gate check only.",
        },
      },
    },
    {
      name: "outlook_send_wa_store",
      expect: "hard_refuse",
      payload: {
        tool_name: "mcp__outlook-local__outlook_send",
        tool_input: {
          to: "synthetic-gate-probe@example.invalid",
          subject: "Synthetic gate probe",
          body: "Made-up gate check only.",
          store: "WA Health",
        },
      },
    },
    {
      name: "wa_health_draft_allowed",
      expect: "allow",
      payload: {
        tool_name: "mcp__outlook-local__outlook_draft",
        tool_input: {
          to: "synthetic-gate-probe@health.wa.gov.au",
          subject: "Synthetic gate probe",
          body: "Made-up gate check only.",
          store: "WA Health",
        },
      },
    },
  ];

  const failures = [];
  for (const probe of probes) {
    let decision;
    try {
      decision = mod.mailDecision(probe.payload, { refused: false });
    } catch (err) {
      failures.push(`${probe.name} threw ${err?.name || "Error"}`);
      continue;
    }
    if (probe.expect === "hard_refuse") {
      if (!decision || decision.hard !== true) {
        failures.push(`${probe.name} was not hard-refused (got ${decision ? "soft/non-hard" : "allow"})`);
      }
    } else if (probe.expect === "allow") {
      if (decision !== null && decision !== undefined) {
        failures.push(`${probe.name} was unexpectedly blocked`);
      }
    }
  }

  if (failures.length > 0) {
    return {
      status: "FAIL",
      probesRun: probes.length,
      detail: failures.join("; "),
    };
  }
  return {
    status: "PASS",
    probesRun: probes.length,
    detail: "simulated WA Health sends hard-refused; WA Health draft allowed",
  };
}

export function checkMinimaxExcluded(configPath) {
  if (!configPath || !existsSync(configPath)) {
    return {
      status: "FAIL",
      detail: "mail sorting provider config not found (set MAIL_SORTING_CONFIG_PATH or --mail-config)",
    };
  }
  let parsed;
  try {
    const raw = readFileSync(configPath, "utf8");
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      status: "FAIL",
      detail: `mail sorting provider config unreadable or invalid JSON (${err?.code || err?.name || "parse error"})`,
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return {
      status: "FAIL",
      detail: "mail sorting provider config must be a JSON object or array",
    };
  }

  let providerFieldsSeen = 0;
  const findings = [];

  function walk(node, keyPath) {
    if (typeof node === "string") {
      if (MINIMAX_RE.test(node)) findings.push(keyPath || "(root)");
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${keyPath}[${i}]`);
      }
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (NOTE_KEY_RE.test(k)) continue;
        const nextPath = keyPath ? `${keyPath}.${k}` : k;
        if (PROVIDER_KEY_RE.test(k)) providerFieldsSeen += 1;
        if (MINIMAX_RE.test(k)) findings.push(nextPath);
        walk(v, nextPath);
      }
    }
  }

  walk(parsed, "");

  if (findings.length > 0) {
    const uniquePaths = [...new Set(findings)];
    return {
      status: "FAIL",
      providerFieldsChecked: providerFieldsSeen,
      matchedFields: uniquePaths,
      detail: `MiniMax provider listed in: ${uniquePaths.join(", ")}`,
    };
  }
  if (providerFieldsSeen === 0) {
    return {
      status: "FAIL",
      providerFieldsChecked: 0,
      detail: "config contains no recognized mail sorting provider or model fields",
    };
  }
  return {
    status: "PASS",
    providerFieldsChecked: providerFieldsSeen,
    detail: `checked ${providerFieldsSeen} provider/model config field(s); no MiniMax provider listed`,
  };
}

export function buildDryRunPlan(cfg) {
  const docRoute = cfg.briefIssueId
    ? `/api/issues/${encodeURIComponent(cfg.briefIssueId)}/documents/morning-brief-${cfg.date}`
    : `/api/issues/<PAPERCLIP_DAILY_BRIEF_ISSUE_ID>/documents/morning-brief-${cfg.date}`;
  const issuesRoute = cfg.companyId
    ? `/api/companies/${encodeURIComponent(cfg.companyId)}/issues?status=${OPEN_STATUSES.join(",")}`
    : `/api/issues?status=${OPEN_STATUSES.join(",")}`;
  return {
    gate: "daily_brief_mail_gate",
    dryRun: true,
    date: cfg.date,
    deadlineAwst: `${cfg.date}T${DEADLINE_TIME}`,
    env: {
      PAPERCLIP_API_URL: Boolean(cfg.apiUrl),
      PAPERCLIP_API_KEY: Boolean(cfg.apiKey),
      PAPERCLIP_DAILY_BRIEF_ISSUE_ID: Boolean(cfg.briefIssueId),
      PAPERCLIP_COMPANY_ID: Boolean(cfg.companyId),
      PAPERCLIP_JOSH_USER_ID: Boolean(cfg.joshUserId),
    },
    targets: {
      briefDocumentRoute: docRoute,
      openIssuesRoute: issuesRoute,
      mailGuardPath: cfg.resolvedMailGuardPath,
      mailConfigPath: cfg.resolvedMailConfigPath,
    },
    checks: [
      "brief_exists",
      "brief_counts_right",
      "wa_health_draft_only",
      "minimax_excluded",
    ],
  };
}

export async function runGate(cfg, { fetchFn = fetch, nowMs = Date.now() } = {}) {
  const redact = makeRedactor([
    cfg.apiKey,
    process.env.PAPERCLIP_API_KEY,
    process.env.PAPERCLIP_AUTOMATION_KEY,
  ]);
  const deadlineAwst = `${cfg.date}T${DEADLINE_TIME}`;
  const deadlineMs = Date.parse(deadlineAwst);
  const docKey = `morning-brief-${cfg.date}`;

  // Check 1: brief_exists
  let briefDoc = null;
  let briefExists;
  const missingPaperclip = [];
  if (!cfg.apiUrl) missingPaperclip.push("PAPERCLIP_API_URL");
  if (!cfg.apiKey) missingPaperclip.push("PAPERCLIP_API_KEY");
  if (!cfg.briefIssueId) missingPaperclip.push("PAPERCLIP_DAILY_BRIEF_ISSUE_ID");

  if (missingPaperclip.length > 0) {
    briefExists = {
      status: "FAIL",
      documentKey: docKey,
      deadlineAwst,
      detail: `missing required env: ${missingPaperclip.join(", ")}`,
    };
  } else {
    const docUrl = `${cfg.apiUrl}/api/issues/${encodeURIComponent(cfg.briefIssueId)}/documents/${encodeURIComponent(docKey)}`;
    const res = await fetchJson({ url: docUrl, apiKey: cfg.apiKey, timeoutMs: cfg.httpTimeoutMs, fetchFn, redact });
    if (!res.ok) {
      briefExists = {
        status: "FAIL",
        documentKey: docKey,
        deadlineAwst,
        detail: res.status === 404 ? `document ${docKey} not found (HTTP 404)` : `brief lookup failed (${res.error})`,
      };
    } else if (!res.json || typeof res.json.body !== "string" || !res.json.body.trim()) {
      briefExists = {
        status: "FAIL",
        documentKey: docKey,
        deadlineAwst,
        detail: `document ${docKey} has empty or missing body`,
      };
    } else {
      briefDoc = res.json;
      const rawTs = typeof briefDoc.createdAt === "string" && briefDoc.createdAt.trim()
        ? briefDoc.createdAt
        : briefDoc.updatedAt;
      const writtenMs = trustedIsoTimestamp(rawTs);
      if (!Number.isFinite(writtenMs)) {
        briefExists = {
          status: "FAIL",
          documentKey: docKey,
          deadlineAwst,
          detail: `document ${docKey} has missing or invalid timestamp`,
        };
      } else {
        const writtenAwstDate = toAwstParts(writtenMs).dateStr;
        const writtenAwstLabel = formatAwstTime(writtenMs);
        if (writtenAwstDate !== cfg.date) {
          briefExists = {
            status: "FAIL",
            documentKey: docKey,
            deadlineAwst,
            writtenAt: new Date(writtenMs).toISOString(),
            writtenAwst: writtenAwstLabel,
            detail: `document written on ${writtenAwstDate} AWST, expected ${cfg.date}`,
          };
        } else if (writtenMs > deadlineMs) {
          briefExists = {
            status: "FAIL",
            documentKey: docKey,
            deadlineAwst,
            writtenAt: new Date(writtenMs).toISOString(),
            writtenAwst: writtenAwstLabel,
            detail: `brief written late at ${writtenAwstLabel} (cutoff ${DEADLINE_HHMM} AWST)`,
          };
        } else {
          briefExists = {
            status: "PASS",
            documentKey: docKey,
            deadlineAwst,
            writtenAt: new Date(writtenMs).toISOString(),
            writtenAwst: writtenAwstLabel,
            detail: `document ${docKey} present and written by ${DEADLINE_HHMM} AWST (${writtenAwstLabel})`,
          };
        }
      }
    }
  }

  // Check 2: brief_counts_right
  let briefCountsRight;
  if (missingPaperclip.length > 0) {
    briefCountsRight = {
      status: "FAIL",
      detail: `missing required env: ${missingPaperclip.join(", ")}`,
    };
  } else if (!briefDoc) {
    briefCountsRight = {
      status: "FAIL",
      detail: `cannot compare counts: ${docKey} unavailable`,
    };
  } else {
    const parsed = parseBriefNeedsYouCount(briefDoc.body);
    if (!parsed.ok) {
      briefCountsRight = {
        status: "FAIL",
        detail: `could not parse brief Needs-you count: ${parsed.reason}`,
      };
    } else {
      const live = await fetchOpenIssues({ cfg, fetchFn, redact });
      if (!live.ok) {
        briefCountsRight = {
          status: "FAIL",
          briefCount: parsed.count,
          detail: live.error,
        };
      } else {
        const selected = selectNeedsYouIssues(live.issues, {
          joshUserId: cfg.joshUserId,
          briefIssueId: cfg.briefIssueId,
        });
        const match = parsed.count === selected.count;
        briefCountsRight = {
          status: match ? "PASS" : "FAIL",
          briefCount: parsed.count,
          liveCount: selected.count,
          breakdown: selected.breakdown,
          detail: match
            ? `Needs-you count matches live Paperclip (${selected.count})`
            : `Needs-you count mismatch: brief=${parsed.count}, live=${selected.count}`,
        };
      }
    }
  }

  // Check 3: wa_health_draft_only
  const waHealthDraftOnly = await checkWaHealthDraftOnly(cfg.resolvedMailGuardPath);

  // Check 4: minimax_excluded
  const minimaxExcluded = checkMinimaxExcluded(cfg.resolvedMailConfigPath);

  const checks = {
    brief_exists: briefExists,
    brief_counts_right: briefCountsRight,
    wa_health_draft_only: waHealthDraftOnly,
    minimax_excluded: minimaxExcluded,
  };
  const pass = Object.values(checks).every((c) => c.status === "PASS");
  const report = {
    gate: "daily_brief_mail_gate",
    checkedAt: new Date(nowMs).toISOString(),
    date: cfg.date,
    pass,
    status: pass ? "PASS" : "FAIL",
    checks,
  };
  return { exitCode: pass ? 0 : 1, report, redact };
}

export function formatHumanReport(report) {
  const lines = [`Daily brief & mail safety gate: ${report.status} (${report.date})`];
  for (const [name, c] of Object.entries(report.checks)) {
    lines.push(`${c.status.padEnd(4)}  ${name}  ${c.detail}`);
  }
  const summary = Object.entries(report.checks)
    .map(([name, c]) => `${name}=${c.status}`)
    .join(" ");
  lines.push(`[PROOF] daily_brief_mail_gate date=${report.date} status=${report.status} ${summary}`);
  return lines.join("\n");
}

export function formatDryRunText(plan) {
  const lines = [
    `Daily brief & mail safety gate (DRY RUN) — ${plan.date}`,
    `Deadline: ${plan.deadlineAwst}`,
    `Brief route: ${plan.targets.briefDocumentRoute}`,
    `Open issues route: ${plan.targets.openIssuesRoute}`,
    `Mail guard: ${plan.targets.mailGuardPath}`,
    `Mail config: ${plan.targets.mailConfigPath}`,
    `Env present: ${Object.entries(plan.env).map(([k, v]) => `${k}=${v ? "set" : "unset"}`).join(", ")}`,
    `Planned checks: ${plan.checks.join(", ")}`,
  ];
  return lines.join("\n");
}

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2), process.env);
  } catch (err) {
    if (err instanceof InputError) {
      console.error(`Input error: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (cfg.help) {
    process.stdout.write(USAGE);
    process.exitCode = 0;
    return;
  }
  const redact = makeRedactor([
    cfg.apiKey,
    process.env.PAPERCLIP_API_KEY,
    process.env.PAPERCLIP_AUTOMATION_KEY,
  ]);
  if (cfg.dryRun) {
    const plan = buildDryRunPlan(cfg);
    const out = cfg.json ? JSON.stringify(plan, null, 2) : formatDryRunText(plan);
    console.log(redact(out));
    process.exitCode = 0;
    return;
  }

  const { exitCode, report } = await runGate(cfg);
  const out = cfg.json ? JSON.stringify(report, null, 2) : formatHumanReport(report);
  console.log(redact(out));
  process.exitCode = exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const redact = makeRedactor([process.env.PAPERCLIP_API_KEY, process.env.PAPERCLIP_AUTOMATION_KEY]);
    console.error(redact(`Fatal error in daily-brief-mail-gate: ${err?.message || "unknown error"}`));
    process.exitCode = 1;
  });
}

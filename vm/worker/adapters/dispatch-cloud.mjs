#!/usr/bin/env node
// Linux hand-off to Hermes Cloud: SSH over the tailnet -> /opt/data/bin/api-run (the :8642 API), for the VM cloud
// worker (JOSA-560). Node port of the PC's dispatch-cloud.ps1 + _dispatch-cloud-api.py, with the same flags
// (PowerShell style, case-insensitive), the same JSON receipt, and the same guard refusals, so the shared
// run-hermes-cloud.mjs adapter drives it unchanged:
//
//   dispatch-cloud.mjs -From "Paperclip (CEO dispatch)" -PlanId id -Session slug -File prompt.txt -Wait -Json -TimeoutSec 450 -NoFallback
//   dispatch-cloud.mjs -Status <run_id> -Json        poll an accepted run
//   dispatch-cloud.mjs -Health -Json                 tailnet /health check, then an SSH ping
//
// Differences from the PC copy, all deliberate:
//   * its own caller-identity key (HERMES_CALLER_KEY_FILE), never the PC's. SSH identity: Hermes Cloud runs Tailscale SSH,
//     which authorises by the VM's tailnet identity, so normally no key is set and no key, agent or default identity is
//     offered. HERMES_CLOUD_SSH_KEY_FILE is kept only for a plain-sshd target;
//   * the inbox fallback (ask-cloud) is not ported: -AllowInboxFallback is ignored, a pre-admission failure is reported;
//   * the ESTOP check reads the cloud ESTOP marker (PAPERCLIP_ESTOP_FILE / HERMES_FREEZE_DIR) and fails closed.
// No secret is read into a log line or a receipt. The prompt, the reply and the keys are never echoed on stderr.

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Deployed, the shared PC adapter files sit beside this one (install-adapters.sh copies them). In the repository
// they live under pc/adapters, so fall back to that path for tests and local runs.
const sharedHelper = existsSync(new URL("./paperclip-run-helper.mjs", import.meta.url))
  ? "./paperclip-run-helper.mjs"
  : "../../../pc/adapters/paperclip-run-helper.mjs";
const { checkAndAdvanceRoute, checkFreezeMarker, normalizeAgentId } = await import(sharedHelper);

export const DEFAULT_HEALTH_URL = "https://hermes-cloud-pc-persistent.tail24aece.ts.net/health";
export function defaultHealthUrl(env = process.env) {
  let host = String(env.HERMES_CLOUD_SSH_HOST || "").trim().replace(/\/+$/, "");
  if (!host || host === "hermes-cloud") return DEFAULT_HEALTH_URL;
  if (/^https?:\/\//i.test(host)) return host.endsWith("/health") ? host : `${host}/health`;
  const at = host.lastIndexOf("@");
  if (at >= 0) host = host.slice(at + 1).trim();
  if (!host || host === "hermes-cloud") return DEFAULT_HEALTH_URL;
  return `https://${host}/health`;
}
export const REMOTE_COMMAND = "/opt/data/bin/api-run";
const PROTOCOL_VERSION = "hermes-id-v1";
const DOMAIN_SEPARATOR = "HERMES-CALLER-IDENTITY-V1\n";
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const HEX_SECRET_RE = /^(?:[0-9a-fA-F]{2}){16,}$/;
const MAX_STDERR_BYTES = 64 * 1024;

// ---------------------------------------------------------------- dispatch guard (same words/patterns as the PC)

// _dispatch-cloud-api.py SENSITIVE_PATTERNS plus missing paperclip-run-helper.mjs hard detectors (ADV-HERMES-02).
// Keep wa_health_domain until the owner answers C1-04. This list has no Medicare rule, and nothing else in
// this file checks for a Medicare number or runs the shared patient filter.
const PCP = "pcp" + "_";
const BEARER = "Bear" + "er";
// JSON arrays and nested objects sit between a field name and its value: {"umrn":{"value":"1234567"}}.
const UMRN_SEP = /[\s"'\u201c\u201d\u2018\u2019|,:;=#><\[\]{})(\-_\/]/;
const UMRN_KEY = /^[A-Za-z_][A-Za-z0-9_]*/;
// Label abbreviations whose own period must not be read as a sentence boundary ("UMRN No.", "MRN Nr.").
const UMRN_LABEL_ABBREV = /^(?:no|nos|nr|num|nbr)$/i;
// Lowercase only, so a surname such as "Head" never counts as a git word.
const GIT_WORD = /^(?:commit|commits|merge|merged|sha|head|hash|rev|revision)$/;
const GIT_SHORT_SHA = /^[a-f]\d{7}(?![A-Za-z0-9])/;
const UMRN_PATTERN = String.raw`\b(?:umrn|mrn|urn)(?![A-Za-z])`;

function structuredFieldStart(text, from) {
  return /^\s*[:=["'{}\[\]]/.test(String(text).slice(from));
}

function structuredUmrnValue(text, from) {
  let i = from;
  while (i < text.length && UMRN_SEP.test(text[i]) && text[i] !== "{" && text[i] !== "[") i += 1;
  if (text[i] !== "{" && text[i] !== "[") return null;
  const stack = [];
  let quote = null;
  for (let j = i; j < text.length; j += 1) {
    const ch = text[j];
    if (quote) {
      if (ch === "\\") { j += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; continue; }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if ((ch === "}" && open !== "{") || (ch === "]" && open !== "[")) return true;
      if (!stack.length) return /[a-z]?\d{5,}/i.test(text.slice(i, j + 1));
    }
  }
  // An unterminated structured value cannot be classified, so fail closed.
  return true;
}

function umrnIdentifierAfter(text, from) {
  const input = String(text);
  const structured = structuredUmrnValue(input, from);
  if (structured !== null) return structured;
  const allowBreaks = structuredFieldStart(input, from);
  let i = from;
  let quote = null;
  let lastKey = "";
  while (i < input.length) {
    // A short lowercase commit id straight after a git word ("commit e6836968") is not an identifier.
    if (!quote && GIT_WORD.test(lastKey) && GIT_SHORT_SHA.test(input.slice(i))) {
      i += 8;
      lastKey = "";
      continue;
    }
    if (quote) {
      if (/^[a-z]?\d{5,}\b/i.test(input.slice(i))) return true;
      if (input[i] === "\\") { i += 2; continue; }
      if (input[i] === quote) quote = null;
      i += 1;
      continue;
    }
    if (/^[a-z]?\d{5,}\b/i.test(input.slice(i)) || UMRN_SPLIT_ID.test(input.slice(i))) return true;
    if (input[i] === "\"" || input[i] === "'") { quote = input[i]; i += 1; continue; }
    if (input[i] === "." || input[i] === "?" || input[i] === "!") return false;
    if (input[i] === "\n" && !allowBreaks) return false;
    if (UMRN_SEP.test(input[i])) { i += 1; continue; }
    const key = input.slice(i).match(UMRN_KEY);
    if (key) {
      lastKey = key[0];
      i += key[0].length;
      // "UMRN No. A1234567": the period closes a label abbreviation, not the sentence.
      if (UMRN_LABEL_ABBREV.test(key[0]) && input[i] === ".") i += 1;
      continue;
    }
    return allowBreaks;
  }
  // An unclosed quoted field cannot be classified, so fail closed.
  return Boolean(quote);
}
// Records that put the identifier somewhere other than straight after the label (tables, CSV/TSV rows, a label line
// above its value, the value before the label, "A123-4567") still identify a patient. Prose that only names the
// field still passes: a bare digit run near the label needs a record shape (header row or label line) to count.
const UMRN_SPLIT_ID = /^[a-z]?\d{3}[- ]\d{4}(?![A-Za-z0-9])/i;
const UMRN_UPPER_ID = /(?<![A-Za-z0-9])[A-Z]\d{3}[- ]?\d{4}(?![A-Za-z0-9])/;
const UMRN_CELL_ID = /^["'\u201c\u201d]?[A-Za-z]?\d{3}[- ]?\d{4,5}["'\u201c\u201d]?$/;
const UMRN_LABEL_LINE = /^\s*(?:\*\*)?(?:umrn|mrn|urn)(?:\*\*)?(?:\s*(?:no|nos|nr|num|nbr|number)\.?)?\s*[:#=\-]?\s*$/i;
const UMRN_NEAR_CHARS = 160;
const UMRN_ROW_LOOKAHEAD = 3;

function splitRow(line, delim) {
  return line.split(delim).map((c) => c.trim());
}

function umrnIdentifierNear(text, start, end) {
  const input = String(text);
  const before = input.slice(Math.max(0, start - UMRN_NEAR_CHARS), start);
  const after = input.slice(end, end + UMRN_NEAR_CHARS);
  if (UMRN_UPPER_ID.test(before) || UMRN_UPPER_ID.test(after)) return true;
  // A lowercase value before the label ("jane citizen a1234567 (umrn)") counts too, unless a git word names it a commit.
  for (const m of before.matchAll(/(?<![A-Za-z0-9])([a-z])(\d{3}[- ]?\d{4})(?![A-Za-z0-9])/g)) {
    const word = before.slice(0, m.index).match(/([A-Za-z]+)[\s:#=@(]*$/)?.[1] || "";
    if (!GIT_WORD.test(word)) return true;
  }
  const lineStart = input.lastIndexOf("\n", start - 1) + 1;
  let lineEnd = input.indexOf("\n", end);
  if (lineEnd < 0) lineEnd = input.length;
  const line = input.slice(lineStart, lineEnd);
  const next = input.slice(lineEnd + 1).split(/\r?\n/).filter((l) => l.trim() && !/^[\s|:\-+=]+$/.test(l)).slice(0, UMRN_ROW_LOOKAHEAD);
  // A label on its own line, with the value on the next line.
  if (UMRN_LABEL_LINE.test(line) && next.length && UMRN_CELL_ID.test(next[0].trim())) return true;
  // A header row: the value sits in the same column of a following row.
  for (const delim of ["|", "\t", ",", ";"]) {
    if (!line.includes(delim)) continue;
    const header = splitRow(line, delim);
    const col = header.findIndex((c) => /^(?:\*\*)?(?:umrn|mrn|urn)(?:\*\*)?(?:\s*(?:no|nos|nr|num|nbr|number)\.?)?$/i.test(c));
    if (col < 0) continue;
    if (next.some((row) => row.includes(delim) && UMRN_CELL_ID.test(splitRow(row, delim)[col] || ""))) return true;
  }
  return false;
}

// Prose still needs a real-looking token. An explicit Authorization header is a credential even when the value is short or has no digit.
const BEARER_TOKEN = String.raw`${BEARER}\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}`;
const AUTH_BEARER = String.raw`\b(?:proxy-)?authorization["']?\s*:\s*["']?${BEARER}\s+[A-Za-z0-9._~+/=-]{6,}`;
const KEY_RUN = String.raw`(?=[A-Za-z0-9_-]{0,200}?(?<![A-Za-z0-9])(?=[A-Za-z]{0,200}\d)(?=\d{0,200}[A-Za-z])[A-Za-z0-9]{12})`;
export const SENSITIVE_PATTERNS = [
  ["paperclip_token", new RegExp(PCP, "i")],
  // Same shape as pc/adapters/paperclip-run-helper.mjs for prose; explicit headers keep the older credential scan.
  ["bearer_literal", new RegExp(`(?:${AUTH_BEARER})|(?:${BEARER_TOKEN})`, "i")],
  ["notion_token", /\bntn_[A-Za-z0-9_-]{12,}\b/],
  // 20 characters or more always counts. A shorter sk- string, or any xai- one, needs a run of 12 with letters and digits.
  ["sk_token", new RegExp(String.raw`\bsk-(?:(?:proj-|ant-|live-)?[A-Za-z0-9_-]{20,}|${KEY_RUN}[A-Za-z0-9_-]{16,})\b`)],
  ["xai_token", new RegExp(String.raw`\bxai-${KEY_RUN}[A-Za-z0-9_-]{16,}\b`)],
  ["github_pat", /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ["pem_private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["wa_health_domain", /\bhealth\.wa\.gov\.au\b/i],
  // Only an identifier (UMRN followed by a number), not policy text that merely names the field.
  ["patient_umrn", new RegExp(UMRN_PATTERN, "i")],
  ["patient_ihi", /\bihi\s*(?:number|id|#|:)/i],
];

// ai-rules cloud_dispatch_labels.py DEFAULT_SPEC (13 Dec 2026): a guarded label may pass only inside an exclusion
// rule ("never include a UMRN") whose clause carries no data. Every other mention, and every other pattern, blocks.
export const LABEL_SPEC = {
  patterns: { patient_umrn: String.raw`\b(?:umrn|mrn|urn)(?![A-Za-z])(?:[\s"'\u201c\u201d\u2018\u2019|,:;=#><\[\]{})(\-_\/]|[A-Za-z_][A-Za-z0-9_]*){0,24}[a-z]?\d{5,}\b` },
  patternFlags: "i",
  clauseBoundary: String.raw`[.;:!?\n]`,
  maxClauseChars: 240,
  cueWindowWords: 8,
  exclusionCue: String.raw`\b(?:no|never|not|nor|without|exclud(?:e|es|ed|ing)|except|avoid(?:s|ing)?|don['’]t|do\s+not|must\s+not)\b`,
  dataVeto: String.raw`\d{4,}|@|https?://|["“”]|\b(?:from|says|said|wrote|writes|subject|re|regarding|attached|dear)\b`,
  nameVeto: String.raw`\b(?:Dr|Mr|Mrs|Ms|Miss|Prof)\.?\s+[A-Z]|\b[A-Z][A-Za-z'’-]*\s+[A-Z][A-Za-z'’-]*\b`,
};

function labelContext(spec = LABEL_SPEC) {
  return {
    names: new Set(Object.keys(spec.patterns)),
    patterns: Object.values(spec.patterns).map((src) => new RegExp(src, `g${spec.patternFlags.includes("i") ? "i" : ""}`)),
    boundary: new RegExp(spec.clauseBoundary, "g"),
    maxClause: spec.maxClauseChars,
    window: spec.cueWindowWords,
    cue: new RegExp(spec.exclusionCue, "i"),
    dataVeto: new RegExp(spec.dataVeto, "i"),
    nameVeto: new RegExp(spec.nameVeto),
  };
}

function isExclusionMention(ctx, text, start, end) {
  let left = 0;
  for (const m of text.slice(0, start).matchAll(ctx.boundary)) left = m.index + m[0].length;
  const rest = text.slice(end).search(new RegExp(ctx.boundary.source));
  const right = rest === -1 ? text.length : end + rest;
  const clause = text.slice(left, right);
  if (!clause.trim() || clause.length > ctx.maxClause) return false;
  let stripped = clause;
  for (const rx of ctx.patterns) stripped = stripped.replace(rx, " ");
  // Identifier digits stay visible: stripping the match must not hide data that keeps the clause blocked.
  if (ctx.dataVeto.test(clause) || ctx.dataVeto.test(stripped) || ctx.nameVeto.test(stripped)) return false;
  const words = clause.slice(0, start - left).match(/[\p{L}\p{N}_'’-]+/gu) || [];
  if (!words.length) return false;
  return ctx.cue.test(words.slice(-ctx.window).join(" "));
}

/** Name of the first pattern that blocks `text`, or null. Any internal error falls back to the strict search. */
export function checkSensitive(text, patterns = SENSITIVE_PATTERNS) {
  const input = String(text ?? "");
  try {
    const ctx = labelContext();
    for (const [name, rx] of patterns) {
      const g = new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`);
      for (const m of input.matchAll(g)) {
        if (name === "patient_umrn" && !umrnIdentifierAfter(input, m.index + m[0].length)
          && !umrnIdentifierNear(input, m.index, m.index + m[0].length)) continue;
        if (ctx.names.has(name) && isExclusionMention(ctx, input, m.index, m.index + m[0].length)) continue;
        return name;
      }
    }
    return null;
  } catch {
    for (const [name, rx] of patterns) {
      const hit = new RegExp(rx.source, rx.flags.replace("g", "")).exec(input);
      if (!hit) continue;
      if (name === "patient_umrn" && !umrnIdentifierAfter(input, hit.index + hit[0].length)
        && !umrnIdentifierNear(input, hit.index, hit.index + hit[0].length)) continue;
      return name;
    }
    return null;
  }
}

// ---------------------------------------------------------------- caller identity (hermes-id-v1 HMAC envelope)

export class CallerIdentityError extends Error {
  constructor(statusCode, reason, message = "") {
    super(`[${statusCode}:${reason}] ${message || reason}`);
    this.statusCode = statusCode;
    this.reason = reason;
  }
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Python json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=True) for a flat object. */
export function canonicalSigningBytes(fields) {
  const sorted = Object.fromEntries(Object.keys(fields).sort().map((k) => [k, fields[k]]));
  return Buffer.from(DOMAIN_SEPARATOR + asciiJson(sorted), "utf8");
}

// A date, or a date and time, with no timezone is read as Perth time (+08:00). That is 8 hours earlier than UTC, so
// whichever of the two was meant, the key never outlives it. Anything else that cannot be read gives NaN (expired).
function parseExpiryEpochSec(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string") return NaN;
  const s = value.trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(s);
  if (!iso) return NaN;
  const [, y, mo, d, h, mi, sec = "00", tz, , tzh, tzm] = iso;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(h ?? "00"), minute = Number(mi ?? "00"), second = Number(sec);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return NaN;
  if (tz !== undefined && tz !== "Z" && (Number(tzh) > 23 || Number(tzm) > 59)) return NaN;
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return NaN;
  const normalized = tz !== undefined
    ? s.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
    : `${h === undefined ? `${s}T00:00` : s.replace(" ", "T")}+08:00`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms / 1000 : NaN;
}

export function loadSigningKey(sender, { keyFile, env = process.env, nowMs = Date.now() } = {}) {
  const norm = normalizeAgentId(sender);
  if (!norm) throw new CallerIdentityError(403, "missing_sender", "Sender label is required");
  const file = String(keyFile || env.HERMES_CALLER_KEY_FILE || "").trim();
  if (!file) throw new CallerIdentityError(401, "missing_caller_key", "Configure HERMES_CALLER_KEY_FILE");
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new CallerIdentityError(401, existsSync(file) ? "malformed_keyring" : "missing_keyring_file", "Caller keyring unreadable");
  }
  const ring = data && typeof data === "object" ? (data.keys && typeof data.keys === "object" ? data.keys : data) : {};
  let unreadableExpiry = false;
  for (const [kid, entry] of Object.entries(ring)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.active === false) continue;
    const senders = Array.isArray(entry.allowed_senders) ? entry.allowed_senders : entry.sender ? [entry.sender] : [];
    if (!senders.map(normalizeAgentId).includes(norm)) continue;
    if (entry.expires_at != null) {
      const expSec = parseExpiryEpochSec(entry.expires_at);
      if (!Number.isFinite(expSec)) { unreadableExpiry = true; continue; }
      if (nowMs >= expSec * 1000) continue;
    }
    let secret;
    if (typeof entry.secret_hex === "string") {
      if (!HEX_SECRET_RE.test(entry.secret_hex.trim())) throw new CallerIdentityError(401, "invalid_key_format", "Malformed hex key");
      secret = Buffer.from(entry.secret_hex.trim(), "hex");
    } else {
      secret = Buffer.from(String(entry.secret ?? "").trim(), "utf8");
    }
    if (secret.length < 16) throw new CallerIdentityError(401, "weak_or_empty_key", "Caller HMAC key must be at least 16 bytes");
    return { keyId: String(kid).trim(), secret };
  }
  throw new CallerIdentityError(403, "sender_key_not_found", `No active signing key bound to sender ${JSON.stringify(norm)}${
    unreadableExpiry ? "; a key for it was refused because its expires_at could not be read" : ""}`);
}

export function signDispatchPayload({ sender, promptText, correlationId = "", idempotencyKey = "", target = "hermes-cloud",
  transport = "ssh-api-8642", key, nowMs = Date.now(), nonce = null }) {
  const claimedFrom = String(sender || "").trim();
  const normSender = normalizeAgentId(claimedFrom);
  if (!normSender) throw new CallerIdentityError(403, "missing_sender", "Sender label is required");
  const nonceVal = nonce ?? randomBytes(18).toString("base64url");
  if (!NONCE_RE.test(nonceVal)) throw new CallerIdentityError(401, "malformed_nonce", "Nonce must match ^[A-Za-z0-9_-]{16,128}$");
  const fields = {
    version: PROTOCOL_VERSION,
    sender: normSender,
    claimed_from: claimedFrom,
    key_id: key.keyId,
    timestamp: Math.floor(nowMs / 1000),
    nonce: nonceVal,
    body_sha256: createHash("sha256").update(String(promptText), "utf8").digest("hex"),
    target: String(target || "").trim(),
    transport: String(transport || "").trim(),
    correlation_id: String(correlationId || "").trim(),
    idempotency_key: String(idempotencyKey || "").trim(),
  };
  const signature = createHmac("sha256", key.secret).update(canonicalSigningBytes(fields)).digest("hex");
  return { ...fields, signature };
}

// ---------------------------------------------------------------- argument parsing (PowerShell-style flags)

const VALUE_FLAGS = new Set(["task", "prompt", "file", "from", "planid", "session", "idempotencykey", "receiptfile", "status",
  "correlationid", "routehops", "routevisited", "routemode", "timeoutsec", "budgetsec"]);
const SWITCH_FLAGS = new Set(["wait", "nowait", "dryrun", "health", "json", "nofallback", "allowinboxfallback"]);

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const m = /^-{1,2}([A-Za-z]+)$/.exec(arg);
    if (!m) throw new Error(`unexpected argument: ${arg}`);
    const key = m[1].toLowerCase();
    if (SWITCH_FLAGS.has(key)) out[key] = true;
    else if (VALUE_FLAGS.has(key)) {
      if (i + 1 >= argv.length) throw new Error(`missing value for -${m[1]}`);
      out[key] = argv[(i += 1)];
    } else throw new Error(`unknown flag: ${arg}`);
  }
  return out;
}

// ---------------------------------------------------------------- transport

function atomicWrite(file, data) {
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), "utf8");
    renameSync(tmp, file);
  } catch (err) {
    process.stderr.write(`[warn] write_receipt failed: ${err?.code || "error"}\n`);
  }
}

export function sshArgs(env = process.env) {
  const host = String(env.HERMES_CLOUD_SSH_HOST || "hermes-cloud").trim() || "hermes-cloud";
  const user = String(env.HERMES_CLOUD_SSH_USER || "").trim();
  const keyFile = String(env.HERMES_CLOUD_SSH_KEY_FILE || "").trim();
  const known = String(env.HERMES_CLOUD_SSH_KNOWN_HOSTS || "").trim();
  const args = [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "Compression=no", "-o", "GSSAPIAuthentication=no",
    "-o", "LogLevel=ERROR", "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3",
  ];
  // Never an agent and never a default identity from the service user's home. With no key file (Tailscale SSH, which
  // authorises by tailnet identity) public-key auth is switched off; with one, only that key is offered.
  if (keyFile) args.push("-i", keyFile, "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none");
  else args.push("-o", "PubkeyAuthentication=no", "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes");
  if (known) args.push("-o", `UserKnownHostsFile=${known}`, "-o", "StrictHostKeyChecking=yes");
  args.push(user ? `${user}@${host}` : host, REMOTE_COMMAND);
  return args;
}

async function probeDirectHealth(env, timeoutMs = 5000) {
  let url = String(env.HERMES_CLOUD_HEALTH_URL || env.HERMES_CLOUD_LOOPBACK_URL || defaultHealthUrl(env)).trim().replace(/\/+$/, "");
  if (!url) return null;
  if (!url.endsWith("/health")) url += "/health";
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200) return null;
    const raw = (await res.text()).trim();
    const body = raw ? JSON.parse(raw) : {};
    if (body && typeof body === "object" && (body.ok === true || ["ok", "healthy"].includes(String(body.status ?? "").toLowerCase()))) return body;
  } catch {
    /* unreachable or not JSON: not healthy */
  }
  return null;
}

/** Run /opt/data/bin/api-run over ssh with `payload` on stdin; returns the lines it printed. */
export function sshRun(payload, { timeoutSec, env = process.env, spawnFn = spawn, onAccepted = () => {} }) {
  return new Promise((resolve) => {
    const lines = [];
    const stderrChunks = [];
    let stderrBytes = 0;
    let stderrTruncated = false;
    let accepted = null;
    let settled = false;
    let timedOut = false;
    const child = spawnFn(env.HERMES_CLOUD_SSH_EXE || "ssh", sshArgs(env), { stdio: ["pipe", "pipe", "pipe"], shell: false });
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderr = (Buffer.concat(stderrChunks).toString("utf8") + (stderrTruncated ? "\n[stderr truncated at 64 KB]" : "")).trim();
      resolve({ lines, stderr, accepted, timedOut, ...extra });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ rc: null });
    }, timeoutSec * 1000);
    timer.unref?.();
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const s = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (s.startsWith("RUN_ACCEPTED:")) {
          try {
            const parsed = JSON.parse(s.slice("RUN_ACCEPTED:".length));
            if (parsed && typeof parsed === "object") { accepted = parsed; onAccepted(parsed); }
          } catch { /* ignore a malformed marker */ }
        } else if (s) lines.push(s);
      }
    });
    child.stderr.on("data", (c) => {
      if (stderrBytes >= MAX_STDERR_BYTES) { stderrTruncated = true; return; }
      const chunk = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
      const keep = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(keep);
      stderrBytes += keep.length;
      if (keep.length < chunk.length) stderrTruncated = true;
    });
    child.on("error", (err) => finish({ rc: null, error: err,
      spawnFailed: child.pid == null && ["ENOENT", "EACCES", "EPERM"].includes(err.code),
    }));
    child.on("close", (code) => {
      const tail = buf.trim();
      if (tail && !tail.startsWith("RUN_ACCEPTED:")) lines.push(tail);
      finish({ rc: code });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

// ---------------------------------------------------------------- main flow (mirrors _dispatch-cloud-api.py main)

function lastJson(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch { /* try the previous line */ }
  }
  return null;
}

/**
 * Returns { result, code }. `result` is the receipt object; `code` the process exit code.
 * Everything that talks to the network or reads a secret is injectable so the guard paths are testable offline.
 */
export async function dispatch(args, {
  env = process.env,
  nowMs = Date.now,
  runSsh = sshRun,
  probeHealth = probeDirectHealth,
  readFile = (f) => readFileSync(f, "utf8"),
  freezeCheck = checkFreezeMarker,
  routeCheck = checkAndAdvanceRoute,
} = {}) {
  const started = nowMs();
  const elapsed = () => nowMs() - started;
  const timeoutSec = Number.parseInt(args.timeoutsec ?? "180", 10) || 180;
  const waitMode = !args.dryrun && !args.health && !args.status && (
    args.wait ? true : args.nowait ? false : !(args.task && !args.prompt && !args.file));
  const noWait = !waitMode;
  const finish = (result, code = 0) => ({ result: { ...result, ms: elapsed() }, code });

  let promptText = String(args.prompt ?? args.task ?? "").trim();
  let payload;
  let routeMeta = null;

  if (!args.health && !args.status) {
    const hasMsg = Boolean(String(args.prompt ?? "").trim() || String(args.task ?? "").trim() || args.file);
    const mode = args.dryrun ? "dry-run" : "dispatch";
    if (!hasMsg) return finish({ ok: false, mode, note: "rejected: -Prompt, -Task, or -File is required" }, 2);
    if (!args.from || args.from.trim().length < 3) return finish({ ok: false, mode, note: 'rejected: -From "<agent>" is required' }, 2);
    if (args.planid && !/^[A-Za-z0-9-]+$/.test(args.planid)) {
      return finish({ ok: false, mode, note: "rejected: -PlanId may only contain letters, digits and hyphen" }, 2);
    }
    const freeze = freezeCheck({ env });
    if (freeze.frozen) {
      return finish({ ok: false, mode, estop: "active", note: `refused: emergency stop (ESTOP) - nothing sent to Hermes Cloud. ${freeze.detail || freeze.reason}` }, 10);
    }
    if (args.file) promptText = readFile(args.file).trim();
  }

  let httpsHealth = null;
  if (args.health) {
    // The HTTPS check alone is not enough: runs go over SSH (the VM's own tailnet identity), so -Health always exercises that
    // path too (as whichever user runs this: the service user in the runbook) and fails if SSH fails.
    httpsHealth = await probeHealth(env);
    payload = { mode: "health" };
  } else if (args.status) {
    payload = { mode: "status", run_id: String(args.status).trim() };
  } else {
    if (!promptText) return finish({ ok: false, transport: "none", error: "Provide --health, --status, --prompt, or --file" }, 2);
    const hit = checkSensitive(promptText);
    if (hit) return finish({ ok: false, transport: "guard", blocked: true, reason: hit, error: `Blocked sensitive marker: ${hit}` }, 2);

    const routeEnv = { ...env };
    if ((args.correlationid ?? "").trim()) routeEnv.HERMES_CORRELATION_ID = args.correlationid.trim();
    if ((args.routehops ?? "").trim() !== "") routeEnv.HERMES_ROUTE_HOPS = args.routehops.trim();
    if ((args.routevisited ?? "").trim()) routeEnv.HERMES_ROUTE_VISITED = args.routevisited.trim();
    const route = routeCheck({ caller: args.from, target: "hermes-cloud", mode: (args.routemode || "dispatch").trim().toLowerCase(), env: routeEnv, prompt: promptText });
    if (!route.allowed) {
      return finish({ ok: false, transport: "route-guard", blocked: true, reason: route.reason, error: `Blocked by route guard: ${route.reason}` }, 2);
    }
    routeMeta = {
      correlation_id: route.nextEnv.HERMES_CORRELATION_ID,
      hops: Number.parseInt(route.nextEnv.HERMES_ROUTE_HOPS, 10),
      visited: String(route.nextEnv.HERMES_ROUTE_VISITED).split(",").map((v) => v.trim()).filter(Boolean).join(","),
      mode: route.nextEnv.HERMES_ROUTE_MODE,
      envelope: route.envelope,
      ...(route.nextEnv.HERMES_NO_FURTHER_DISPATCH === "1" ? { no_further_dispatch: true } : {}),
    };
    if (args.dryrun) {
      payload = { mode: "health" };
    } else {
      const idem = (args.idempotencykey ?? "").trim() || (args.planid?.trim() ? `plan-${args.planid.trim()}` : `pc-${randomUUID().replace(/-/g, "")}`);
      let envelope;
      try {
        envelope = signDispatchPayload({
          sender: args.from, promptText, correlationId: routeMeta.correlation_id, idempotencyKey: idem,
          key: loadSigningKey(args.from, { env, nowMs: nowMs() }), nowMs: nowMs(),
        });
      } catch (err) {
        if (!(err instanceof CallerIdentityError)) throw err;
        return finish({ ok: false, transport: "caller-identity", blocked: true, status_code: err.statusCode, reason: err.reason, error: `Blocked by caller identity guard: ${err.reason}` }, 2);
      }
      payload = {
        mode: "run", sender: envelope.sender, message: promptText, caller_identity: envelope,
        session: String(args.session ?? "").trim(), idempotency_key: idem, wait: !noWait,
        timeout_sec: Math.max(5, timeoutSec), route_meta: routeMeta,
      };
    }
  }

  const quick = args.health || args.status || noWait || args.dryrun;
  const sshTimeout = quick ? 25 : Math.max(30, timeoutSec + 20);
  const run = await runSsh(payload, {
    timeoutSec: sshTimeout, env,
    onAccepted: (acc) => atomicWrite(args.receiptfile, {
      ok: false, transport: "ssh-api-8642", run_id: acc.run_id, session_id: acc.session_id, status: "running",
    }),
  });
  const accepted = run.accepted;
  const remote = lastJson(run.lines);
  if (payload.mode === "run" && run.spawnFailed && !accepted && !remote && !run.timedOut) {
    // Only this local launcher writes the pre-send marker. Remote JSON is never copied into this file.
    atomicWrite(args.receiptfile, { local_failure: "ssh_spawn_failed", plan_id: args.planid });
    return finish({ ok: false, transport: "ssh-api-8642", error: "Local SSH process could not start" }, 1);
  }
  const transportErr = run.timedOut ? `TimeoutExpired: ssh timed out after ${sshTimeout}s` : run.error ? `${run.error.name}: ${run.error.message}` : null;

  if (transportErr && accepted) {
    return finish({
      ok: false, transport: "ssh-api-8642", run_id: accepted.run_id, session_id: accepted.session_id, status: "running", reply: "",
      elapsed_ms: elapsed(), error: `post_admission_transport_interrupted: ${transportErr}`,
      note: "Run already accepted on Hermes Cloud; check with -Status <run_id> (inbox fallback suppressed to prevent duplicate execution).",
    }, 1);
  }
  if (transportErr) return finish({ ok: false, transport: "ssh-api-8642", elapsed_ms: elapsed(), error: transportErr }, 1);

  if (remote && typeof remote.reply === "string" && remote.reply) {
    const replyHit = checkSensitive(remote.reply);
    if (replyHit) remote.reply = `[redacted by local secret/PHI guard (${replyHit})]`;
  }
  if (args.dryrun) {
    const ok = Boolean(remote?.ok);
    return finish({ ok, mode: "dry-run", transport: "ssh-api-8642", cloud_health: ok ? "ok" : "fail", elapsed_ms: elapsed() }, ok ? 0 : 1);
  }
  if (run.rc !== 0 && accepted) {
    if (remote && typeof remote === "object") return finish({ transport: "ssh-api-8642", elapsed_ms: elapsed(), ...remote }, 1);
    return finish({
      ok: false, transport: "ssh-api-8642", run_id: accepted.run_id, session_id: accepted.session_id, status: "running", reply: "",
      elapsed_ms: elapsed(), error: run.stderr.slice(0, 300) || `ssh exit ${run.rc}`,
      note: "Run already accepted on Hermes Cloud; check with -Status <run_id> (inbox fallback suppressed to prevent duplicate execution).",
    }, 1);
  }
  if (remote && typeof remote === "object") {
    const result = { transport: "ssh-api-8642", elapsed_ms: elapsed(), ...remote };
    if (args.health) {
      result.mode = "health"; result.cloud_health = result.ok ? "ok" : "fail";
      result.ssh_health = result.ok ? "ok" : "fail";
      result.https_health = httpsHealth ? "ok" : "fail";
      if (!httpsHealth) { result.ok = false; result.cloud_health = "fail"; }
    }
    if (result.status === "waiting_for_approval" || (Array.isArray(result.pending_controls) && result.pending_controls.length > 0)) {
      return finish({ ...result, ok: true, needs_approval: true, waiting_for_approval: true, status: "waiting_for_approval" }, 0);
    }
    return finish(result, result.ok ? 0 : 1);
  }
  return finish({ ok: false, transport: "ssh-api-8642", elapsed_ms: elapsed(), error: (run.stderr || `ssh exit ${run.rc}`).slice(0, 400) }, 1);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(`${asciiJson({ ok: false, note: `rejected: ${err.message}` })}\n`);
    process.exit(2);
  }
  const { result, code } = await dispatch(args);
  const text = args.json
    ? asciiJson(result)
    : Object.entries(result).map(([k, v]) => `${k.padEnd(14)} ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n");
  process.stdout.write(`${text}\n`);
  process.exitCode = code;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();

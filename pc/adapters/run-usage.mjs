// B12 (JOSA-1188, plan F11/F82): report each run's token use to Paperclip's own cost ledger.
// After the CLI exits we read usage and model fields from that run's local session files written since the run
// started, then POST one cost event per model. Real money is measured separately by the spend meter, so
// costCents is "0" and costStatus "unpriced". Fails open: nothing here may change an adapter's exit code or output.
// Prompt and response text are not included in cost events or usage logs.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const POST_TIMEOUT_MS = 5000;

const num = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const validSessionId = (id) => typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
const UUID_RE = "([\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12})";
const GLOG_PREFIX = "^[IWEF]\\d{4}\\s+\\d{2}:\\d{2}:\\d{2}\\.\\d+\\s+\\d+\\s+[^\\]\\r\\n]+\\]\\s+";
const AGY_PRINT_CONV_RE = new RegExp(`${GLOG_PREFIX}Print mode:\\s+conversation=${UUID_RE}(?:,|\\s|$)`, "i");
const AGY_CREATED_CONV_RE = new RegExp(`${GLOG_PREFIX}Created conversation ${UUID_RE}(?:\\s|$)`, "i");
const AGY_RESUMED_CONV_RE = new RegExp(`${GLOG_PREFIX}Print mode:\\s+resuming conversation ${UUID_RE}(?:\\s|$)`, "i");
const AGY_STREAM_CONV_RE = new RegExp(`${GLOG_PREFIX}Starting conversation update stream for ${UUID_RE}(?:\\s|$)`, "i");

function listJsonl(root, { match = () => true, maxDepth = 4 } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (entry.name.endsWith(".jsonl") && match(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(root, 0);
  return found;
}

function recentFiles(files, sinceMs) {
  const rows = [];
  for (const file of files) {
    try {
      const st = statSync(file);
      if (st.isFile() && st.mtimeMs >= sinceMs) rows.push({ file, mtimeMs: st.mtimeMs });
    } catch {
      /* skip */
    }
  }
  return rows.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES).map((r) => r.file);
}

// Files over maxBytes are read from the tail only (the newest usage is last); the first line is then partial and dropped.
export function readLines(file, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    if (size > maxBytes) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse(line) {
  if (!line || line.charCodeAt(0) !== 123) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function readAgyLogPrefix(fd, size) {
  const prefix = Buffer.alloc(size);
  if (readSync(fd, prefix, 0, size, 0) !== size) throw new Error("Incomplete agy log prefix");
  return prefix;
}

function agyStartupRecord(line) {
  const match = AGY_PRINT_CONV_RE.exec(line) || AGY_CREATED_CONV_RE.exec(line) || AGY_RESUMED_CONV_RE.exec(line);
  return match?.[0].replace(/[,\s]+$/, "");
}

function digestAgyLogPrefix(prefix) {
  return createHash("sha256").update(prefix).digest("hex");
}

export function snapshotAgyLog(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const log = fstatSync(fd);
    if (!log.isFile() || log.size > MAX_FILE_BYTES) return null;
    const prefix = readAgyLogPrefix(fd, log.size);
    const startupRecords = new Set();
    for (const line of prefix.toString("utf8").split(/\r?\n/)) {
      const record = agyStartupRecord(line);
      if (record) startupRecords.add(record);
    }
    return { size: log.size, digest: digestAgyLogPrefix(prefix), startupRecords };
  } catch (error) {
    return error.code === "ENOENT" ? undefined : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readAgyLogText(file, { before, maxBytes = MAX_LOG_BYTES } = {}) {
  if (!file || before === null || maxBytes <= 0) return "";
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    // A caller log can be rewritten and grow beyond its old size. Only skip a verified prefix.
    const prefixPreserved = before?.size > 0 && size >= before.size &&
      digestAgyLogPrefix(readAgyLogPrefix(fd, before.size)) === before.digest;
    const offset = prefixPreserved ? before.size : 0;
    // A rewrite can retain old startup records even when it changes the prefix.
    const previousStartupRecords = prefixPreserved ? undefined : before?.startupRecords;
    const remaining = size - offset;
    if (remaining <= 0) return "";
    if (remaining <= maxBytes) {
      const buf = Buffer.alloc(remaining);
      readSync(fd, buf, 0, remaining, offset);
      const logText = buf.toString("utf8");
      return previousStartupRecords?.size
        ? logText.split(/\r?\n/).filter((line) => !previousStartupRecords.has(agyStartupRecord(line))).join("\n")
        : logText;
    }
    // Oversized log: scan in chunks up to MAX_FILE_BYTES and retain only glog session/stream metadata lines.
    const end = Math.min(size, offset + MAX_FILE_BYTES);
    const chunkSize = 64 * 1024;
    const buf = Buffer.alloc(chunkSize);
    const kept = [];
    let keptBytes = 0;
    let carry = "";
    const keepLine = (line) => {
      const startup = agyStartupRecord(line);
      if (previousStartupRecords?.has(startup) || (!startup && !AGY_STREAM_CONV_RE.test(line))) return;
      const bytes = Buffer.byteLength(line, "utf8") + 1;
      if (keptBytes + bytes > maxBytes) return;
      kept.push(line);
      keptBytes += bytes;
    };
    for (let pos = offset; pos < end; ) {
      const toRead = Math.min(chunkSize, end - pos);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      const parts = (carry + buf.toString("utf8", 0, n)).split(/\r?\n/);
      carry = parts.pop() ?? "";
      for (const line of parts) keepLine(line);
    }
    if (carry) keepLine(carry);
    return kept.join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function lastFlagValue(args = [], names = []) {
  let found;
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (a === "--") break;
    for (const name of names) {
      if (a === name) {
        if (i + 1 < args.length) {
          found = String(args[i + 1]);
          i += 1;
        }
        break;
      }
      if (a.startsWith(`${name}=`)) {
        found = a.slice(name.length + 1);
        break;
      }
    }
  }
  return found;
}

function hasAnyFlag(args = [], names = []) {
  for (const raw of args) {
    const a = String(raw);
    if (a === "--") break;
    if (names.some((name) => a === name || a.startsWith(`${name}=`))) return true;
  }
  return false;
}

export function agySessionFromArgs(args = []) {
  const explicit = lastFlagValue(args, ["--conversation", "--resume", "-r"]);
  if (explicit !== undefined) return validSessionId(explicit) ? explicit : undefined;
  if (hasAnyFlag(args, ["--continue", "-c"])) return undefined;
  return undefined;
}

// Antigravity CLI (agy) writes glog metadata to --log-file (no prompt or answer text).
// Match only glog-prefixed startup lines; refuse if multiple distinct primary sessions appear.
// When ownLogFile is true (a fresh per-attempt temp file created by run-agy.mjs), subagent streams
// started after the primary session line belong exclusively to this agy process.
export function agySessionFromRun({ logText = "", stdout = "", args = [], ownLogFile = false } = {}) {
  const lines = String(logText || "").split(/\r?\n/);
  const primaryMatches = [];
  const fallbackMatches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const pm = AGY_PRINT_CONV_RE.exec(line);
    if (pm) {
      primaryMatches.push({ id: pm[1], lineIndex: i });
      continue;
    }
    const fb = AGY_CREATED_CONV_RE.exec(line) || AGY_RESUMED_CONV_RE.exec(line);
    if (fb) fallbackMatches.push({ id: fb[1], lineIndex: i });
  }
  const chosen = primaryMatches.length > 0 ? primaryMatches : fallbackMatches;
  if (chosen.length > 0) {
    const unique = new Set(chosen.map((m) => m.id.toLowerCase()));
    if (unique.size !== 1) return { sessionId: undefined, subagentSessionIds: [] };
    const sessionId = chosen[0].id;
    const subagentSessionIds = [];
    if (ownLogFile) {
      const seen = new Set([sessionId.toLowerCase()]);
      for (let i = chosen[0].lineIndex + 1; i < lines.length; i += 1) {
        const sm = AGY_STREAM_CONV_RE.exec(lines[i]);
        if (sm && !seen.has(sm[1].toLowerCase())) {
          seen.add(sm[1].toLowerCase());
          subagentSessionIds.push(sm[1]);
        }
      }
    }
    return { sessionId, subagentSessionIds };
  }
  if (lastFlagValue(args, ["--output-format"]) === "json") {
    const parsed = parse(String(stdout || "").trim());
    if (validSessionId(parsed?.conversation_id)) {
      return { sessionId: parsed.conversation_id, subagentSessionIds: [] };
    }
  }
  return { sessionId: agySessionFromArgs(args), subagentSessionIds: [] };
}

export function codexSessionId({ stdout = "", stderr = "" }, { json = false } = {}) {
  // Keep the CLI's existing output mode. Read only startup metadata, before the prompt and transcript.
  if (json) {
    const started = parse(stdout.slice(0, 8192).split("\n", 1)[0]);
    return started?.type === "thread.started" && validSessionId(started.thread_id) ? started.thread_id : undefined;
  }
  const startup = stripVTControlCharacters(stderr.slice(0, 8192));
  const header = /^OpenAI Codex v[^\r\n]+\r?\n--------\r?\n([\s\S]*?)\r?\n--------(?:\r?\n|$)/m.exec(startup);
  const id = /^session id: ([^\r\n]+)$/m.exec(header?.[1] ?? "")?.[1];
  return validSessionId(id) ? id : undefined;
}

// When the forwarded Claude args choose the session themselves, the adapter does not add its own --session-id, so the
// session to report is the one the args name: --session-id <id>, else --resume/-r <id> (Claude appends the resumed run
// to that session's file; lines before the run start are skipped). --continue, --fork-session without --session-id,
// --from-pr and --teleport name no id up front: report nothing rather than guess.
export function claudeSessionFromArgs(args = []) {
  const valueOf = (names) => {
    for (let i = 0; i < args.length; i += 1) {
      const a = String(args[i]);
      for (const name of names) {
        if (a === name) return args[i + 1];
        if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      }
    }
    return undefined;
  };
  const has = (names) => args.some((a) => names.some((n) => a === n || String(a).startsWith(`${n}=`)));
  const explicit = valueOf(["--session-id"]);
  if (explicit !== undefined) return validSessionId(explicit) ? explicit : undefined;
  if (has(["--continue", "-c", "--fork-session", "--from-pr", "--teleport"])) return undefined;
  const resumed = valueOf(["--resume", "-r"]);
  return validSessionId(resumed) ? resumed : undefined;
}

// Claude Code names a project folder after the working directory with every non-alphanumeric character as "-".
export const claudeProjectSlug = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, "-");

const tsMs = (row, field = "timestamp") => {
  const t = typeof row?.[field] === "string" ? Date.parse(row[field]) : NaN;
  return Number.isFinite(t) ? t : null;
};

// Claude Code: assistant lines carry message.id, message.model, message.usage. A message id can repeat (streamed
// partial lines): count it once, keeping the per-field maximum. Lines stamped before the run start, or without a valid
// timestamp, are skipped, and
// only the selected session and its subagent transcripts (projects/<p>/<id>/subagents/*.jsonl) are read.
export function readClaudeUsage({ sinceMs, env = process.env, home = homedir(), cwd, sessionId, platform = process.platform } = {}) {
  if (!cwd?.trim() || !validSessionId(sessionId)) return [];
  const projects = path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"), "projects");
  let slug = claudeProjectSlug(cwd);
  if (platform === "win32") {
    try {
      const matches = readdirSync(projects, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && entry.name.toLowerCase() === slug.toLowerCase(),
      );
      if (matches.length !== 1) return [];
      slug = matches[0].name;
    } catch {
      return [];
    }
  }
  const root = path.join(projects, slug);
  const files = [path.join(root, `${sessionId}.jsonl`), ...listJsonl(path.join(root, sessionId, "subagents"))];
  const byId = new Map();
  for (const file of recentFiles(files, sinceMs)) {
    for (const line of readLines(file)) {
      const row = parse(line);
      const msg = row?.message;
      const usage = msg?.usage;
      if (!usage || typeof msg.id !== "string" || typeof msg.model !== "string") continue;
      const ts = tsMs(row);
      // A row without a valid timestamp cannot be shown to belong to this run (a resumed session carries older rows).
      if (ts === null || ts < sinceMs) continue;
      const cur = byId.get(msg.id) || { model: msg.model, input: 0, create: 0, read: 0, output: 0 };
      cur.input = Math.max(cur.input, num(usage.input_tokens));
      cur.create = Math.max(cur.create, num(usage.cache_creation_input_tokens));
      cur.read = Math.max(cur.read, num(usage.cache_read_input_tokens));
      cur.output = Math.max(cur.output, num(usage.output_tokens));
      byId.set(msg.id, cur);
    }
  }
  const byModel = new Map();
  for (const m of byId.values()) {
    const t = byModel.get(m.model) || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    t.inputTokens += m.input + m.create;
    t.cachedInputTokens += m.read;
    t.outputTokens += m.output;
    byModel.set(m.model, t);
  }
  return [...byModel].map(([model, t]) => ({ provider: "anthropic", model, ...t }));
}

// Codex: total_token_usage is cumulative for the whole session file, and a resumed session keeps earlier totals.
// Baseline = the last total on a line stamped before the run start; report last total minus baseline (floor 0).
// reasoning_output_tokens is a subset of output_tokens, so it is not added again.
export function readCodexUsage({ sinceMs, env = process.env, home = homedir(), cwd, sessionId, platform = process.platform } = {}) {
  if (!cwd?.trim() || !validSessionId(sessionId)) return [];
  const root = path.join(env.CODEX_HOME?.trim() || path.join(home, ".codex"), "sessions");
  // Windows paths are case-insensitive: compare resolved paths lower-cased there.
  const norm = (p) => (platform === "win32" ? path.win32.resolve(p).toLowerCase() : path.resolve(p));
  const wantCwd = norm(cwd);
  const sessionSuffix = `-${sessionId.toLowerCase()}.jsonl`;
  const files = recentFiles(listJsonl(root, {
    match: (name) => name.startsWith("rollout-") && name.toLowerCase().endsWith(sessionSuffix),
  }), sinceMs);
  if (files.length !== 1) return [];
  let model = "unknown";
  let last = null;
  let base = null;
  let cwdMatch = false;
  for (const line of readLines(files[0])) {
    const row = parse(line);
    if (row?.type === "turn_context") {
      if (typeof row.payload?.model === "string") model = row.payload.model;
      if (typeof row.payload?.cwd === "string") cwdMatch = norm(row.payload.cwd) === wantCwd;
    } else if (row?.type === "event_msg" && row.payload?.type === "token_count") {
      const total = row.payload.info?.total_token_usage;
      if (total && typeof total === "object") {
        last = total;
        const ts = tsMs(row);
        if (ts !== null && ts < sinceMs) base = total;
      }
    }
  }
  if (!last || !cwdMatch) return [];
  const delta = (key) => Math.max(0, num(last[key]) - num(base?.[key]));
  const cachedInputTokens = delta("cached_input_tokens");
  return [{ provider: "openai", model,
    inputTokens: Math.max(0, delta("input_tokens") - cachedInputTokens),
    cachedInputTokens, outputTokens: delta("output_tokens"),
  }];
}

// Antigravity CLI (agy): each conversation writes per-step usage rows to
// <home>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl.
// PLANNER_RESPONSE lines carry created_at (whole-second ISO UTC), model, input_tokens (non-cached),
// cache_read_tokens and output_tokens (which already includes thinking tokens). Deduplicate by step_index
// per file (keeping per-field max) and skip rows stamped before the run start (floored to whole seconds to
// match created_at precision). Only the launched session and any subagents verified from its own log are read.
export function readAgyUsage({ sinceMs, home = homedir(), sessionId, subagentSessionIds = [] } = {}) {
  if (!validSessionId(sessionId)) return [];
  const brain = path.join(home, ".gemini", "antigravity-cli", "brain");
  const ids = [];
  const seenIds = new Set();
  for (const id of [sessionId, ...subagentSessionIds]) {
    if (validSessionId(id) && !seenIds.has(id.toLowerCase())) {
      seenIds.add(id.toLowerCase());
      ids.push(id);
    }
  }
  const files = ids.map((id) => path.join(brain, id, ".system_generated", "logs", "transcript.jsonl"));
  const sinceSecMs = Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) * 1000 : sinceMs;
  const byModel = new Map();
  for (const file of recentFiles(files, sinceSecMs)) {
    const byStep = new Map();
    let fallbackIdx = 0;
    for (const line of readLines(file)) {
      const row = parse(line);
      if (row?.type !== "PLANNER_RESPONSE" || typeof row.model !== "string") continue;
      const model = row.model.trim();
      if (!model) continue;
      if (
        !Number.isFinite(row.input_tokens) &&
        !Number.isFinite(row.cache_read_tokens) &&
        !Number.isFinite(row.output_tokens)
      ) continue;
      const ts = tsMs(row, "created_at");
      if (ts === null || ts < sinceSecMs) continue;
      const key = Number.isInteger(row.step_index) && row.step_index >= 0 ? `s:${row.step_index}` : `l:${fallbackIdx++}`;
      const cur = byStep.get(key) || { model, input: 0, read: 0, output: 0 };
      cur.model = model;
      cur.input = Math.max(cur.input, num(row.input_tokens));
      cur.read = Math.max(cur.read, num(row.cache_read_tokens));
      cur.output = Math.max(cur.output, num(row.output_tokens));
      byStep.set(key, cur);
    }
    for (const s of byStep.values()) {
      const t = byModel.get(s.model) || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      t.inputTokens += s.input;
      t.cachedInputTokens += s.read;
      t.outputTokens += s.output;
      byModel.set(s.model, t);
    }
  }
  return [...byModel].map(([model, t]) => ({ provider: "google", model, ...t }));
}

/**
 * @param {object} o
 * @param {"claude"|"codex"|"agy"} o.kind
 * @param {number} o.startedAtMs run start
 * @param {(route:string, opts:object)=>Promise<{ok:boolean,status:number}>} o.post paperclipFetch-compatible
 * @param {boolean} [o.apiLane] codex ran on the API lane (metered)
 * @param {string} [o.issueId]
 * @param {string} [o.cwd] the run's working directory, required for claude/codex attribution
 * @param {string} [o.sessionId] the launched CLI session ID, required for attribution
 * @param {string[]} [o.subagentSessionIds] optional child conversation IDs launched by an agy run
 */
export async function reportRunUsage({
  kind, startedAtMs, post, env = process.env, home = homedir(), apiLane = false, issueId, cwd, nowMs = Date.now(),
  sessionId, subagentSessionIds = [], timeoutMs = POST_TIMEOUT_MS,
}) {
  try {
    if (String(env.PAPERCLIP_USAGE_REPORT ?? "").trim() === "0") return { sent: 0, skipped: "disabled" };
    const companyId = env.PAPERCLIP_COMPANY_ID?.trim();
    const agentId = env.PAPERCLIP_AGENT_ID?.trim();
    const runId = env.PAPERCLIP_RUN_ID?.trim();
    if (!companyId || !agentId || !runId || !env.PAPERCLIP_API_KEY?.trim() || !env.PAPERCLIP_API_URL?.trim()) {
      return { sent: 0, skipped: "missing_ids" };
    }
    const reader =
      kind === "claude" ? readClaudeUsage : kind === "codex" ? readCodexUsage : kind === "agy" ? readAgyUsage : null;
    if (!reader) return { sent: 0, skipped: "unknown_kind" };
    if (kind !== "agy" && !cwd?.trim()) return { sent: 0, skipped: "missing_cwd" };
    if (!validSessionId(sessionId)) return { sent: 0, skipped: "missing_session" };
    const rows = reader({ sinceMs: startedAtMs, env, home, cwd, sessionId, subagentSessionIds });
    const billingType = kind === "codex" && apiLane ? "metered_api" : "subscription_included";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let sent = 0;
    try {
      for (const row of rows) {
        if (controller.signal.aborted) break;
        if (!row.inputTokens && !row.cachedInputTokens && !row.outputTokens) continue;
        const body = {
          agentId, provider: row.provider, model: row.model, costCents: "0", occurredAt: new Date(nowMs).toISOString(),
          ...(issueId ? { issueId } : {}), heartbeatRunId: runId, billingType, costStatus: "unpriced",
          inputTokens: row.inputTokens, cachedInputTokens: row.cachedInputTokens, outputTokens: row.outputTokens,
          idempotencyKey: `${runId}:${row.model}`,
        };
        const res = await Promise.race([
          post(`/companies/${encodeURIComponent(companyId)}/cost-events`, { method: "POST", body, includeRunId: true, signal: controller.signal }),
          new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve({ ok: false, status: 0 }), { once: true })),
        ]);
        if (res?.ok) sent += 1;
        else process.stderr.write(`[run-usage] cost event not accepted (status ${res?.status ?? 0})\n`);
      }
    } finally {
      clearTimeout(timer);
    }
    return { sent };
  } catch (error) {
    try {
      process.stderr.write(`[run-usage] skipped: ${error?.name || "error"}\n`);
    } catch {
      /* ignore */
    }
    return { sent: 0, skipped: "error" };
  }
}

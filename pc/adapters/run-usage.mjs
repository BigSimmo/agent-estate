// B12 (JOSA-1188, plan F11/F82): report each run's token use to Paperclip's own cost ledger.
// After the CLI exits we read usage and model fields from that run's local session files written since the run
// started, then POST one cost event per model. Real money is measured separately by the spend meter, so
// costCents is "0" and costStatus "unpriced". Fails open: nothing here may change an adapter's exit code or output.
// Prompt and response text are not included in cost events or usage logs.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const POST_TIMEOUT_MS = 5000;

const num = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const validSessionId = (id) => typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);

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

const tsMs = (row) => {
  const t = typeof row?.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
};

// Claude Code: assistant lines carry message.id, message.model, message.usage. A message id can repeat (streamed
// partial lines): count it once, keeping the per-field maximum. Lines stamped before the run start are skipped, and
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
      if (ts !== null && ts < sinceMs) continue;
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

/**
 * @param {object} o
 * @param {"claude"|"codex"|"agy"} o.kind
 * @param {number} o.startedAtMs run start
 * @param {(route:string, opts:object)=>Promise<{ok:boolean,status:number}>} o.post paperclipFetch-compatible
 * @param {boolean} [o.apiLane] codex ran on the API lane (metered)
 * @param {string} [o.issueId]
 * @param {string} [o.cwd] the run's working directory, required for attribution
 * @param {string} [o.sessionId] the launched CLI session ID, required for attribution
 */
export async function reportRunUsage({
  kind, startedAtMs, post, env = process.env, home = homedir(), apiLane = false, issueId, cwd, nowMs = Date.now(),
  sessionId, timeoutMs = POST_TIMEOUT_MS,
}) {
  try {
    if (String(env.PAPERCLIP_USAGE_REPORT ?? "").trim() === "0") return { sent: 0, skipped: "disabled" };
    const companyId = env.PAPERCLIP_COMPANY_ID?.trim();
    const agentId = env.PAPERCLIP_AGENT_ID?.trim();
    const runId = env.PAPERCLIP_RUN_ID?.trim();
    if (!companyId || !agentId || !runId || !env.PAPERCLIP_API_KEY?.trim() || !env.PAPERCLIP_API_URL?.trim()) {
      return { sent: 0, skipped: "missing_ids" };
    }
    if (kind === "agy") {
      // TODO(B12): Antigravity has no documented local usage-file format in this repo. Report nothing rather than guess.
      return { sent: 0, skipped: "agy_unsupported" };
    }
    const reader = kind === "claude" ? readClaudeUsage : kind === "codex" ? readCodexUsage : null;
    if (!reader) return { sent: 0, skipped: "unknown_kind" };
    if (!cwd?.trim()) return { sent: 0, skipped: "missing_cwd" };
    if (!validSessionId(sessionId)) return { sent: 0, skipped: "missing_session" };
    const rows = reader({ sinceMs: startedAtMs, env, home, cwd, sessionId });
    const billingType = kind === "codex" && apiLane ? "metered_api" : "subscription_included";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let sent = 0;
    try {
      for (const row of rows) {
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

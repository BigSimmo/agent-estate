// B12 (JOSA-1188, plan F11/F82): report each run's token use to Paperclip's own cost ledger.
// After the CLI exits we read ONLY usage and model fields from the CLI's local session files written since the run
// started, then POST one cost event per model. Real money is measured separately by the spend meter, so
// costCents is "0" and costStatus "unpriced". Fails open: nothing here may change an adapter's exit code or output.
// Never reads, keeps, logs or sends prompt or response text.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const POST_TIMEOUT_MS = 5000;

const num = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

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

// Claude Code names a project folder after the working directory with every non-alphanumeric character as "-".
export const claudeProjectSlug = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, "-");

const tsMs = (row) => {
  const t = typeof row?.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
};

// Claude Code: assistant lines carry message.id, message.model, message.usage. A message id can repeat (streamed
// partial lines): count it once, keeping the per-field maximum. Lines stamped before the run start are skipped, and
// when the run's working directory is known only that project's folder is read. Subagent transcripts
// (projects/<p>/<id>/subagents/*.jsonl) are included.
export function readClaudeUsage({ sinceMs, env = process.env, home = homedir(), cwd } = {}) {
  const projects = path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"), "projects");
  const root = cwd ? path.join(projects, claudeProjectSlug(cwd)) : projects;
  const byId = new Map();
  for (const file of recentFiles(listJsonl(root, { maxDepth: 3 }), sinceMs)) {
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
export function readCodexUsage({ sinceMs, env = process.env, home = homedir(), cwd, platform = process.platform } = {}) {
  const root = path.join(env.CODEX_HOME?.trim() || path.join(home, ".codex"), "sessions");
  // Windows paths are case-insensitive: compare resolved paths lower-cased there.
  const norm = (p) => (platform === "win32" ? path.win32.resolve(p).toLowerCase() : path.resolve(p));
  const wantCwd = cwd ? norm(String(cwd)) : null;
  const byModel = new Map();
  for (const file of recentFiles(listJsonl(root, { match: (n) => n.startsWith("rollout-"), maxDepth: 4 }), sinceMs)) {
    let model = "unknown";
    let last = null;
    let base = null;
    let cwdMatch = wantCwd === null;
    for (const line of readLines(file)) {
      const row = parse(line);
      if (row?.type === "turn_context") {
        if (typeof row.payload?.model === "string") model = row.payload.model;
        if (wantCwd && typeof row.payload?.cwd === "string" && norm(row.payload.cwd) === wantCwd) cwdMatch = true;
      } else if (row?.type === "event_msg" && row.payload?.type === "token_count") {
        const total = row.payload.info?.total_token_usage;
        if (total && typeof total === "object") {
          last = total;
          const ts = tsMs(row);
          if (ts !== null && ts < sinceMs) base = total;
        }
      }
    }
    if (!last || !cwdMatch) continue;
    const d = (k) => Math.max(0, num(last[k]) - (base ? num(base[k]) : 0));
    const cached = d("cached_input_tokens");
    const t = byModel.get(model) || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    t.inputTokens += Math.max(0, d("input_tokens") - cached); // Codex input_tokens includes the cached part
    t.cachedInputTokens += cached;
    t.outputTokens += d("output_tokens");
    byModel.set(model, t);
  }
  return [...byModel].map(([model, t]) => ({ provider: "openai", model, ...t }));
}

/**
 * @param {object} o
 * @param {"claude"|"codex"|"agy"} o.kind
 * @param {number} o.startedAtMs run start
 * @param {(route:string, opts:object)=>Promise<{ok:boolean,status:number}>} o.post paperclipFetch-compatible
 * @param {boolean} [o.apiLane] codex ran on the API lane (metered)
 * @param {string} [o.issueId]
 * @param {string} [o.cwd] the run's working directory, when known (restricts which session files are read)
 */
export async function reportRunUsage({
  kind, startedAtMs, post, env = process.env, home = homedir(), apiLane = false, issueId, cwd, nowMs = Date.now(),
  timeoutMs = POST_TIMEOUT_MS,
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
    const rows = reader({ sinceMs: startedAtMs, env, home, cwd });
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

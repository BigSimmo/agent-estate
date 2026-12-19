// B12 (JOSA-1188, plan F11/F82): report each run's token use to Paperclip's own cost ledger.
// After the CLI exits we read ONLY usage and model fields from the CLI's local session files written since the run
// started, then POST one cost event per model. Real money is measured separately by the spend meter, so
// costCents is "0" and costStatus "unpriced". Fails open: nothing here may change an adapter's exit code or output.
// Never reads, keeps, logs or sends prompt or response text.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const MAX_FILES = 5;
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
      if (st.isFile() && st.mtimeMs >= sinceMs && st.size <= MAX_FILE_BYTES) rows.push({ file, mtimeMs: st.mtimeMs });
    } catch {
      /* skip */
    }
  }
  return rows.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES).map((r) => r.file);
}

function readLines(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size > MAX_FILE_BYTES) return [];
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    return buf.toString("utf8").split("\n");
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

// Claude Code: assistant lines carry message.id, message.model, message.usage. A message id can repeat; count it once.
export function readClaudeUsage({ sinceMs, env = process.env, home = homedir() } = {}) {
  const root = path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"), "projects");
  const seen = new Set();
  const byModel = new Map();
  for (const file of recentFiles(listJsonl(root, { maxDepth: 2 }), sinceMs)) {
    for (const line of readLines(file)) {
      const row = parse(line);
      const msg = row?.message;
      const usage = msg?.usage;
      if (!usage || typeof msg.id !== "string" || typeof msg.model !== "string" || seen.has(msg.id)) continue;
      seen.add(msg.id);
      const t = byModel.get(msg.model) || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      t.inputTokens += num(usage.input_tokens) + num(usage.cache_creation_input_tokens);
      t.cachedInputTokens += num(usage.cache_read_input_tokens);
      t.outputTokens += num(usage.output_tokens);
      byModel.set(msg.model, t);
    }
  }
  return [...byModel].map(([model, t]) => ({ provider: "anthropic", model, ...t }));
}

// Codex: take the LAST cumulative total in each rollout file; model from turn_context.
export function readCodexUsage({ sinceMs, env = process.env, home = homedir() } = {}) {
  const root = path.join(env.CODEX_HOME?.trim() || path.join(home, ".codex"), "sessions");
  const byModel = new Map();
  for (const file of recentFiles(listJsonl(root, { match: (n) => n.startsWith("rollout-"), maxDepth: 4 }), sinceMs)) {
    let model = "unknown";
    let last = null;
    for (const line of readLines(file)) {
      const row = parse(line);
      if (row?.type === "turn_context" && typeof row.payload?.model === "string") model = row.payload.model;
      else if (row?.type === "event_msg" && row.payload?.type === "token_count") {
        const total = row.payload.info?.total_token_usage;
        if (total && typeof total === "object") last = total;
      }
    }
    if (!last) continue;
    const t = byModel.get(model) || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    const cached = num(last.cached_input_tokens);
    t.inputTokens += Math.max(0, num(last.input_tokens) - cached); // Codex input_tokens includes the cached part
    t.cachedInputTokens += cached;
    t.outputTokens += num(last.output_tokens) + num(last.reasoning_output_tokens);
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
 */
export async function reportRunUsage({
  kind, startedAtMs, post, env = process.env, home = homedir(), apiLane = false, issueId, nowMs = Date.now(),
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
    const rows = reader({ sinceMs: startedAtMs, env, home });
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

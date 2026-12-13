// Re-wakes a Paperclip task that run-openclaw.mjs parked while a long OpenClaw run keeps going.
//
// 13 Dec 2026 (JOSA-499 live test): Paperclip escalates a run that exits 0 and leaves the task in_progress
// ("unchanged_source_state_exhausted" after 2 disposition repairs, ~90 s). So a still-running OpenClaw job now
// parks its task as blocked (owner: the agent itself), and this helper, started detached, wakes it again later.
// Paperclip wakes the assignee on backlog -> todo (in_progress/blocked -> todo does not; sweeper note 12 Dec),
// so the task is bounced blocked -> backlog -> todo. The next wake re-attaches to the same run by its token.
//
// Usage: node openclaw-rewake.mjs --issue <id> --after <seconds> [--pending-file <path>]
// Exits quietly if the task is no longer blocked (someone else moved it) or the pending record is gone.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paperclipFetch } from "./paperclip-run-helper.mjs";

export const REWAKE_DELAY_DEFAULT_SEC = 600;

export function parseRewakeArgs(argv) {
  const out = { issue: "", after: REWAKE_DELAY_DEFAULT_SEC, pendingFile: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--issue") { out.issue = String(next || ""); i += 1; }
    else if (flag === "--after") { const n = Number(next); if (Number.isFinite(n) && n >= 0) out.after = n; i += 1; }
    else if (flag === "--pending-file") { out.pendingFile = String(next || ""); i += 1; }
  }
  return out;
}

/** Decide whether to bounce the task. Only a task still parked as blocked by this flow is woken. */
export function shouldRewake(issue, { pendingFileExists = true } = {}) {
  if (!pendingFileExists) return { wake: false, reason: "pending_record_gone" };
  if (!issue || typeof issue !== "object") return { wake: false, reason: "issue_unreadable" };
  if (issue.status !== "blocked") return { wake: false, reason: `status_${issue.status || "unknown"}` };
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  if (agentId && issue.assigneeAgentId && issue.assigneeAgentId !== agentId) return { wake: false, reason: "reassigned" };
  return { wake: true, reason: "parked_long_run" };
}

export async function rewakeOnce({ issue, pendingFile = "", fetchImpl = paperclipFetch } = {}) {
  const route = `/issues/${encodeURIComponent(issue)}`;
  const current = await fetchImpl(route);
  const decision = shouldRewake(current.ok ? current.body : null, {
    pendingFileExists: pendingFile ? existsSync(pendingFile) : true,
  });
  if (!decision.wake) return { ok: true, woke: false, reason: decision.reason };
  const toBacklog = await fetchImpl(route, { method: "PATCH", body: { status: "backlog" } });
  if (!toBacklog.ok) return { ok: false, woke: false, reason: `backlog_http_${toBacklog.status}` };
  const toTodo = await fetchImpl(route, { method: "PATCH", body: { status: "todo" } });
  if (!toTodo.ok) return { ok: false, woke: false, reason: `todo_http_${toTodo.status}` };
  return { ok: true, woke: true, reason: decision.reason };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isDirectRun) {
  const args = parseRewakeArgs(process.argv.slice(2));
  if (!args.issue) process.exit(2);
  await new Promise((r) => setTimeout(r, args.after * 1000));
  const result = await rewakeOnce({ issue: args.issue, pendingFile: args.pendingFile });
  process.stdout.write(`${JSON.stringify({ wrapper: "openclaw-rewake", issue: args.issue, ...result })}\n`);
  process.exit(result.ok ? 0 : 1);
}

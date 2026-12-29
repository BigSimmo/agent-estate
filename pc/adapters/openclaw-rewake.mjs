// Re-wakes a Paperclip task that run-openclaw.mjs parked while a long OpenClaw run keeps going.
//
// 13 Dec 2026 (JOSA-499 live test): Paperclip escalates a run that exits 0 and leaves the task in_progress
// ("unchanged_source_state_exhausted" after 2 disposition repairs, ~90 s). So a still-running OpenClaw job now
// parks its task as blocked (owner: the agent itself), and this helper, started detached, wakes it again later.
// Paperclip wakes the assignee on backlog -> todo (in_progress/blocked -> todo does not; sweeper note 12 Dec),
// so the task is bounced blocked -> backlog -> todo. The next wake re-attaches to the same run by its token.
//
// Usage: node openclaw-rewake.mjs --issue <id> --after <seconds> --pending-file <path>
// Exits quietly if the task is no longer blocked (someone else moved it) or the pending record is gone.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paperclipFetch } from "./paperclip-run-helper.mjs";

export const REWAKE_DELAY_DEFAULT_SEC = 600;
// run-openclaw.mjs writes exactly this unblock action when it parks a long run; a block with any other
// action (someone re-blocked it for another reason) is never bounced.
export const PENDING_UNBLOCK_ACTION =
  "Long OpenClaw run still working; this agent re-attaches automatically on its next wake. No action needed.";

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

// A backlog task can be a manual deferral. Resume only the exact revision
// returned by this process's successful blocked -> backlog transition.
export function shouldRewake(issue, { agentId = process.env.PAPERCLIP_AGENT_ID?.trim(), bounce } = {}) {
  if (!issue?.id || !agentId || issue.assigneeAgentId !== agentId) return { wake: false, reason: "ownership_unknown" };
  if (issue.blockedByIssueIds?.length) return { wake: false, reason: "dependency" };
  const descriptor = issue.unblockDescriptor;
  const parked = descriptor?.owner?.agentId === agentId && descriptor.action === PENDING_UNBLOCK_ACTION;
  if (bounce) {
    if (issue.status !== "backlog" || bounce.id !== issue.id || bounce.updatedAt !== issue.updatedAt ||
        (descriptor != null && !parked)) return { wake: false, reason: "transition_changed" };
    return { wake: true, reason: "resume_todo_step" };
  }
  if (issue.status !== "blocked" || !parked) return { wake: false, reason: "not_parked" };
  return { wake: true, reason: "parked_long_run" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pendingToken(file, issue) {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    if (record.issueId === issue && record.sessionSlug && typeof record.token === "string") return record.token;
  } catch { /* The run was cleared or its record is unavailable. */ }
  return null;
}

export async function rewakeOnce({ issue, pendingFile, fetchImpl = paperclipFetch, agentId,
    token = pendingToken(pendingFile, issue), delayMs = 5000 } = {}) {
  const route = `/issues/${encodeURIComponent(issue)}`;
  let bounce;
  for (let attempt = 0; ; attempt++) {
    const current = await fetchImpl(route);
    if (!current.ok) {
      if (attempt >= 2) return { ok: false, woke: false, reason: "read_failed" };
    } else {
      if (current.body?.id !== issue || !token || pendingToken(pendingFile, issue) !== token)
        return { ok: true, woke: false, reason: "pending_record_changed" };
      const decision = shouldRewake(current.body, { agentId, bounce });
      if (!decision.wake) return { ok: true, woke: false, reason: decision.reason };
      const status = bounce ? "todo" : "backlog";
      const result = await fetchImpl(route, { method: "PATCH", includeRunId: true, body: { status } });
      if (result.ok) {
        if (bounce) return { ok: true, woke: true, reason: decision.reason };
        bounce = result.body;
        if (bounce?.status !== "backlog" || bounce.id !== issue ||
            !Number.isFinite(Date.parse(bounce.updatedAt)) || bounce.updatedAt === current.body.updatedAt)
          return { ok: false, woke: false, reason: "missing_transition_receipt" };
        attempt = -1;
        continue;
      }
      if (attempt >= 2 || (result.status > 0 && result.status < 500))
        return { ok: false, woke: false, reason: `${status}_http_${result.status}` };
    }
    await sleep(delayMs);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isDirectRun) {
  const args = parseRewakeArgs(process.argv.slice(2));
  if (!args.issue || !args.pendingFile) process.exit(2);
  const token = pendingToken(args.pendingFile, args.issue);
  if (!token) process.exit(0);
  await sleep(args.after * 1000);
  const result = await rewakeOnce({ issue: args.issue, pendingFile: args.pendingFile, token });
  process.stdout.write(`${JSON.stringify({ wrapper: "openclaw-rewake", ...result })}\n`);
  process.exit(result.ok ? 0 : 1);
}

import { existsSync } from "node:fs";
import {
  ownsActiveIssue,
  paperclipFetch,
  parseWrapperArgs,
  postRunComment,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";

const NOTE_MARKER = "[claude-desktop] Interactive MCP seat";
const INTERACTIVE_NOTE =
  "[claude-desktop] Interactive MCP seat — parked in backlog for Josh's next Claude Desktop session (no headless CLI runner; reassign to @claude-cli for unattended Claude execution).";

const parsed = parseWrapperArgs();

if (parsed.helpOnly) {
  process.stdout.write("Usage: node run-claude-desktop.mjs [--check] [--dry-run]\n");
  process.exit(0);
}

if (parsed.checkOnly || parsed.dryRun) {
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrapper: "run-claude-desktop", mode: "interactive_mcp" })}\n`,
  );
  process.exit(0);
}

const startedAt = Date.now();
const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed });
if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
if (!brief.issue?.id) {
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrapper: "run-claude-desktop", skipped: "no_assigned_issue" })}\n`,
  );
  process.exit(0);
}

const route = `/issues/${encodeURIComponent(brief.issue.id)}`;
const current = await paperclipFetch(route);
if (!current.ok || !ownsActiveIssue(current.body)) {
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrapper: "run-claude-desktop", skipped: "issue_not_owned" })}\n`,
  );
  process.exit(0);
}

const cmtsRes = await paperclipFetch(`${route}/comments?order=desc&limit=5`);
const cmts = cmtsRes.ok && Array.isArray(cmtsRes.body) ? cmtsRes.body : [];
const alreadyNoted = cmts.some((c) => String(c?.body || "").includes(NOTE_MARKER));

const patchRes = await paperclipFetch(route, {
  method: "PATCH",
  includeRunId: true,
  body: {
    status: "backlog",
    ...(alreadyNoted ? {} : { comment: INTERACTIVE_NOTE }),
  },
});

if (!patchRes.ok) {
  process.stderr.write(
    `[run-claude-desktop] Could not park issue in backlog (HTTP ${patchRes.status}); preserving assignee.\n`,
  );
  if (!alreadyNoted) {
    await postRunComment(brief.issue.id, INTERACTIVE_NOTE);
  }
}

recordBridgeTelemetry({
  adapter: "run-claude-desktop",
  model: "claude-desktop",
  transport: "interactive_mcp",
  outcome: patchRes.ok ? "parked_backlog" : "backlog_patch_failed",
  exitCode: 0,
  durationMs: Date.now() - startedAt,
  issueIdentifier: brief.issue.identifier || brief.issue.id || null,
  worker: "claude-desktop",
});

process.stdout.write(
  `${JSON.stringify({
    ok: patchRes.ok,
    wrapper: "run-claude-desktop",
    issue: brief.issue.identifier || brief.issue.id,
    status: patchRes.ok ? "backlog" : current.body.status,
  })}\n`,
);
process.exit(0);

import { assignmentCompletionEvidence, assignmentEvidencePlan } from "./paperclip-completion-evidence-josa821.mjs";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  computeRemainingRunTimeoutMs,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  isOwnReviewWake,
  reviewerPreamble,
  paperclipFetch,
  parseWrapperArgs,
  postRunComment,
  recordBridgeTelemetry,
  reportRunResult,
  resolvePaperclipTaskBrief,
  setLongRunMonitor,
} from "./paperclip-run-helper.mjs";
import { defaultLedgerPath, findCoveringApproval, loadUsed, promptPair, recordUsed } from "./owner-approval.mjs";
import { checkHermesApiSpendGuard } from "./codex-api-lane.mjs";

const POWERSHELL_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const DISPATCH_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\dispatch-cloud.ps1";
const ASK_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\ask-cloud.ps1";
const APPROVE_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\approve-cloud.ps1";
const MAX_RELAYED_APPROVALS = 3;

export const CLOUD_WAIT_SECONDS = 780;
export const CLOUD_WRAPPER_TIMEOUT_MS = 850_000;
export const HERMES_CLOUD_MONITOR_NOTES =
  "Hermes Cloud long run still working; re-attach on this wake (no resend).";
export const HERMES_CLOUD_PENDING_UNBLOCK_ACTION =
  "Cloud Hermes run still working; unblock or re-run to collect its result without resending.";
const CLOUD_INBOX_DIR = "C:\\Users\\joshs\\hermes-cloud-inbox";
const INBOX_STALE_MS = 15 * 60_000;

export function resolveCloudRunBudgets({
  startedAt = Date.now(),
  runStartedAtMs = null,
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const serverBudget = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: CLOUD_WRAPPER_TIMEOUT_MS,
    runStartedAtMs,
    env,
    nowMs,
    serverMarginMs: 120_000,
    minTimeoutMs: 60_000,
  });
  const anchorStartMs = Number.isFinite(runStartedAtMs)
    ? runStartedAtMs
    : (() => {
        const parsedEnvStart = Date.parse(String(env?.PAPERCLIP_RUN_STARTED_AT ?? "").trim());
        return Number.isFinite(parsedEnvStart) ? parsedEnvStart : startedAt;
      })();
  const hardDeadlineMs = anchorStartMs + serverBudget.serverCeilingMs - 120_000;
  const remainingHardMs = Math.max(0, hardDeadlineMs - nowMs);
  const dispatchTimeoutMs = Math.min(CLOUD_WRAPPER_TIMEOUT_MS, remainingHardMs);
  const waitSeconds = dispatchTimeoutMs >= 90_000
    ? Math.min(CLOUD_WAIT_SECONDS, Math.max(30, Math.floor((dispatchTimeoutMs - 70_000) / 1000)))
    : 0;
  return {
    hardDeadlineMs,
    remainingHardMs,
    dispatchTimeoutMs,
    waitSeconds,
    preExpired: serverBudget.preExpired || remainingHardMs < 60_000,
  };
}

export function hermesCloudRewakeDelaySeconds(env = process.env) {
  const n = Number(env.PAPERCLIP_HERMES_CLOUD_REWAKE_SEC);
  return Number.isFinite(n) && n >= 30 ? Math.min(Math.round(n), 3600) : 600;
}

export async function parkStillRunningCloudRun({
  issue,
  runId,
  statusLabel = "running",
  routeEnvelope = "",
  wakeReason = "",
  delaySec = hermesCloudRewakeDelaySeconds(),
  now = Date.now(),
  monitorFn = setLongRunMonitor,
  reportFn = reportRunResult,
} = {}) {
  const cleanStatus = String(statusLabel || "running").replace(/[^a-z_]/gi, "") || "running";
  const nextCheckAt = new Date(now + delaySec * 1000).toISOString();
  const baseLine = `[hermes-cloud] Cloud run ${runId} is still running on Hermes Cloud (status ${cleanStatus}).`;
  const monitorText = `${baseLine} Scheduled automatic monitor check at ${nextCheckAt}; not sending it again.`;
  const fallbackText = `${baseLine} Not sending it again: unblock this issue later and the next wake collects this run's result.`;
  const monitorSummary = routeEnvelope ? `${routeEnvelope}\n${monitorText}` : monitorText;
  const fallbackSummary = routeEnvelope ? `${routeEnvelope}\n${fallbackText}` : fallbackText;

  if (!issue?.id) {
    return { ok: false, mode: "no_issue", reason: "no_issue", note: fallbackSummary };
  }

  const monitor = await monitorFn(issue.id, monitorSummary, delaySec, {
    notes: HERMES_CLOUD_MONITOR_NOTES,
    now,
  });
  if (monitor?.ok) {
    process.stderr.write(`[run-hermes-cloud] Long run parked with a Paperclip monitor (next check ${monitor.nextCheckAt}).\n`);
    return { ok: true, mode: "monitor", nextCheckAt: monitor.nextCheckAt, note: monitorSummary };
  }
  if (monitor?.reason === "not_owner") {
    process.stderr.write(`[run-hermes-cloud] Monitor park skipped (${monitor.reason}); leaving issue untouched.\n`);
    return { ok: true, mode: "skipped_not_owner", reason: monitor.reason, note: fallbackSummary };
  }
  process.stderr.write(`[run-hermes-cloud] Monitor park failed (${monitor?.reason || "unknown"}); falling back to blocked.\n`);
  const reported = await reportFn(issue, fallbackSummary, "blocked", {
    wakeReason,
    agentName: "hermes-cloud",
    unblockAction: HERMES_CLOUD_PENDING_UNBLOCK_ACTION,
  });
  return {
    ok: Boolean(reported),
    mode: "blocked",
    reason: monitor?.reason || "monitor_failed",
    note: fallbackSummary,
  };
}

// 13 Dec 2026: the cloud collector stopped taking jobs from the PC inbox (last pickup 12 Dec 10:52 AWST), so every
// inbox fallback waited out its whole budget and the killed run locked its issue. A job left in new\ for over
// 15 minutes means nobody is collecting; say so at once instead of queueing another job that will never be read.
export function staleInboxReason(dir = CLOUD_INBOX_DIR, now = Date.now(), staleMs = INBOX_STALE_MS) {
  let names;
  try { names = readdirSync(join(dir, "new")); } catch { return ""; }
  let oldest = Infinity;
  for (const name of names) {
    if (!/\.md$/i.test(name)) continue;
    try { oldest = Math.min(oldest, statSync(join(dir, "new", name)).mtimeMs); } catch { /* raced with the collector */ }
  }
  if (!Number.isFinite(oldest) || now - oldest < staleMs) return "";
  return `cloud inbox collector is not picking up jobs (oldest waiting job is ${Math.round((now - oldest) / 60_000)} min old)`;
}
const CLOUD_SENDER = "Paperclip (CEO dispatch)";
const POWERSHELL_ARGS = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"];

const LOCAL_SPECIALIST_MARKERS = [
  { worker: "codex", prefix: "[codex]" },
  { worker: "claude-cli", prefix: "[claude-cli]" },
  { worker: "antigravity", prefix: "[antigravity]" },
  { worker: "grokbot", prefix: "[grokbot]" },
  { worker: "hermes-local", prefix: "[hermes-local]" },
  { worker: "openclaw-local", prefix: "[openclaw-local]" },
];

const LOCAL_CODING_HINT_RE =
  /\b(?:psychsift|ward[\s-]*flow|caring[\s-]*contacts|communication|pull\s*request|git\s+diff|unit\s+test|typescript|eslint|refactor|bug\s*fix|worktree|code\s+review|local\s+repo)\b/i;

const CEO_COORDINATION_MARKER_RE =
  /\[(?:notion-agent-dispatch|ceo-plan|ceo-coordination|ceo-dispatch|hermes-cloud-only|keep-on-hermes-cloud)\]|Coding\s*&\s*Estate\s+Controller\s+Task\s+for\s+Hermes\s+Cloud|Authorization\s*&\s*Full\s+Coding\s+Control\s+Scope\s*:/i;

function buildPlanId(slug, issue) {
  const explicit = process.env.PAPERCLIP_CLOUD_PLAN_ID?.trim();
  if (explicit && /^[A-Za-z0-9-]+$/.test(explicit)) {
    return explicit;
  }
  if (issue?.id && Number.isInteger(issue.statusVersion)) {
    return `PAPERCLIP-${issue.id}-${issue.statusVersion}`;
  }
  const cleanSlug =
    String(slug || "dispatch")
      .toUpperCase()
      .replace(/[^A-Z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "DISPATCH";
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = randomBytes(2).toString("hex").toUpperCase();
  return `PAPERCLIP-${cleanSlug}-${stamp}-${rand}`;
}

function detectPriorLocalSpecialist(comments) {
  for (const c of comments) {
    const lines = String(c?.body || "").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^\[HERMES_ROUTE\b/i.test(line)) continue;
      for (const m of LOCAL_SPECIALIST_MARKERS) {
        if (line.startsWith(m.prefix)) {
          return m.worker;
        }
      }
      break;
    }
  }
  return null;
}

function firstMeaningfulParagraph(text) {
  const blocks = String(text || "")
    .split(/\r?\n\s*\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean);
  for (const block of blocks) {
    if (/^Paperclip Task\b/i.test(block)) continue;
    if (/^(?:Recent comments:|Attached documents:)/i.test(block)) break;
    return block;
  }
  return "";
}

export function isCeoCoordinationPrompt(issue, promptText = "") {
  const combined = `${issue?.title || ""}\n${issue?.description || ""}\n${promptText || ""}`;
  return CEO_COORDINATION_MARKER_RE.test(combined);
}

export function extractSpecialistFocusText(issue, promptText = "") {
  const title = String(issue?.title || "").trim();
  const descFirst = firstMeaningfulParagraph(issue?.description || "");
  const firstPara = descFirst || firstMeaningfulParagraph(promptText);
  return [title, firstPara].filter(Boolean).join("\n");
}

export function chooseLocalSpecialist(promptText, comments = [], issue = null) {
  const resumed = detectPriorLocalSpecialist(comments);
  if (resumed) return { worker: resumed, resumed: true };
  const focusText = extractSpecialistFocusText(issue, promptText);
  if (/\bclaude[\s-]*cli\b|\bclaude\s+code\b/i.test(focusText)) {
    return { worker: "claude-cli", resumed: false };
  }
  if (/\bantigravity\b|\bagy\b/i.test(focusText)) {
    return { worker: "antigravity", resumed: false };
  }
  return { worker: "codex", resumed: false };
}

export function shouldAutoRouteLocalCoding(issue, promptText = "") {
  if (process.env.PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE === "1") return false;
  if (!issue?.id) return false;
  if (isCeoCoordinationPrompt(issue, promptText)) return false;
  const desc = String(issue.description || "").trim();
  const focus = desc ? `${issue.title || ""}\n${desc}` : extractSpecialistFocusText(issue, promptText);
  return LOCAL_CODING_HINT_RE.test(focus);
}

export async function tryRouteLocalCodingSpecialist({ issue, prompt, comments }) {
  if (!shouldAutoRouteLocalCoding(issue, prompt)) return null;
  const companyId = process.env.PAPERCLIP_COMPANY_ID?.trim() || issue.companyId;
  if (!companyId) return null;

  const { worker, resumed } = chooseLocalSpecialist(prompt, comments, issue);
  const agentsRes = await paperclipFetch(`/companies/${encodeURIComponent(companyId)}/agents`);
  if (!agentsRes.ok || !Array.isArray(agentsRes.body)) return null;
  const target = agentsRes.body.find((a) => String(a?.name || "").toLowerCase() === worker);
  if (!target?.id) return null;

  // Post the routing comment BEFORE the reassignment PATCH because reassigning an
  // agent's own active issue triggers heartbeat.cancelRun(issue_reassigned) on
  // the parent run; Paperclip wakes the new assignee natively on assignment.
  await postRunComment(
    issue.id,
    `[hermes-cloud] Routing local coding subtask to ${worker}${resumed ? " (resuming prior worker)" : ""} without Cloud Hermes round-trip.`,
  );

  const patchRes = await paperclipFetch(`/issues/${encodeURIComponent(issue.id)}`, {
    method: "PATCH",
    body: { assigneeAgentId: target.id, status: "todo" },
    includeRunId: true,
  });
  if (!patchRes.ok) {
    return { failed: true, worker, status: patchRes.status };
  }

  return { worker, resumed };
}

function cloudArgs(file, planId, session, receiptFile = "", routeOpts = null, waitSeconds = CLOUD_WAIT_SECONDS) {
  const extraRoute = [];
  if (routeOpts?.correlationId) {
    extraRoute.push("-CorrelationId", routeOpts.correlationId);
    extraRoute.push("-RouteHops", String(routeOpts.hops ?? 0));
    if (Array.isArray(routeOpts.visited) && routeOpts.visited.length > 0) {
      extraRoute.push("-RouteVisited", routeOpts.visited.join(","));
    }
    extraRoute.push("-RouteMode", routeOpts.mode || "dispatch");
  }
  return [
    ...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-From", CLOUD_SENDER,
    "-PlanId", planId, "-Session", session, "-File", file, "-Wait", "-Json",
    "-TimeoutSec", String(waitSeconds), "-NoFallback",
    ...(receiptFile ? ["-ReceiptFile", receiptFile] : []),
    ...extraRoute,
  ];
}

function parseReceipt(stdout) {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}

export function isAckOnlyIssue(issue) {
  const text = `${issue?.title ?? ""}\n${issue?.description ?? ""}`;
  return /^[ \t]*(?:#+[ \t]+)?(?:\[ack[- ]only\]|ack[- ]only\b|(?:this is an? |mode:[ \t]*)ack[- ]only\b|(?:reply|respond) (?:with )?(?:an? )?(?:ack|acknowledg(?:e)?ment) only\b)/im.test(text);
}

export function cloudWorkResult({ issue, reply, receipt, acceptedRunId, planId, useApi, completed }) {
  const correlated = completed && useApi && acceptedRunId && receipt?.run_id === acceptedRunId &&
    (receipt.plan_id == null || receipt.plan_id === planId);
  const blocked = /(?:\b(?:remains? blocked|still blocked|has not recovered|keep (?:the |this )?issue open)\b|^\s*(?:status\s*:\s*)?blocked\b)/im.test(reply);
  const proof = correlated && issue && !blocked && !isAckOnlyIssue(issue) && !hasSensitiveContent(reply).blocked
    ? assignmentCompletionEvidence(reply, issue) : undefined;
  const detail = reply.replace(/\[proof\]/gi, "[receipt]").slice(0, 2600);
  return { proof, detail, disposition: proof ? "done" : undefined };
}

function successfulReceipt(receipt) {
  return receipt?.ok === true &&
    ["completed", "succeeded", "done"].includes(receipt.status) &&
    /^[a-z0-9_-]{1,100}$/i.test(receipt.run_id ?? "") &&
    typeof receipt.reply === "string" && receipt.reply.trim() !== "";
}

function recheckableCloudRunId(receipt) {
  const runId = receipt?.run_id;
  if (typeof runId !== "string" || !/^run_[a-f0-9]{32}$/i.test(runId)) return null;
  const status = receipt.status;
  if (["failed", "cancelled", "canceled", "denied", "aborted"].includes(status)) return null;
  return runId;
}

// 14 Dec 2026 (JOSA-546): a cloud run can outlast this wrapper's wait (6-8 min jobs). We then leave a "still running"
// marker naming the run, and the next wake collects that run's result instead of sending the same plan again.
const STILL_RUNNING_RE = /^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) is still running/im;
const RESULT_RE = /^\[hermes-cloud\] Cloud run run_[a-f0-9]{32} returned a result/im;
// Only this agent's own comments count (newest first), so a pasted marker cannot redirect the collection.
export function pendingCloudRunFromComments(comments, agentId = process.env.PAPERCLIP_AGENT_ID?.trim() || "") {
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!agentId || c?.authorAgentId !== agentId) continue;
    const body = String(c?.body ?? "");
    if (RESULT_RE.test(body)) return null;
    const m = body.match(STILL_RUNNING_RE);
    if (m) return m[1];
  }
  return null;
}

// The pending approval event of a run that is waiting (Hermes run status carries it as `approval`).
export function pendingApproval(receipt) {
  if (receipt?.status !== "waiting_for_approval") return null;
  const ev = receipt.approval || receipt.pending_approval || null;
  return ev && typeof ev === "object" ? ev : null;
}

// One line for the issue: what the run is waiting for, and how Josh approves it from his Claude chat.
export function waitingNote(event, issueIdentifier, reason) {
  const pair = promptPair(event);
  const what = pair ? `the MCP tool ${pair}` : "an approval prompt that is not an MCP tool call (not relayable; ask in a Claude chat)";
  const how = pair
    ? ` To approve it, Josh says yes in his Claude chat, which adds a comment on this issue as Josh:\n` +
      `[JOSH-APPROVAL v1]\nplan: ${issueIdentifier || "<issue id>"}\nallow: ${pair}\nscope: <one line>\n` +
      `words: "<Josh's exact words>"\nsaid_in: <app, project, thread>\nsaid_at: <ISO time +08:00>\n` +
      "and then re-runs this issue."
    : "";
  return ` It is waiting for Josh's approval for ${what}${reason ? ` (${reason})` : ""}.${how}`;
}

async function main() {
  const parsed = parseWrapperArgs();

  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-hermes-cloud.mjs [--prompt TEXT] [--check] [--dry-run]\n");
    process.exit(0);
  }

  const dispatchAvailable = existsSync(DISPATCH_CLOUD_SCRIPT);
  const fallbackAvailable = existsSync(ASK_CLOUD_SCRIPT);

  if (parsed.checkOnly) {
    const ok = existsSync(POWERSHELL_EXE) && (dispatchAvailable || fallbackAvailable);
    process.stdout.write(`${JSON.stringify({
      ok,
      wrapper: "run-hermes-cloud",
      preferredTransport: dispatchAvailable ? "dispatch-cloud.ps1" : "ask-cloud.ps1",
      dispatchCloudPresent: dispatchAvailable,
      fallbackScriptPath: ASK_CLOUD_SCRIPT,
    })}\n`);
    process.exit(ok ? 0 : 127);
  }

  if (parsed.dryRun) {
    const res = await execChecked({
      executable: POWERSHELL_EXE,
      args: cloudArgs("<task-file>", "PAPERCLIP-DRY-RUN", parsed.session || "paperclip"),
      defaultTimeoutMs: CLOUD_WRAPPER_TIMEOUT_MS,
      dryRun: true,
      dryRunMeta: { wrapper: "run-hermes-cloud", preferredTransport: "dispatch-cloud.ps1" },
    });
    process.exit(res.exitCode);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed });
  let prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-hermes-cloud", skipped: "no_assigned_issue" })}\n`);
    process.exit(0);
  }

  const reviewWake = Boolean(brief.issue && isOwnReviewWake(brief.issue, brief.wakeReason));
  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !reviewWake && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-hermes-cloud","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }
  if (reviewWake) prompt = `${reviewerPreamble(brief.issue)}\n\n${prompt}`;

  const guard = hasSensitiveContent(prompt);
  if (guard.blocked) {
    process.stderr.write(`[run-hermes-cloud] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-hermes-cloud",
      model: "hermes-cloud",
      transport: "guard",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-cloud",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[hermes-cloud] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "hermes-cloud",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-hermes-cloud] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-hermes-cloud",
      model: "hermes-cloud",
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-cloud",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[hermes-cloud] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  // Hermes Cloud API lane spend guard (josh 20 Dec 2026, US$200 cap). Fails closed; unset PAPERCLIP_HERMES_API_LANE to undo.
  const apiGuard = checkHermesApiSpendGuard({ env: process.env });
  if (!apiGuard.allowed) {
    process.stderr.write(`[run-hermes-cloud] Blocked by OpenAI API spend guard: ${apiGuard.reason}\n`);
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[hermes-cloud] Dispatch paused by the OpenAI API spend guard (${apiGuard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  // Route local coding subtasks directly to local specialists (resuming prior worker on follow-ups),
  // unless this wake is an @mention reply where ownership/status should stay untouched.
  const recentComments =
    brief.issue?.id && !isMentionWakeReason(brief.wakeReason)
      ? await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=10`)
      : null;
  const routed = !isMentionWakeReason(brief.wakeReason)
    ? await tryRouteLocalCodingSpecialist({
        issue: brief.issue,
        prompt,
        comments: Array.isArray(recentComments?.body) ? recentComments.body : [],
      })
    : null;
  if (routed?.failed) {
    process.stderr.write(`[run-hermes-cloud] Failed to reroute local specialist ${routed.worker} (HTTP ${routed.status}).\n`);
    process.exit(1);
  }
  if (routed) {
    recordBridgeTelemetry({
      adapter: "run-hermes-cloud",
      model: "local-specialist",
      transport: "paperclip-direct-route",
      outcome: routed.resumed ? "resumed_local_specialist" : "routed_local_specialist",
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: routed.worker,
    });
    process.stdout.write(
      `${JSON.stringify({ ok: true, wrapper: "run-hermes-cloud", routedTo: routed.worker, resumed: routed.resumed })}\n`,
    );
    process.exit(0);
  }

  const planId = buildPlanId(brief.sessionSlug, brief.issue);
  const {
    PAPERCLIP_API_KEY: _runKey,
    HERMES_ROUTE_HOPS: _rHops,
    HERMES_ROUTE_VISITED: _rVisited,
    HERMES_ROUTE_MODE: _rMode,
    ...cloudEnv
  } = process.env;
  const plan = brief.issue && !reviewWake ? assignmentEvidencePlan(brief.issue) : null;
  const instructions = !plan ? "" :
    "Only for verified work fulfilling the entire assignment, end a standalone [PROOF] command=... exit_code=0 or verified_at=... line with scope=assignment. Never use a dispatch receipt, acknowledgement or preflight. " +
    (plan.criteria.length > 1 ? "Provide one distinct verification command per criterion, with assignment_sha256=" + plan.digest + " criterion=N before scope=assignment for each numbered criterion. " + "Criteria count " + plan.criteria.length + "\n" : "");
  const handoff = brief.issue
    ? "Return the result and evidence in this reply. The local adapter owns the Paperclip issue update. " + instructions +
      "Do not post comments, wake agents, or change this Paperclip issue through another route.\n\n" + prompt
    : prompt;

  const initialBudgets = resolveCloudRunBudgets({
    startedAt,
    runStartedAtMs: brief.runStartedAtMs,
  });
  const hardDeadlineMs = initialBudgets.hardDeadlineMs;

  // Check connectivity before dispatch so the inbox fallback is used only when
  // this invocation has not submitted work. An uncertain submit is reconciled.
  // 13 Dec 2026: under 100% CPU one 25 s health check timed out while the API itself was fine (it answers in
  // about 2 s when the PC is not starved), sending work to the inbox fallback. Try twice before falling back.
  let useApi = false;
  for (const healthTimeoutMs of dispatchAvailable ? [25_000, 45_000] : []) {
    if (Date.now() + healthTimeoutMs + 15_000 > hardDeadlineMs) break;
    const preflight = await execChecked({
      executable: POWERSHELL_EXE,
      args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Health", "-Json"],
      env: cloudEnv,
      defaultTimeoutMs: healthTimeoutMs,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    });
    useApi = preflight?.exitCode === 0 && parseReceipt(preflight.stdout)?.ok === true;
    if (useApi) break;
  }
  const inboxStale = useApi ? "" : staleInboxReason();

  // Collect an earlier run that was still running when its wrapper stopped waiting, rather than send the plan again.
  let pendingRunId = null;
  if (useApi && brief.issue?.id) {
    const recent = await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=20`);
    pendingRunId = recent?.ok ? pendingCloudRunFromComments(recent.body) : null;
  }
  let collectedReceipt = null;
  if (pendingRunId) {
    const observed = await execChecked({
      executable: POWERSHELL_EXE,
      args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Status", pendingRunId, "-Json"],
      env: cloudEnv,
      defaultTimeoutMs: 30_000,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    });
    const status = parseReceipt(observed.stdout);
    const read = observed.exitCode === 0 && status?.run_id === pendingRunId;
    if (read && (successfulReceipt(status) || recheckableCloudRunId(status))) {
      collectedReceipt = { res: observed, receipt: status };
    } else if (!read && status?.http !== 404) {
      // Only a terminal status or an authoritative not-found allows a new send. A failed read proves nothing about
      // the earlier run, so keep its marker, mark the issue blocked and send nothing.
      const why = observed.timedOut ? "timed out" : `exit ${observed.exitCode}`;
      const reported = await reportRunResult(
        brief.issue,
        `[hermes-cloud] Could not read the status of Cloud run ${pendingRunId} (${why}). Not sending it again: ` +
          "unblock this issue later to retry the check.",
        "blocked",
        { wakeReason: brief.wakeReason },
      );
      recordBridgeTelemetry({
        adapter: "run-hermes-cloud",
        model: "hermes-cloud",
        transport: "ssh-api-8642",
        outcome: "pending_unverified",
        exitCode: reported ? 0 : 1,
        durationMs: Date.now() - startedAt,
        issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
        worker: "hermes-cloud",
      });
      process.exit(reported ? 0 : 1);
    }
  }

  const cloudRouteOpts = route.routePresent
    ? {
        correlationId: route.preState.correlationId,
        hops: route.preState.hops,
        visited: route.preState.visited,
        mode: "dispatch",
      }
    : null;

  let res = collectedReceipt?.res;
  let receipt = collectedReceipt?.receipt;
  const dispatchBudgets = resolveCloudRunBudgets({
    startedAt,
    runStartedAtMs: brief.runStartedAtMs,
  });
  if (collectedReceipt) {
    // Nothing sent: we only read the earlier run (completed, or still running and re-checked below).
  } else if (useApi) {
    if (dispatchBudgets.waitSeconds > 0 && dispatchBudgets.dispatchTimeoutMs >= 90_000) {
      const taskDir = mkdtempSync(join(tmpdir(), "paperclip-cloud-"));
      try {
        const taskFile = join(taskDir, "prompt.txt");
        const receiptFile = join(taskDir, "receipt.json");
        writeFileSync(taskFile, handoff, "utf8");
        res = await execChecked({
          executable: POWERSHELL_EXE,
          args: cloudArgs(taskFile, planId, brief.sessionSlug, receiptFile, cloudRouteOpts, dispatchBudgets.waitSeconds),
          env: cloudEnv,
          defaultTimeoutMs: dispatchBudgets.dispatchTimeoutMs,
          allowEnvTimeoutOverride: false,
          streamOutput: false,
        });
        receipt = parseReceipt(res.stdout);
        if (!receipt && existsSync(receiptFile)) {
          try {
            receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
          } catch {
            receipt = null;
          }
        }
      } finally {
        rmSync(taskDir, { recursive: true, force: true });
      }
    } else {
      res = {
        exitCode: 124,
        stdout: "",
        stderr: "[run-hermes-cloud] Remaining server run budget below minimum dispatch margin.",
        timedOut: true,
      };
    }
  } else if (fallbackAvailable && !inboxStale) {
    // 13 Dec 2026: under 100% CPU the preflight and this fallback together ran past Paperclip's timeout and the
    // killed run locked its issue. Give the fallback only what is left of the wrapper budget (whole minutes for
    // ask-cloud, plus a short margin for the process kill), never more than the old 7 min / 445 s.
    const remainingMs = Math.min(startedAt + CLOUD_WRAPPER_TIMEOUT_MS, hardDeadlineMs) - Date.now();
    const fallbackMs = Math.min(445_000, remainingMs - 30_000);
    if (fallbackMs >= 90_000) {
      const fallbackMin = Math.max(1, Math.min(7, Math.floor((fallbackMs - 25_000) / 60_000)));
      res = await execChecked({
        executable: POWERSHELL_EXE,
        args: [
          ...POWERSHELL_ARGS, ASK_CLOUD_SCRIPT, "-From", CLOUD_SENDER,
          "-PlanId", planId, "-Task", handoff, "-Wait", "-TimeoutMin", String(fallbackMin),
        ],
        env: cloudEnv,
        defaultTimeoutMs: fallbackMs,
        allowEnvTimeoutOverride: false,
        streamOutput: false,
      });
    }
  }

  // 14 Dec 2026: the PC dispatch guard (_dispatch-cloud-api.py) refuses some briefs that pass the check above,
  // because it reads the full handoff (with comments) and its own list. Say so plainly instead of the generic
  // "did not return a verified result". The filter itself is unchanged: nothing more or less is blocked.
  if (useApi && receipt?.transport === "guard" && receipt?.blocked) {
    const why = String(receipt.reason || "sensitive_marker").replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "sensitive_marker";
    process.stderr.write(`[run-hermes-cloud] PC dispatch guard refused the brief: ${why}\n`);
    // Mark the issue blocked and exit 0 once reported, like the normal failure path: a failed (non-zero) run
    // locks the issue (legacy_execution_requires_reconciliation), which would stop the reworded re-dispatch.
    const reported = brief.issue?.id
      ? await reportRunResult(
          brief.issue,
          `[hermes-cloud] Dispatch blocked by the PC dispatch guard (${why}): the brief or its recent comments contain a patient-identifier or secret term. Nothing was sent. Reword without it (comments included) and re-dispatch.`,
          "blocked",
          { wakeReason: brief.wakeReason },
        )
      : false;
    const exitCode = reported ? 0 : 2;
    recordBridgeTelemetry({
      adapter: "run-hermes-cloud",
      model: "hermes-cloud",
      transport: "dispatch-guard",
      outcome: `blocked_${why}`,
      exitCode,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-cloud",
    });
    process.exit(exitCode);
  }

  const transport = useApi ? "ssh-api-8642" : "inbox-fallback";
  const acceptedRunId = useApi ? recheckableCloudRunId(receipt) : null;
  let relayed = 0;
  let relayRefusal = "";
  // Josh's approval relayed from his Claude chat (13 Dec 2026): answer a waiting MCP prompt once when a comment he
  // wrote on this issue covers it. Hermes's own prompt timeout still applies, so this happens while we are polling.
  const relayIfCovered = async () => {
    const event = pendingApproval(receipt);
    if (!event || !acceptedRunId || !brief.issue?.id || relayed >= MAX_RELAYED_APPROVALS) return false;
    const list = await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=50`);
    const ledger = defaultLedgerPath();
    const found = findCoveringApproval(Array.isArray(list?.body) ? list.body : [], {
      issueId: brief.issue.id, issueIdentifier: brief.issue.identifier, event, used: loadUsed(ledger),
    });
    if (!found.ok) { relayRefusal = found.reason; return false; }
    const requestId = typeof event.request_id === "string" ? event.request_id : "";
    const answer = await execChecked({
      executable: POWERSHELL_EXE,
      args: [...POWERSHELL_ARGS, APPROVE_CLOUD_SCRIPT, "-RunId", acceptedRunId, "-Choice", "once",
        ...(requestId ? ["-RequestId", requestId] : []), "-From", "claude-chat-relay",
        "-Words", found.approval.words.slice(0, 300), "-Json"],
      env: cloudEnv,
      defaultTimeoutMs: 30_000,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    });
    const ok = answer.exitCode === 0 && parseReceipt(answer.stdout)?.ok !== false;
    recordUsed(ledger, { comment_id: found.approval.commentId, pair: found.pair, run_id: acceptedRunId,
      issue: brief.issue.identifier || brief.issue.id, ok, used_at: new Date().toISOString() });
    if (!ok) { relayRefusal = `approve-cloud exit ${answer.exitCode}`; return false; }
    relayed += 1;
    return true;
  };
  if (pendingApproval(receipt)) await relayIfCovered();
  if (acceptedRunId && (res?.exitCode !== 0 || !successfulReceipt(receipt))) {
    // A wait failure can leave a live cloud run. Read only that run rather than send again.
    const deadline = Math.min(Date.now() + (relayed ? 240_000 : 45_000), startedAt + CLOUD_WRAPPER_TIMEOUT_MS, hardDeadlineMs);
    for (let attempt = 0; attempt < (relayed ? 60 : 3) && Date.now() < deadline; attempt += 1) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.min(4000, Math.max(0, deadline - Date.now()))));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const observed = await execChecked({
        executable: POWERSHELL_EXE,
        args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Status", acceptedRunId, "-Json"],
        env: cloudEnv,
        defaultTimeoutMs: Math.min(15_000, remaining),
        allowEnvTimeoutOverride: false,
        streamOutput: false,
      });
      const reconciled = parseReceipt(observed.stdout);
      if (observed.exitCode !== 0 || reconciled?.run_id !== acceptedRunId) continue;
      receipt = reconciled;
      if (successfulReceipt(receipt)) {
        res = observed;
        break;
      }
      if (!recheckableCloudRunId(receipt)) break;
      if (pendingApproval(receipt) && !(await relayIfCovered())) break;
    }
  }
  const reply = (useApi ? String(receipt?.reply || "") : String(res?.stdout || "")).trim();
  const completed = res?.exitCode === 0 && (useApi ? successfulReceipt(receipt) : Boolean(reply));
  const runId = /^[a-z0-9_-]{1,100}$/i.test(receipt?.run_id || "") ? receipt.run_id : null;
  const reference = runId ? `Cloud run ${runId}` : `Plan ${planId}`;
  // Accepted, not failed, not waiting on Josh, and not finished: the run outlived our wait.
  const stillRunning = !completed && useApi && /^run_[a-f0-9]{32}$/i.test(runId || "") &&
    Boolean(recheckableCloudRunId(receipt)) && receipt?.status !== "waiting_for_approval";
  if (stillRunning) {
    const parked = await parkStillRunningCloudRun({
      issue: brief.issue,
      runId,
      statusLabel: receipt?.status || "running",
      routeEnvelope: route.routePresent && route.envelope ? route.envelope : "",
      wakeReason: brief.wakeReason,
    });
    recordBridgeTelemetry({
      adapter: "run-hermes-cloud",
      model: "hermes-cloud",
      transport,
      outcome: "still_running",
      exitCode: parked.ok ? 0 : 1,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-cloud",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    const outLine = brief.issue ? parked.note.split("\n", 1)[0] : parked.note;
    const sanitizedOut = hasSensitiveContent(outLine).blocked
      ? "[hermes-cloud] Cloud result redacted by the secret/PHI guard."
      : outLine;
    process.stdout.write(`${sanitizedOut}\n`);
    process.exit(parked.ok ? 0 : 1);
  }
  const diagnostic = receipt?.status === "waiting_for_approval"
    ? ` (waiting for approval).${waitingNote(pendingApproval(receipt), brief.issue?.identifier, relayRefusal)}`
    : Number.isInteger(receipt?.http)
      ? ` (HTTP ${receipt.http})`
      : inboxStale ? ` (not sent: the API health check failed twice and the ${inboxStale})`
      : res?.timedOut ? " (wait deadline reached)" : "";
  const outcome = cloudWorkResult({ issue: brief.issue, reply, receipt, acceptedRunId, planId, useApi, completed });
  const note = completed
    ? `[hermes-cloud] ${reference} returned a result via ${transport} (${outcome.proof ? "work evidence" : "diagnostic only"})${relayed ? ` (${relayed} approval(s) relayed from Josh's Claude chat)` : ""}:\n` +
      (outcome.proof ? outcome.proof + "\n" : "") + outcome.detail
    : `[hermes-cloud] ${reference} did not return a verified result via ${transport}${diagnostic}${diagnostic.endsWith(".") ? "" : "."} ` +
      "Check the existing run or inbox receipt before dispatching again.";
  // An unsuccessful transport may still have admitted work. Stop automatic
  // retries on owned issues and leave the handle for reconciliation.
  // A stale inbox skipped dispatch on purpose: record the outage as blocked (exit 0) rather than leave the run
  // failed, which would lock the issue for reconciliation.
  const reportedNote = route.routePresent && route.envelope ? `${route.envelope}\n${note}` : note;
  const disposition = completed ? (outcome.proof && reportedNote.length <= 4000 && !hasSensitiveContent(reportedNote).blocked ? outcome.disposition : undefined) : (res || inboxStale) ? "blocked" : undefined;
  const reported = await reportRunResult(brief.issue, reportedNote, disposition, { wakeReason: brief.wakeReason });

  recordBridgeTelemetry({
    adapter: "run-hermes-cloud",
    model: "hermes-cloud",
    transport,
    outcome: completed ? (pendingRunId ? "collected" : "completed") : stillRunning ? "still_running" : res?.timedOut ? "timed_out" : "unverified",
    exitCode: completed ? 0 : 1,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "hermes-cloud",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });

  const output = brief.issue ? note.split("\n", 1)[0] : note;
  const sanitized = hasSensitiveContent(output).blocked
    ? "[hermes-cloud] Cloud result redacted by the secret/PHI guard."
    : output;
  process.stdout.write(`${sanitized}\n`);
  process.exit((completed && (!brief.issue || reported)) || (brief.issue && disposition === "blocked" && reported) ? 0 : 1);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

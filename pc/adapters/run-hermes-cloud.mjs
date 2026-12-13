import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  completionProof,
  execChecked,
  hasSensitiveContent,
  isAckOnlyIssue,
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
  withoutCompletionProof,
} from "./paperclip-run-helper.mjs";
import { defaultLedgerPath, findCoveringApproval, loadUsed, promptPair, recordUsed } from "./owner-approval.mjs";

const POWERSHELL_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const DISPATCH_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\dispatch-cloud.ps1";
const ASK_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\ask-cloud.ps1";
const APPROVE_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\approve-cloud.ps1";
const MAX_RELAYED_APPROVALS = 3;

const CLOUD_WAIT_SECONDS = 450;
const CLOUD_WRAPPER_TIMEOUT_MS = 505_000;
const CLOUD_INBOX_DIR = "C:\\Users\\joshs\\hermes-cloud-inbox";
const INBOX_STALE_MS = 15 * 60_000;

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

function cloudArgs(file, planId, session, receiptFile = "", routeOpts = null) {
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
    "-TimeoutSec", String(CLOUD_WAIT_SECONDS), "-NoFallback",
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

// A successful launcher/receipt only says Cloud returned. Only a reply from the
// accepted API run can carry work proof; a fallback text receipt cannot.
export async function reportCloudResult(brief, {
  res, receipt, useApi, acceptedRunId, planId, inboxStale, relayRefusal, relayed, envelope,
}) {
  const transport = useApi ? "ssh-api-8642" : "inbox-fallback";
  const reply = (useApi ? String(receipt?.reply || "") : String(res?.stdout || "")).trim();
  const received = res?.exitCode === 0 && !res.timedOut && (useApi ? successfulReceipt(receipt) : Boolean(reply));
  const correlated = useApi && acceptedRunId && receipt?.run_id === acceptedRunId &&
    (receipt.plan_id == null || receipt.plan_id === planId);
  const evidence = received && correlated && !isAckOnlyIssue(brief.issue) && completionProof(reply);
  const reference = acceptedRunId ? `Cloud run ${acceptedRunId}` : `Plan ${planId}`;
  const diagnostic = receipt?.status === "waiting_for_approval"
    ? ` (waiting for approval).${waitingNote(pendingApproval(receipt), brief.issue?.identifier, relayRefusal)}`
    : Number.isInteger(receipt?.http)
      ? ` (HTTP ${receipt.http})`
      : inboxStale ? ` (not sent: the API health check failed twice and the ${inboxStale})`
      : res?.timedOut ? " (wait deadline reached)" : "";
  const pending = !received && correlated && recheckableCloudRunId(receipt) &&
    ['running','queued','pending','accepted'].includes(receipt.status);
  const note = received
    ? `[hermes-cloud] ${reference} returned ${evidence ? "work evidence" : "a diagnostic receipt (not task completion)"} via ${transport}` +
      `${relayed ? ` (${relayed} approval(s) relayed from Josh's Claude chat)` : ""}:\n` +
      (evidence ? reply : useApi && !correlated ? "The receipt could not be correlated to this dispatch." : withoutCompletionProof(reply).slice(0, 3000))
    : pending ? `[hermes-cloud] ${reference} is still running on Hermes Cloud. Collect the existing run before retrying.`
    : `[hermes-cloud] ${reference} did not return a verified result via ${transport}${diagnostic}${diagnostic.endsWith(".") ? "" : "."} ` +
      "Check the existing run or inbox receipt before dispatching again.";
  // An unsuccessful dispatch may still have admitted work. Park it without
  // redispatch; a usable but non-final reply is comment-only.
  const disposition = received ? (evidence ? "done" : undefined) : (res || inboxStale) ? "blocked" : undefined;
  const reported = await reportRunResult(brief.issue, envelope ? `${envelope}\n${note}` : note, disposition, {
    wakeReason: brief.wakeReason,
    agentName: "hermes-cloud",
    inlineProofOnly: true,
    suppressFallbackComment: true,
  });
  const exitCode = (received && (!brief.issue || reported)) || (brief.issue && disposition === "blocked" && reported) ? 0 : 1;
  return { note, transport, reported, exitCode, outcome: received ? "result_received" : res?.timedOut ? "timed_out" : "unverified" };
}

// 14 Dec 2026 (JOSA-546): a cloud run can outlast this wrapper's wait (6-8 min jobs). We then leave a "still running"
// marker naming the run, and the next wake collects that run's result instead of sending the same plan again.
const STILL_RUNNING_RE = /^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) is still running/im;
const RESULT_RE = /^\[hermes-cloud\] Cloud run run_[a-f0-9]{32} returned (?:a result|work evidence|a diagnostic receipt)/im;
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
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed, supportsReview: true });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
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

  // Route local coding subtasks directly to local specialists (resuming prior worker on follow-ups),
  // unless this wake is an @mention reply where ownership/status should stay untouched.
  const recentComments =
    brief.issue?.id && !isMentionWakeReason(brief.wakeReason)
      ? await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=10`)
      : null;
  const routed = !reviewWake && !isMentionWakeReason(brief.wakeReason)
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
  const handoff = brief.issue && !reviewWake
    ? "Return the result and evidence in this reply. The local adapter owns the Paperclip issue update. " +
      "Only include a standalone [PROOF] command=... exit_code=0 or verified_at=... line ending with scope=assignment for verified work that fulfills the entire issue. " +
      "An acknowledgement, preflight or dispatch receipt is not completion evidence. " +
      "Do not post comments, wake agents, or change this Paperclip issue through another route.\n\n" + prompt
    : prompt;

  // Check connectivity before dispatch so the inbox fallback is used only when
  // this invocation has not submitted work. An uncertain submit is reconciled.
  // 13 Dec 2026: under 100% CPU one 25 s health check timed out while the API itself was fine (it answers in
  // about 2 s when the PC is not starved), sending work to the inbox fallback. Try twice before falling back.
  let useApi = false;
  for (const healthTimeoutMs of dispatchAvailable ? [25_000, 45_000] : []) {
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
  if (brief.issue?.id) {
    const recent = await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=20`);
    if (!recent?.ok || !Array.isArray(recent.body)) {
      process.stderr.write('Prior Cloud work unknown; dispatch deferred.\n');
      process.exit(1);
    }
    pendingRunId = pendingCloudRunFromComments(recent.body);
    if (pendingRunId && !useApi) {
      process.stderr.write('Pending Cloud run cannot be checked; inbox fallback deferred.\n');
      process.exit(1);
    }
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
    } else {
      // Even a missing or failed run may have produced effects. Keep the reference to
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
  if (collectedReceipt) {
    // Nothing sent: we only read the earlier run (completed, or still running and re-checked below).
  } else if (useApi) {
    const taskDir = mkdtempSync(join(tmpdir(), "paperclip-cloud-"));
    try {
      const taskFile = join(taskDir, "prompt.txt");
      const receiptFile = join(taskDir, "receipt.json");
      writeFileSync(taskFile, handoff, "utf8");
      res = await execChecked({
        executable: POWERSHELL_EXE,
        args: cloudArgs(taskFile, planId, brief.sessionSlug, receiptFile, cloudRouteOpts),
        env: cloudEnv,
        defaultTimeoutMs: CLOUD_WRAPPER_TIMEOUT_MS,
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
  } else if (fallbackAvailable && !inboxStale) {
    // 13 Dec 2026: under 100% CPU the preflight and this fallback together ran past Paperclip's timeout and the
    // killed run locked its issue. Give the fallback only what is left of the wrapper budget (whole minutes for
    // ask-cloud, plus a short margin for the process kill), never more than the old 7 min / 445 s.
    const remainingMs = startedAt + CLOUD_WRAPPER_TIMEOUT_MS - Date.now();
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
    const deadline = Math.min(Date.now() + (relayed ? 240_000 : 45_000), startedAt + CLOUD_WRAPPER_TIMEOUT_MS);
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
  const { note, transport, exitCode, outcome } = await reportCloudResult(brief, {
    res, receipt, useApi, acceptedRunId, planId, inboxStale, relayRefusal, relayed,
    envelope: route.routePresent ? route.envelope : undefined,
  });

  recordBridgeTelemetry({
    adapter: "run-hermes-cloud",
    model: "hermes-cloud",
    transport,
    outcome,
    exitCode,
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
  process.exit(exitCode);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

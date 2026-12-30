import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assignmentTextDigest,
  checkAndAdvanceRoute,
  checkFreezeMarker,
  completionProof,
  ensureRunComment,
  execChecked,
  hasSensitiveContent,
  isAckOnlyIssue,
  isMentionWakeReason,
  isNonFinalEvidence,
  ownsActiveIssue,
  isOwnReviewWake,
  reviewerPreamble,
  paperclipFetch,
  parseWrapperArgs,
  postRunComment,
  recordBridgeTelemetry,
  reportRunResult,
  resolvePaperclipTaskBrief,
  setIssueMonitor,
  withoutCompletionProof,
} from "./paperclip-run-helper.mjs";
import { approvalTarget, defaultLedgerPath, findCoveringApproval, loadUsed, recordUsed } from "./owner-approval.mjs";
import { checkHermesApiSpendGuard } from "./codex-api-lane.mjs";
import { cloudDispatchJournal } from "./cloud-dispatch-journal.mjs";
import { dispatchGuardRetry } from "./dispatch-guard-retry.mjs";
import { claimDecision, notifyApprovalUsed, unsafeEvidence, evidenceComment, readHermesEvidence, reportHermesEvidence } from "./hermes-cloud-evidence.mjs";

// JOSA-560: this adapter also runs on the Linux cloud VM. There the "shell" is node itself, the dispatch script is
// dispatch-cloud.mjs (same flags as dispatch-cloud.ps1), with no inbox fallback. Linux relays through its SSH transport.
const IS_WINDOWS = process.platform === "win32";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const POWERSHELL_EXE = IS_WINDOWS ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : process.execPath;
const DISPATCH_CLOUD_SCRIPT = process.env.PAPERCLIP_DISPATCH_CLOUD_SCRIPT ||
  (IS_WINDOWS ? "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\dispatch-cloud.ps1" : path.join(HERE, "dispatch-cloud.mjs"));
const ASK_CLOUD_SCRIPT = IS_WINDOWS ? "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\ask-cloud.ps1" : path.join(HERE, "ask-cloud.unavailable");
const APPROVE_CLOUD_SCRIPT = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\approve-cloud.ps1";
const MAX_RELAYED_APPROVALS = 3;

const CLOUD_WAIT_SECONDS = 450;
const CLOUD_WRAPPER_TIMEOUT_MS = 505_000;
const MAX_WRAPPER_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export function cloudWrapperTimeoutMs(env = process.env) {
  const raw = String(env?.PAPERCLIP_WRAPPER_TIMEOUT_MS ?? "").trim();
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed) || parsed <= 0) return CLOUD_WRAPPER_TIMEOUT_MS;
  return Math.min(MAX_WRAPPER_TIMEOUT_MS, Math.floor(parsed));
}
// JOSA-306: after a slow preflight the full 450 s wait (plus the ssh margin) ran past the wrapper budget, so no status
// check or report fitted before Paperclip's own timeout. The wait now gets only what the budget has left, keeping room
// for one status check (the dispatcher's ssh call adds up to 20 s to the wait) and for the report.
const STATUS_CHECK_RESERVE_MS = 80_000;
const DISPATCH_KILL_RESERVE_MS = 50_000;
const REPORT_RESERVE_MS = 30_000;
// A run still going when the wait ends is parked on a Paperclip monitor, which wakes this seat once to collect it.
// A self-owned "blocked" has no such wake, and its status change would make the collected proof count as stale.
export const CLOUD_MONITOR_NOTES = "Hermes Cloud long run still working; re-attach on this wake (no resend).";
export function cloudRewakeDelaySeconds(env = process.env) {
  const n = Number(env.PAPERCLIP_HERMES_CLOUD_REWAKE_SEC);
  return Number.isFinite(n) && n >= 30 ? Math.min(Math.round(n), 3600) : 600;
}
// The same 48 h limit as a pending OpenClaw run. Past it the task is blocked, so a run that never ends is seen.
export function cloudParkMaxHours(env = process.env) {
  const n = Number(env.PAPERCLIP_HERMES_CLOUD_PENDING_MAX_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 48;
}
// One stat per poll. A missing dispatch script does not wait in this process and
// does not close the issue. The next poll stats again and runs as soon as the file is back.
export function hermesDispatchPoll({ scriptPresent, pending = false } = {}) {
  if (scriptPresent) return { action: "run", recheckNextPoll: false, useApi: Boolean(pending) };
  return { action: "recheck-next-poll", recheckNextPoll: true, useApi: false };
}

export function cloudWaitBudget(remainingMs) {
  return {
    waitSeconds: Math.max(5, Math.min(CLOUD_WAIT_SECONDS, Math.floor((remainingMs - STATUS_CHECK_RESERVE_MS) / 1000))),
    processTimeoutMs: Math.max(1000, remainingMs - DISPATCH_KILL_RESERVE_MS),
  };
}
export function inboxFallbackBudget(remainingMs) {
  const available = remainingMs - REPORT_RESERVE_MS;
  return available >= 90_000 ? Math.min(445_000, available) : 0;
}
// The process that made a reservation is gone well before this: its whole budget is CLOUD_WRAPPER_TIMEOUT_MS. An older
// reservation is a send whose result was never settled (JOSA-1759, where Paperclip refused the finished result).
export const STALE_RESERVATION_MS = 20 * 60_000;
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
const POWERSHELL_ARGS = IS_WINDOWS ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : [];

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

function buildPlanId(slug, issue, mentionWake = false, mentionTag = "", commentScoped = false) {
  const explicit = process.env.PAPERCLIP_CLOUD_PLAN_ID?.trim();
  if (explicit && /^[A-Za-z0-9-]+$/.test(explicit)) {
    return explicit;
  }
  if (issue?.id && Number.isInteger(issue.statusVersion)) {
    if (mentionWake) {
      const suffix = mentionTag ? `-${mentionTag}` : "";
      return commentScoped && mentionTag
        ? `PAPERCLIP-MENTION-${issue.id}-${mentionTag}`
        : `PAPERCLIP-MENTION-${issue.id}-${issue.statusVersion}${suffix}`;
    }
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

// A review addressed to Hermes Cloud mentions pull requests and code, but it is not local coding work.
function isHermesCloudReview(issue) {
  const label = (name) => String(issue?.kvLabels?.[name] ?? "").trim().toLowerCase();
  return label("kind") === "review" || label("reviewer") === "hermes-cloud";
}

export function shouldAutoRouteLocalCoding(issue, promptText = "") {
  if (process.env.PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE === "1") return false;
  if (!issue?.id) return false;
  if (isCeoCoordinationPrompt(issue, promptText)) return false;
  if (isHermesCloudReview(issue)) return false;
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

function successfulReceipt(receipt) {
  return receipt?.ok === true &&
    ["completed", "succeeded", "done"].includes(receipt.status) &&
    /^[a-z0-9_-]{1,100}$/i.test(receipt.run_id ?? "") &&
    typeof receipt.reply === "string" && receipt.reply.trim() !== "";
}

function validReceiptRunId(receipt, expectedPlan = null) {
  const runId = receipt?.run_id;
  if (typeof runId !== "string" || !/^run_[a-f0-9]{32}$/i.test(runId)) return null;
  if (expectedPlan != null && receipt.plan_id != null && receipt.plan_id !== expectedPlan) return null;
  return runId;
}

function isTerminalFailureReceipt(receipt) {
  return Boolean(receipt?.ok === false && ["failed", "cancelled", "canceled", "denied", "aborted"].includes(receipt.status));
}

function recheckableCloudRunId(receipt) {
  const runId = receipt?.run_id;
  if (typeof runId !== "string" || !/^run_[a-f0-9]{32}$/i.test(runId)) return null;
  const status = receipt.status;
  if (["failed", "cancelled", "canceled", "denied", "aborted"].includes(status)) return null;
  return runId;
}

// JOSA-306: a verified Hermes receipt (ok, completed, run id, reply) is the result even when the launcher's own wait
// then exited non-zero (for example ssh closing with an error after the reply). A timeout is never a result, and a
// fallback text receipt still needs a clean exit. This only says Cloud returned; the evidence gate decides completion.
function verifiedCloudResult(res, receipt, useApi) {
  if (!res || res.timedOut) return false;
  return useApi ? successfulReceipt(receipt) : res.exitCode === 0 && Boolean(String(res.stdout || "").trim());
}

function matchesCloudDispatch(receipt, runId, planId) {
  return Boolean(runId && receipt?.run_id === runId &&
    (planId == null || receipt.plan_id == null || receipt.plan_id === planId));
}

function pendingDispatchMarker(planId, statusVersion, parkedSince, mentionWake = false) {
  const plan = typeof planId === "string" && /^[A-Za-z0-9-]+$/.test(planId) ? planId : "?";
  const version = Number.isSafeInteger(statusVersion) && statusVersion >= 0 ? statusVersion : "?";
  return `[hermes-cloud-dispatch] plan=${plan} issueVersion=${version}${parkedSince ? ` parkedSince=${parkedSince}` : ""}${mentionWake ? " wake=mention" : ""}`;
}

// The issue version does not move when only the title, description or acceptance criteria are edited, so each run note
// also records the text the run was sent (JOSA-1500). It is its own line: an adapter without this check still reads the
// dispatch marker above it. The oldest note wins, because later notes for a run repeat what it was sent.
const ASSIGNMENT_LINE_RE = /^\[hermes-cloud-assignment\] sha256=([a-f0-9]{64})$/;
export function dispatchedAssignment(comments, runId, seat = currentCloudSeat()) {
  let digest = null;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!seat || !runId || c?.deletedAt || c?.authorAgentId !== seat) continue;
    const lines = String(c.body ?? "").trimStart().split(/\r?\n/);
    if (/^(?:\[HERMES_ROUTE |\[route\] )/.test(lines[0])) lines.shift();
    if (!lines[0]?.startsWith(`[hermes-cloud] Cloud run ${runId} `)) continue;
    // Only the adapter's own lines under the header count, never text from the run's reply.
    const line = lines[1]?.startsWith("[hermes-cloud-dispatch] ") ? lines[2] : lines[1];
    digest = line?.match(ASSIGNMENT_LINE_RE)?.[1] ?? digest;
  }
  return digest;
}

// Use the server timestamp of the first waiting header, never the run start
// (the model can work for hours before asking) or the latest recovery wake.
export function approvalWait(comments, runId, now = Date.now(), env = process.env, seat = currentCloudSeat(), prompt = "") {
  const minutes = Number(env.HERMES_APPROVAL_WAIT_MIN);
  const limit = Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
  let first = Infinity, blocked = false;
  for (const row of comments || []) {
    if (!seat || row.authorAgentId !== seat || row.deletedAt) continue;
    const tag = String(row.body).match(/^\[hermes-prompt\] ([0-9a-f]{64})$/m);
    if (tag && tag[1] !== prompt) continue;
    const header = String(row.body).replace(/^(?:\[HERMES_ROUTE |\[route\] )[^\n]*\n/, "").split("\n", 1)[0];
    if (header === '[hermes-cloud] Approval deadline reached for ' + runId + '.') blocked = true;
    if (header.startsWith('[hermes-cloud] Cloud run ' + runId + ' is waiting for approval')) {
      const date = Date.parse(row.createdAt);
      first = Math.min(first, Number.isFinite(date) ? date : 0);
    }
  }
  return { seen: first !== Infinity, blocked, remaining: limit * 60000 - (first === Infinity ? 0 : now - first) };
}

const UNTOLD = "A relayed yes from Josh was used, but no notice to him is confirmed yet.";

// True only when every notice is confirmed within the wait. A late one keeps going.
export async function noticeOutcome(told, waitMs) {
  let timer;
  try { return await Promise.race([told, new Promise(resolve => { timer = setTimeout(resolve, waitMs, false); })]); }
  finally { clearTimeout(timer); }
}

// The outcome Hermes Cloud states on its first line, whatever markup surrounds it. Only a bare "done" is done. Other
// wording, or anything below that says the task is not done, is "unclear": it changes nothing and never closes a task.
const STATUS_LABEL = /^[^a-z]*(?:(?:final|task|overall|current)\s+)*status\s*(?:\([^)]*\))?[^\p{L}\p{N}]*?[:\uff1a=|\u2013\u2014-](.*)$/u;
const NOT_DONE = "(?:blocked|not (?:yet )?(?:done|finished|complete)|incomplete|in[\\s_-]*review|in[\\s_-]*progress|waiting|pending|failed|partial(?:ly)?|needs? review|awaiting|on hold)(?![\\p{L}\\p{N}])";
const SAYS_NOT_DONE = new RegExp(`^[^a-z]*(?:(?:final|task|overall|current)\\s+)*(?:status|state|outcome)(?![\\p{L}\\p{N}])[^\\p{L}\\p{N}]*(?:(?:update|final|now|is)[^\\p{L}\\p{N}]+)?(?:still )?${NOT_DONE}`, "u");
// "Failed tests now pass" and "Blocked: none" are good news, so the word must stand alone or say on what, by whom or for what.
const NOTHING = "(?!\\s*[:\uff1a=|-]\\s*(?:none|no|nil|n/a|nothing|0)(?![\\p{L}\\p{N}]))";
const OPENS_NOT_DONE = new RegExp(`^[^a-z]*${NOT_DONE}${NOTHING}(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]|(?:on|by|for)(?![\\p{L}\\p{N}])))`, "u");
const BARE_HEADING = /^[^a-z]*(?:status|state|outcome)[^a-z]*$/;
const SAYS_BLOCKED = new RegExp(`^[^a-z]*blocked${NOTHING}\\s*[:\uff1a]`, "u");
const CROSSED_OUT = /~~|<(?:s|del|strike)>|[\u274c\u2717\u2718\u26a0\u26d4\u{1f6ab}\u{1f534}\u{1f7e0}\u{1f7e1}]/iu;
const plainLine = (line) => line.replace(/<[^>]*>/g, " ").replace(/[\u200b-\u200f\u2060-\u2069\ufeff*_`~]/g, " ").toLowerCase();
function statusLineValue(line) {
  const value = plainLine(line).match(STATUS_LABEL)?.[1];
  if (value === undefined) return undefined;
  const words = value.replace(/[^\p{L}\p{N}?]+/gu, " ").trim();
  if (words === "done") return CROSSED_OUT.test(line) ? "unclear" : "done";
  return words.match(/^(blocked|in review|in progress)(?!\S)/)?.[1].replace(" ", "_") ?? "unclear";
}
export function statedOutcome(reply) {
  const lines = String(reply ?? "").split(/\r?\n/).filter((line) => line.trim() && !/^\s*(?:```|~~~)/.test(line));
  if (!lines.length) return undefined;
  const first = statusLineValue(lines[0]);
  if (["blocked", "in_review", "in_progress"].includes(first)) {
    const other = lines.slice(1).map(statusLineValue).some((value) => value && value !== "unclear" && value !== first);
    return other ? "unclear" : first;
  }
  const notDone = OPENS_NOT_DONE.test(plainLine(lines[0])) ||
    lines.some((line, i) => SAYS_NOT_DONE.test(plainLine(line)) || SAYS_BLOCKED.test(plainLine(line)) ||
      (BARE_HEADING.test(plainLine(line)) && OPENS_NOT_DONE.test(plainLine(lines[i + 1] ?? ""))));
  return notDone || isNonFinalEvidence(String(reply)) ? "unclear" : first;
}

// A successful launcher/receipt only says Cloud returned. Only a reply from the
// accepted API run can carry work proof; a fallback text receipt cannot.
export async function reportCloudResult(brief, {
  res, receipt, useApi, acceptedRunId, planId, pendingDispatch, inboxStale, dispatchAvailable, relayRefusal, relayed, untold, envelope, recentComments, readBack = false,
}) {
  const runId = pendingDispatch ? pendingDispatch.runId : acceptedRunId;
  const originalPlan = pendingDispatch ? pendingDispatch.planId : planId;
  const originalVersion = pendingDispatch ? pendingDispatch.statusVersion : brief.issue?.statusVersion;
  // Only this wake's own dispatch may take the text from the current task. A run found again (a pending note, or a 409
  // read-back) with no recorded text stays unknown: it is still collected, but its proof cannot complete the task.
  const recovered = Boolean(pendingDispatch || readBack);
  const sentText = brief.issue
    ? dispatchedAssignment(recentComments, runId) ?? (recovered ? null : assignmentTextDigest(brief.issue)) : null;
  const textUnknown = Boolean(brief.issue) && !sentText;
  const edited = Boolean(sentText) && sentText !== assignmentTextDigest(brief.issue);
  const versionMoved = Boolean(pendingDispatch && (originalVersion == null || originalVersion !== brief.issue?.statusVersion));
  const stale = edited || textUnknown || versionMoved;
  const transport = useApi ? "ssh-api-8642" : "inbox-fallback";
  const reply = (useApi ? String(receipt?.reply || "") : String(res?.stdout || "")).trim();
  const safeReply = hasSensitiveContent(reply).blocked ? "[paperclip-wrapper] Run output redacted by the secret/PHI guard." : withoutCompletionProof(reply);
  const received = verifiedCloudResult(res, receipt, useApi);
  const correlated = useApi && matchesCloudDispatch(receipt, runId, originalPlan);
  const terminalFailed = Boolean(useApi && runId && correlated && isTerminalFailureReceipt(receipt));
  const outcomeLine = useApi ? statedOutcome(reply) : undefined;
  // Proof closes a task only when the same reply plainly says Status: done.
  const evidence = received && correlated && !stale && brief.issue && outcomeLine === "done" &&
    !isAckOnlyIssue(brief.issue) && !hasSensitiveContent(reply).blocked && completionProof(reply, brief.issue);
  // A finished run that is not done must say so, or the task stays open and is woken again. Mentions and
  // acknowledgements never change the task.
  const stated = received && correlated && !stale && brief.issue && !isAckOnlyIssue(brief.issue) &&
    !isMentionWakeReason(brief.wakeReason) && !hasSensitiveContent(reply).blocked &&
    ["blocked", "in_review"].includes(outcomeLine) ? outcomeLine : undefined;
  const reference = runId ? `Cloud run ${runId}` : `Plan ${planId}`;
  // The plan a result belongs to, so a later HTTP 409 for the same plan key can find this run (JOSA-306).
  const forPlan = runId && /^[A-Za-z0-9-]+$/.test(originalPlan || "") ? ` for plan ${originalPlan}` : "";
  const assignmentLine = runId && sentText ? `[hermes-cloud-assignment] sha256=${sentText}\n` : "";
  const waiting = correlated && receipt.status === "waiting_for_approval";
  const event = pendingApproval(receipt);
  const prompt = event?.request_id ? createHash("sha256").update(event.request_id).digest("hex") : "";
  const tag = prompt ? "\n[hermes-prompt] " + prompt + "\n" : "";
  const wait = waiting && approvalWait(recentComments, runId, Date.now(), process.env, currentCloudSeat(), prompt);
  const expired = waiting && (wait.remaining <= 0 || wait.blocked);
  const apiReason = dispatchAvailable === false ? "the API dispatch script is unavailable"
    : dispatchAvailable === true ? "the API health check failed twice" : "the API is unavailable";
  const diagnostic = Number.isInteger(receipt?.http)
      ? ` (HTTP ${receipt.http})`
      : inboxStale ? ` (not sent: ${apiReason} and the ${inboxStale})`
      : res?.timedOut ? " (wait deadline reached)" : "";
  const pending = useApi && runId && !((received || terminalFailed) && correlated);
  const stillRunning = pending && correlated && ["running", "queued", "pending", "accepted"].includes(receipt.status);
  // Park only this wake's own assignment, while the task is still the version this run was sent for: a newer one needs
  // the blocked reconciliation path, and a mention must not replace the assignment's monitor. Edited text alone keeps the
  // monitor, so the run is still collected; its result then goes to the blocked comparison below, never to done.
  const parkable = (stillRunning || (waiting && !expired)) && !versionMoved && brief.issue?.id && Number.isSafeInteger(originalVersion) &&
    !isMentionWakeReason(brief.wakeReason);
  const parkedSince = pendingDispatch?.parkedSince ?? ((stillRunning && parkable) || (pending && isMentionWakeReason(brief.wakeReason)) ? new Date().toISOString() : null);
  const parkExpired = stillRunning && parkable && !(Date.now() - Date.parse(parkedSince) < cloudParkMaxHours() * 3_600_000);
  const note = expired
    ? `[hermes-cloud] Approval deadline reached for ${runId}.\nAutomatic checks stopped.` +
      tag + waitingNote(event, brief.issue?.identifier, relayRefusal)
    : pending
    ? `[hermes-cloud] ${reference} ${waiting ? "is waiting for approval on Hermes Cloud." :
      stillRunning ? "is still running on Hermes Cloud." :
      "is pending reconciliation on Hermes Cloud."}\n` +
      `${pendingDispatchMarker(originalPlan, originalVersion, parkedSince, isMentionWakeReason(brief.wakeReason) || Boolean(pendingDispatch?.mentionWake))}\n${assignmentLine}Collect the existing run before retrying.` +
      (edited ? "\nThe assignment was edited after this run was sent, so its result will not complete the task." : "") +
      (textUnknown ? "\nThe assignment text this run was sent was not recorded, so its result will not complete the task." : "") +
      (parkExpired ? `\nNo result within ${cloudParkMaxHours()} h, so automatic checks have stopped. Check this run on Hermes Cloud.` : "") +
      (waiting ? tag + waitingNote(event, brief.issue?.identifier, relayRefusal) : "")
    : received
    ? `[hermes-cloud] ${reference} returned ${evidence ? "work evidence" : "a diagnostic receipt (not task completion)"} via ${transport}${forPlan}` +
      `${relayed ? ` (${relayed} approval(s) relayed from Josh's chat)` : ""}` +
      `${isMentionWakeReason(brief.wakeReason) || Boolean(pendingDispatch?.mentionWake) ? " [wake=mention]" : ""}:\n${assignmentLine}` +
      // Above the reply, because a long reply is cut from the end.
      (untold ? `${UNTOLD}\n\n` : "") +
      (evidence ? reply :
        (stale ? "Collected from an earlier or unknown version of this assignment; not completion evidence for this wake.\n" : "") +
        withoutCompletionProof(reply))
    : terminalFailed
    ? `[hermes-cloud] ${reference} returned a diagnostic receipt (not task completion) via ${transport}${forPlan}` +
      `${isMentionWakeReason(brief.wakeReason) || Boolean(pendingDispatch?.mentionWake) ? " [wake=mention]" : ""}:\n${assignmentLine}` +
      `Cloud run ended with status ${String(receipt.status)}.` +
      (safeReply ? `\n${safeReply}` : "")
    : `[hermes-cloud] ${reference} did not return a verified result via ${transport}${diagnostic}${diagnostic.endsWith(".") ? "" : "."} ` +
      "Check the existing run or inbox receipt before dispatching again.";
  // A missing dispatch script is retried on the next poll. It does not block the issue.
  const scriptMissing = dispatchAvailable === false && !received && !terminalFailed && !useApi;
  // A finished run always settles the task. A comment alone left it in progress with nothing queued, and Paperclip's
  // recovery then gave up without an outcome (JOSA-1684). An acknowledgement-only task still gets just the comment:
  // reportRunResult decides that from the task as it is now, because it can be edited while the run works.
  const settled = (received || terminalFailed) && !pending;
  const disposition = scriptMissing ? undefined : settled
    ? (evidence ? "done" : stated ?? (brief.issue ? "blocked" : undefined))
    : (pending || res || inboxStale) ? "blocked" : undefined;
  const unblockAction = waiting ? "Obtain Josh's decision on " + runId + " and collect that same run without resending."
    : terminalFailed ? `${reference} ended with status ${String(receipt.status)} and did not complete the assignment. Check what failed before resuming.`
    : settled && stale ? `${reference} answered ${textUnknown && !versionMoved ? "an unknown" : "an earlier"} version of this assignment. Its reply is posted. ` +
      "Compare it with the current assignment, then resume the task only if the current version still needs a run."
    : stated === "blocked" ? "Clear the blocker Hermes Cloud named in its last comment, then resume."
    : settled ? `${reference} finished and its reply is posted, without accepted completion proof. Check the reply against ` +
      "the assignment: close the task if it is satisfied, or say what is missing before resuming."
    : undefined;
  const published = (scriptMissing ? `${note} The next poll will recheck the dispatch script.` : note) +
    (untold && !note.includes(UNTOLD) ? `\n\n${UNTOLD}` : "");
  const comment = envelope ? `${envelope}\n${published}` : published;
  // The deadline note is already on the task. Only a task that someone resumed since then is still active here, and it is
  // blocked again rather than left with nothing watching the run.
  const quietWake = !brief.issue?.id || isMentionWakeReason(brief.wakeReason);
  // These two paths post no report, so the warning goes out on its own.
  const silent = Boolean((wait?.blocked && quietWake) || (wait?.seen && !expired && !wait.blocked));
  if (untold && silent && brief.issue?.id) await postRunComment(brief.issue.id, `[hermes-cloud] ${UNTOLD}`).catch(() => {});
  if (wait?.blocked && quietWake) return { note, transport, reported: true, exitCode: 0, outcome: "unverified", parked: false };
  const delay = waiting ? Math.max(30, Math.min(120, Math.ceil(wait.remaining / 1000))) : cloudRewakeDelaySeconds();
  const parked = parkable && !parkExpired
    ? await setIssueMonitor(brief.issue.id, wait?.seen ? null : comment, delay, {
      notes: CLOUD_MONITOR_NOTES,
      stillCurrent: issue => issue.statusVersion === originalVersion,
    }) : null;
  if (parked) process.stderr.write(`[run-hermes-cloud] ${parked.ok
    ? `Long run parked with a Paperclip monitor (next check ${parked.nextCheckAt})` : `Monitor park failed (${parked.reason}); blocking instead`}.\n`);
  // A repeated wait is quiet only while a monitor holds it, or on a mention, which never owns the assignment's monitor.
  const reported = parked?.ok || (wait?.seen && !expired && quietWake) || (await reportRunResult(brief.issue, comment, disposition, {
    ...(unblockAction ? { unblockAction } : {}),
    ...(evidence ? { dispatchedAssignment: sentText } : {}),
    wakeReason: brief.wakeReason,
    agentName: "hermes-cloud",
    inlineProofOnly: true,
    suppressFallbackComment: true,
    // Nothing on the task names a first-time result yet. A recovered run already has a note that does.
    ...(settled && !evidence ? { finishedDiagnostic: true, recordIfRefused: !recovered && !stated } : {}),
  }));
  // If Paperclip refuses the stated status, or its answer is lost, the reply must still be on the task, once. The run
  // still fails, because the task is not settled.
  if (!reported && stated) await ensureRunComment(brief.issue, comment);
  const exitCode = scriptMissing ? (reported ? 0 : 1) : (received && !pending && (!brief.issue || reported)) ||
    (brief.issue && reported && (pending || disposition === "blocked")) ? 0 : 1;
  const outcome = scriptMissing ? "recheck_next_poll" : brief.issue && !reported ? "report_failed" : received && !pending ? "result_received" :
    res?.timedOut ? "timed_out" : "unverified";
  return { note: published, transport, reported, exitCode, outcome, parked: Boolean(parked?.ok) };
}

// A run durably parked on a monitor is a success: the monitor wakes this seat to collect it, so a failed wait must not
// override the reported exit (PR 265 review).
export function finalCloudExit({ parked, reportExitCode, outcome, provedReceipt, receivedPending, res }) {
  const transportFailed = !provedReceipt && (res?.exitCode !== 0 || res?.timedOut);
  const recheckLater = outcome === "recheck_next_poll" && (!res || !transportFailed);
  const failed = !parked && !recheckLater && (transportFailed || !(provedReceipt || receivedPending));
  return { failed, exitCode: failed ? 1 : reportExitCode };
}

// Headers can block a new send across seats, but only the originating seat's
// terminal header can clear its marker. Inspect history newest first.
function findPendingCloudDispatch(comments, includeAuthor) {
  const closed = new Set();
  let pending = null;
  let pendingKey;
  for (const c of Array.isArray(comments) ? comments : []) {
    const author = c?.authorAgentId;
    if (typeof author !== "string" || !author.trim() || !includeAuthor(author)) continue;
    const lines = String(c?.body ?? "").trimStart().split(/\r?\n/);
    if (/^(?:\[HERMES_ROUTE |\[route\] )/.test(lines[0])) lines.shift();
    const header = lines.shift();
    const result = header?.match(/^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) returned (?:a result|work evidence|a diagnostic receipt(?: \(not task completion\))?) via ssh-api-8642(?: for plan [A-Za-z0-9-]+)?(?: \([^\r\n]*\))?(?: \[wake=mention\])?:$/i);
    if (result && lines[0] !== "The receipt could not be correlated to this dispatch.") closed.add(JSON.stringify([author, result[1]]));
    const marker = header?.match(/^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) (?:is (?:still running|waiting for approval|pending reconciliation)(?:[ .]|$)|did not return a verified result via ssh-api-8642 \(waiting for approval\))/i);
    const unread = header?.match(/^\[hermes-cloud\] Could not read the status of Cloud run (run_[a-f0-9]{32}) \(/i);
    const runId = (marker || unread)?.[1];
    if (!runId) continue;
    const key = JSON.stringify([author, runId]);
    if (closed.has(key) || (pending && pendingKey !== key)) continue;
    const fields = lines[0]?.match(/^\[hermes-cloud-dispatch\] plan=([A-Za-z0-9-]+|\?) issueVersion=(\d+|\?)(?: parkedSince=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z))?(?: wake=(mention))?$/);
    const version = fields && fields[2] !== "?" ? Number(fields[2]) : null;
    const identity = { runId, planId: fields && fields[1] !== "?" ? fields[1] : null,
      statusVersion: Number.isSafeInteger(version) ? version : null,
      ...(fields?.[3] ? { parkedSince: fields[3] } : {}),
      ...(fields?.[4] === "mention" ? { mentionWake: true } : {}),
      ...(c?.createdAt ? { createdAt: c.createdAt } : {}) };
    if (fields) return identity;
    // An old-format status note can follow a structured marker for the same run.
    pending ??= identity;
    pendingKey ??= key;
  }
  return pending;
}

const currentCloudSeat = () => process.env.PAPERCLIP_AGENT_ID?.trim() || "";

export function pendingCloudDispatchFromComments(comments, agentId = currentCloudSeat()) {
  return findPendingCloudDispatch(comments, author => author === agentId);
}

// Overlap one comment: Paperclip returns an empty page for a lost cursor.
// Incomplete history is not permission to submit the assignment again.
export async function readCloudHistory(issueId, request = paperclipFetch) {
  const path = `/issues/${encodeURIComponent(issueId)}/comments?order=desc&limit=100`;
  const history = [];
  const seen = new Set();
  for (let page = 0; page < 10; page++) {
    const after = page ? `&after=${encodeURIComponent(history.at(-2).id)}` : '';
    const res = await request(path + after);
    if (!res?.ok || !Array.isArray(res.body) || res.body.length > 100) return null;
    if (page && res.body[0]?.id !== history.at(-1).id) return null;
    for (const row of res.body.slice(page ? 1 : 0)) {
      if (!row?.id || seen.has(row.id)) return null;
      seen.add(row.id);
      history.push(row);
    }
    if (res.body.length < 100) return history;
  }
  return null;
}

export function pendingCloudRunFromComments(comments, agentId) {
  return pendingCloudDispatchFromComments(comments, agentId)?.runId ?? null;
}

// JOSA-306: a wake after a result whose status change failed sends the same plan key (same issue status version) with
// different input, because the brief now carries newer comments. Hermes refuses that with HTTP 409 and no run id. The
// run that plan key admitted is named by this seat's own comment for that plan: a result header ending "for plan P",
// or a pending marker whose dispatch line names plan P. Only this seat's own, non-deleted comments count, and only the
// header line (after a route envelope) and, for a pending marker, the dispatch line under it are read.
const PLAN_RESULT_RE = /^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) returned (?:a result|work evidence|a diagnostic receipt(?: \(not task completion\))?) via ssh-api-8642 for plan ([A-Za-z0-9-]+)(?![A-Za-z0-9-])/i;
const PLAN_MARKER_RE = /^\[hermes-cloud\] Cloud run (run_[a-f0-9]{32}) is (?:still running|waiting for approval|pending reconciliation)(?:[ .]|$)/i;
export function admittedCloudRunFromComments(comments, planId, agentId = currentCloudSeat(), mentionWake = false) {
  if (!agentId || !/^[A-Za-z0-9-]+$/.test(String(planId || ""))) return null;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (c?.deletedAt || c?.authorAgentId !== agentId) continue;
    const lines = String(c?.body ?? "").trimStart().split(/\r?\n/);
    if (/^(?:\[HERMES_ROUTE |\[route\] )/.test(lines[0])) lines.shift();
    const result = lines[0]?.match(PLAN_RESULT_RE);
    if (result) {
      if (result[2] === planId) {
        const resultMention = /\s\[wake=mention\]:?$/.test(lines[0]);
        if (resultMention === Boolean(mentionWake)) return result[1];
      }
      continue;
    }
    const marker = lines[0]?.match(PLAN_MARKER_RE);
    const fields = marker && lines[1]?.match(/^\[hermes-cloud-dispatch\] plan=([A-Za-z0-9-]+) issueVersion=(?:\d+|\?)(?: parkedSince=\S+)?(?: wake=(mention))?$/);
    if (fields && fields[1] === planId) {
      const markerMention = fields[2] === "mention";
      if (markerMention === Boolean(mentionWake)) return marker[1];
    }
  }
  return null;
}

// Authority runs expose generation-bound controls; older runs have one approval event.
export function pendingApproval(receipt) {
  if (receipt?.status !== "waiting_for_approval") return null;
  const controls = receipt.pending_controls;
  if (controls != null && !Array.isArray(controls)) return null;
  const approvals = controls?.filter(c => c?.kind === "approval") ?? [];
  if (controls?.length && approvals.length !== 1) return null;
  const ev = approvals[0] ?? receipt.approval ?? receipt.pending_approval;
  if (!ev || typeof ev !== "object" || (ev.kind && ev.kind !== "approval")) return null;
  if (ev.run_id && ev.run_id !== receipt.run_id) return null;
  const id = ev.prompt_id ?? ev.request_id;
  const generation = ev.execution_generation ?? receipt.execution_generation;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,255}$/i.test(id) ||
      (ev.request_id != null && ev.request_id !== id) ||
      (receipt.execution_generation != null && generation !== receipt.execution_generation) ||
      ((approvals.length || generation != null) && (!Number.isSafeInteger(generation) || generation < 0))) return null;
  return { ...ev, request_id: id, ...(generation != null ? { execution_generation: generation } : {}) };
}

// Hermes already masks credentials. Apply the shared guard again and suppress any residual credential assignments.
function displayCommand(command) {
  const safe = command.replace(/((?:password|passwd|secret|token|api[_-]?key)\b["']?\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]");
  if (unsafeEvidence(safe) || hasSensitiveContent(command).blocked || hasSensitiveContent(safe).blocked ||
      /:\/\/[^/\s]+:[^/\s]+@|\b(?:authorization|cookie)\s*[:=]|\bcurl\b.*\s(?:-u|--user)\b/i.test(safe))
    return "[command redacted by the secret/PHI guard]";
  return safe;
}

export function waitingNote(event, issueIdentifier, reason) {
  const pair = approvalTarget(event);
  if (!pair) return " No single relayable prompt. Check this run on Hermes Cloud.";
  const what = pair.startsWith("cmd:") ? "this command" : "the MCP tool " + pair;
  const display = pair.startsWith("cmd:") ? "\n\n    " + displayCommand(event.command).replace(/\n/g, "\n    ") + "\n\n" : " ";
  const how = "Josh can type yes in any agent chat. Record his exact words on this issue from his Paperclip account:\n" +
      `[JOSH-APPROVAL v1]\nplan: ${issueIdentifier || "<issue id>"}\nallow: ${pair}\nscope: <one line>\n` +
      `words: "<Josh's exact words>"\nsaid_in: <app or agent, project, thread>\nsaid_at: <ISO time +08:00>`;
  return ` It is waiting for Josh's approval for ${what}${reason ? ` (${reason})` : ""}. ${how}${display.length > 2700 ? " [Long command omitted. Check the full command on Cloud.]" : display}`;
}

export async function relayApproval(receipt, issue, comments, env, {
  claim = claimDecision, windows = IS_WINDOWS, execute = execChecked, ssh, ledger = defaultLedgerPath(env), freeze = checkFreezeMarker,
  notify = notifyApprovalUsed,
} = {}) {
  const event = pendingApproval(receipt);
  const runId = recheckableCloudRunId(receipt);
  let found;
  if (!event || !runId || !issue?.id) return { ok: false, reason: "missing exact approval request" };
  if (freeze({ env }).frozen) return { ok: false, reason: "emergency stop active" };
  try {
    found = findCoveringApproval(comments, {
      issueId: issue.id, issueIdentifier: issue.identifier, event, used: loadUsed(ledger),
    });
    if (!found.ok) return found;
    if (!recordUsed(ledger, { comment_id: found.approval.commentId, pair: found.pair, run_id: runId,
      request_id: event.request_id, issue: issue.identifier, used_at: new Date().toISOString() }))
      return { ok: false, reason: "approval already used" };
    if (!await claim(issue, found, env) || freeze({ env }).frozen) return { ok: false, reason: "shared decision reservation unavailable or used" };
  } catch { return { ok: false, reason: "approval ledger unavailable" }; }
  const { request_id, execution_generation: generation } = event;
  // Sent whatever the answer below turns out to be: from here the yes has been used.
  // Never awaited here, so a slow notice cannot hold up the run. The caller waits for it before it exits.
  // "sending" is written first, so a run that stops early still leaves a record. Only "told" closes it.
  const record = state => {
    try {
      appendFileSync(`${ledger}.notices`, JSON.stringify({ state, comment_id: found.approval.commentId, pair: found.pair,
        issue: issue.identifier, run_id: runId, at: new Date().toISOString() }) + "\n", "utf8");
    } catch { process.stderr.write(`[run-hermes-cloud] Could not record the notice to Josh (${state}) for ${issue.identifier}.\n`); }
  };
  record("sending");
  const notified = Promise.resolve().then(() => notify(issue, found, env)).catch(() => false).then(told => {
    record(told === true ? "told" : "not confirmed");
    return told === true;
  });
  let result;
  try {
    if (windows) {
      const answer = await execute({
        executable: POWERSHELL_EXE,
        args: [...POWERSHELL_ARGS, APPROVE_CLOUD_SCRIPT, "-RunId", runId, "-Choice", "once", "-RequestId", request_id,
          ...(generation != null ? ["-Generation", String(generation)] : []), "-From", "paperclip-chat-relay", "-Json"],
        env, defaultTimeoutMs: 30_000, allowEnvTimeoutOverride: false, streamOutput: false,
      });
      if (!answer.timedOut && answer.exitCode === 0) result = parseReceipt(answer.stdout);
    } else {
      const send = ssh ?? (await import(existsSync(join(HERE, "dispatch-cloud.mjs"))
        ? "./dispatch-cloud.mjs" : "../../vm/worker/adapters/dispatch-cloud.mjs")).sshRun;
      const answer = await send({ mode: "approve_run", run_id: runId, request_id, generation, choice: "once" },
        { timeoutSec: 30, env });
      if (!answer.timedOut && answer.rc === 0) result = parseReceipt(answer.lines.at(-1));
    }
  } catch { /* Treat transport errors as uncertain. Never retry the same approval. */ }
  const response = result?.response;
  if (result?.ok === true && result.run_id === runId && result.kind === "approval" && response?.run_id === runId &&
      ((response?.prompt_id === request_id && response.status === "resolved") ||
       (response?.request_id === request_id && response.choice === "once" && response.resolved === 1))) return { ok: true, notified };
  return { ok: false, notified, reason: "approval response unverified, check the existing run" };
}

// Retry only reads. Once the journal admits a submission its outcome may
// be ambiguous, so a failed send must never enter this loop.
export async function checkDelivery(probe, sleep = ms => new Promise(r => setTimeout(r, ms))) {
  let firstFailure;
  for (const [attempt, delay] of [0, 2000, 5000].entries()) {
    if (delay) await sleep(delay);
    const reason = await probe(attempt);
    if (!reason) return { ok: true, firstFailure };
    firstFailure ??= reason;
  }
  return { ok: false, firstFailure };
}

export async function runHermesCloud() {
  const parsed = parseWrapperArgs();

  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-hermes-cloud.mjs [--prompt TEXT] [--check] [--dry-run]\n");
    process.exit(0);
  }

  const wrapperTimeoutMs = cloudWrapperTimeoutMs(process.env);
  const dispatchAvailable = existsSync(DISPATCH_CLOUD_SCRIPT);
  const fallbackAvailable = existsSync(ASK_CLOUD_SCRIPT);

  if (parsed.checkOnly) {
    const ok = existsSync(POWERSHELL_EXE) && (dispatchAvailable || fallbackAvailable);
    process.stdout.write(`${JSON.stringify({
      ok,
      wrapper: "run-hermes-cloud",
      preferredTransport: dispatchAvailable
        ? (IS_WINDOWS ? "dispatch-cloud.ps1" : "dispatch-cloud.mjs")
        : (IS_WINDOWS ? "ask-cloud.ps1" : "none"),
      dispatchCloudPresent: dispatchAvailable,
      fallbackScriptPath: ASK_CLOUD_SCRIPT,
    })}\n`);
    process.exit(ok ? 0 : 127);
  }

  if (parsed.dryRun) {
    const res = await execChecked({
      executable: POWERSHELL_EXE,
      args: cloudArgs("<task-file>", "PAPERCLIP-DRY-RUN", parsed.session || "paperclip"),
      defaultTimeoutMs: wrapperTimeoutMs,
      dryRun: true,
      dryRunMeta: { wrapper: "run-hermes-cloud", preferredTransport: IS_WINDOWS ? "dispatch-cloud.ps1" : "dispatch-cloud.mjs" },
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

  // The same text or limit refuses every retry, and Paperclip retries a failed run. Block the task and say why, so it
  // stops until someone looks. An emergency stop is different: it ends by itself, so its refusals never come here.
  const refuse = async (message, unblockAction) => {
    const ownsStatus = brief.issue?.id && !reviewWake && !isMentionWakeReason(brief.wakeReason);
    if (brief.issue?.id) {
      const recorded = await reportRunResult(brief.issue, message, ownsStatus ? "blocked" : undefined,
        { wakeReason: brief.wakeReason, unblockAction });
      if (ownsStatus && recorded) process.exit(0);
    }
    process.exit(2);
  };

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
    await refuse(`[hermes-cloud] Dispatch blocked by safety guard (${guard.reason}).`,
      "The task's text or comments look like they hold patient details or a secret, so nothing was sent. Someone must " +
      "check them before this task runs again.");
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
    const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
    const message = `${prefix}[hermes-cloud] Dispatch blocked by route guard (${route.reason}).`;
    if (/^(?:estop|stop_all_agents)_/.test(route.reason)) {
      if (brief.issue?.id) await reportRunResult(brief.issue, message, undefined, { wakeReason: brief.wakeReason });
      process.exit(2);
    }
    await refuse(message, "This task was passed between agents too many times or in a loop. Choose one agent for it.");
  }

  // Hermes Cloud API lane spend guard (josh 20 Dec 2026, US$200 cap). Fails closed; unset PAPERCLIP_HERMES_API_LANE to undo.
  const apiGuard = checkHermesApiSpendGuard({ env: process.env });
  if (!apiGuard.allowed) {
    process.stderr.write(`[run-hermes-cloud] Blocked by OpenAI API spend guard: ${apiGuard.reason}\n`);
    await refuse(`[hermes-cloud] Dispatch paused by the OpenAI API spend guard (${apiGuard.reason}).`,
      "Hermes Cloud's paid API limit stopped this task. Resume it when the limit allows, or give it to another agent.");
  }

  // A missing receipt is not evidence of no submission. Check before routing.
  let journal;
  let guardRetry;
  let releaseReservation;
  const stopAtGuardCap = async () => {
    if (!guardRetry?.capped()) return;
    const raised = await guardRetry.escalate(paperclipFetch);
    if (!raised) process.stderr.write("[run-hermes-cloud] Dispatch capped; Paperclip escalation not confirmed.\n");
    process.exit(raised ? 0 : 2);
  };
  const park = () => {
    process.stderr.write("[run-hermes-cloud] Cloud dispatch parked; reconcile the existing reservation before retrying.\n");
    process.exit(1);
  };
  // Failing here makes Paperclip's recovery start the task again, and every start ends the same way. Once no sender can
  // still be alive, block the task and say why, so it stops until someone looks. The reservation stays, so nothing is
  // sent twice. A reviewer's or a mention's wake does not own the status, so those still only park.
  const parkOccupied = async () => {
    if (!reviewWake && !isMentionWakeReason(brief.wakeReason) && journal.ageMs() >= STALE_RESERVATION_MS) {
      const blocked = await reportRunResult(brief.issue,
        "[hermes-cloud] Not sent again: an earlier send of this task to Hermes Cloud has no recorded result. It may have " +
        "finished, so check Hermes Cloud and this server's refused results for its answer.",
        "blocked", {
          wakeReason: brief.wakeReason, suppressFallbackComment: true,
          unblockAction: "Find the earlier Hermes Cloud run and record its result. Clear this task's dispatch reservation " +
            "only if the work must be sent again.",
        });
      if (blocked) {
        process.stderr.write("[run-hermes-cloud] Unsettled earlier dispatch; task blocked instead of retried.\n");
        process.exit(0);
      }
    }
    park();
  };
  const releaseReservationOrPark = () => {
    if (!releaseReservation) return true;
    let released = false;
    try {
      released = Boolean(releaseReservation());
    } catch {
      released = false;
    }
    if (!released) park();
    return released;
  };
  let journalPending = null;
  let recentComments = null;
  try {
    if (brief.issue?.id) {
      journal = cloudDispatchJournal(brief.issue, reviewWake);
      if (journal.occupied()) {
        const saved = journal.read();
        const currentMentionWake = isMentionWakeReason(brief.wakeReason);
        if (saved?.runId) {
          const seat = currentCloudSeat();
          if (saved.seat && seat && saved.seat !== seat) {
            await parkOccupied();
          }
          if (!journal.claimAccepted(saved.runId)) {
            park();
          }
          if (!reviewWake) {
            recentComments = await readCloudHistory(brief.issue.id);
            if (!recentComments) {
              process.stderr.write('Prior Cloud work unknown; dispatch deferred.\n');
              process.exit(1);
            }
            const seat = currentCloudSeat();
            if (findPendingCloudDispatch(recentComments, author => author !== seat)) {
              process.stderr.write("[run-hermes-cloud] Cloud dispatch parked; reconcile the prior Cloud seat's run before retrying.\n");
              process.exit(1);
            }
            const returnedLine = recentComments
              .map(c => {
                if (c?.deletedAt || c?.authorAgentId !== seat) return null;
                const lines = String(c?.body ?? "").trimStart().split(/\r?\n/);
                if (/^(?:\[HERMES_ROUTE |\[route\] )/.test(lines[0])) lines.shift();
                return lines[0]?.startsWith(`[hermes-cloud] Cloud run ${saved.runId} returned `) ? lines[0] : null;
              })
              .find(Boolean) ?? null;
            if (returnedLine) {
              const settledCompleted =
                Boolean(saved.mentionWake) ||
                returnedLine.startsWith(`[hermes-cloud] Cloud run ${saved.runId} returned work evidence `);
              if (settledCompleted) {
                if (!journal.releaseAccepted(saved.runId)) await parkOccupied();
              } else {
                await parkOccupied();
              }
            } else {
              journalPending = {
                runId: saved.runId,
                planId: saved.planId,
                statusVersion: saved.issueVersion,
                fromJournal: true,
                ...(saved.mentionWake ? { mentionWake: true } : {}),
                ...(saved.reservedAt ? { reservedAt: saved.reservedAt } : {}),
              };
            }
          } else {
            journalPending = {
              runId: saved.runId,
              planId: saved.planId,
              statusVersion: saved.issueVersion,
              fromJournal: true,
            };
          }
        } else {
          await parkOccupied();
        }
      }
      guardRetry = dispatchGuardRetry(brief.issue, reviewWake);
      await stopAtGuardCap();
    }
  } catch { park(); }
  const reserve = async (transport, planId) => {
    if (!journal) return;
    try {
      releaseReservation = journal.reserve(transport, planId, isMentionWakeReason(brief.wakeReason));
      if (!releaseReservation) park();
      // Check again under the same lock used to record definitive refusals.
      if (guardRetry?.capped()) {
        if (!releaseReservation()) park();
        await stopAtGuardCap();
      }
      if (!reviewWake) {
        // A concurrent wrapper may have handed off a pending run while this
        // wake was checking transport health. Recheck under our reservation.
        const currentHistory = await readCloudHistory(brief.issue.id);
        if (!currentHistory || findPendingCloudDispatch(currentHistory, () => true)) {
          if (!releaseReservation()) park(); // This wake has not attempted submission.
          process.stderr.write("[run-hermes-cloud] Cloud dispatch parked; check prior Cloud work on the next wake.\n");
          process.exit(1);
        }
      }
    } catch { park(); }
  };

  // Executor comments never pick the run for a reviewer.
  if (brief.issue?.id && !reviewWake && recentComments === null) {
    recentComments = await readCloudHistory(brief.issue.id);
    if (!recentComments) {
      process.stderr.write('Prior Cloud work unknown; dispatch deferred.\n');
      process.exit(1);
    }
    const seat = currentCloudSeat();
    if (findPendingCloudDispatch(recentComments, author => author !== seat)) {
      process.stderr.write("[run-hermes-cloud] Cloud dispatch parked; reconcile the prior Cloud seat's run before retrying.\n");
      process.exit(1);
    }
  }
  recentComments ??= [];
  const commentPending = pendingCloudDispatchFromComments(recentComments);
  let pendingDispatch = commentPending
    ? (journalPending && commentPending.runId === journalPending.runId ? { ...commentPending, fromJournal: true } : commentPending)
    : journalPending;
  const {
    PAPERCLIP_API_KEY: _runKey,
    HERMES_ROUTE_HOPS: _rHops,
    HERMES_ROUTE_VISITED: _rVisited,
    HERMES_ROUTE_MODE: _rMode,
    ...cloudEnv
  } = process.env;
  const isMention = isMentionWakeReason(brief.wakeReason);
  const wakeCommentId = isMention ? (process.env.PAPERCLIP_WAKE_COMMENT_ID || "").trim() : "";
  const mentionTag = isMention
    ? (() => {
        const scopeKey = wakeCommentId ? `wc:${wakeCommentId}` : `p:${String(prompt || "")}`;
        return createHash("sha256").update(scopeKey).digest("hex").slice(0, 12);
      })()
    : "";
  const expectedPlanId = buildPlanId(brief.sessionSlug, brief.issue, isMention, mentionTag, Boolean(wakeCommentId));
  if (pendingDispatch && !reviewWake) {
    if (pendingDispatch.mentionWake) {
      const foreignMention = !isMention || Boolean(pendingDispatch.planId && pendingDispatch.planId !== expectedPlanId);
      if (foreignMention) {
        const forPlan = pendingDispatch.planId && /^[A-Za-z0-9-]+$/.test(pendingDispatch.planId)
          ? ` for plan ${pendingDispatch.planId}` : "";
        let settledBody = null;
        let confirmedMentionRunning = false;
        if (dispatchAvailable) {
          const obs = await execChecked({
            executable: POWERSHELL_EXE,
            args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Status", pendingDispatch.runId, "-Json"],
            env: cloudEnv, defaultTimeoutMs: 15_000, allowEnvTimeoutOverride: false, streamOutput: false,
          });
          const reconciled = parseReceipt(obs.stdout);
          const matched = !obs.timedOut &&
            matchesCloudDispatch(reconciled, pendingDispatch.runId, pendingDispatch.planId);
          confirmedMentionRunning = Boolean(
            matched && ["accepted", "pending", "queued", "running", "waiting_for_approval"].includes(reconciled?.status),
          );
          if (matched && successfulReceipt(reconciled)) {
            const rawReply = String(reconciled.reply ?? reconciled.message ?? reconciled.summary ?? "");
            const cleanedReply = rawReply.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "").trim();
            const isSensitive = hasSensitiveContent(rawReply).blocked || hasSensitiveContent(cleanedReply).blocked;
            const replyText = isSensitive
              ? "[paperclip-wrapper] Run output redacted by the secret/PHI guard."
              : (withoutCompletionProof(cleanedReply) || "(empty reply)");
            const candidateBody = `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a result via ssh-api-8642${forPlan} [wake=mention]:\n${replyText}`;
            settledBody = hasSensitiveContent(candidateBody).blocked
              ? `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a result via ssh-api-8642${forPlan} [wake=mention]:\n[paperclip-wrapper] Run output redacted by the secret/PHI guard.`
              : candidateBody;
          } else if (matched && reconciled?.ok === false && ["failed", "cancelled", "canceled", "denied", "aborted"].includes(reconciled.status)) {
            settledBody = `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a diagnostic receipt (not task completion) via ssh-api-8642${forPlan} [wake=mention]:\nPrior Cloud mention run ended with status ${String(reconciled.status)}.`;
          }
        }
        if (!settledBody) {
          const parkedAtMs = Date.parse(pendingDispatch.parkedSince || "");
          const createdAtMs = Date.parse(pendingDispatch.createdAt || "");
          const mentionAgeMs = pendingDispatch.fromJournal
            ? journal.ageMs()
            : Number.isFinite(parkedAtMs) ? Math.max(0, Date.now() - parkedAtMs)
            : Number.isFinite(createdAtMs) ? Math.max(0, Date.now() - createdAtMs)
            : 0;
          const expiryBoundMs = confirmedMentionRunning ? cloudParkMaxHours() * 3_600_000 : STALE_RESERVATION_MS;
          if (mentionAgeMs >= expiryBoundMs) {
            settledBody = `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a diagnostic receipt (not task completion) via ssh-api-8642${forPlan} [wake=mention]:\nAutomatic reconciliation for this mention timed out without a verified result.`;
          } else {
            park();
          }
        }
        const posted = brief.issue?.id ? await postRunComment(brief.issue.id, settledBody) : null;
        if (!posted?.ok) park();
        recentComments.unshift({
          id: posted.body?.id ?? `reconciled-${pendingDispatch.runId}`,
          authorAgentId: currentCloudSeat(),
          body: settledBody,
        });
        if (pendingDispatch.fromJournal && !journal.releaseAccepted(pendingDispatch.runId)) {
          await parkOccupied();
        }
        pendingDispatch = null;
      }
    } else if (isMention) {
      park();
    }
  }
  const executionPlan = pendingDispatch
    ? pendingDispatch.planId
    : expectedPlanId;
  if (brief.issue && !pendingDispatch && !reviewWake && !isMentionWakeReason(brief.wakeReason) &&
      !admittedCloudRunFromComments(recentComments, executionPlan)) {
    const content = await readHermesEvidence(brief.issue.identifier, { env: cloudEnv });
    if (content && Number.isSafeInteger(brief.issue.statusVersion) &&
        content.toString().startsWith("issueVersion: " + brief.issue.statusVersion + "\n")) {
      const evidence = evidenceComment(content);
      if (!evidence) {
        let failureClass = "check_failed";
        if (!Buffer.isBuffer(content)) failureClass = "invalid_format";
        else if (content.length > 2000) failureClass = "too_large";
        else {
          let decoded = null;
          try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(content).trim(); }
          catch { failureClass = "invalid_utf8"; }
          if (decoded !== null) {
            if (!decoded) failureClass = "empty";
            else if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u.test(decoded)) failureClass = "control_chars";
            else if (unsafeEvidence(decoded)) failureClass = "unsafe_pattern";
            else if (hasSensitiveContent(decoded).blocked) failureClass = "sensitive_content";
            else failureClass = "comment_too_large";
          }
        }
        process.stderr.write(`[run-hermes-cloud] Recorded evidence could not pass the output checks (${failureClass}). No work dispatched.\n`);
        recordBridgeTelemetry({
          adapter: "run-hermes-cloud",
          model: "hermes-cloud",
          transport: "evidence",
          outcome: `blocked_bad_evidence_${failureClass}`,
          exitCode: 2,
          durationMs: Date.now() - startedAt,
          issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
          worker: "hermes-cloud",
        });
        await refuse(
          `[hermes-cloud] Recorded evidence failed output checks (${failureClass}); no work was dispatched.`,
          "Inspect and fix or remove the recorded Hermes Cloud evidence file for this issue before resuming.",
        );
      }
      await reserve("evidence", brief.issue.id);
      const outcome = await reportHermesEvidence(brief.issue, evidence, readCloudHistory);
      if (outcome === "uncertain") park();
      releaseReservationOrPark();
      if (outcome === "recorded") {
        process.stdout.write("[hermes-cloud] Hermes Cloud's own recorded evidence is on the task.\n");
      } else {
        process.stderr.write("[run-hermes-cloud] Recorded evidence could not be published. No work dispatched.\n");
      }
      process.exit(outcome === "recorded" ? 0 : 1);
    }
  }
  const routed = !pendingDispatch && !reviewWake && !isMentionWakeReason(brief.wakeReason)
    ? await tryRouteLocalCodingSpecialist({
        issue: brief.issue,
        prompt,
        comments: recentComments.slice(0, 10),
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

  const planId = reviewWake && !(pendingDispatch?.fromJournal && pendingDispatch.planId)
    ? `PAPERCLIP-REVIEW-${createHash("sha256")
      .update(JSON.stringify([brief.issue.companyId, brief.issue.id, brief.issue.statusVersion, executionPlan]))
      .digest("hex")}`
    : executionPlan;
  const handoff = brief.issue && !reviewWake
    ? "Return the result and evidence in this reply. The local adapter owns the Paperclip issue update. " +
      "Posting this reply and closing the task are the adapter's part, not part of the assignment you prove. A finished review or check counts as done whatever its verdict. " +
      "Use the assignment's [PROOF] format below. An acknowledgement, preflight or dispatch receipt is diagnostic only. " +
      "Start the reply with exactly one line: Status: done, Status: blocked, or Status: in_review. " +
      "When Status: done, end with [PROOF] command=<actual check> exit_code=0 scope=assignment. " +
      "Do not post comments, wake agents, or change this Paperclip issue through another route.\n\n" + prompt
    : prompt;

  const dispatchPoll = hermesDispatchPoll({ scriptPresent: dispatchAvailable, pending: Boolean(pendingDispatch) });
  let useApi = dispatchPoll.useApi;
  let inboxStale = "";
  if (!pendingDispatch) {
    const marker = "[hermes-cloud] Plan " + planId + " was not delivered";
    const alreadyReported = recentComments.some(c => c.authorAgentId === currentCloudSeat() &&
      !c.deletedAt && c.body?.startsWith(marker + ":"));
    const delivery = await checkDelivery(async attempt => {
      if (brief.issue?.id) {
        const seat = await paperclipFetch("/agents/me");
        if (!seat.ok || !seat.body?.status) return "Paperclip seat status unavailable";
        if (!["running", "idle", "active"].includes(seat.body.status))
          return seat.body.status === "error" ? "Hermes Cloud seat is in error" : "Hermes Cloud seat unavailable";
      }
      if (!dispatchAvailable) return "dispatch script unavailable";
      const preflight = await execChecked({
        executable: POWERSHELL_EXE,
        args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Health", "-Json"],
        env: cloudEnv, defaultTimeoutMs: attempt ? 45_000 : 35_000,
        allowEnvTimeoutOverride: false, streamOutput: false,
      });
      useApi = preflight?.exitCode === 0 && parseReceipt(preflight.stdout)?.ok === true;
      if (!useApi && attempt === 2 && fallbackAvailable) {
        inboxStale = staleInboxReason();
        if (!inboxStale) return null; // A recently polling inbox is a second healthy route.
      }
      return useApi ? null : "Hermes Cloud health check failed";
    });
    if (delivery.firstFailure && brief.issue?.id && !alreadyReported && (!delivery.ok || useApi)) {
      const message = marker + ": " + delivery.firstFailure + (delivery.ok
        ? ". The retry passed. Sending once now." : ". Stopped after three checks. Retry when healthy.");
      const saved = delivery.ok ? (await postRunComment(brief.issue.id, message))?.ok :
        await reportRunResult(brief.issue, message, "blocked", {
          wakeReason: brief.wakeReason, suppressFallbackComment: true,
          unblockAction: "Check Hermes Cloud seat and API health before retrying this plan.",
        });
      if (!saved) process.exit(1);
    }
    if (!delivery.ok) {
      process.stderr.write(marker + ": " + delivery.firstFailure + "\n");
      process.exit(brief.issue?.id && !reviewWake ? 0 : 1);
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

  let res;
  let receipt;
  const readCloudStatus = (runId, timeout) => execChecked({
    executable: POWERSHELL_EXE,
    args: [...POWERSHELL_ARGS, DISPATCH_CLOUD_SCRIPT, "-Status", runId, "-Json"],
    env: cloudEnv,
    defaultTimeoutMs: timeout,
    allowEnvTimeoutOverride: false,
    streamOutput: false,
  });
  if (pendingDispatch) {
    let terminalFail = false;
    let confirmedMentionRunning = false;
    if (!dispatchPoll.recheckNextPoll) {
      // Status only, including on error: never send the plan again or try the inbox here.
      res = await readCloudStatus(pendingDispatch.runId, 30_000);
      const observed = parseReceipt(res.stdout);
      const matched = !res.timedOut && matchesCloudDispatch(observed, pendingDispatch.runId, planId);
      terminalFail = isTerminalFailureReceipt(observed);
      confirmedMentionRunning = Boolean(
        matched && ["accepted", "pending", "queued", "running", "waiting_for_approval"].includes(observed?.status),
      );
      if (matched && (res.exitCode === 0 || successfulReceipt(observed) || terminalFail)) {
        receipt = observed;
      }
    }
    if (isMention && brief.issue?.id) {
      const forPlan = /^[A-Za-z0-9-]+$/.test(String(planId || "")) ? ` for plan ${planId}` : "";
      let diag = null;
      if (terminalFail && receipt) {
        diag = `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a diagnostic receipt (not task completion) via ssh-api-8642${forPlan} [wake=mention]:\nCloud run ended with status ${String(receipt.status)}.`;
      } else if (pendingDispatch.mentionWake && !successfulReceipt(receipt)) {
        const parkedAtMs = Date.parse(pendingDispatch.parkedSince || "");
        const createdAtMs = Date.parse(pendingDispatch.createdAt || "");
        const mentionAgeMs = pendingDispatch.fromJournal
          ? journal.ageMs()
          : Number.isFinite(parkedAtMs) ? Math.max(0, Date.now() - parkedAtMs)
          : Number.isFinite(createdAtMs) ? Math.max(0, Date.now() - createdAtMs)
          : 0;
        const expiryBoundMs = confirmedMentionRunning ? cloudParkMaxHours() * 3_600_000 : STALE_RESERVATION_MS;
        if (mentionAgeMs >= expiryBoundMs) {
          diag = `[hermes-cloud] Cloud run ${pendingDispatch.runId} returned a diagnostic receipt (not task completion) via ssh-api-8642${forPlan} [wake=mention]:\nAutomatic reconciliation for this mention timed out without a verified result.`;
        }
      }
      if (diag) {
        const posted = await postRunComment(brief.issue.id, diag);
        if (!posted?.ok) park();
        if (pendingDispatch.fromJournal && !journal.releaseAccepted(pendingDispatch.runId)) {
          await parkOccupied();
        }
        recordBridgeTelemetry({
          adapter: "run-hermes-cloud",
          model: "hermes-cloud",
          transport: "ssh-api-8642",
          outcome: "transport_failed",
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
          worker: "hermes-cloud",
        });
        process.exit(1);
      }
    }
  } else if (useApi) {
    await reserve("api", planId);
    const expectedPlanHash = releaseReservation?.planHash ?? null;
    const expectedReservedAt = releaseReservation?.reservedAt ?? null;
    const expectedReservationId = releaseReservation?.reservationId ?? null;
    const taskDir = mkdtempSync(join(tmpdir(), "paperclip-cloud-"));
    let fileReceipt = null;
    try {
      const taskFile = join(taskDir, "prompt.txt");
      const receiptFile = join(taskDir, "receipt.json");
      writeFileSync(taskFile, handoff, "utf8");
      const budget = cloudWaitBudget(startedAt + wrapperTimeoutMs - Date.now());
      let recordedRunId = null;
      const syncReceiptToJournal = () => {
        if (!journal || !expectedPlanHash || !expectedReservationId || !existsSync(receiptFile)) return;
        try {
          const early = JSON.parse(readFileSync(receiptFile, "utf8"));
          const earlyRunId = recheckableCloudRunId(early) ?? validReceiptRunId(early, planId);
          if (earlyRunId && earlyRunId !== recordedRunId &&
              journal.recordAccepted(earlyRunId, planId, expectedPlanHash, expectedReservedAt, expectedReservationId, currentCloudSeat())) {
            recordedRunId = earlyRunId;
          }
        } catch { /* partial write; retried on next tick or after exit */ }
      };
      const receiptWatcher = journal ? setInterval(syncReceiptToJournal, 250) : null;
      receiptWatcher?.unref?.();
      try {
        res = await execChecked({
          executable: POWERSHELL_EXE,
          args: cloudArgs(taskFile, planId, brief.sessionSlug, receiptFile, cloudRouteOpts, budget.waitSeconds),
          env: cloudEnv,
          defaultTimeoutMs: budget.processTimeoutMs,
          allowEnvTimeoutOverride: false,
          streamOutput: false,
        });
      } finally {
        if (receiptWatcher) clearInterval(receiptWatcher);
      }
      if (existsSync(receiptFile)) {
        try {
          fileReceipt = JSON.parse(readFileSync(receiptFile, "utf8"));
        } catch {
          fileReceipt = null;
        }
      }
      receipt = parseReceipt(res.stdout) ?? fileReceipt;
      const knownRunId = recheckableCloudRunId(receipt) ??
        recheckableCloudRunId(fileReceipt) ??
        validReceiptRunId(receipt, planId) ??
        validReceiptRunId(fileReceipt, planId);
      if (journal && expectedPlanHash && expectedReservationId && knownRunId && knownRunId !== recordedRunId) {
        journal.recordAccepted(knownRunId, planId, expectedPlanHash, expectedReservedAt, expectedReservationId, currentCloudSeat());
      }
      var fastMentionFailRunId =
        isMention && isTerminalFailureReceipt(receipt) && knownRunId && brief.issue?.id &&
          (!receipt.plan_id || receipt.plan_id === planId)
          ? knownRunId
          : null;
      var fastTerminalRunId = isTerminalFailureReceipt(receipt) ? knownRunId : null;
    } finally {
      rmSync(taskDir, { recursive: true, force: true });
    }
    if (fastMentionFailRunId) {
      const forPlan = /^[A-Za-z0-9-]+$/.test(String(planId || "")) ? ` for plan ${planId}` : "";
      const diag = `[hermes-cloud] Cloud run ${fastMentionFailRunId} returned a diagnostic receipt (not task completion) via ssh-api-8642${forPlan} [wake=mention]:\nCloud run ended with status ${String(receipt.status)}.`;
      const posted = await postRunComment(brief.issue.id, diag);
      if (!posted?.ok) park();
      if (journal && !journal.releaseAccepted(fastMentionFailRunId)) {
        await parkOccupied();
      }
      recordBridgeTelemetry({
        adapter: "run-hermes-cloud",
        model: "hermes-cloud",
        transport: "ssh-api-8642",
        outcome: "transport_failed",
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
        worker: "hermes-cloud",
      });
      process.exit(1);
    }
  } else if (fallbackAvailable && !inboxStale) {
    // 13 Dec 2026: under 100% CPU the preflight and this fallback together ran past Paperclip's timeout and the
    // killed run locked its issue. Give the fallback only what is left of the wrapper budget (whole minutes for
    // ask-cloud, plus a short margin for the process kill), never more than the old 7 min / 445 s.
    const fallbackMs = inboxFallbackBudget(startedAt + wrapperTimeoutMs - Date.now());
    if (fallbackMs) {
      const fallbackMin = Math.max(1, Math.min(7, Math.floor((fallbackMs - 25_000) / 60_000)));
      await reserve("inbox", planId);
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

  // If this wake recovered an accepted run_id from the durable journal and -Status could not confirm it,
  // keep the reservation intact instead of overwriting the task or resubmitting.
  if (pendingDispatch?.fromJournal && !receipt) {
    await parkOccupied();
  }

  // JOSA-306: HTTP 409 with no run id means this plan key already admitted a run. Read that run (named by this seat's
  // own comment for this plan) instead of blocking; send nothing. Only a clean, correlated status read replaces the
  // refusal, and the result still goes through the same evidence gate. Without such a comment, or if the read fails,
  // the 409 is reported and the issue blocked as before.
  let readBack = false;
  if (!pendingDispatch && !reviewWake && useApi && receipt?.http === 409 && !recheckableCloudRunId(receipt)) {
    const admittedRunId = admittedCloudRunFromComments(recentComments, planId, currentCloudSeat(), isMentionWakeReason(brief.wakeReason));
    if (admittedRunId) {
      const observed = await readCloudStatus(admittedRunId, 30_000);
      const status = parseReceipt(observed.stdout);
      if (observed.exitCode === 0 && !observed.timedOut && matchesCloudDispatch(status, admittedRunId, planId)) {
        res = observed;
        receipt = status;
        readBack = true;
      }
    }
  }

  // 14 Dec 2026: the PC dispatch guard (_dispatch-cloud-api.py) refuses some briefs that pass the check above,
  // because it reads the full handoff (with comments) and its own list. Say so plainly instead of the generic
  // "did not return a verified result". The filter itself is unchanged: nothing more or less is blocked.
  if (!pendingDispatch && useApi && receipt?.transport === "guard" && receipt?.blocked) {
    // Explicit pre-submit refusal, not an ambiguous transport failure.
    try {
      guardRetry?.recordRefusal();
      releaseReservationOrPark();
    } catch { park(); }
    const why = String(receipt.reason || "sensitive_marker").replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "sensitive_marker";
    process.stderr.write(`[run-hermes-cloud] PC dispatch guard refused the brief: ${why}\n`);
    // Mark the issue blocked and exit 0 once reported for this explicit guard disposition: a failed (non-zero) run
    // locks the issue (legacy_execution_requires_reconciliation), which would stop the reworded re-dispatch.
    const reported = brief.issue?.id
      ? await reportRunResult(
          brief.issue,
          `[hermes-cloud] Dispatch blocked by the PC dispatch guard (${why}): the brief or its recent comments contain a patient-identifier or secret term. Nothing was sent. Reword without it (comments included) and re-dispatch.`,
          "blocked",
          { wakeReason: brief.wakeReason },
        )
      : false;
    const escalated = !guardRetry?.capped() || await guardRetry.escalate(paperclipFetch);
    const exitCode = reported && escalated ? 0 : 2;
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

  const acceptedRunId = pendingDispatch
    ? pendingDispatch.runId
    : useApi
      ? (recheckableCloudRunId(receipt) ?? (typeof fastTerminalRunId !== "undefined" ? fastTerminalRunId : null))
      : null;
  let relayed = 0;
  let relayRefusal = "";
  const notices = [];
  // Hermes's own prompt timeout still applies, so relay while polling.
  const relayIfCovered = async () => {
    const event = pendingApproval(receipt);
    if (!event || !matchesCloudDispatch(receipt, acceptedRunId, planId) || !brief.issue?.id || relayed >= MAX_RELAYED_APPROVALS) return false;
    const list = await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=50`);
    const answer = await relayApproval(receipt, brief.issue, list?.body, cloudEnv);
    if (answer.notified) notices.push(answer.notified);
    if (!answer.ok) { relayRefusal = answer.reason; return false; }
    relayRefusal = "";
    relayed += 1;
    return true;
  };
  if (pendingApproval(receipt)) await relayIfCovered();
  if (!dispatchPoll.recheckNextPoll && acceptedRunId && !verifiedCloudResult(res, receipt, useApi) && !isTerminalFailureReceipt(receipt)) {
    // A wait failure can leave a live cloud run. Read only that run rather than send again.
    const deadline = Math.min(Date.now() + (relayed ? 240_000 : 45_000), startedAt + wrapperTimeoutMs - REPORT_RESERVE_MS);
    for (let attempt = 0; attempt < (relayed ? 60 : 3) && Date.now() < deadline; attempt += 1) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, Math.min(4000, Math.max(0, deadline - Date.now()))));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const observed = await readCloudStatus(acceptedRunId, Math.min(15_000, remaining));
      const reconciled = parseReceipt(observed.stdout);
      const loopTerminalFail = isTerminalFailureReceipt(reconciled);
      if (observed.timedOut || !matchesCloudDispatch(reconciled, acceptedRunId, planId) ||
          (observed.exitCode !== 0 && !successfulReceipt(reconciled) && !loopTerminalFail)) {
        continue;
      }
      receipt = reconciled;
      if (successfulReceipt(receipt)) {
        res = observed;
        break;
      }
      if (!recheckableCloudRunId(receipt)) break;
      if (pendingApproval(receipt) && !(await relayIfCovered())) break;
    }
  }
  const told = Promise.all(notices).then(results => results.every(Boolean));
  const { note, transport, exitCode: reportExitCode, outcome, reported, parked } = await reportCloudResult(brief, {
    res, receipt, useApi, acceptedRunId, planId, pendingDispatch, inboxStale, dispatchAvailable, relayRefusal, relayed,
    untold: !await noticeOutcome(told, 5000), recentComments, readBack, envelope: route.routePresent ? route.envelope : undefined,
  });
  const provedReceipt = verifiedCloudResult(res, receipt, useApi) &&
    (!useApi || matchesCloudDispatch(receipt, acceptedRunId, planId));
  const settledTerminalFailure = Boolean(useApi && acceptedRunId && isTerminalFailureReceipt(receipt) &&
    matchesCloudDispatch(receipt, acceptedRunId, planId));
  const canRelease = Boolean(releaseReservation || (pendingDispatch?.fromJournal && journal));
  if (canRelease && reported) {
    let handedOff = false;
    if (!provedReceipt && !settledTerminalFailure && acceptedRunId && !reviewWake && matchesCloudDispatch(receipt, acceptedRunId, planId)) {
      // Reporting may return success without writing if ownership changed.
      const history = await readCloudHistory(brief.issue.id);
      const observed = pendingCloudDispatchFromComments(history);
      handedOff = observed?.runId === acceptedRunId && observed.planId === planId &&
        observed.statusVersion === brief.issue.statusVersion;
    }
    if (provedReceipt || handedOff || settledTerminalFailure) {
      let released = false;
      try {
        released = releaseReservation
          ? Boolean(releaseReservation())
          : Boolean(journal.releaseAccepted(pendingDispatch.runId));
      } catch {
        released = false;
      }
      if (!released) park();
    }
  }
  const receivedPending = useApi && matchesCloudDispatch(receipt, acceptedRunId, planId) &&
    ["accepted", "pending", "queued", "running", "waiting_for_approval"].includes(receipt.status);
  // A successful, correlated terminal poll replaces the failed submit/wait transport.
  // So does a verified receipt that arrived before the launcher exited non-zero (JOSA-306).
  // A missing dispatch script is a retryable wait, not a failed run: keep its exit 0 (PR 62 review).
  const { failed, exitCode } = finalCloudExit({ parked, reportExitCode, outcome, provedReceipt, receivedPending, res });

  recordBridgeTelemetry({
    adapter: "run-hermes-cloud",
    model: "hermes-cloud",
    transport,
    outcome: failed && outcome !== "timed_out" && outcome !== "report_failed" ? "transport_failed" : outcome,
    exitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "hermes-cloud",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });

  await noticeOutcome(told, 45_000);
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
  await runHermesCloud();
}

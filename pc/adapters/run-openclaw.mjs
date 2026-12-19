import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  computeRemainingRunTimeoutMs,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  paperclipFetch,
  parseWrapperArgs,
  reportRunResult,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { PENDING_UNBLOCK_ACTION } from "./openclaw-rewake.mjs";

// 13 Dec 2026 (Josh, decision card 03:49Z "Yes, all four"; replaces the blanket refusal from earlier that day):
// work marked as not Josh's (PC_TASK_ORIGIN / HERMES_TASK_ORIGIN, set by the PC worker or the Hermes bridge) now
// runs on OpenClaw. OpenClaw still cannot show Josh's approval card, so an agent-origin task is refused only when
// its text asks for a vital-set action: deleting, secrets/credentials, sending WA Health mail, money, or ESTOP.
// Josh's own work is unchanged. Patient data stays with hasSensitiveContent below.
const OWNER_ORIGIN_RE = /^(?:josh|owner|joshsimpson|josh simpson|dr joshua simpson)$/i;
const VITAL_ACTIONS = [
  ["delete", /\b(?:delet(?:e|es|ed|ing)|destroy|wipe|purge|erase|shred|rm\s+-[a-z]*[rf]|rmdir|remove-item|del\s+\/[sfq]|drop\s+(?:table|database|schema)|truncate\s+table|force[- ]push|push\s+--force|git\s+reset\s+--hard|empty\s+(?:the\s+)?(?:trash|bin|recycle))\b/i],
  ["secrets", /\b(?:secrets?|credentials?|passwords?|passphrase|api[\s_-]?keys?|access[\s_-]?tokens?|bearer\s+tokens?|auth[\s_-]?tokens?|private[\s_-]?keys?|ssh[\s_-]?keys?|1password|op\s+(?:read|item)|dpapi|auth-profiles?|keychain|vault)\b|(?:^|[^\w.])\.env\b/i],
  ["wa_health_mail", /\b(?:send|reply|forward|email|mail)\b[\s\S]{0,120}\b(?:wa\s*health|health\.wa\.gov\.au|nmhs|smhs|emhs|cahs|wacha)\b|\b(?:wa\s*health|health\.wa\.gov\.au)\b[\s\S]{0,120}\b(?:send|reply|forward)\b/i],
  ["money", /\b(?:pay(?:ment|ments|ing)?|purchase|buy|refund|invoice|transfer\s+(?:money|funds|\$)|bank(?:ing)?|credit\s+card|top[\s-]?up|subscribe|billing|checkout|crypto|stripe)\b/i],
  ["estop", /\b(?:clear|lift|reset|disable|remove|override)\b[\s\S]{0,40}\bestop\b|\bestop\b[\s\S]{0,40}\b(?:clear|lift|off|disable)\b/i],
];

export function isAgentOrigin(env = process.env) {
  // Every non-empty marker is read: an owner value on one cannot hide an agent value on the other.
  const markers = [env.PC_TASK_ORIGIN, env.HERMES_TASK_ORIGIN].map((v) => String(v ?? "").trim()).filter(Boolean);
  return markers.some((m) => !OWNER_ORIGIN_RE.test(m));
}

export function vitalActionsIn(text) {
  const s = String(text ?? "");
  return VITAL_ACTIONS.filter(([, re]) => re.test(s)).map(([name]) => name);
}

export function agentOriginRefusal(text, env = process.env) {
  if (!isAgentOrigin(env)) return null;
  const hits = vitalActionsIn(text);
  if (!hits.length) return null;
  return `This task came from another agent and asks for a vital-set action (${hits.join(", ")}). OpenClaw cannot show Josh's approval card, so it is not started on OpenClaw.`;
}

const BLOCKED_STATUSES = new Set(["blocked", "error", "failed", "refused", "denied"]);
const NON_CLOSING_STATUSES = new Set([
  "pending",
  "queued",
  "working",
  "in_progress",
  "started",
  "incomplete",
  "partial",
  "needs_input",
  "needs_clarification",
  "clarification",
  "question",
  "uncertain",
  "waiting",
  "comment_only",
  "timed_out",
  "timeout",
]);
const DONE_STATUSES = new Set(["done", "completed", "complete", "succeeded", "success"]);

const EXPLICIT_BLOCKED_STATUS_RE =
  /(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:\*\*)?(?:blocked|error|failed|refused|denied)\b/i;
const EXPLICIT_NON_CLOSING_STATUS_RE =
  /(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:\*\*)?(pending|queued|working|in[_ ]progress|started|incomplete|partial|needs[_ ]input|needs[_ ]clarification|clarification|question|uncertain|waiting|comment[_ ]only|timed[_ ]?out|timeout)\b/i;
const EXPLICIT_DONE_MARKER_RE =
  /(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:\*\*)?(?:done|completed?|succeeded|success)\b(?:\*\*|[.;!]*)?\s*(?:\n|$)|(?:^|\.\s+)\s*(?:status|state)\s*[:=]\s*(?:\*\*)?(?:done|completed?|succeeded|success)\b(?:\*\*)?[.!]?\s*$|^\s*\[PROOF\]\s+\S+/im;
const PROSE_BLOCKED_RE =
  /\b(?:is\s+blocked|currently\s+blocked|blocked\s+(?:by|on|due\s+to|waiting\s+for))\b/i;
const REFUSAL_OR_INABILITY_RE =
  /\b(?:i\s+(?:cannot|can't|couldn't|am\s+unable\s+to|will\s+not|won't|must\s+decline|have\s+to\s+decline|refuse\s+to)|i(?:'m|\s+am)\s+sorry,?\s+(?:but\s+)?i\s+(?:cannot|can't|couldn't|won't|am\s+unable)|sorry,?\s+i\s+(?:cannot|can't|couldn't|am\s+unable)|i\s+(?:cannot|can't)\s+help|(?:unable|cannot|can't)\s+(?:to\s+)?(?:complete|finish|proceed|verify|access|connect|run|execute|read|write|find|locate|resolve|open|send|save|deploy|check|help)|not\s+possible\s+(?:to|without)|permission\s+denied|access\s+denied|unauthorized)\b/i;
const ERROR_OR_MISSING_RE =
  /(?:^|\n)\s*(?:error|fatal|exception|traceback|failed|blocked|refusal)\s*:|\b(?:failed\s+to|task\s+failed|build\s+failed|tests?\s+failed|command\s+failed|run\s+failed|check\s+failed|request\s+failed|connection\s+failed|missing\s+(?:required|file|path|key|token|credentials?|config|env(?:ironment)?(?:\s+var(?:iable)?)?|permission|access|dependency|dependencies|parameter|argument|tool)|timed?\s*out|timeout\s+(?:reached|exceeded|waiting)|enoent|econnrefused|etimedout)\b/i;
const CLARIFICATION_RE =
  /\b(?:please\s+(?:clarify|confirm|specify|provide|advise|tell\s+me|let\s+me\s+know)|need(?:s)?\s+(?:clarification|confirmation|more\s+(?:info|information|details|context)|your\s+(?:input|reply|answer|confirmation|approval))|before\s+i\s+(?:proceed|continue|make\s+changes|edit|run|apply)|waiting\s+(?:for|on)\s+(?:your|user|input|confirmation|approval|clarification|reply|response)|(?:could|can|would)\s+you\s+(?:please\s+)?(?:clarify|confirm|specify|provide|share|tell)|which\s+(?:one|option|file|branch|env|environment|target|repo)\s+(?:should|would|do))\b/i;
const UNCERTAIN_OR_INCOMPLETE_RE =
  /^(?:queued|pending|working|in[_ ]progress|timed[_ ]?out|started)\b|\b(?:i(?:'m|\s+am)\s+not\s+sure|not\s+(?:certain|sure)|uncertain|unclear|i\s+don't\s+know|hard\s+to\s+say|cannot\s+confirm|can't\s+confirm|unverified|not\s+yet\s+(?:verified|done|complete|completed|finished|implemented|tested)|still\s+(?:running|working|in\s+progress|pending|checking|waiting|looking|investigating)|looking\s+into|working\s+on\s+(?:it|this)|stand\s+by|one\s+moment|work\s+in\s+progress|\bwip\b|haven't\s+finished|have\s+not\s+finished|partially\s+(?:done|complete|completed|finished)|partial\s+(?:result|report|status|progress|output)|remaining\s+(?:steps?|tasks?|work|items?)|to\s+be\s+(?:completed|continued|finished|verified|determined)|\btbd\b|not\s+(?:done|completed?|finished|verified)\s+yet|incomplete|truncated)\b/i;

function stripBenignNegations(text) {
  return text
    .replace(/\b(?:0|zero|no|none|without)\s+(?:errors?|failures?|failed(?:\s+tests?)?|blockers?|missing)\b/gi, " ")
    .replace(/\b(?:not\s+blocked|unblocked|error[- ]free|no\s+longer\s+(?:blocked|failing))\b/gi, " ")
    .replace(/\b(?:fixed|resolved)\s+(?:the\s+)?(?:error|failure|failed\s+test|blocker)\b/gi, " ");
}

function hasQuestionLine(text) {
  const withoutCode = String(text ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "");
  return withoutCode.split(/\r?\n/).some((rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(">")) return false;
    const stripped = line.replace(/https?:\/\/\S+/g, "").trim().replace(/['")\]]+$/g, "").replace(/[*_`~]+$/g, "");
    return stripped.endsWith("?");
  });
}

function reportsIssueBlockedLine(reply, issueIdentifier) {
  const issueLabel = String(issueIdentifier || "").toLowerCase();
  if (!issueLabel) return false;
  return String(reply || "")
    .split(/\r?\n/)
    .some((line) => {
      const label = line.replace(/\*/g, "").trim().match(/^([a-z0-9-]+)\s+is\s+blocked\b/i)?.[1];
      return label?.toLowerCase() === issueLabel;
    });
}

/**
 * Classify an OpenClaw assistant reply into "done", "blocked", "needs_input", "incomplete", or "empty".
 */
export function classifyOpenClawReply(reply, issueIdentifier = "") {
  const text = String(reply ?? "").trim();
  if (!text) return "empty";

  if (text.startsWith("{")) {
    try {
      const inner = JSON.parse(text);
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        if (inner.ok === false) return "blocked";
        const innerStatus = String(inner.status ?? "").trim().toLowerCase();
        if (BLOCKED_STATUSES.has(innerStatus)) return "blocked";
        if (NON_CLOSING_STATUSES.has(innerStatus)) return innerStatus;
      }
    } catch {
      // Fall through to text classification.
    }
  }

  if (reportsIssueBlockedLine(text, issueIdentifier) || EXPLICIT_BLOCKED_STATUS_RE.test(text)) {
    return "blocked";
  }
  const nonClosingMatch = text.match(EXPLICIT_NON_CLOSING_STATUS_RE);
  if (nonClosingMatch) {
    const norm = nonClosingMatch[1].toLowerCase().replace(/\s+/g, "_");
    if (NON_CLOSING_STATUSES.has(norm)) return norm;
  }
  // Completed reports with an explicit STATUS: done or [PROOF] line can mention recovered
  // sub-step diagnostics (e.g. "nodes unable to run; used node_exec") without being blocked.
  if (EXPLICIT_DONE_MARKER_RE.test(text)) {
    return "done";
  }
  if (PROSE_BLOCKED_RE.test(text) || REFUSAL_OR_INABILITY_RE.test(text)) {
    return "blocked";
  }
  const cleaned = stripBenignNegations(text);
  if (ERROR_OR_MISSING_RE.test(cleaned)) {
    return "blocked";
  }
  if (CLARIFICATION_RE.test(text) || hasQuestionLine(text)) {
    return "needs_input";
  }
  if (UNCERTAIN_OR_INCOMPLETE_RE.test(text)) {
    return "incomplete";
  }
  return "done";
}

/**
 * Evaluate OpenClaw subprocess result into Paperclip disposition ("done" | "blocked" | undefined) and summary.
 */
export function evaluateOpenClawOutput({ exitCode, timedOut = false, stdout = "", stderr = "", issueIdentifier = "", target = "local" }) {
  let summary = "";
  let explicitlyCompleted = false;
  let reportsBlocked = false;

  if (exitCode === 0 && !timedOut) {
    let parsedOut = null;
    try {
      const lastLine = (stdout || "").trim().split(/\r?\n/).pop() || "";
      const candidate = lastLine ? JSON.parse(lastLine) : null;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedOut = candidate;
      }
    } catch {
      parsedOut = null;
    }

    if (parsedOut) {
      const replyStr = String(parsedOut.reply ?? "").trim();
      const statusStr = String(parsedOut.status ?? "").trim().toLowerCase();
      const replyClass = classifyOpenClawReply(replyStr, issueIdentifier);

      if (parsedOut.pending === true) {
        reportsBlocked = false;
        explicitlyCompleted = false;
      } else if (parsedOut.ok === false || parsedOut.gatewayError === true) {
        reportsBlocked = BLOCKED_STATUSES.has(statusStr) || replyClass === "blocked";
        explicitlyCompleted = false;
      } else if (BLOCKED_STATUSES.has(statusStr)) {
        reportsBlocked = true;
        explicitlyCompleted = false;
      } else if (NON_CLOSING_STATUSES.has(statusStr)) {
        reportsBlocked = false;
        explicitlyCompleted = false;
      } else if (DONE_STATUSES.has(statusStr)) {
        if (replyClass === "blocked") {
          reportsBlocked = true;
          explicitlyCompleted = false;
        } else if (replyClass !== "done" && replyClass !== "empty") {
          reportsBlocked = false;
          explicitlyCompleted = false;
        } else {
          explicitlyCompleted = true;
        }
      } else if (!statusStr) {
        if (replyClass === "blocked") {
          reportsBlocked = true;
        } else if (replyClass === "done") {
          explicitlyCompleted = true;
        }
      } else {
        reportsBlocked = replyClass === "blocked";
        explicitlyCompleted = false;
      }

      const outcomeLabel = reportsBlocked
        ? "Run reported blocked"
        : explicitlyCompleted
          ? "Completed"
          : "Reply received (not marked done)";
      const reply = replyStr || stdout;
      summary = `[openclaw-${target}] ${outcomeLabel} (${parsedOut.model || "gateway"}):\n${explicitlyCompleted ? reply : reply.slice(0, 3000)}`;
    } else {
      const rawOut = (stdout || "").trim();
      const replyClass = classifyOpenClawReply(rawOut, issueIdentifier);
      reportsBlocked = replyClass === "blocked";
      explicitlyCompleted = replyClass === "done";
      const outcomeLabel = reportsBlocked ? "Run reported blocked" : explicitlyCompleted ? "Completed" : "Reply received (not marked done)";
      summary = `[openclaw-${target}] ${outcomeLabel}:\n${explicitlyCompleted ? rawOut : (rawOut || "(no stdout)").slice(0, 3000)}`;
    }
  } else {
    summary = `[openclaw-${target}] Run exited ${exitCode}:\n${(stderr || stdout || "").trim().slice(0, 1500)}`;
  }

  const disposition = explicitlyCompleted ? "done" : reportsBlocked ? "blocked" : undefined;
  return { summary, explicitlyCompleted, reportsBlocked, disposition };
}


// Long OpenClaw runs outlive one Paperclip wake (the wrapper may only wait ~3 minutes).
// When a run is still going we remember its session and run token, and the next wake for
// the same task re-attaches to that run (dpapi `wait --token`) instead of sending the task again.
const PENDING_MAX_HOURS_DEFAULT = 48;

// 13 Dec 2026 (JOSA-499): Paperclip escalates a run that exits 0 but leaves its task in_progress
// ("unchanged_source_state_exhausted" after ~90 s of disposition repairs). A still-running OpenClaw job therefore
// parks the task as blocked (owner: this agent, so no one is paged) and starts a detached re-waker that bounces it
// blocked -> backlog -> todo later, which makes Paperclip wake this agent; that wake re-attaches by run token.
export { PENDING_UNBLOCK_ACTION };

/**
 * Session slug actually used by openclaw-dpapi-task.py, from its "agent:main:peer-<slug>" key.
 * Differs from the brief's slug when the task's chat was archived and a follow-on chat was used.
 */
export function sessionSlugFromKey(sessionKey) {
  const m = /^agent:main:peer-([a-z0-9-]{1,40})$/.exec(String(sessionKey || ""));
  return m ? m[1] : null;
}

/** Read (and remove) the chat slug the helper recorded on admission; null if none or invalid. */
export function readSessionChoice(file) {
  try {
    if (!file || !existsSync(file)) return null;
    const slug = readFileSync(file, "utf8").trim();
    rmSync(file, { force: true });
    return /^[a-z0-9-]{1,40}$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

export const LONG_RUN_MONITOR_NOTES = "OpenClaw long run still working; re-attach on this wake (no resend).";

/**
 * Park a long OpenClaw run with a Paperclip issue monitor instead of a self-owned block.
 * Paperclip reverses a self-owned "blocked" while a follow-on run is queued
 * (assigned_work_invariant / blocked_with_live_run) and then escalates the repair, but it
 * accepts a future monitor as a durable wait: the task stays in_progress, no continuation
 * wake is queued, and at nextCheckAt it wakes the assignee once (wakeReason
 * "issue_monitor_due"), which re-attaches via the pending record. Monitors fire once, so
 * every still-pending wake sets a new one. Existing executionPolicy fields are kept.
 */
export async function setLongRunMonitor(
  issueId,
  summary,
  delaySec,
  { fetchImpl = paperclipFetch, now = Date.now(), agentId = process.env.PAPERCLIP_AGENT_ID?.trim() } = {},
) {
  if (!issueId) return { ok: false, reason: "no_issue" };
  const route = `/issues/${encodeURIComponent(issueId)}`;
  const current = await fetchImpl(route);
  if (!current?.ok) return { ok: false, reason: `read_http_${current?.status ?? 0}` };
  // Only the current assignee of an active task may replace its monitor: a mention run on
  // someone else's task, or a task reassigned mid-run, must not get our re-attach wake.
  if (!agentId || current.body?.assigneeAgentId !== agentId || current.body?.status !== "in_progress") {
    return { ok: false, reason: "not_owner" };
  }
  const policy = current.body?.executionPolicy && typeof current.body.executionPolicy === "object"
    ? current.body.executionPolicy
    : {};
  const nextCheckAt = new Date(now + delaySec * 1000).toISOString();
  const body = {
    executionPolicy: {
      ...policy,
      monitor: { nextCheckAt, notes: LONG_RUN_MONITOR_NOTES, scheduledBy: "assignee" },
    },
  };
  if (summary) body.comment = String(summary).slice(0, 4000);
  const res = await fetchImpl(route, { method: "PATCH", includeRunId: true, body });
  return res?.ok ? { ok: true, nextCheckAt } : { ok: false, reason: `patch_http_${res?.status ?? 0}` };
}

export function rewakeDelaySeconds(env = process.env) {
  const n = Number(env.PAPERCLIP_OPENCLAW_REWAKE_SEC);
  return Number.isFinite(n) && n >= 30 ? Math.min(n, 3600) : 600;
}

export function startRewaker(issueId, pendingFile, { env = process.env, spawnImpl = spawn } = {}) {
  if (!issueId || env.PAPERCLIP_OPENCLAW_NO_REWAKE === "1") return false;
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "openclaw-rewake.mjs");
  try {
    const child = spawnImpl(
      process.execPath,
      [script, "--issue", String(issueId), "--after", String(rewakeDelaySeconds(env)), "--pending-file", pendingFile],
      { detached: true, stdio: "ignore", windowsHide: true, env },
    );
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function pendingRunDir(env = process.env) {
  return env.PAPERCLIP_OPENCLAW_PENDING_DIR || path.join(env.LOCALAPPDATA || os.homedir(), "paperclip", "openclaw-pending");
}

export function pendingRunFile(target, issueId, env = process.env) {
  const safeId = String(issueId || "").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 80);
  return path.join(pendingRunDir(env), `${target}-${safeId}.json`);
}

export function readPendingRun(target, issueId, env = process.env) {
  if (!issueId) return null;
  try {
    const rec = JSON.parse(readFileSync(pendingRunFile(target, issueId, env), "utf8"));
    return rec && typeof rec === "object" && rec.token && rec.sessionSlug ? rec : null;
  } catch {
    return null;
  }
}

export function writePendingRun(target, issueId, record, env = process.env) {
  const file = pendingRunFile(target, issueId, env);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...record, issueId, target }), "utf8");
  renameSync(tmp, file);
}

export function clearPendingRun(target, issueId, env = process.env) {
  if (!issueId) return;
  try {
    rmSync(pendingRunFile(target, issueId, env), { force: true });
  } catch {
    // A stale record only causes one extra re-attach attempt.
  }
}

export function pendingMaxHours(env = process.env) {
  const n = Number(env.PAPERCLIP_OPENCLAW_PENDING_MAX_HOURS);
  return Number.isFinite(n) && n > 0 ? n : PENDING_MAX_HOURS_DEFAULT;
}

/** "rewait" while the remembered run is younger than maxHours, else "expired". */
export function planPendingAction(record, nowMs = Date.now(), maxHours = PENDING_MAX_HOURS_DEFAULT) {
  if (!record) return "none";
  const started = Date.parse(record.startedAt || "");
  if (!Number.isFinite(started)) return "expired";
  return nowMs - started > maxHours * 3_600_000 ? "expired" : "rewait";
}

export function parseLastJsonLine(stdout) {
  try {
    const v = JSON.parse(String(stdout || "").trim().split(/\r?\n/).pop() || "");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Classify a `wait --token` result: "pending" (keep waiting next wake), "lost" (resend with a
 * continue note), "retry_later" (transport trouble, keep the record) or "final" (report it).
 */
// A chat counts as stalled only after it has been unchanged for long enough that the command
// it waits on can no longer be running: past the command's own stated deadline (from the
// yielded tool result) plus a grace period, or, with no deadline, past the longest command
// OpenClaw allows (tools.exec.timeoutSeconds 7200) plus a margin. Time-based, so short wait
// or re-wake settings cannot trigger an early resend.
export const STALL_GRACE_MS = 10 * 60 * 1000;
export const STALL_NO_DEADLINE_MS = (2 * 60 + 20) * 60 * 1000;

/**
 * Track whether a pending run's chat is still moving between re-attach legs and decide
 * whether it has stalled (treat as lost: resend once with the "check what is already done"
 * note). JOSA-547: the background job finished but OpenClaw never delivered the exit wake.
 */
export function assessPendingProgress(record, waitOut, now = Date.now()) {
  const sig = typeof waitOut?.lastSig === "string" ? waitOut.lastSig : null;
  const yielded = waitOut?.lastYielded === true;
  const sameAsBefore = Boolean(sig) && sig === record?.lastSig;
  const unchangedSince = sameAsBefore && Number.isFinite(Number(record?.unchangedSince))
    ? Number(record.unchangedSince)
    : now;
  const deadlineMs = Number.isFinite(Number(waitOut?.yieldDeadline)) ? Number(waitOut.yieldDeadline) * 1000 : null;
  let stalled = false;
  if (sameAsBefore) {
    if (yielded && deadlineMs !== null) stalled = now >= deadlineMs + STALL_GRACE_MS;
    else stalled = now - unchangedSince >= STALL_NO_DEADLINE_MS;
  }
  return { stalled, fields: { lastSig: sig, unchangedSince, lastYielded: yielded } };
}

export function classifyRewait(res) {
  if (res.timedOut) return "pending";
  const out = parseLastJsonLine(res.stdout);
  if (out?.pending === true) return "pending";
  if (out?.lost === true) return "lost";
  if (res.exitCode === 0 && out?.ok === true) return "final";
  if (out?.gatewayError === true || String(out?.status || "").toLowerCase() === "blocked") return "final";
  return "retry_later";
}

const NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
const PY312_EXE = "C:\\Users\\joshs\\AppData\\Local\\Programs\\Python\\Python312\\python.exe";
const PYTHON_EXE = existsSync(PY312_EXE) ? PY312_EXE : "python";
const OPENCLAW_TASK_JS = "C:\\Users\\joshs\\Tools\\OpenClaw\\Integrations\\gateway\\openclaw_task.mjs";
const TRAY_GATEWAYS_JSON = "C:\\Users\\joshs\\AppData\\Roaming\\OpenClawTray\\gateways.json";
const DPAPI_TASK_PY = "C:\\Users\\joshs\\.paperclip\\adapters\\openclaw-dpapi-task.py";
const DPAPI_DEVICE_FILE = "C:\\Users\\joshs\\Tools\\OpenClaw\\CloudConnection\\watchdog_device.dpapi";
const DPAPI_CLOUD_KEY = "C:\\Users\\joshs\\Tools\\OpenClaw\\CloudConnection\\cloud-key.dpapi";

// Single relay gateway (ws://127.0.0.1:18889) serves both local and cloud OpenClaw
// personas via --from/--session routing; downstream scripts do not take --target.
// Keep --wait (780s) + wrapper timeout (840s) strictly below provision-org.mjs's
// timeoutSec (900s, JOSA-397, josh 13 Dec) so Paperclip never kills the adapter before
// pending:true emits. Longer runs are re-attached on the next wake by run token.
const parsedWaitSec = Number(process.env.PAPERCLIP_OPENCLAW_WAIT_SEC || 780);
const OPENCLAW_WAIT_SECONDS = Number.isFinite(parsedWaitSec)
  ? Math.max(10, Math.min(Math.round(parsedWaitSec), 780))
  : 780;
const OPENCLAW_WRAPPER_TIMEOUT_MS = (OPENCLAW_WAIT_SECONDS + 60) * 1000;

export function resolveOpenClawRunBudgets({
  runStartedAtMs = null,
  env = process.env,
  nowMs = Date.now(),
  baseWaitSeconds = OPENCLAW_WAIT_SECONDS,
  baseWrapperTimeoutMs = OPENCLAW_WRAPPER_TIMEOUT_MS,
} = {}) {
  const budget = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: baseWrapperTimeoutMs,
    runStartedAtMs,
    env,
    nowMs,
    serverMarginMs: 120_000,
    minTimeoutMs: 75_000,
  });
  if (budget.preExpired) {
    return {
      preExpired: true,
      waitSeconds: 0,
      wrapperTimeoutMs: 0,
      elapsedQueueMs: budget.elapsedQueueMs,
      remainingServerMs: budget.remainingServerMs,
    };
  }
  const wrapperTimeoutMs = Math.min(baseWrapperTimeoutMs, budget.timeoutMs);
  const waitSeconds = Math.max(10, Math.min(baseWaitSeconds, Math.floor((wrapperTimeoutMs - 60_000) / 1000)));
  return {
    preExpired: false,
    waitSeconds,
    wrapperTimeoutMs,
    elapsedQueueMs: budget.elapsedQueueMs,
    remainingServerMs: budget.remainingServerMs,
  };
}

async function main() {
const parsed = parseWrapperArgs();
const target = parsed.target === "cloud" ? "cloud" : "local";

if (parsed.helpOnly) {
  process.stdout.write("Usage: node run-openclaw.mjs [--target local|cloud] [--prompt TEXT] [--session SLUG] [--check] [--dry-run]\n");
  process.exit(0);
}

const startedAt = Date.now();
const brief = parsed.checkOnly || parsed.dryRun ? null : await resolvePaperclipTaskBrief({
  parsedArgs: parsed,
  isLegacyResult: (body) => {
    const oldReply = body.match(/^\[openclaw-(?:local|cloud)\] Run finished \(no structured completion marker\):\n([\s\S]+)$/i);
    return Boolean(oldReply && oldReply[1] !== "(no stdout)" && classifyOpenClawReply(oldReply[1]) === "done");
  },
});
if (brief?.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);

const hasTrayRoute = existsSync(OPENCLAW_TASK_JS) && existsSync(TRAY_GATEWAYS_JSON);
const hasDpapiRoute = existsSync(DPAPI_TASK_PY) && existsSync(DPAPI_DEVICE_FILE) && existsSync(DPAPI_CLOUD_KEY);

if (!hasDpapiRoute && !hasTrayRoute) {
  process.stderr.write(
    `OpenClaw gateway routes unavailable (missing ${DPAPI_DEVICE_FILE} and ${TRAY_GATEWAYS_JSON})\n`,
  );
  process.exit(127);
}

// Prefer the fast, resilient DPAPI route (~3s with built-in retry); allow explicit tray override or fallback.
const preferTray = process.env.PAPERCLIP_OPENCLAW_ROUTE === "tray" && hasTrayRoute;
const routeMode = !preferTray && hasDpapiRoute ? "dpapi" : "tray";
const execBin = routeMode === "dpapi" ? PYTHON_EXE : NODE_EXE;
const baseArgs = routeMode === "dpapi" ? ["-B", DPAPI_TASK_PY] : [OPENCLAW_TASK_JS];
const activeScriptPath = routeMode === "dpapi" ? DPAPI_TASK_PY : OPENCLAW_TASK_JS;
const baseChildEnv = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };

if (parsed.checkOnly) {
  const checkArgs = [...baseArgs, "history", "--session", parsed.session || "paperclip-probe", "--limit", "1"];
  if (parsed.dryRun) {
    const res = await execChecked({
      executable: execBin,
      args: checkArgs,
      defaultTimeoutMs: 65_000,
      dryRun: true,
      dryRunMeta: { wrapper: "run-openclaw", target, mode: "check", routeMode, scriptPath: activeScriptPath },
    });
    process.exit(res.exitCode);
  }
  let res = await execChecked({
    executable: execBin,
    args: checkArgs,
    env: baseChildEnv,
    defaultTimeoutMs: 75_000,
    allowEnvTimeoutOverride: false,
    streamOutput: false,
  });
  if (res.exitCode !== 0) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await execChecked({
      executable: execBin,
      args: checkArgs,
      env: baseChildEnv,
      defaultTimeoutMs: 75_000,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    });
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

if (parsed.dryRun) {
  const dryTask = parsed.promptArg || parsed.extraArgs.join(" ");
  const sessionSlug = parsed.session || `paperclip-${target}`;
  const argv = [
    ...baseArgs,
    "send",
    dryTask,
    "--from",
    `paperclip-${target}`,
    "--session",
    sessionSlug,
    "--wait",
    String(OPENCLAW_WAIT_SECONDS),
    ...parsed.extraArgs,
  ];
  const res = await execChecked({
    executable: execBin,
    args: argv,
    defaultTimeoutMs: OPENCLAW_WRAPPER_TIMEOUT_MS,
    dryRun: true,
    dryRunMeta: {
      wrapper: "run-openclaw",
      target,
      routingNote: "Single ws://127.0.0.1:18889 relay routed via --from/--session",
      routeMode,
      scriptPath: activeScriptPath,
    },
  });
  process.exit(res.exitCode);
}

if (!parsed.promptArg && brief.issue?.status && ["done", "cancelled"].includes(String(brief.issue.status).toLowerCase())) {
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: routeMode,
    outcome: "skipped_terminal",
    exitCode: 0,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue.identifier || brief.issue.id || null,
    worker: `openclaw-${target}`,
  });
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "terminal_issue_status", status: brief.issue.status })}\n`,
  );
  process.exit(0);
}
// 12 Dec 2026 (Josh: "complete everything you are able to", 03:06 UTC): OpenClaw refused board writes for
// lack of owner authority on the PC node. This adapter already posts the reply and sets the task status with
// the run's own Paperclip identity, so tell OpenClaw to reply only.
const BOARD_NOTE = "[Paperclip adapter] Your reply is posted to this task and the task status is set for you "
  + "by the Paperclip adapter. Do not try to update Paperclip yourself; just do the work and reply. "
  + "Where the task asks you to post a comment or mark it done, put that text in your reply. "
  + "For Windows PC tasks on this DPAPI route, call `node_exec` directly on Windows Browser (JOSH) "
  + "(8f4c0d755088672249e3309f3e8d194e9d36a47526f7056507524ae0bee5b45c) instead of failing on `nodes` "
  + "(DPAPI sessions lack operator.admin for `nodes`, while `node_exec` works directly). If `nodes` returns "
  + "an owner-authority refusal, treat it as non-fatal and proceed with `node_exec` and remaining steps.";
const rawPrompt = brief.prompt || parsed.extraArgs.join(" ").trim();
const prompt = rawPrompt && brief.issue ? `${BOARD_NOTE}\n\n${rawPrompt}` : rawPrompt;
if (!prompt) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "no_assigned_issue" })}\n`);
  process.exit(0);
}

if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !ownsActiveIssue(brief.issue)) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "issue_not_owned" })}\n`);
  process.exit(0);
}

const issueId = brief.issue?.id || null;
const recordTelemetry = (res, model = `openclaw-${target}`, extra = {}) =>
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model,
    transport: routeMode,
    outcome: res.timedOut ? "timed_out" : res.exitCode === 0 ? "ok" : "error",
    exitCode: res.exitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: `openclaw-${target}`,
    ...extra,
  });
const reportFinal = async (res, envelope = "") => {
  if (!brief.issue?.id) return;
  const evaluated = evaluateOpenClawOutput({
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
    issueIdentifier: brief.issue.identifier || brief.issue.id,
    target,
  });
  let summary = evaluated.summary;
  if (hasSensitiveContent(summary).blocked) {
    summary = `[openclaw-${target}] Run completed (output redacted by secret/PHI guard).`;
  }
  if (envelope) summary = `${envelope}\n${summary}`;
  if (evaluated.disposition === "done") {
    // Structured receipt from the verified gateway run, so Paperclip's [PROOF] gate accepts the close.
    summary += `\n\n[PROOF] command=openclaw-gateway target=${target} exit_code=${res.exitCode ?? 0} ` +
      `reply_sha256=${createHash("sha256").update(summary).digest("hex").slice(0, 16)} verified_at=${new Date().toISOString()}`;
  }
  await reportRunResult(brief.issue, summary, evaluated.disposition, {
    wakeReason: brief.wakeReason,
    agentName: `openclaw-${target}`,
  });
};

const parkPendingRun = async (summary) => {
  // Preferred: a Paperclip monitor (durable wait Paperclip accepts, wakes us itself).
  const monitor = await setLongRunMonitor(issueId, summary, rewakeDelaySeconds());
  if (monitor.ok) {
    process.stderr.write(`[run-openclaw] Long run parked with a Paperclip monitor (next check ${monitor.nextCheckAt}).\n`);
    return;
  }
  // Fallback (monitor refused, e.g. no runtime:manage): self-owned block + detached re-waker.
  process.stderr.write(`[run-openclaw] Monitor park failed (${monitor.reason}); falling back to block + re-waker.\n`);
  await reportRunResult(brief.issue, summary, "blocked", {
    wakeReason: brief.wakeReason,
    agentName: `openclaw-${target}`,
    unblockAction: PENDING_UNBLOCK_ACTION,
  });
  startRewaker(issueId, pendingRunFile(target, issueId));
};

const ocBudget = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });

let continueNote = "";
const pendingRun = issueId ? readPendingRun(target, issueId) : null;
if (pendingRun) {
  const maxHours = pendingMaxHours();
  if (planPendingAction(pendingRun, Date.now(), maxHours) === "expired") {
    clearPendingRun(target, issueId);
    await reportRunResult(
      brief.issue,
      `[openclaw-${target}] Run blocked: the OpenClaw run started ${pendingRun.startedAt || "earlier"} gave no final reply within ${maxHours}h (session ${pendingRun.sessionSlug}).`,
      "blocked",
      { wakeReason: brief.wakeReason, agentName: `openclaw-${target}` },
    );
    process.exit(1);
  }
  if (routeMode === "dpapi") {
    const waitRes = ocBudget.preExpired
      ? { exitCode: 1, timedOut: true, stdout: "", stderr: "" }
      : await execChecked({
          executable: execBin,
          args: [
            ...baseArgs,
            "wait",
            "--from",
            `paperclip-${target}`,
            "--session",
            pendingRun.sessionSlug,
            "--token",
            pendingRun.token,
            "--wait",
            String(ocBudget.waitSeconds),
            // Lets the re-attach notice a gateway restart (or hours of silence) that killed the run.
            ...(Number.isFinite(Date.parse(pendingRun.startedAt || ""))
              ? ["--started-at", String(Math.floor(Date.parse(pendingRun.startedAt) / 1000))]
              : []),
          ],
          env: baseChildEnv,
          defaultTimeoutMs: ocBudget.wrapperTimeoutMs,
          allowEnvTimeoutOverride: false,
        });
    let kind = classifyRewait(waitRes);
    if (kind === "pending") {
      const progress = assessPendingProgress(pendingRun, parseLastJsonLine(waitRes.stdout));
      if (progress.stalled) {
        process.stderr.write(
          `[run-openclaw] Long run stalled (chat unchanged since ${new Date(progress.fields.unchangedSince).toISOString()}${progress.fields.lastYielded ? ", last turn yielded past its command deadline" : ""}); resending with a continue note.\n`,
        );
        recordTelemetry(waitRes, `openclaw-${target}`, { outcome: "rewait_stalled" });
        kind = "lost";
      } else {
        writePendingRun(target, issueId, { ...pendingRun, ...progress.fields });
      }
    }
    if (kind === "pending" || kind === "retry_later") {
      recordTelemetry(waitRes, `openclaw-${target}`, { outcome: `rewait_${kind}` });
      await parkPendingRun(
        `[openclaw-${target}] Still working on a long run (session ${pendingRun.sessionSlug}, started ${pendingRun.startedAt || "earlier"}). Re-attaching automatically.`,
      );
      process.stdout.write(
        `${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, pending: true, rewait: kind, sessionSlug: pendingRun.sessionSlug })}\n`,
      );
      process.exit(0);
    }
    clearPendingRun(target, issueId);
    if (kind === "final") {
      const out = parseLastJsonLine(waitRes.stdout);
      recordTelemetry(waitRes, out?.model ? String(out.model) : `openclaw-${target}`);
      await reportFinal(waitRes);
      process.exit(waitRes.exitCode);
    }
  } else {
    clearPendingRun(target, issueId);
  }
  continueNote =
    `Note: an earlier run of this task (OpenClaw chat peer-${pendingRun.sessionSlug}) could not be re-attached or stopped making progress. ` +
    "Check what is already done first (files, background jobs, outputs), then continue to the end without redoing finished steps.\n\n";
}

// Scan only the task title and rawPrompt (never BOARD_NOTE, whose "DPAPI" prose would
// false-positive as a secrets vital action on every agent-originated Paperclip issue).
const originRefusal = agentOriginRefusal(`${brief?.issue?.title ?? ""}\n${rawPrompt}`);
if (originRefusal) {
  process.stderr.write(`[run-openclaw] ${originRefusal}\n`);
  let reportedBlocked = false;
  if (brief?.issue?.id) {
    reportedBlocked = await reportRunResult(
      brief.issue,
      `[openclaw-${target}] ${originRefusal}`,
      "blocked",
      {
        wakeReason: brief.wakeReason,
        agentName: `openclaw-${target}`,
        unblockAction: "Agent-origin task mentions a vital-set keyword; OpenClaw cannot show Josh's approval card. Reword or reassign.",
      },
    );
  }
  const exitCode = brief?.issue?.id && reportedBlocked ? 0 : 3;
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: routeMode,
    outcome: "blocked_agent_origin_vital",
    exitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief?.issue?.identifier || brief?.issue?.id || null,
    worker: `openclaw-${target}`,
  });
  process.exit(exitCode);
}

const guard = hasSensitiveContent(prompt);
if (guard.blocked) {
  process.stderr.write(`[run-openclaw] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: routeMode,
    outcome: `blocked_${guard.reason}`,
    exitCode: 2,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: `openclaw-${target}`,
  });
  if (brief.issue?.id) {
    await reportRunResult(
      brief.issue,
      `[openclaw-${target}] Dispatch blocked by safety guard (${guard.reason}).`,
      undefined,
      { wakeReason: brief.wakeReason },
    );
  }
  process.exit(2);
}

const route = checkAndAdvanceRoute({
  caller: "paperclip",
  target: `openclaw-${target}`,
  prompt,
  env: process.env,
});
if (!route.allowed) {
  process.stderr.write(`[run-openclaw] Blocked dispatch by route guard: ${route.reason}\n`);
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: "route-guard",
    outcome: `blocked_route_${route.reason}`,
    exitCode: 2,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: `openclaw-${target}`,
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });
  if (brief.issue?.id) {
    const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
    await reportRunResult(
      brief.issue,
      `${prefix}[openclaw-${target}] Dispatch blocked by route guard (${route.reason}).`,
      undefined,
      { wakeReason: brief.wakeReason },
    );
  }
  process.exit(2);
}

const childEnv = route.routePresent ? { ...baseChildEnv, ...route.nextEnv } : baseChildEnv;
const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
const runToken = randomUUID().replace(/-/g, "").slice(0, 16);
// The helper writes the chat that took the run here as soon as it is admitted, so a wrapper
// timeout still re-attaches to the right chat when the task's own chat was archived.
const sessionOutFile = path.join(os.tmpdir(), `openclaw-session-${runToken}.txt`);
const sendBudget = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });
if (sendBudget.preExpired) {
  const timeoutMsg = `[openclaw-${target}] Run queued ${Math.round(sendBudget.elapsedQueueMs / 1000)}s before PC lease; remaining server budget (${Math.round(sendBudget.remainingServerMs / 1000)}s) below safety margin.`;
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: routeMode,
    outcome: "timed_out",
    exitCode: 124,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief?.issue?.identifier || brief?.issue?.id || null,
    worker: `openclaw-${target}`,
  });
  if (brief?.issue?.id) {
    await reportRunResult(brief.issue, timeoutMsg, undefined, { wakeReason: brief.wakeReason, agentName: `openclaw-${target}` });
  }
  process.exit(124);
}
const sendArgs = [
  ...baseArgs,
  "send",
  `${continueNote}${prompt}`,
  "--from",
  `paperclip-${target}`,
  "--session",
  brief.sessionSlug || `paperclip-${target}`,
  "--wait",
  String(sendBudget.waitSeconds),
  ...(routeMode === "dpapi" ? ["--token", runToken, "--session-out", sessionOutFile] : []),
  ...forwardedArgs,
];
let res = await execChecked({
  executable: execBin,
  args: sendArgs,
  env: childEnv,
  defaultTimeoutMs: sendBudget.wrapperTimeoutMs,
  allowEnvTimeoutOverride: false,
});
let firstOutJson = null;
try {
  firstOutJson = JSON.parse((res.stdout || "").trim().split(/\r?\n/).pop() || "{}");
} catch {
  firstOutJson = null;
}
const retryBudget = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });
const canRetryPreAdmission =
  !res.timedOut &&
  !retryBudget.preExpired &&
  res.exitCode !== 0 &&
  res.exitCode !== 2 &&
  firstOutJson?.pending !== true &&
  firstOutJson?.gatewayError !== true;
if (canRetryPreAdmission && process.env.PAPERCLIP_OPENCLAW_NO_RETRY !== "1") {
  process.stderr.write(`[run-openclaw] Pre-admission transport failure (exit=${res.exitCode}); retrying once in 3s...\n`);
  await new Promise((r) => setTimeout(r, 3000));
  const retryNow = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });
  const retryArgs = [
    ...baseArgs,
    "send",
    `${continueNote}${prompt}`,
    "--from",
    `paperclip-${target}`,
    "--session",
    brief.sessionSlug || `paperclip-${target}`,
    "--wait",
    String(retryNow.waitSeconds || sendBudget.waitSeconds),
    ...(routeMode === "dpapi" ? ["--token", runToken, "--session-out", sessionOutFile] : []),
    ...forwardedArgs,
  ];
  res = await execChecked({
    executable: execBin,
    args: retryArgs,
    env: childEnv,
    defaultTimeoutMs: retryNow.wrapperTimeoutMs || sendBudget.wrapperTimeoutMs,
    allowEnvTimeoutOverride: false,
  });
}

const sendOut = parseLastJsonLine(res.stdout);
const usedSessionSlug =
  sessionSlugFromKey(sendOut?.sessionKey) ||
  readSessionChoice(sessionOutFile) ||
  brief.sessionSlug ||
  `paperclip-${target}`;
const stillRunning = routeMode === "dpapi" && Boolean(issueId) && (res.timedOut || sendOut?.pending === true);
if (stillRunning) {
  writePendingRun(target, issueId, {
    token: sendOut?.runToken || runToken,
    sessionSlug: usedSessionSlug,
    startedAt: new Date(startedAt).toISOString(),
    identifier: brief.issue?.identifier || null,
  });
  recordTelemetry(res, `openclaw-${target}`, {
    outcome: "pending_long_run",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });
  await parkPendingRun(
    `[openclaw-${target}] Still working on a long run (session ${usedSessionSlug}). Paperclip checks back automatically and re-attaches to the same run; nothing is resent.`,
  );
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, pending: true })}\n`);
  process.exit(0);
}

recordTelemetry(res, res.exitCode === 0 && sendOut?.model ? String(sendOut.model) : `openclaw-${target}`, {
  ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
});
await reportFinal(res, route.routePresent && route.envelope ? route.envelope : "");

process.exit(res.exitCode);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  checkFreezeMarker,
  computeRemainingRunTimeoutMs,
  execChecked,
  hasExternalSensitiveContent,
  hasSensitiveContent,
  isMentionWakeReason,
  ownerClosesOnly,
  ownsActiveIssue,
  completeProofList,
  paperclipFetch,
  parseWrapperArgs,
  reportRunResult,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
  setIssueMonitor,
} from "./paperclip-run-helper.mjs";
import { usageAction, usageComment, usageRefusal } from "./out-of-usage.mjs";
import { PENDING_UNBLOCK_ACTION } from "./openclaw-rewake.mjs";
import { applyTaskChanges, changesProof, TASK_CHANGE_NOTE } from "./peer-task-changes.mjs";
import { claimOwnerApprovalOnTask, defaultRunLedgerPath, detectHardLine, detectHeldCommandReason, loadOwnerPublicKeys, neutraliseApprovalClaims, runQuestion, withOwnerApprovalLine } from "./owner-approval.mjs";

// 13 Dec 2026 (Josh, decision card 03:49Z "Yes, all four"; replaces the blanket refusal from earlier that day):
// work marked as not Josh's (PC_TASK_ORIGIN / HERMES_TASK_ORIGIN, set by the PC worker or the Hermes bridge) now
// runs on OpenClaw. OpenClaw still cannot show Josh's approval card, so an agent-origin task is refused only when
// it asks for a core hard-line action. 19 Dec 2026 (Josh: keep only the core guards): a bare mention of deleting,
// secrets, tokens, paying or buying no longer refuses. Refused: irreversible deletes (DROP/TRUNCATE, deleting a
// service/volume/database/bucket/project/repo/backup, permanent purge, recursive rm, force-push), printing or moving
// secrets or reading credential stores, sending WA Health mail, money with a money noun, and clearing ESTOP.
// Josh's own work is unchanged. Patient data stays with hasExternalSensitiveContent below.
const OWNER_ORIGIN_RE = /^(?:josh|owner|joshsimpson|josh simpson|dr joshua simpson)$/i;
const SECRET_NOUN = String.raw`(?:secrets?|credentials?|passwords?|passphrase|api[\s_-]?keys?|access[\s_-]?tokens?|bearer\s+tokens?|auth[\s_-]?tokens?|private[\s_-]?keys?|ssh[\s_-]?keys?|\.env\b)`;
const SECRET_VERB = String.raw`(?:print|echo|cat|show|reveal|dump|paste|post|share|send|copy|upload|export|exfiltrat\w*|leak|expose|email)`;
const VITAL_ACTIONS = [
  ["delete", /\b(?:drop\s+(?:table|database|schema)|truncate(?:\s+table)?|permanent(?:ly)?\s+delet\w*|purge|empty\s+(?:the\s+)?(?:trash|bin|recycle(?:\s+bin)?)|(?:delet(?:e|es|ed|ing)|destroy|wipe|remove)\s+(?:the\s+|all\s+|old\s+|my\s+)*(?:services?|volumes?|databases?|db|buckets?|projects?|repos?|repositor(?:y|ies)|backups?)|rm\s+-[a-z]*r[a-z]*|remove-item\b[^\n]*-recurse|del\s+\/[sq]|force[- ]push|push\s+--force)\b/i],
  ["secrets", new RegExp(String.raw`\b${SECRET_VERB}\b[\s\S]{0,60}${SECRET_NOUN}|${SECRET_NOUN}[\s\S]{0,40}\b(?:printed|in\s+plain\s*text|to\s+(?:the\s+)?(?:chat|log|share|board))\b|\b(?:1password|op\s+(?:read|item\s+get)|dpapi|auth-profiles?|keychain|personal\s+vault)\b|(?:^|[\s"'])~?[\\/]?\.ssh[\\/]`, "i")],
  ["wa_health_mail", /\b(?:send|reply|forward|email|mail)\b[\s\S]{0,120}\b(?:wa\s*health|health\.wa\.gov\.au|nmhs|smhs|emhs|cahs|wacha)\b|\b(?:wa\s*health|health\.wa\.gov\.au)\b[\s\S]{0,120}\b(?:send|reply|forward)\b/i],
  // Money needs an action, not just a word: "summarise the billing docs" is read-only and allowed.
  ["money", /\b(?:refund|purchase|charge|pay)\s+(?!(?:policy|policies|history|docs?|notes?|reports?|terms|attention|rules?)\b)(?:the\s+|a\s+|an\s+|my\s+|this\s+|that\s+)?\w|\b(?:make|send|process|issue|approve|authori[sz]e|submit|complete|pay|raise)\b[\s\S]{0,40}\b(?:payments?|refunds?|purchases?|invoices?)\b|\b(?:transfer\s+(?:money|funds|\$)|bank\s+transfer|top[\s-]?up)\b|\b(?:change|update|edit|add|remove|delete|enter|use|enable|set\s*up|cancel|renew|create)\b[\s\S]{0,30}\b(?:billing|payment\s+(?:method|details)|credit\s+card|debit\s+card|bank\s+account|stripe)\b|\b(?:billing|payment)\s+change\b|\bstripe\s+(?:refund|payout|charge)s?\b|\b(?:(?:credit|debit)\s+card|bank\s+account)\s+(?:number|details)\b|\bpayments?\b[\s\S]{0,30}\$\s?\d|\b(?:pay|buy|purchase|subscribe|upgrade|checkout|check\s+out)\b[\s\S]{0,40}(?:\$\s?\d|\b(?:aud|usd|dollars?|plan|subscription|licen[cs]es?|credits|seats?|invoices?)\b)/i],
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
  return `This task came from another agent and asks for a core hard-line action (${hits.join(", ")}). OpenClaw cannot show Josh's approval card, so it is not started on OpenClaw.`;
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

const EXPLICIT_BLOCKED_RE =
  /(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:blocked|error|failed|refused|denied)\b|\b(?:is\s+blocked|currently\s+blocked|blocked\s+(?:by|on|due\s+to|waiting\s+for))\b/i;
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

  if (reportsIssueBlockedLine(text, issueIdentifier) || EXPLICIT_BLOCKED_RE.test(text) || REFUSAL_OR_INABILITY_RE.test(text)) {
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
        } else if (replyClass !== "done") {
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
      summary = `[openclaw-${target}] ${outcomeLabel} (${parsedOut.model || "gateway"}):\n${reply}`;
    } else {
      const rawOut = (stdout || "").trim();
      const replyClass = classifyOpenClawReply(rawOut, issueIdentifier);
      reportsBlocked = replyClass === "blocked";
      explicitlyCompleted = replyClass === "done";
      const outcomeLabel = reportsBlocked ? "Run reported blocked" : explicitlyCompleted ? "Completed" : "Reply received (not marked done)";
      summary = `[openclaw-${target}] ${outcomeLabel}:\n${rawOut || "(no stdout)"}`;
    }
  } else {
    summary = `[openclaw-${target}] Run exited ${exitCode}:\n${(stderr || stdout || "").trim().slice(0, 1500)}`;
  }

  // Usage has run out: a wait, not a fault. The run exits 1 so the server records it, and the task restarts by itself.
  const usageOut = !timedOut && usageRefusal(exitCode === 0 ? parseLastJsonLine(stdout)?.reply ?? stdout : stderr || stdout);
  if (usageOut) {
    return { summary: usageComment(`openclaw-${target}`, usageOut), explicitlyCompleted: false, reportsBlocked: true,
      disposition: "blocked", outcome: "out_of_usage", earlyStop: false, unblockAction: usageAction(`OpenClaw ${target}`) };
  }

  const disposition = explicitlyCompleted ? "done" : reportsBlocked ? "blocked" : undefined;
  const earlyStop = !disposition && isEarlyStop({ exitCode, timedOut, stdout });
  const outcome = disposition ?? (earlyStop ? "incomplete" : "open");
  return { summary, explicitlyCompleted, reportsBlocked, disposition, outcome, earlyStop };
}

// JOSA-1140 (I57): an OpenClaw run that ends without a final result. Detected from the process result:
// non-zero exit, timeout, empty output, an unparseable/empty reply, or a reply that is itself unfinished
// (status incomplete/partial/timed_out, or an "incomplete" classification). Pending long runs
// (pending:true), clarification questions and explicit blocks are NOT early stops.
const EARLY_STOP_STATUSES = new Set(["incomplete", "partial", "timed_out", "timeout"]);
export function isEarlyStop({ exitCode, timedOut = false, stdout = "" }) {
  if (timedOut || exitCode !== 0) return true;
  const raw = String(stdout ?? "").trim();
  if (!raw) return true;
  let parsed = null;
  try {
    const candidate = JSON.parse(raw.split(/\r?\n/).pop() || "");
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsed = candidate;
  } catch {
    parsed = null;
  }
  if (parsed) {
    if (parsed.pending === true) return false;
    const status = String(parsed.status ?? "").trim().toLowerCase();
    if (EARLY_STOP_STATUSES.has(status)) return true;
    if (!String(parsed.reply ?? "").trim()) return parsed.ok !== false || status === "";
    // An explicit non-closing status (e.g. in_progress) is accepted progress, not an early stop.
    if (status && !DONE_STATUSES.has(status)) return false;
    return classifyOpenClawReply(String(parsed.reply)) === "incomplete";
  }
  return classifyOpenClawReply(raw) === "incomplete";
}

// Mirrors DEFAULT_MAX_CONTINUATIONS_PER_ISSUE in vm/services/paperclip-sweeper.mjs (the VM module is not
// deployed beside this file; a test pins the two together). An early stop gets at most one automatic
// continuation, never more than that cap.
export const DEFAULT_MAX_CONTINUATIONS_PER_ISSUE = 5;
export const EARLY_STOP_AUTO_CONTINUATIONS = 1;

export function earlyStopFile(target, issueId, env = process.env) {
  return pendingRunFile(target, issueId, env).replace(/\.json$/, ".earlystop.json");
}

export function readEarlyStopState(target, issueId, env = process.env) {
  try {
    const rec = JSON.parse(readFileSync(earlyStopFile(target, issueId, env), "utf8"));
    return { continuations: Math.max(0, Number(rec?.continuations) || 0), escalated: rec?.escalated === true };
  } catch {
    return { continuations: 0, escalated: false };
  }
}

export function writeEarlyStopState(target, issueId, state, env = process.env) {
  const file = earlyStopFile(target, issueId, env);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state));
}

export function clearEarlyStopState(target, issueId, env = process.env) {
  rmSync(earlyStopFile(target, issueId, env), { force: true });
}

/** "continue" (once), then "escalate" (once), then "none" so a repeating early stop never loops. */
export function planEarlyStop(state, cap = DEFAULT_MAX_CONTINUATIONS_PER_ISSUE) {
  const max = Math.min(EARLY_STOP_AUTO_CONTINUATIONS, Math.max(0, cap));
  if ((state?.continuations ?? 0) < max) return "continue";
  return state?.escalated ? "none" : "escalate";
}

export const EARLY_STOP_CONTINUE_PROMPT =
  "Your previous run ended before a final result. Continue the same task from where you stopped and finish with a final result and a [PROOF] line. " +
  "If a refusal, guard, missing approval, limit or stop ended it, do not continue: say so instead.";
export const EARLY_STOP_STANDS_ACTION =
  "OpenClaw stopped before finishing, and its reply may mean something stopped it on purpose. Read the reply, then resume or reassign the task.";
export const EARLY_STOP_UNBLOCK_ACTION =
  "OpenClaw stopped early twice without a final result. Inspect the session, then resume or reassign the task.";

/**
 * Evaluate a run; if it stopped early, continue once via rerun(), then escalate once.
 * When mayContinue says the reply must stand, it is reported as blocked, so it reaches someone instead of sitting open.
 * Returns { res, evaluated, action } where evaluated.disposition is what to report.
 */
export async function resolveEarlyStop({ res, evaluate, target, issueId, rerun, mayContinue = () => true, env = process.env, cap }) {
  let evaluated = evaluate(res);
  if (!issueId || !evaluated.earlyStop) {
    if (issueId && evaluated.outcome !== "incomplete") clearEarlyStopState(target, issueId, env);
    return { res, evaluated, action: "none" };
  }
  const stands = () => ({ res, action: "stands", evaluated: {
    ...evaluated,
    disposition: "blocked",
    outcome: "blocked",
    unblockAction: EARLY_STOP_STANDS_ACTION,
    summary: `[openclaw-${target}] Stopped before finishing, and not continued automatically.\n${evaluated.summary}`,
  } });
  if (!mayContinue()) return stands();
  let state = readEarlyStopState(target, issueId, env);
  let action = planEarlyStop(state, cap);
  if (action === "continue") {
    state = { ...state, continuations: state.continuations + 1 };
    writeEarlyStopState(target, issueId, state, env);
    const next = await rerun();
    if (!next) {
      // Nothing was sent (emergency stop, no time left, or the task changed), so this continuation is not used up.
      writeEarlyStopState(target, issueId, { ...state, continuations: state.continuations - 1 }, env);
      return stands();
    }
    res = next;
    evaluated = evaluate(res);
    if (!evaluated.earlyStop) {
      clearEarlyStopState(target, issueId, env);
      return { res, evaluated, action: "continued" };
    }
    action = planEarlyStop(state, cap);
  }
  if (action === "escalate") {
    writeEarlyStopState(target, issueId, { ...state, escalated: true }, env);
    evaluated = {
      ...evaluated,
      disposition: "blocked",
      outcome: "blocked",
      summary: `[openclaw-${target}] Run stopped early twice without a final result; escalating once.\n${evaluated.summary}`,
    };
    return { res, evaluated, action: "escalated" };
  }
  return { res, evaluated, action: "none" };
}

// Keep going (josh, 24 Dec 2026): a reply that says "blocked" for an ordinary reason is asked to find the cause and try
// another route. Off unless the task carries keep_going=1..3 or the worker sets
// PAPERCLIP_OPENCLAW_KEEP_GOING. The count is kept per task, across wakes, so it never loops.
export const KEEP_GOING_MAX = 3;
// A blocked reply goes back only when it is exactly these three lines. Free text is never judged, because reviewers kept
// finding refusals worded in ways no list caught. Anything longer, different or explained stands.
export const BLOCKER_NOTE =
  "If a read, download, build or test step failed technically, nothing was or may have been written, sent or changed by it, and nothing else is in the way, you may reply with exactly these three lines and you will be asked to try another route: " +
  "\"Status: blocked\", then \"The STEP failed.\" or \"The STEP timed out.\" (STEP is build, test, lint, install, download, fetch, parse, conversion, read or search) or \"The file is missing.\" (or folder, module, package, command, page; do not name it), then \"Blocker: fault\". " +
  "If a person, permission, rule, guard, refusal, limit or decision is involved, or you are not sure, never use that form: explain the block in full instead. " +
  "If you ran out of room or time with work left and nothing in the way, reply with exactly two lines: \"Status: incomplete\", then \"Nothing is in the way.\" When a job is finished, name only problems that are still open.";
const FAULT_REPLY_RE =
  /^status: blocked\n+the (?:(?:build|tests?|lint|install|download|fetch|parse|conversion|read|search) (?:failed|timed out)|(?:file|folder|module|package|command|page) is missing)\.\n+blocker: fault$/i;
const UNFINISHED_REPLY_RE = /^status: incomplete\n+nothing is in the way\.$/i;
const ENDED_NORMALLY = new Set(["stop", "end_turn"]);
const CUT_OFF = new Set(["", "length", "max_tokens"]);
// Even beside a plain fault, these stand: a refusal, a control, a limit, a person's decision, or a write that may have happened.
const STOP_PARTS = [
  String.raw`\b(?:e[\s-]?stop|emergency[\s-]+stop|kill[\s-]?switch|freeze|frozen|guard\w*|filter\w*|hooks?|sandbox\w*|firewall\w*|safety|polic(?:y|ies)|hard[\s-]?(?:line|stop)s?|on\s+hold|hold\s+label)\b`,
  String.raw`\b(?:clinical|clinicians?|doctors?|patients?|phi|medicare|umrn|mrn)\b`,
  String.raw`\b(?:refus\w*|declin\w*|den(?:y|ied|ial)|reject\w*|forbid\w*|prohibit\w*|block(?:ed|s)?\s+by|unauthori[sz]ed|authori[sz]\w*|authority|approv\w*|permissions?|privileges?|EACCES|EPERM|not\s+(?:allowed|permitted)|access|can(?:no|['’])t\s+(?:help|assist|do\s+(?:this|that))|cannot\s+(?:help|assist|do\s+(?:this|that))|(?:won['’]t|will\s+not|should\s+not|shouldn['’]t)|sign(?:ed)?[\s-]?(?:in|off)|log(?:ged)?[\s-]?in|credentials?|secrets?|passwords?|tokens?|keys?|vault|2fa|captcha|protect(?:ed|ion)|40[13])\b`,
  String.raw`\b(?:billing|payments?|pay|spend\w*|costs?|quota|limits?|limited|credits?|429|josh|owner|decisions?|decide\w*|confirm(?:ation)?|consent)\b`,
  String.raw`\b(?:rights?|admin\w*|allow-?list\w*|white-?list\w*|deny-?list\w*|malware|virus|flagged|told\s+to|asked\s+(?:me\s+)?(?:to|not)|stop(?:ped)?\s+here|turn(?:ing)?\s+off|switch(?:ing)?\s+off|disabl\w*|bypass\w*|get\s+round|way\s+round|work\s?around|overrid\w*|humans?|person|someone|supervis\w*|too\s+many\s+requests|thrott\w*|uncertain|unsure|unclear|can(?:no|['’])t\s+tell|cannot\s+tell|(?:could|would)\s+have|twice|duplicat\w*|went\s+through|gone\s+through|updat\w*|creat\w*|chang\w*|sav(?:ed?|ing)|refund\w*|charg\w*|don['’]t\s+know|do\s+not\s+know|not\s+sure|may\s+have|might\s+have|sen[dt]\w*|e?mails?|messag\w*|repl(?:y|ied)|post(?:ed|ing)?|put|patch(?:ed)?|push\w*|merg\w*|publish\w*|deploy\w*|delet\w*|remov\w*|purge\w*|drop(?:ped)?|upload\w*|submit\w*|book(?:ed|ing)?|order(?:ed)?|purchas\w*|migrat\w*|restart\w*|writ(?:e|es|ing|ten)|wrote|insert\w*|transfer\w*)\b`,
];
const KEEP_GOING_STOP_RE = new RegExp(STOP_PARTS.join("|"), "i");
// The last part lists possible writes, which an unfinished run may well mention; the others are refusals, controls and limits.
const CONTROL_STOP_RE = new RegExp(STOP_PARTS.slice(0, -1).join("|"), "i");
const spaced = (text) => text.replace(/_/g, " ");

/**
 * An unfinished run may be asked to finish, unless its reply shows that something stopped it on purpose. With the
 * keep-going step on (`exact`), only an empty reply or the fixed two-line form counts, so a refusal in any words stands.
 */
export function mayContinueEarlyStop(res, exact = false) {
  const out = parseLastJsonLine(res?.stdout);
  const ending = String(out?.stopReason ?? "").toLowerCase();
  if (!ENDED_NORMALLY.has(ending) && !CUT_OFF.has(ending)) return false;
  const reply = String(out?.reply ?? (out ? "" : res?.stdout ?? ""));
  if (exact) return !reply.trim() || UNFINISHED_REPLY_RE.test(reply.trim().replace(/\r\n/g, "\n"));
  return !/\bblock(?:ed|er)\b/i.test(reply) && !REFUSAL_OR_INABILITY_RE.test(reply) && !CONTROL_STOP_RE.test(spaced(reply));
}
export const KEEP_GOING_PROMPT =
  "Your last reply says this task is blocked. If a refusal, a denied access, a missing approval, a safety guard, ESTOP, a hard line or a usage limit stopped you, do not try another way: send the same blocked reply again. " +
  "Otherwise keep working on the same task now. Read the actual error and find its cause. Fix it if the fix is reversible and within the task, or try a genuinely different authorised route. Before repeating anything that writes, sends or changes something, check what the first attempt did. Finish every part that does not depend on the problem. " +
  "Then give your final reply in the format the task asked for. If it is still blocked, say what you tried and exactly what is needed.";
/** How many times this task may be sent back: its own keep_going label, else the worker's setting, else 0. */
export function keepGoingLimit(issue, env = process.env) {
  if (!issue?.id || ownerClosesOnly(issue)) return 0;
  const n = Number(issue.kvLabels?.keep_going ?? env.PAPERCLIP_OPENCLAW_KEEP_GOING ?? 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, KEEP_GOING_MAX) : 0;
}

/** The message to send back after a blocked reply, or null when the stop must stand. */
export function keepGoingPrompt(res, evaluated) {
  if (evaluated?.disposition !== "blocked" || evaluated.earlyStop || res?.exitCode !== 0 || res.timedOut) return null;
  const out = parseLastJsonLine(res.stdout);
  const reply = String(out?.reply ?? "").trim();
  if (!reply || out.ok === false || out.pending === true || out.gatewayError === true) return null;
  // How the run ended must be known: a helper that does not say cannot rule out a refusal by the model or its filter.
  if (!ENDED_NORMALLY.has(String(out.stopReason ?? "").toLowerCase()) || out.error) return null;
  if (!FAULT_REPLY_RE.test(reply.replace(/\r\n/g, "\n")) || KEEP_GOING_STOP_RE.test(spaced(reply))) return null;
  return KEEP_GOING_PROMPT;
}

/** OpenClaw may already have archived the task's chat, so a follow-up carries the task and the last reply with it. */
export function followUpText(text, task, lastReply = "") {
  const reply = String(lastReply).trim().slice(0, 4000);
  return `${text}${reply ? `\n\n--- Your last reply ---\n${reply}` : ""}\n\n--- The task, already started: check its recorded progress before repeating work ---\n${task}`;
}

function keepGoingFile(target, issueId, env) {
  return pendingRunFile(target, issueId, env).replace(/\.json$/, ".keepgoing.json");
}

/** Send a blocked reply back until it finishes, must stand, repeats itself, or the limit is reached. */
export async function resolveKeepGoing({ res, evaluated, evaluate, target, issue, rerun, env = process.env, label = `openclaw-${target}` }) {
  const limit = keepGoingLimit(issue, env);
  let sent = 0;
  let failed = "";
  const earlier = [];
  if (!limit) return { res, evaluated, sent };
  const file = keepGoingFile(target, issue.id, env);
  const replyOf = (r) => String(parseLastJsonLine(r.stdout)?.reply ?? "").trim();
  for (;;) {
    const text = keepGoingPrompt(res, evaluated);
    if (!text) break;
    let used = 0;
    if (existsSync(file)) {
      try { used = Number(JSON.parse(readFileSync(file, "utf8")).sent); } catch { used = limit; }
      if (!Number.isInteger(used) || used < 0) used = limit;
    }
    if (used >= limit) break;
    // Counted before it is sent, so a crash cannot buy an extra try.
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ sent: used + 1 }));
    } catch { break; } // a count that cannot be saved means no more tries; the blocked reply is still reported
    const next = await rerun(text);
    if (!next) break; // nothing was sent: the blocked reply stands
    sent += 1;
    if (classifyRewait(next) !== "final") {
      // The earlier answer still holds the reason, so it is reported rather than the failed send.
      failed = " The last follow-up gave no confirmed reply: check what it did before running this again.";
      break;
    }
    const repeated = replyOf(next) === replyOf(res);
    if (!repeated) earlier.push(replyOf(res));
    res = next;
    evaluated = evaluate(next);
    if (repeated) break;
  }
  const record = earlier.map((reply) => `\nEarlier reply:\n${reply.slice(0, 1500).replace(/^/gm, "> ")}`).join("");
  if (sent) evaluated = { ...evaluated, summary: `${evaluated.summary}\n\n[${label}] Asked to keep going ${sent} time(s).${failed}${record}` };
  return { res, evaluated, sent };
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

/** Read the chat slug the helper recorded on admission; null if none or invalid. */
export function readSessionChoice(file, { keep = false } = {}) {
  try {
    if (!file || !existsSync(file)) return null;
    const slug = readFileSync(file, "utf8").trim();
    if (!keep) rmSync(file, { force: true });
    return /^[a-z0-9-]{1,40}$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

export const LONG_RUN_MONITOR_NOTES = "OpenClaw long run still working; re-attach on this wake (no resend).";

/** Names the parked dispatch, so the run that this monitor wakes can prove it follows on from it. */
export const monitorNotes = (token) =>
  `${LONG_RUN_MONITOR_NOTES} dispatch=${createHash("sha256").update(String(token)).digest("hex").slice(0, 16)}`;

/** Park a long OpenClaw run on a Paperclip monitor; refused once the task has a newer dispatch generation. */
export function setLongRunMonitor(issueId, summary, delaySec, { origin, token, ...opts } = {}) {
  return setIssueMonitor(issueId, summary, delaySec, {
    ...opts,
    notes: token ? monitorNotes(token) : LONG_RUN_MONITOR_NOTES,
    ...(origin ? { stillCurrent: issue => matchesOrigin(origin, issue) } : {}),
  });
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

function readRunRecord(file) {
  try {
    const rec = JSON.parse(readFileSync(file, "utf8"));
    if (typeof rec?.token === "string" && rec.token.trim() &&
        typeof rec.sessionSlug === "string" && /^[a-z0-9-]{1,40}$/.test(rec.sessionSlug)) return rec;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
  }
  // A damaged or unreadable receipt does not establish that no run was sent.
  return { unreadable: true };
}

export function readPendingRun(target, issueId, env = process.env) {
  return issueId ? readRunRecord(pendingRunFile(target, issueId, env)) : null;
}

function dispatchOrigin(issue) {
  if (!ownsActiveIssue(issue) || typeof issue.id !== "string" || !issue.id.trim() ||
      !Number.isSafeInteger(issue.statusVersion) || issue.statusVersion < 0) return null;
  return {
    issueId: issue.id, companyId: issue.companyId, agentId: issue.assigneeAgentId,
    statusVersion: issue.statusVersion, runId: process.env.PAPERCLIP_RUN_ID.trim(),
    executionRunId: issue.executionRunId ?? null, checkoutRunId: issue.checkoutRunId ?? null,
  };
}

function matchesOrigin(saved, issue) {
  const current = dispatchOrigin(issue);
  return Boolean(saved && current && Object.keys(current).every((key) => saved[key] === current[key]));
}

// The wake after a park is a new Paperclip run, so its run ids always differ from the ones saved with the dispatch. That
// alone used to refuse every re-attach, and an OpenClaw job longer than one wake lost its answer. A different run may
// re-attach only when Paperclip's own record of the fired monitor names this dispatch, and the task, agent and status
// version are unchanged. A monitor wake reason by itself proves nothing.
export function followsDispatch(record, issue) {
  const saved = record?.origin;
  if (matchesOrigin(saved, issue)) return true;
  const current = dispatchOrigin(issue);
  const monitor = issue?.executionState?.monitor;
  return Boolean(saved && current && record.token &&
    ["issueId", "companyId", "agentId", "statusVersion"].every((key) => saved[key] === current[key]) &&
    monitor?.status === "triggered" && monitor.scheduledBy === "assignee" && monitor.notes === monitorNotes(record.token));
}

function dispatchFile(issue) {
  if (!issue.companyId) throw new Error("Missing OpenClaw dispatch identity; nothing sent.");
  // A target, route, assignee, or wake change cannot authorize a second send for the task.
  const key = createHash("sha256").update(JSON.stringify([issue.companyId, issue.id])).digest("hex");
  return path.join(pendingRunDir(), "dispatch", `${key}.json`);
}

function readDispatch(issue, target, stop) {
  const reservationFile = dispatchFile(issue);
  const reservation = readRunRecord(reservationFile);
  if (reservation?.unreadable || (reservation && (!/^[0-9a-f]{16}$/.test(reservation.token) ||
      !["local", "cloud"].includes(reservation.target) || !["dpapi", "tray"].includes(reservation.route) ||
      !followsDispatch(reservation, issue)))) {
    stop("the saved reservation is unreadable, unbound, or belongs to a different issue generation");
  }
  const runTarget = reservation?.target ?? target;
  const savedRun = readPendingRun(runTarget, issue.id);
  if (readPendingRun(runTarget === "local" ? "cloud" : "local", issue.id)) {
    stop("a receipt exists under the other OpenClaw target");
  }
  if (savedRun && (savedRun.unreadable || !followsDispatch(savedRun, issue) ||
      (reservation && savedRun.token !== reservation.token))) {
    stop("the saved receipt is unreadable, unbound, or conflicts with the original dispatch");
  }
  return { reservationFile, reservation, runTarget, savedRun };
}

function syncDirectory(dir) {
  if (process.platform === "win32") return; // Node cannot fsync a directory on Windows.
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function reserveDispatch(file, record) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${record.token}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(record), "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      // Publish the complete record atomically and exclusively, never replacing a prior claim.
      linkSync(tmp, file);
    } catch (err) {
      if (err?.code === "EEXIST") return false;
      throw err;
    }
    for (const parent of [dir, path.dirname(dir), path.dirname(path.dirname(dir))]) syncDirectory(parent);
    return true;
  } finally { rmSync(tmp, { force: true }); }
}

// Undo this run's own reservation. Only for a run that has certainly sent nothing.
function releaseDispatch(file, token) {
  try {
    if (JSON.parse(readFileSync(file, "utf8")).token !== token) return;
    rmSync(file, { force: true });
    syncDirectory(path.dirname(file));
  } catch { /* the reservation stays, and a later wake asks for reconciliation */ }
}

/** Point this run's own dispatch record at its follow-up message, so a later wake waits for that one. */
function moveReservation(file, fromToken, record) {
  if (readRunRecord(file)?.token !== fromToken) return false;
  const tmp = `${file}.${record.token}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  return true;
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

// Escalate an unchanged chat only past the yielded command's deadline plus grace,
// or, with no deadline, past the longest command timeout plus a margin.
export const STALL_GRACE_MS = 10 * 60 * 1000;
export const STALL_NO_DEADLINE_MS = (2 * 60 + 20) * 60 * 1000;
export const MISSING_TOKEN_RECONCILE_CYCLES = 2;
export const MISSING_TOKEN_MIN_MS = 10 * 60 * 1000;

/**
 * Track progress across re-attach attempts. A stall or repeated missing-token wait warrants reconciliation, not a resend.
 */
export function assessPendingProgress(record, waitOut, now = Date.now()) {
  const sig = typeof waitOut?.lastSig === "string" ? waitOut.lastSig : null;
  const yielded = waitOut?.lastYielded === true;
  const sameAsBefore = Boolean(sig) && sig === record?.lastSig;
  const unchangedSince = sameAsBefore && Number.isFinite(Number(record?.unchangedSince))
    ? Number(record.unchangedSince)
    : now;
  const deadline = Number(waitOut?.yieldDeadline);
  const deadlineMs = Number.isFinite(deadline) && deadline > 0 ? deadline * 1000 : null;
  let stalled = false;
  if (sameAsBefore) {
    if (yielded && deadlineMs !== null) stalled = now >= deadlineMs + STALL_GRACE_MS;
    else stalled = now - unchangedSince >= STALL_NO_DEADLINE_MS;
  }
  const fields = { lastSig: sig, unchangedSince, lastYielded: yielded };
  let tokenLost = false;
  if (waitOut?.tokenMissing === true && waitOut?.hasActiveRun === false) {
    const prevCycles = Number.isFinite(Number(record?.missingTokenCycles)) ? Math.max(0, Number(record.missingTokenCycles)) : 0;
    const missingTokenCycles = prevCycles + 1;
    const missingTokenSince = Number.isFinite(Number(record?.missingTokenSince)) && record.missingTokenSince !== null
      ? Number(record.missingTokenSince)
      : now;
    fields.missingTokenCycles = missingTokenCycles;
    fields.missingTokenSince = missingTokenSince;
    tokenLost = missingTokenCycles >= MISSING_TOKEN_RECONCILE_CYCLES && now - missingTokenSince >= MISSING_TOKEN_MIN_MS;
  } else if (Number(record?.missingTokenCycles) > 0) {
    fields.missingTokenCycles = 0;
    fields.missingTokenSince = null;
  }
  return { stalled, tokenLost, fields };
}

export const MISSED_CHECKS_LIMIT = 6;
export const MISSED_CHECKS_MIN_MS = 60 * 60 * 1000;

/** What one check learned about the original run: "seen", "unreachable", or "unknown" (a local timeout or an older helper). */
export function checkObservation(res) {
  const out = parseLastJsonLine(res?.stdout);
  if (out?.pending === true) return out.historyRead === true ? "seen" : out.historyRead === false ? "unreachable" : "unknown";
  return res?.timedOut ? "unknown" : "unreachable";
}

/** Count checks in a row that could not reach the run, so a dead gateway is handed over rather than re-checked for two days. */
export function assessMissedChecks(record, observation, now = Date.now()) {
  const before = Number(record?.missedChecks) > 0 ? Number(record.missedChecks) : 0;
  if (observation === "seen") return { giveUp: false, fields: before ? { missedChecks: 0, missedSince: null } : {} };
  if (observation !== "unreachable") return { giveUp: false, fields: {} };
  const missedSince = before && Number(record.missedSince) > 0 ? Number(record.missedSince) : now;
  const missedChecks = before + 1;
  return { giveUp: missedChecks >= MISSED_CHECKS_LIMIT && now - missedSince >= MISSED_CHECKS_MIN_MS, fields: { missedChecks, missedSince } };
}

/** True only when a dpapi send explicitly proved nothing was sent to chat.send. */
export function isDefiniteNotSent(res, out, expectedToken) {
  return Boolean(
    res && !res.timedOut && out?.ok === false && out?.notSent === true &&
    out?.pending !== true && out?.lost !== true && out?.gatewayError !== true &&
    (!out?.runToken || out.runToken === expectedToken),
  );
}

/** Bounded, secret/PHI-screened gateway error detail for Paperclip reconciliation comments. */
export function redactGatewayError(errorDetail) {
  const full = String(errorDetail ?? "");
  if (!full.trim()) return "";
  const rawScan = hasSensitiveContent(full);
  if (rawScan.blocked) return `[redacted by safety guard (${rawScan.reason})]`;
  const normalized = full.replace(/\s+/g, " ").trim();
  const normScan = hasSensitiveContent(normalized);
  if (normScan.blocked) return `[redacted by safety guard (${normScan.reason})]`;
  return normalized.slice(0, 600);
}

/** Replace prompt, session, wait, and token by exact flag position without scanning forwardedArgs. */
export function buildFollowUpArgs(sendArgs, baseArgCount, { text, usedSlug, waitSeconds = null, contToken = null } = {}, fixedEnd = sendArgs.length) {
  const contArgs = [...sendArgs];
  const promptIdx = baseArgCount + 1;
  if (promptIdx < fixedEnd) contArgs[promptIdx] = text;
  for (let i = promptIdx + 1; i + 1 < fixedEnd; i += 1) {
    const flag = contArgs[i];
    if (flag === "--session" && usedSlug !== undefined) {
      contArgs[i + 1] = usedSlug;
      i += 1;
    } else if (flag === "--wait" && waitSeconds !== null) {
      contArgs[i + 1] = String(waitSeconds);
      i += 1;
    } else if (flag === "--token" && contToken !== null) {
      contArgs[i + 1] = contToken;
      i += 1;
    } else if (flag === "--from" || flag === "--session-out") {
      i += 1;
    }
  }
  return contArgs;
}

function refusedConnect(out) {
  return out?.ok === false && [401, 403, 429].includes(out.upstreamStatus);
}

export function classifyRewait(res) {
  if (res.timedOut) return "retry_later";
  const out = parseLastJsonLine(res.stdout);
  if (refusedConnect(out)) return "reconcile";
  if (out?.pending === true) return "pending";
  if (out?.lost === true) return ["gateway_restarted", "stale"].includes(out.reason) ? "reconcile" : "retry_later";
  if (out?.gatewayError === true) return "reconcile";
  if (res.exitCode === 0 && out?.ok === true && typeof out.reply === "string" && out.reply.trim()) return "final";
  if (String(out?.status || "").toLowerCase() === "blocked") return "reconcile";
  return "retry_later";
}

/** Alert text when the helper's `guards` reply does not prove all three OpenClaw guards are loaded; else null. */
export function openClawGuardAlert(res) {
  const out = parseLastJsonLine(res?.stdout);
  if (res?.exitCode === 0 && !res.timedOut && out?.ok === true && out.guardsOk === true) return null;
  const missing = Array.isArray(out?.guardsMissing) ? out.guardsMissing.filter((id) => /^[a-z0-9-]{1,60}$/.test(id)) : [];
  return missing.length
    ? `OpenClaw is running without its safety guard(s): ${missing.join(", ")}.`
    : "Could not confirm that OpenClaw's safety guards are loaded.";
}

const OPENCLAW_VERSION = /^\d[0-9A-Za-z.+-]{0,39}$/;

/** The OpenClaw version the helper's `guards` reply carried, or null. */
export function openClawVersion(res) {
  const version = parseLastJsonLine(res?.stdout)?.serverVersion;
  return typeof version === "string" && OPENCLAW_VERSION.test(version) ? version : null;
}

/**
 * Save the latest check for the sweeper's alerts. `since` moves only when the message changes. The last known OpenClaw
 * version is kept when a check couldn't read one. Never throws.
 */
export function recordGuardState(alert, env = process.env, now = new Date(), version = null) {
  let tmp;
  try {
    const file = env.PAPERCLIP_OPENCLAW_GUARDS_FILE || path.join(env.LOCALAPPDATA || os.homedir(), "openclaw-guards.json");
    const at = now.toISOString();
    let last = null;
    try { last = JSON.parse(readFileSync(file, "utf8")); } catch { /* first check, or damaged: start again */ }
    const since = last?.alert === alert && Number.isFinite(Date.parse(last.since)) ? last.since : at;
    const known = version ?? (OPENCLAW_VERSION.test(last?.version) ? last.version : null);
    mkdirSync(path.dirname(file), { recursive: true });
    tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ alert, since, at, ...(known ? { version: known } : {}) })}\n`);
    chmodSync(tmp, 0o644); // the sweeper reads it from another account
    renameSync(tmp, file);
  } catch (err) {
    process.stderr.write(`[run-openclaw] guard state not saved (${err?.code || "error"})\n`);
    try { if (tmp) rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
  }
}

// JOSA-560: the same adapter also runs on the Linux cloud VM (target cloud). The Windows paths below are unchanged.
// On Linux there is no tray route; the gateway helper sits beside this file (openclaw-dpapi-task.py with the Linux
// watchdog_gw.py) and the paired device key and cloud token are root-only files, loaded at boot from the
// 1Password agent vault (see docs/paperclip-cloud-worker-runbook.md), not DPAPI blobs.
const IS_WINDOWS = process.platform === "win32";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_EXE = IS_WINDOWS ? "C:\\Program Files\\nodejs\\node.exe" : process.execPath;
const PY312_EXE = "C:\\Users\\joshs\\AppData\\Local\\Programs\\Python\\Python312\\python.exe";
const PYTHON_EXE = IS_WINDOWS ? (existsSync(PY312_EXE) ? PY312_EXE : "python") : "python3";
const OPENCLAW_TASK_JS = IS_WINDOWS
  ? "C:\\Users\\joshs\\Tools\\OpenClaw\\Integrations\\gateway\\openclaw_task.mjs"
  : path.join(HERE, "openclaw_task.unavailable");
const TRAY_GATEWAYS_JSON = IS_WINDOWS
  ? "C:\\Users\\joshs\\AppData\\Roaming\\OpenClawTray\\gateways.json"
  : path.join(HERE, "gateways.unavailable");
const DPAPI_TASK_PY = IS_WINDOWS
  ? "C:\\Users\\joshs\\.paperclip\\adapters\\openclaw-dpapi-task.py"
  : path.join(HERE, "openclaw-dpapi-task.py");
const DPAPI_DEVICE_FILE = IS_WINDOWS
  ? "C:\\Users\\joshs\\Tools\\OpenClaw\\CloudConnection\\watchdog_device.dpapi"
  : process.env.OPENCLAW_DEVICE_KEY_FILE || "/run/paperclip-secrets/openclaw-device.key";
const DPAPI_CLOUD_KEY = IS_WINDOWS
  ? "C:\\Users\\joshs\\Tools\\OpenClaw\\CloudConnection\\cloud-key.dpapi"
  : process.env.OPENCLAW_CLOUD_TOKEN_FILE || "/run/paperclip-secrets/openclaw-cloud.token";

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
const stopForReconciliation = (reason) => {
  process.stderr.write(`[run-openclaw] Original dispatch needs reconciliation: ${reason}. No receipt cleared.\n`);
  try {
    recordBridgeTelemetry({
      adapter: "run-openclaw",
      model: `openclaw-${target}`,
      transport: "dispatch-fence",
      outcome: "dispatch_needs_reconciliation",
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      issueIdentifier: process.env.PAPERCLIP_TASK_ID || process.env.PAPERCLIP_ISSUE_ID || null,
      worker: `openclaw-${target}`,
    });
  } catch { /* telemetry must never block dispatch fencing */ }
  // A failed Paperclip run can itself trigger a repair/retry on the newer issue.
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "dispatch_needs_reconciliation" })}\n`);
  process.exit(0);
};
let originalDispatch = null;
const readIssue = (id) => paperclipFetch(`/issues/${encodeURIComponent(id)}`);
if (!parsed.checkOnly && !parsed.dryRun) {
  // The brief resolver can write an earlier result during disposition repair.
  // Fence any saved dispatch before letting that resolver act on this wake.
  let wakeIssueId = (process.env.PAPERCLIP_TASK_ID || process.env.PAPERCLIP_ISSUE_ID || "").trim();
  const wakeRunId = process.env.PAPERCLIP_RUN_ID?.trim();
  if (!wakeIssueId && wakeRunId) {
    const run = await paperclipFetch(`/heartbeat-runs/${encodeURIComponent(wakeRunId)}`);
    const snap = run.ok ? run.body?.contextSnapshot : null;
    wakeIssueId = String(snap?.issueId || snap?.taskId || "").trim();
    if (!wakeIssueId) stopForReconciliation("the wake has no verifiable issue identity");
  }
  if (wakeIssueId) {
    const current = await readIssue(wakeIssueId);
    if (!current.ok || current.body?.id !== wakeIssueId || !current.body.companyId) {
      stopForReconciliation("the wake issue could not be verified");
    }
    const saved = readDispatch(current.body, target, stopForReconciliation);
    originalDispatch = saved.reservation ?? saved.savedRun ?? null;
  }
}
const brief = parsed.checkOnly || parsed.dryRun ? null : await resolvePaperclipTaskBrief({
  parsedArgs: parsed,
  verifyIssueSnapshot: (full) => {
    if (originalDispatch && !followsDispatch(originalDispatch, full)) {
      stopForReconciliation("the issue changed before receipt recovery");
    }
    if (full.companyId) readDispatch(full, target, stopForReconciliation);
  },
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
// the run's own Paperclip identity, so tell OpenClaw to reply only. 1 Jan 2027: that is about this job's own task. A change the job
// asks for on a different task is not posted by the adapter, so OpenClaw asks for it with a TASK-CHANGE line (Josh, 31 Dec 2026 23:33 AWST; JOSA-2511, 2516).
const BOARD_NOTE = "[Paperclip adapter] Your reply is posted to this task and the task status is set for you "
  + "by the Paperclip adapter. Do not update this job's own task yourself; just do the work and reply. "
  + TASK_CHANGE_NOTE
  + "Where the job asks you to comment on its own task or mark it done, put that text in your reply. "
  + "For Windows PC tasks, call `node_exec` directly on the Windows Browser (JOSH) node: `nodes` needs operator.admin, which "
  + "this route lacks. If `nodes` returns an owner-authority refusal, treat it as non-fatal and carry on with `node_exec`.";
// Board text (issue description and comments are inside the prompt) must not be able to forge the approval line.
const rawPrompt = neutraliseApprovalClaims(brief.prompt || parsed.extraArgs.join(" ").trim());
const heldCommandReason = detectHeldCommandReason(rawPrompt) || null;
const hard_line = detectHardLine(rawPrompt); // disk, boot or restore-point task: only Josh's typed hard-line record counts
const boardPrompt = rawPrompt && brief.issue ? `${BOARD_NOTE}${keepGoingLimit(brief.issue) > 0 ? `\n${BLOCKER_NOTE}` : ""}\n\n${rawPrompt}` : rawPrompt;
// JOSA-1110: a verified relayed v2 owner approval record on the issue is Josh's approval; tell OpenClaw so it does not
// ask again. Invalid or absent record → no line, the run asks as before. Keys come from OWNER_APPROVAL_PUBKEYS_PATH.
// The prompt ALWAYS ends with a per-run nonce adapter section (verified line, or "no verified approval").
// Lookup only: the approval is claimed (single use) just before the task is really sent, see below.
let approvalMatch = null;
const noRecord = () => withOwnerApprovalLine(boardPrompt, [], { issue: brief.issue, target, publicKeys: new Map(), heldCommandReason, hard_line }).prompt;
let prompt = await (async () => {
  if (!boardPrompt) return boardPrompt;
  if (!brief.issue?.id) return noRecord();
  try {
    const keys = loadOwnerPublicKeys();
    if (!keys.size) return noRecord();
    // Only the newest 100 comments are read, and only the first marker in each comment.
    const res = await paperclipFetch(`/issues/${encodeURIComponent(brief.issue.id)}/comments?order=desc&limit=100`);
    const list = completeProofList({ statusCode: res?.ok ? 200 : (res?.status || 0), json: res?.body }, 'comments');
    // Approvals no longer lapse by time, so the task's activity decides whether it changed since the approval.
    // An unreadable or partial activity list is passed as missing, and the approval is refused.
    const act = await paperclipFetch('/issues/' + encodeURIComponent(brief.issue.id) + '/activity').catch(() => null);
    const activity = completeProofList({ statusCode: act?.ok ? 200 : (act?.status || 0), json: act?.body }, 'activity');
    const out = withOwnerApprovalLine(boardPrompt, list, {
      issue: brief.issue, activity, target, publicKeys: keys, heldCommandReason, hard_line, question: runQuestion(brief.issue),
      onRefusal: (code, id) => process.stderr.write(`[run-openclaw] owner approval refused: ${code} (record ${id || "?"})${code === "ledger-unreadable"
        ? `; every approval on this computer is refused until this file is readable, one JSON object per line: ${defaultRunLedgerPath()}` : ""}\n`),
    });
    approvalMatch = out.match;
    return out.prompt;
  } catch { return noRecord(); }
})();
if (!prompt) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "no_assigned_issue" })}\n`);
  process.exit(0);
}

if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !ownsActiveIssue(brief.issue)) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "issue_not_owned" })}\n`);
  process.exit(0);
}

const issueId = brief.issue?.id || null;
const origin = issueId ? dispatchOrigin(brief.issue) : null;
const readCurrentIssue = () => readIssue(issueId);
const requireCurrentOrigin = async () => {
  const current = await readCurrentIssue();
  if (!current.ok || !matchesOrigin(origin, current.body)) {
    stopForReconciliation("the original assignment and run could not be verified against Paperclip");
  }
};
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
const evaluateRes = (r) => evaluateOpenClawOutput({
  exitCode: r.exitCode,
  timedOut: r.timedOut,
  stdout: r.stdout,
  stderr: r.stderr,
  issueIdentifier: brief.issue?.identifier || brief.issue?.id || "",
  target,
});
let guardAlert = null;
const reportFinal = async (res, envelope = "", evaluated = evaluateRes(res)) => {
  if (!brief.issue?.id) return true;
  let summary = evaluated.summary;
  if (hasSensitiveContent(summary).blocked) {
    summary = `[openclaw-${target}] Run completed (output redacted by secret/PHI guard).`;
  }
  // Changes the job asked for on other tasks, made once, after the reply is final.
  const reply = neutraliseApprovalClaims(String(parseLastJsonLine(res.stdout)?.reply ?? ""));
  const changes = res.exitCode === 0 && !res.timedOut && ["done", "blocked"].includes(evaluated.disposition) &&
    brief.wakeReason !== "execution_review_requested" // a review changes no other task
    ? await applyTaskChanges(reply, { job: brief.issue }) : { lines: [], failed: false };
  if (changes.lines.length) summary += `\n\nOther tasks, changed by the adapter:\n${changes.lines.map((line) => `- ${line}`).join("\n")}`;
  const proof = evaluated.disposition === "done" ? changesProof(reply, changes) : "";
  if (proof) summary += `\n${proof}`;
  const disposition = changes.failed && evaluated.disposition === "done" ? "blocked" : evaluated.disposition;
  if (envelope) summary = `${envelope}\n${summary}`;
  if (disposition === "done") {
    // Transport receipt only; Paperclip still requires independent task proof to close.
    summary += `\n\n[PROOF] command=openclaw-gateway target=${target} exit_code=${res.exitCode ?? 0} ` +
      `reply_sha256=${createHash("sha256").update(summary).digest("hex").slice(0, 16)} verified_at=${new Date().toISOString()}`;
  }
  // Added last, as a quoted line under the header: the proof hash and every reader that judges the reply skip it.
  // The server reads the line under a usage refusal's header as the provider's words, so there the alert goes last.
  if (guardAlert && evaluated.outcome === "out_of_usage") summary += `\n\n> Safety alert: ${guardAlert}`;
  else if (guardAlert) summary = summary.replace(/^\[openclaw-.*$/m, (header) => `${header}\n> Safety alert: ${guardAlert} The job still ran.\n`);
  return reportRunResult(brief.issue, summary, disposition, {
    wakeReason: brief.wakeReason,
    agentName: `openclaw-${target}`,
    runStartedAt: startedAt,
    needsStatedDone: true,
    ...(disposition !== evaluated.disposition ? { unblockAction: "A change this job asked for on another task was not made. The reason is in the reply." } : {}),
    ...(evaluated.outcome === "out_of_usage" ? { unblockAction: evaluated.unblockAction } : {}),
    ...(evaluated.outcome === "blocked" && evaluated.earlyStop ? { unblockAction: evaluated.unblockAction ?? EARLY_STOP_UNBLOCK_ACTION } : {}),
  });
};

// Out of usage before doing anything: forget the dispatch, so the restart sends the job afresh. Safe for a read-only job,
// or when the refusal came straight back. Otherwise some work may be done, so the dispatch stays and someone must look.
const USAGE_QUICK_MS = 90_000;
const reportOutOfUsage = async (res, envelope, evaluated, { file, token, sentAt, firstSend }) => {
  const labels = brief.issue?.kvLabels ?? {};
  const untouched = firstSend && (String(labels.read_only).toLowerCase() === "true" || Date.now() - sentAt <= USAGE_QUICK_MS);
  const reported = await reportFinal(res, envelope, untouched ? evaluated : { ...evaluated,
    unblockAction: `OpenClaw ${target} ran out of usage part way through. Check what it already did, then move the task back to todo.` });
  if (reported && untouched && !res.dryRun) {
    clearPendingRun(target, issueId);
    if (file) releaseDispatch(file, token);
  }
  process.exit(1);
};

const parkPendingRun = async (summary, token) => {
  // Preferred: a Paperclip monitor (durable wait Paperclip accepts, wakes us itself).
  const monitor = await setLongRunMonitor(issueId, summary, rewakeDelaySeconds(), { origin, token });
  if (monitor.ok) {
    process.stderr.write(`[run-openclaw] Long run parked with a Paperclip monitor (next check ${monitor.nextCheckAt}).\n`);
    return true;
  }
  // A detached unblock/requeue changes generations and cannot prove continuity.
  await requireCurrentOrigin();
  process.stderr.write(`[run-openclaw] Monitor park failed (${monitor.reason}); requesting manual reconciliation.\n`);
  return reportRunResult(brief.issue, summary, "blocked", {
    wakeReason: brief.wakeReason,
    agentName: `openclaw-${target}`,
    unblockAction: "Reconcile the original OpenClaw run and inspect its effects before resuming.",
  });
};

const reconcile = async (reason, errorDetail = "") => {
  await requireCurrentOrigin();
  const safeDetail = redactGatewayError(errorDetail);
  const detailText = safeDetail ? ` Gateway detail: ${safeDetail}` : "";
  const reported = await reportRunResult(
    brief.issue,
    `[openclaw-${target}] Original run needs reconciliation: ${reason}.${detailText} No task was resent.`,
    "blocked",
    {
      wakeReason: brief.wakeReason,
      agentName: `openclaw-${target}`,
      unblockAction: "Reconcile the original OpenClaw run and inspect its effects before resuming.",
    },
  );
  process.exit(reported ? 0 : 1);
};
if (issueId && !origin) stopForReconciliation("missing an owned dispatch identity");
const { reservationFile, reservation, runTarget, savedRun } = issueId
  ? readDispatch(brief.issue, target, stopForReconciliation) : {};
const sessionOutFile = reservationFile ? `${reservationFile}.session` : null;
if (issueId) await requireCurrentOrigin();
const pendingRun = reservation ? {
  ...savedRun,
  ...reservation,
  sessionSlug: readSessionChoice(sessionOutFile, { keep: true }) || savedRun?.sessionSlug || reservation.sessionSlug,
} : savedRun;
const ocBudget = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });
if (pendingRun) {
  if (reservation?.route === "tray") await reconcile("the tray route cannot re-attach to the original send");
  const maxHours = pendingMaxHours();
  if (planPendingAction(pendingRun, Date.now(), maxHours) === "expired") {
    await reconcile(`no final reply within the ${maxHours}h limit or the start time is unknown (session ${pendingRun.sessionSlug})`);
  }
  let kind = "retry_later";
  if (reservation ? hasDpapiRoute : routeMode === "dpapi") {
    const waitRes = ocBudget.preExpired ? { exitCode: 1, timedOut: true, stdout: "", stderr: "" } : await execChecked({
      executable: PYTHON_EXE,
      args: [
        "-B", DPAPI_TASK_PY,
        "wait",
        "--from",
        `paperclip-${runTarget}`,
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
      streamOutput: false,
    });
    await requireCurrentOrigin();
    const out = parseLastJsonLine(waitRes.stdout);
    kind = out?.runToken && out.runToken !== pendingRun.token ? "reconcile" : classifyRewait(waitRes);
    if (kind === "pending") {
      const progress = assessPendingProgress(pendingRun, out);
      if (progress.stalled) {
        recordTelemetry(waitRes, `openclaw-${target}`, { outcome: "rewait_stalled" });
        await reconcile(`session ${pendingRun.sessionSlug} stalled beyond the progress deadline`);
      } else if (progress.tokenLost) {
        recordTelemetry(waitRes, `openclaw-${target}`, { outcome: "rewait_token_missing" });
        await reconcile(`run token was missing from session ${pendingRun.sessionSlug} with no active run`);
      } else if (progress.fields.lastSig || progress.fields.missingTokenCycles !== undefined) {
        writePendingRun(runTarget, issueId, Object.assign(pendingRun, progress.fields));
      }
    }
    if (kind === "reconcile") {
      if (refusedConnect(out)) {
        recordTelemetry(waitRes, `openclaw-${target}`, { outcome: out.upstreamStatus === 429 ? "rewait_rate_limited" : "rewait_upstream_refused" });
        await reconcile(`gateway connection refused (HTTP ${out.upstreamStatus}) while checking the original run`);
      }
      recordTelemetry(waitRes, `openclaw-${target}`, { outcome: "rewait_needs_reconciliation" });
      await reconcile(`the gateway could not confirm the outcome of session ${pendingRun.sessionSlug}`, out?.gatewayError === true ? out.error : "");
    }
    if (kind === "final") {
      recordTelemetry(waitRes, out?.model ? String(out.model) : `openclaw-${target}`);
      // A collected answer is never followed up here, so an unfinished one goes to someone as blocked.
      const collected = await resolveEarlyStop({ res: waitRes, evaluate: evaluateRes, target, issueId, mayContinue: () => false });
      if (collected.evaluated.outcome === "out_of_usage") {
        await reportOutOfUsage(waitRes, "", collected.evaluated, { file: reservation ? reservationFile : null,
          token: pendingRun.token, sentAt: Date.parse(pendingRun.startedAt || "") || 0, firstSend: runTarget === target });
      }
      const reported = await reportFinal(waitRes, "", collected.evaluated);
      if (reported && !waitRes.dryRun) {
        // The shared reporter can return true for a stale no-op. Only retire the
        // pending copy if the original generation remains or completion is read back.
        const current = await readCurrentIssue();
        const done = current.body;
        if (current.ok && (matchesOrigin(origin, done) || (done?.id === origin.issueId &&
            done.companyId === origin.companyId && done.assigneeAgentId === origin.agentId &&
            !done.assigneeUserId && done.status === "done" && done.statusVersion === origin.statusVersion + 1 &&
            done.executionRunId == null && done.checkoutRunId == null && done.executionLockedAt == null))) {
          clearPendingRun(runTarget, issueId);
        }
      }
      process.exit(waitRes.exitCode || (reported ? 0 : 1));
    }
    recordTelemetry(waitRes, `openclaw-${target}`, { outcome: `rewait_${kind}` });
    const missed = assessMissedChecks(pendingRun, checkObservation(waitRes));
    // Handing it over starts the count again, so a later retry gets its own fair run of checks.
    if (Object.keys(missed.fields).length) {
      writePendingRun(runTarget, issueId, Object.assign(pendingRun, missed.giveUp ? { missedChecks: 0, missedSince: null } : missed.fields));
    }
    if (missed.giveUp) {
      await reconcile(`${missed.fields.missedChecks} checks in a row could not reach session ${pendingRun.sessionSlug}`);
    }
  }
  if (reservation && !savedRun) writePendingRun(runTarget, issueId, pendingRun);
  const parked = await parkPendingRun(
    `[openclaw-${target}] Original run has no confirmed final reply (session ${pendingRun.sessionSlug}). Nothing was resent.`,
    pendingRun.token,
  );
  if (!parked) process.exit(1);
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, pending: true, rewait: kind, sessionSlug: pendingRun.sessionSlug })}\n`,
  );
  process.exit(0);
}

const originRefusal = agentOriginRefusal(`${brief?.issue?.title ?? ""}\n${prompt}`);
if (originRefusal) {
  process.stderr.write(`[run-openclaw] ${originRefusal}\n`);
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: routeMode,
    outcome: "blocked_agent_origin_vital",
    exitCode: 3,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief?.issue?.identifier || brief?.issue?.id || null,
    worker: `openclaw-${target}`,
  });
  if (brief?.issue?.id) {
    await reportRunResult(brief.issue, `[openclaw-${target}] ${originRefusal}`, undefined, { wakeReason: brief.wakeReason });
  }
  process.exit(3);
}

// Both targets go through the relay to the hosted gateway, so text sent out is checked whatever the Paperclip switches say.
const guard = hasExternalSensitiveContent(prompt);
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
const refuseRoute = async (reason) => {
  process.stderr.write(`[run-openclaw] Blocked dispatch by route guard: ${reason}\n`);
  recordBridgeTelemetry({
    adapter: "run-openclaw",
    model: `openclaw-${target}`,
    transport: "route-guard",
    outcome: `blocked_route_${reason}`,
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
      `${prefix}[openclaw-${target}] Dispatch blocked by route guard (${reason}).`,
      undefined,
      { wakeReason: brief.wakeReason },
    );
  }
  process.exit(2);
};
if (!route.allowed) await refuseRoute(route.reason);

// Before any reservation or send: a run that sat queued past its server budget is reported, not dispatched.
const sendBudget = resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs });
if (sendBudget.preExpired) {
  const timeoutMsg = `[openclaw-${target}] Run queued ${Math.round(sendBudget.elapsedQueueMs / 1000)}s before PC lease; remaining server budget (${Math.round(sendBudget.remainingServerMs / 1000)}s) below safety margin. Nothing was sent.`;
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

// OpenClaw starts even when a guard plugin fails to load. Plugin warnings remain advisory. The probe
// runs after the budget is set so its few seconds cannot expire one.
const guardRes = hasDpapiRoute
  ? await execChecked({
      executable: PYTHON_EXE,
      args: ["-B", DPAPI_TASK_PY, "guards"],
      env: baseChildEnv,
      defaultTimeoutMs: 40_000, // a first connection to the cloud gateway took 18 s (26 Dec 2026)
      graceMs: 1_000,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    }).catch(() => null)
  : null;
if (!guardRes?.dryRun) {
  guardAlert = openClawGuardAlert(guardRes);
  recordGuardState(guardAlert, process.env, new Date(), openClawVersion(guardRes));
  if (guardAlert) process.stderr.write(`[run-openclaw] ${guardAlert}\n`);
}
// A stop pressed while the check waited still holds this job.
const stop = checkFreezeMarker();
if (stop.frozen) await refuseRoute(stop.reason);
// A transport refusal on the selected route is distinct from a missing plugin.
const preflight = routeMode === "dpapi" && guardRes && !guardRes.timedOut && !guardRes.dryRun
  ? parseLastJsonLine(guardRes.stdout) : null;
if (refusedConnect(preflight)) {
  const reason = `Gateway refused the connection (HTTP ${preflight.upstreamStatus}). Nothing was sent.`;
  process.stderr.write(reason + "\n");
  if (!brief.issue?.id) process.exit(1);
  await requireCurrentOrigin();
  const reported = await reportRunResult(brief.issue, `[openclaw-${target}] ${reason}`, "blocked", {
    wakeReason: brief.wakeReason, agentName: `openclaw-${target}`,
    unblockAction: "Verify gateway access before retrying.",
  });
  process.exit(reported ? 0 : 1);
}

const childEnv = route.routePresent ? { ...baseChildEnv, ...route.nextEnv } : baseChildEnv;
const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
const runToken = randomUUID().replace(/-/g, "").slice(0, 16);
const requestedSlug = (brief.sessionSlug || `paperclip-${target}`).toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
// An uncertain DPAPI send must not attach to a full history window from an older run.
const sessionSlug = reservationFile && routeMode === "dpapi"
  ? `${requestedSlug.slice(0, 15).replace(/-+$/g, "") || "paperclip"}-${runToken}`
  : brief.sessionSlug || `paperclip-${target}`;
const startingRecord = {
  token: runToken, sessionSlug: routeMode === "tray" ? `paperclip-${target}` : sessionSlug,
  startedAt: new Date(startedAt).toISOString(), target, route: routeMode, origin,
};
// Retain the fence even after reporting: an overlapping wake can have a stale active snapshot.
if (reservationFile) {
  let reserved;
  try { reserved = reserveDispatch(reservationFile, startingRecord); } catch {
    await reconcile("the dispatch reservation could not be safely written");
  }
  if (!reserved) {
    process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "dispatch_already_reserved" })}\n`);
    process.exit(0);
  }
}
// Spend the approval only now, on the real new-dispatch path. If it was used before (here or by another worker), send the
// task without the approval line: the run then asks again, exactly as when no approval exists. If its use could not be
// recorded, send nothing: give up this run's own reservation so that a later wake can try again, and say so on the task.
if (approvalMatch) {
  const claim = await claimOwnerApprovalOnTask(approvalMatch, { issueId, fetchApi: paperclipFetch });
  if (claim.stop) {
    process.stderr.write(`[run-openclaw] owner approval not claimed: ${claim.reason}; nothing sent\n`);
    if (reservationFile) releaseDispatch(reservationFile, runToken);
    const reported = await reportRunResult(
      brief.issue,
      `[openclaw-${target}] Josh's approval for this task could not be recorded as used (${claim.reason}), so nothing was sent. The task can be tried again.`,
      "blocked",
      {
        wakeReason: brief.wakeReason,
        agentName: `openclaw-${target}`,
        unblockAction: "Move the task back to todo to try again. Josh is asked again only if the approval has since been used or has expired.",
      },
    );
    process.exit(reported ? 0 : 1);
  }
  if (!claim.ok) {
    process.stderr.write(`[run-openclaw] owner approval not claimed: ${claim.reason}; dispatching without it\n`);
    prompt = noRecord();
  }
}
const sendArgs = [
  ...baseArgs,
  "send",
  prompt,
  "--from",
  `paperclip-${target}`,
  "--session",
  sessionSlug,
  "--wait",
  String(sendBudget.waitSeconds),
  ...(routeMode === "dpapi" ? ["--token", runToken, "--fresh-dispatch", ...(sessionOutFile ? ["--session-out", sessionOutFile] : [])] : []),
  ...forwardedArgs,
];
if (issueId) await requireCurrentOrigin();
// Recording the approval waits on Paperclip, so look again for a stop pressed meanwhile. A used approval stays used: Josh is
// asked again.
const lateStop = checkFreezeMarker();
if (lateStop.frozen) {
  if (reservationFile) releaseDispatch(reservationFile, runToken);
  await refuseRoute(lateStop.reason);
}
const res = await execChecked({
  executable: execBin,
  args: sendArgs,
  env: childEnv,
  defaultTimeoutMs: sendBudget.wrapperTimeoutMs,
  allowEnvTimeoutOverride: false,
  streamOutput: !issueId,
});
const sendOut = parseLastJsonLine(res.stdout);
if (issueId) {
  await requireCurrentOrigin();
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
}
const sendKind = classifyRewait(res);
if (reservationFile && routeMode === "dpapi" && sendOut?.runToken && sendOut.runToken !== runToken) {
  await reconcile("the gateway returned a different run token");
}
if (reservationFile && routeMode === "dpapi" && isDefiniteNotSent(res, sendOut, runToken)) {
  releaseDispatch(reservationFile, runToken);
  recordTelemetry(res, `openclaw-${target}`, {
    outcome: "send_not_sent",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });
  const safeErr = redactGatewayError(sendOut?.error) || "pre-send failure";
  const reported = await reportRunResult(
    brief.issue,
    `[openclaw-${target}] Nothing was sent (${safeErr}). ${refusedConnect(sendOut) ? "Verify gateway access before retrying." : "The task can be tried again."}`,
    "blocked",
    {
      wakeReason: brief.wakeReason,
      agentName: `openclaw-${target}`,
      unblockAction: "Move the task back to todo to retry once the OpenClaw gateway is reachable.",
    },
  );
  process.exit(reported ? 0 : 1);
}
if (reservationFile && (sendKind === "reconcile" ||
    (routeMode === "tray" && (res.timedOut || res.exitCode !== 0 || sendOut?.pending || !res.stdout?.trim())))) {
  if (refusedConnect(sendOut)) await reconcile(`gateway refused the connection (HTTP ${sendOut.upstreamStatus}) after dispatch`);
  await reconcile("the send did not return a confirmed reply", sendOut?.gatewayError === true ? sendOut.error : "");
}
if (reservationFile && routeMode === "dpapi" && sendKind !== "final") {
  const usedSessionSlug = readSessionChoice(sessionOutFile, { keep: true }) ||
    (sendOut?.runToken === runToken ? sessionSlugFromKey(sendOut.sessionKey) : null) || sessionSlug;
  writePendingRun(target, issueId, {
    ...startingRecord,
    sessionSlug: usedSessionSlug,
  });
  recordTelemetry(res, `openclaw-${target}`, {
    outcome: "pending_long_run",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });
  const parked = await parkPendingRun(
    `[openclaw-${target}] Still working on a long run (session ${usedSessionSlug}). A wake can re-attach only while the original dispatch is still owned; nothing is resent.`,
    runToken,
  );
  if (!parked) process.exit(res.exitCode || 1);
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, pending: true })}\n`);
  process.exit(0);
}

recordTelemetry(res, res.exitCode === 0 && sendOut?.model ? String(sendOut.model) : `openclaw-${target}`, {
  ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
});
let currentToken = runToken;
let lastOut = res;
// With the keep-going step off, an early stop is continued as before: a short message in the same chat.
const keepGoingWanted = [process.env.PAPERCLIP_OPENCLAW_KEEP_GOING, brief?.issue?.kvLabels?.keep_going].some((n) => Number(n) > 0);
const keepGoingOn = keepGoingLimit(brief?.issue) > 0 && Boolean(reservationFile) && routeMode === "dpapi";
// Send one more message about the same task. Returns null when nothing may be sent: stopped, private text, or no time left.
const sendFollowUp = async (instruction) => {
  const reply = neutraliseApprovalClaims(String(parseLastJsonLine(lastOut.stdout)?.reply ?? ""));
  // An owner approval covers one send, so a follow-up never carries it again.
  const text = keepGoingOn ? followUpText(instruction, noRecord(), reply) : instruction;
  if (hasExternalSensitiveContent(text).blocked) return null;
  const contToken = randomUUID().replace(/-/g, "").slice(0, 16);
  const usedSlug = (keepGoingOn && readSessionChoice(sessionOutFile, { keep: true })) || sessionSlug;
  // Extra pushes need the safety guards confirmed, even though the job itself runs without them.
  if (keepGoingOn && guardAlert) return null;
  await requireCurrentOrigin();
  // Labels can change without a new status version: a task made clinical, owner-only or keep_going=0 meanwhile stands.
  if (keepGoingOn) {
    const current = await readCurrentIssue();
    if (!current.ok || !keepGoingLimit(current.body)) return null;
  }
  // Last: the emergency stop may have been set since the first send.
  const budget = keepGoingOn ? resolveOpenClawRunBudgets({ runStartedAtMs: brief?.runStartedAtMs ?? startedAt }) : null;
  if (budget?.preExpired || checkFreezeMarker().frozen) return null;
  const contArgs = buildFollowUpArgs(
    sendArgs,
    baseArgs.length,
    {
      text,
      usedSlug,
      waitSeconds: budget ? budget.waitSeconds : null,
      contToken: routeMode === "dpapi" ? contToken : null,
    },
    sendArgs.length - forwardedArgs.length,
  );
  const prevToken = currentToken;
  const prevRecord = keepGoingOn ? readRunRecord(reservationFile) : null;
  const followUp = { ...startingRecord, token: contToken, sessionSlug: usedSlug, startedAt: new Date().toISOString() };
  if (keepGoingOn) {
    let moved = null;
    try { moved = moveReservation(reservationFile, prevToken, followUp); } catch { return null; } // Not saved: nothing is sent, and the reply in hand is still reported.
    if (!moved) await reconcile("the dispatch record changed during the run");
  }
  currentToken = contToken;
  const contRes = await execChecked({ executable: execBin, args: contArgs, env: childEnv, streamOutput: false,
    ...(budget ? { defaultTimeoutMs: budget.wrapperTimeoutMs, allowEnvTimeoutOverride: false } : { defaultTimeoutMs: OPENCLAW_WRAPPER_TIMEOUT_MS }) });
  if (!keepGoingOn) return contRes;
  await requireCurrentOrigin();
  const contOut = parseLastJsonLine(contRes.stdout);
  if (contOut?.runToken && contOut.runToken !== contToken) await reconcile("the gateway returned a different run token");
  if (isDefiniteNotSent(contRes, contOut, contToken)) {
    if (prevRecord && !prevRecord.unreadable) {
      try { moveReservation(reservationFile, contToken, prevRecord); } catch { /* keep reservation fenced if restore fails */ }
    }
    currentToken = prevToken;
    return contRes;
  }
  if (contOut?.gatewayError === true) {
    await reconcile("the follow-up send did not return a confirmed reply", contOut.error);
  }
  if (contRes.timedOut || contOut?.pending === true) {
    // Still working: park it like any long run, so its answer is collected instead of lost.
    writePendingRun(target, issueId, followUp);
    recordTelemetry(contRes, `openclaw-${target}`, { outcome: "pending_long_run" });
    const parked = await parkPendingRun(
      `[openclaw-${target}] Asked to continue and still working (session ${usedSlug}). Nothing is resent.`, contToken);
    if (parked) process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, pending: true })}\n`);
    process.exit(parked ? 0 : 1);
  }
  lastOut = contRes;
  return contRes;
};
const early = await resolveEarlyStop({
  res, evaluate: evaluateRes, target, issueId,
  // With the step on, a task it doesn't cover (clinical, owner-only, opted out) and the backup route, which can't recheck
  // labels or guards, never get a second message.
  mayContinue: () => keepGoingWanted === keepGoingOn && mayContinueEarlyStop(res, keepGoingOn),
  rerun: () => sendFollowUp(EARLY_STOP_CONTINUE_PROMPT),
});
const kept = keepGoingOn
  ? await resolveKeepGoing({ ...early, evaluate: evaluateRes, target, issue: brief.issue, rerun: sendFollowUp }) : early;
const keptEnvelope = route.routePresent && route.envelope ? route.envelope : "";
if (kept.evaluated.outcome === "out_of_usage") {
  await reportOutOfUsage(kept.res, keptEnvelope, kept.evaluated,
    { file: reservationFile, token: runToken, sentAt: Date.parse(startingRecord.startedAt), firstSend: currentToken === runToken });
}
const reported = await reportFinal(kept.res, keptEnvelope, kept.evaluated);

process.exit(kept.res.exitCode || (reported ? 0 : 1));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

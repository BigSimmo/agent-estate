import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  parseWrapperArgs,
  reportRunResult,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";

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
  return text.split(/\r?\n/).some((rawLine) => {
    const line = rawLine.trim();
    if (!line) return false;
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
// Keep --wait (180s) + wrapper timeout (210s) strictly below provision-org.mjs's
// timeoutSec (240s) so Paperclip never kills the adapter before pending:true emits.
const parsedWaitSec = Number(process.env.PAPERCLIP_OPENCLAW_WAIT_SEC || 180);
const OPENCLAW_WAIT_SECONDS = Number.isFinite(parsedWaitSec)
  ? Math.max(10, Math.min(Math.round(parsedWaitSec), 210))
  : 180;
const OPENCLAW_WRAPPER_TIMEOUT_MS = (OPENCLAW_WAIT_SECONDS + 30) * 1000;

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
const prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
if (!prompt) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "no_assigned_issue" })}\n`);
  process.exit(0);
}

if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !ownsActiveIssue(brief.issue)) {
  process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-openclaw", target, skipped: "issue_not_owned" })}\n`);
  process.exit(0);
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
const sendArgs = [
  ...baseArgs,
  "send",
  prompt,
  "--from",
  `paperclip-${target}`,
  "--session",
  brief.sessionSlug || `paperclip-${target}`,
  "--wait",
  String(OPENCLAW_WAIT_SECONDS),
  ...forwardedArgs,
];
let res = await execChecked({
  executable: execBin,
  args: sendArgs,
  env: childEnv,
  defaultTimeoutMs: OPENCLAW_WRAPPER_TIMEOUT_MS,
});
let firstOutJson = null;
try {
  firstOutJson = JSON.parse((res.stdout || "").trim().split(/\r?\n/).pop() || "{}");
} catch {
  firstOutJson = null;
}
const canRetryPreAdmission =
  !res.timedOut &&
  res.exitCode !== 0 &&
  res.exitCode !== 2 &&
  firstOutJson?.pending !== true &&
  firstOutJson?.gatewayError !== true;
if (canRetryPreAdmission && process.env.PAPERCLIP_OPENCLAW_NO_RETRY !== "1") {
  process.stderr.write(`[run-openclaw] Pre-admission transport failure (exit=${res.exitCode}); retrying once in 3s...\n`);
  await new Promise((r) => setTimeout(r, 3000));
  res = await execChecked({
    executable: execBin,
    args: sendArgs,
    env: childEnv,
    defaultTimeoutMs: OPENCLAW_WRAPPER_TIMEOUT_MS,
  });
}

let telemetryModel = `openclaw-${target}`;
if (res.exitCode === 0) {
  try {
    const parsedOut = JSON.parse((res.stdout || "").trim().split(/\r?\n/).pop() || "{}");
    if (parsedOut?.model) telemetryModel = String(parsedOut.model);
  } catch {
    // Keep default openclaw-${target} model label.
  }
}
recordBridgeTelemetry({
  adapter: "run-openclaw",
  model: telemetryModel,
  transport: routeMode,
  outcome: res.timedOut ? "timed_out" : res.exitCode === 0 ? "ok" : "error",
  exitCode: res.exitCode,
  durationMs: Date.now() - startedAt,
  issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
  worker: `openclaw-${target}`,
  ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
});

if (brief.issue?.id) {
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
  if (route.routePresent && route.envelope) {
    summary = `${route.envelope}\n${summary}`;
  }
  await reportRunResult(brief.issue, summary, evaluated.disposition, {
    wakeReason: brief.wakeReason,
    agentName: `openclaw-${target}`,
  });
}

process.exit(res.exitCode);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

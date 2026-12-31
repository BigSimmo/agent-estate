import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkAndAdvanceRoute,
  checkFreezeMarker,
  cleanupStaleActiveRuns,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  isIssueWideLocalProof,
  ownsActiveIssue,
  paperclipFetch,
  parseWrapperArgs,
  reportRunResult,
  recordAdapterFinish,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { neutraliseApprovalClaims } from "./owner-approval.mjs";
import { computeRemainingRunTimeoutMs, taskDeadlineNote } from "./run-budget.mjs";
import { BLOCKER_NOTE, followUpText, keepGoingLimit, resolveKeepGoing } from "./run-openclaw.mjs";

const HERMES_START_RETRY_DELAY_MS = Number(process.env.HERMES_START_RETRY_DELAY_MS ?? 20_000);

export function shouldRetryStartFailure(res, runId) {
  // The CLI prints session_id at exit. Only an OS spawn failure proves
  // there was no child to perform work under this Paperclip run ID.
  return UUID_RE.test(runId) && res?.spawnFailed === true && res.exitCode !== 0 && !res.timedOut;
}

/** Runs Hermes, and once more after a wait if it never started, unless a stop was set during that wait. */
export async function runWithOneRetry(run, runId, { delayMs = HERMES_START_RETRY_DELAY_MS, stopped = checkFreezeMarker } = {}) {
  const first = await run();
  if (!shouldRetryStartFailure(first, runId)) return first;
  process.stderr.write("[run-hermes-local] Failed to launch Hermes. Retrying once.\n");
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  const stop = stopped();
  if (!stop.frozen) return run();
  process.stderr.write(`[run-hermes-local] Not retried: ${stop.reason}\n`);
  return first;
}

// Process success is not the outcome of the assignment. The shared helper
// still checks ownership, pending reviews and the server's proof policy.
export function localOutcome(output, issueId) {
  const text = String(output ?? '').trim();
  const lines = text.split(/\r?\n/).map(line => line.trim());
  if (!text || lines.some(line => /^(?:[-•]\s*)?(?:JOSA-\d+\s*[—:–-]\s*)?(?:status\s*:\s*)?(?:blocked|partly done|incomplete|failed|not recovered)\b/i.test(line.replace(/[*`_]/g, '')))) return 'blocked';
  const status = lines.filter(line => /^status\s*:/i.test(line));
  const proof = lines.filter(line => /^\[PROOF\]/.test(line));
  if (status.length !== 1 || !/^status:\s*done$/i.test(status[0]) || proof.length !== 1 ||
      lines.some(line => /^(remaining|not done):/i.test(line) && !/^(remaining|not done):\s*(none|nothing)\.?$/i.test(line))) return 'in_review';
  return isIssueWideLocalProof(proof[0], issueId) ? 'done' : 'in_review';
}

const HERMES_TIMEOUT_MS = 3_540_000; // 59 min: just under the 60-min Paperclip timeoutSec (16 Dec 2026)
const MIN_FOLLOW_UP_MS = 5 * 60_000;

/** The keep-going settings for Hermes: its own switch, so OpenClaw's never turns it on. The task label works for both. */
export const hermesKeepGoingEnv = (env = process.env) => ({ ...env, PAPERCLIP_OPENCLAW_KEEP_GOING: env.PAPERCLIP_HERMES_KEEP_GOING });

/**
 * Off by default. Sends a job that Hermes says stopped on a plain fault back to it, in a new chat that carries the task
 * and the last reply. `send(text, timeoutMs)` runs Hermes once. Returns the last run and a note for the report.
 */
export async function keepHermesGoing({ res, brief, task, send, startedAt = null, env = process.env, now = Date.now,
  frozen = () => checkFreezeMarker({ env }).frozen, readIssue = (id) => paperclipFetch(`/issues/${encodeURIComponent(id)}`) }) {
  const issue = brief.issue;
  const settings = hermesKeepGoingEnv(env);
  if (!issue?.id || isMentionWakeReason(brief.wakeReason) || !keepGoingLimit(issue, settings)) return { res, note: "" };
  const wrap = (r) => ({ ...r, raw: r, stdout: JSON.stringify({ ok: true, stopReason: "stop", reply: String(r.stdout ?? "") }) });
  const evaluate = (r) => ({ disposition: r.exitCode === 0 && !r.timedOut ? localOutcome(r.raw.stdout, issue.id) : undefined, summary: "" });
  let last = res;
  const rerun = async (instruction) => {
    const text = followUpText(instruction, task, neutraliseApprovalClaims(String(last.stdout ?? "")));
    if (hasSensitiveContent(text).blocked) return null;
    const read = await readIssue(issue.id);
    const current = read?.body?.issue ?? read?.body;
    // The task must be exactly as this run received it, and still held by this run.
    if (!read?.ok || current?.id !== issue.id || !ownsActiveIssue(current) || current.statusVersion !== issue.statusVersion ||
        current.title !== issue.title || current.description !== issue.description || !keepGoingLimit(current, settings)) return null;
    const { timeoutMs } = computeRemainingRunTimeoutMs({ defaultTimeoutMs: HERMES_TIMEOUT_MS, runStartedAtMs: brief.runStartedAtMs ?? startedAt, env, nowMs: now() });
    if (timeoutMs < MIN_FOLLOW_UP_MS || frozen()) return null;
    last = await send(text, timeoutMs);
    return wrap(last);
  };
  const first = wrap(res);
  const out = await resolveKeepGoing({ res: first, evaluated: evaluate(first), evaluate, target: "hermes-local", label: "hermes-local", issue, rerun, env: settings });
  return { res: out.res.raw, note: out.evaluated.summary };
}

const HERMES_EXE = "C:\\Users\\joshs\\AppData\\Local\\hermes\\bin\\hermes.exe";
const HERMES_HOME_DIR = "C:\\Users\\joshs\\AppData\\Local\\hermes";
const ACTIVE_RUNS_ROOT = "C:\\Users\\joshs\\.paperclip\\adapters\\.active-runs";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CODING_OR_DEEP_RE =
  /\b(?:coding|refactor|bug\s*fix|unit\s*test|pull\s*request|git\s+diff|worktree|migration|schema|rls|clinical|rag|psychsift|ward[\s-]*flow|caring[\s-]*contacts|security|guard|hardstop|architecture|typescript|eslint|notion-long)\b/i;
const CODE_REPO_CWD_RE = /[\\/](?:Repos|Worktrees|Standalone)[\\/]/i;
const AGENT_OPS_RE = /\bagent[\s_-]*ops\b/i;
const SIMPLE_TRIAGE_RE =
  /\b(?:triage|status|digest|summary|summarize|classify|ping|canary|heartbeat|echo|label|tag|smoke)\b/i;
const TOOL_HEAVY_RE =
  /\b(?:notion|mcp|deploy|debug|implement|build|edit|patch|script|audit)\b/i;

function hasCliFlag(args, flagNames) {
  return args.some((arg) =>
    flagNames.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  );
}

export function resolveHermesLocalRoute({ env = process.env, brief = null, prompt = "" } = {}) {
  const explicitModel = env.PAPERCLIP_HERMES_LOCAL_MODEL?.trim() || "";
  const explicitReasoning = env.PAPERCLIP_HERMES_LOCAL_REASONING?.trim() || "";
  if (explicitModel) {
    return {
      model: explicitModel,
      reasoning: explicitReasoning || "low",
      routeClass: "env_override",
    };
  }

  const projectName = String(
    env.PAPERCLIP_PROJECT_NAME || brief?.projectName || brief?.issue?.project?.name || "",
  ).trim();
  const taskClass = String(env.PAPERCLIP_TASK_CLASS || "").trim().toLowerCase();
  const projectCwd = String(brief?.projectCwd || env.PAPERCLIP_WORKSPACE_CWD || "").trim();
  const issueTitle = String(brief?.issue?.title || "").trim();
  const combinedText = [projectName, issueTitle, prompt].filter(Boolean).join("\n");

  if (taskClass === "coding" || taskClass === "deep") {
    return {
      model: null,
      reasoning: explicitReasoning || null,
      routeClass: "coding_default_config",
    };
  }
  if (CODING_OR_DEEP_RE.test(combinedText) || CODE_REPO_CWD_RE.test(projectCwd)) {
    return {
      model: null,
      reasoning: explicitReasoning || null,
      routeClass: "coding_default_config",
    };
  }
  if (taskClass === "triage" || taskClass === "simple" || taskClass === "luna") {
    return {
      model: "gpt-6-luna",
      reasoning: explicitReasoning || "low",
      routeClass: "agent_ops_triage",
    };
  }
  if (taskClass === "ops" || taskClass === "agent-ops" || taskClass === "terra") {
    return {
      model: "gpt-6.1-terra",
      reasoning: explicitReasoning || "low",
      routeClass: "agent_ops_tools",
    };
  }
  if (AGENT_OPS_RE.test(projectName) || AGENT_OPS_RE.test(combinedText)) {
    if (SIMPLE_TRIAGE_RE.test(combinedText) && !TOOL_HEAVY_RE.test(combinedText)) {
      return {
        model: "gpt-6-luna",
        reasoning: explicitReasoning || "low",
        routeClass: "agent_ops_triage",
      };
    }
    return {
      model: "gpt-6.1-terra",
      reasoning: explicitReasoning || "low",
      routeClass: "agent_ops_tools",
    };
  }
  if (SIMPLE_TRIAGE_RE.test(combinedText) && !TOOL_HEAVY_RE.test(combinedText)) {
    return {
      model: "gpt-6-luna",
      reasoning: explicitReasoning || "low",
      routeClass: "simple_triage",
    };
  }
  return {
    model: null,
    reasoning: explicitReasoning || null,
    routeClass: "default_config",
  };
}

function appendHermesOverrides(args, route) {
  if (route.model && !hasCliFlag(args, ["-m", "--model"])) {
    args.push("-m", route.model);
  }
  if (route.reasoning && !hasCliFlag(args, ["--reasoning"])) {
    args.push("--reasoning", route.reasoning);
  }
  return args;
}

function formatModelLabel(route) {
  if (route.model) {
    return route.reasoning ? `${route.model}:${route.reasoning}` : route.model;
  }
  return route.reasoning ? `hermes-local:${route.reasoning}` : "hermes-local(config-default)";
}

async function main() {
  const parsed = parseWrapperArgs();
  const env = { ...process.env, HERMES_HOME: HERMES_HOME_DIR };

  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-hermes-local.mjs [--prompt TEXT] [--dry-run] [--version]\n");
    process.exit(0);
  }

  if (parsed.versionOnly) {
    const res = await execChecked({
      executable: HERMES_EXE,
      args: ["--version", ...parsed.extraArgs],
      env,
      defaultTimeoutMs: 45_000,
      allowEnvTimeoutOverride: false,
      dryRun: parsed.dryRun,
      dryRunMeta: { wrapper: "run-hermes-local", mode: "version" },
    });
    process.exit(res.exitCode);
  }

  if (parsed.dryRun) {
    const dryRoute = resolveHermesLocalRoute({
      env: process.env,
      prompt: parsed.promptArg || parsed.extraArgs.join(" ").trim(),
    });
    const dryArgs = appendHermesOverrides(
      parsed.promptArg
        ? ["chat", "--oneshot", "-Q", "-q", parsed.promptArg, ...parsed.extraArgs]
        : ["chat", "--oneshot", "-Q", ...parsed.extraArgs],
      dryRoute,
    );
    const res = await execChecked({
      executable: HERMES_EXE,
      args: dryArgs,
      env,
      defaultTimeoutMs: 3_540_000, // 59 min: just under the 60-min Paperclip timeoutSec (16 Dec 2026)
      dryRun: true,
      dryRunMeta: {
        wrapper: "run-hermes-local",
        hermesHome: HERMES_HOME_DIR,
        routeClass: dryRoute.routeClass,
        ...(dryRoute.model ? { model: dryRoute.model } : { model: "config-default:gpt-6.2-sol" }),
        ...(dryRoute.reasoning ? { reasoning: dryRoute.reasoning } : {}),
      },
    });
    process.exit(res.exitCode);
  }

  if (!existsSync(HERMES_EXE)) {
    process.stderr.write(`Hermes executable not found: ${HERMES_EXE}\n`);
    process.exit(127);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
  const prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(JSON.stringify({ ok: true, wrapper: "run-hermes-local", skipped: "no_assigned_issue" }) + "\n");
    process.exit(0);
  }

  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-hermes-local","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }

  const resolvedRoute = resolveHermesLocalRoute({ env: process.env, brief, prompt });
  const modelLabel = formatModelLabel(resolvedRoute);

  const guard = hasSensitiveContent(prompt);
  if (guard.blocked) {
    process.stderr.write(`[run-hermes-local] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-hermes-local",
      model: modelLabel,
      transport: "local_cli",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-local",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[hermes-local] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "hermes-local",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-hermes-local] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-hermes-local",
      model: modelLabel,
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "hermes-local",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[hermes-local] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const childEnv = route.routePresent ? { ...env, ...route.nextEnv } : env;
  const queryFile = path.join(os.tmpdir(), `paperclip-hermes-query-${process.pid}-${Date.now()}.txt`);
  const receipt = brief.issue?.id ? `\n\nReport the whole assignment, not just a diagnostic. Use a standalone Status: blocked or Status: in_review if incomplete. Only for verified issue-wide success use Status: done and, instead of the scope=assignment lines described above, exactly one truthful [PROOF] command=<actual verification> exit_code=0 scope=issue issue=${brief.issue.id} line.` : "";
  const task = prompt + receipt + (keepGoingLimit(brief.issue, hermesKeepGoingEnv()) > 0 ? `\n\n${BLOCKER_NOTE}` : "");
  writeFileSync(queryFile, task + taskDeadlineNote(brief, HERMES_TIMEOUT_MS), "utf8");
  const activeRunId = (process.env.PAPERCLIP_RUN_ID || "").trim();
  const activeAgentId = (process.env.PAPERCLIP_AGENT_ID || "").trim();
  let activeRunFile = "";
  if (UUID_RE.test(activeRunId) && UUID_RE.test(activeAgentId)) {
    try {
      const activeRunDir = path.join(ACTIVE_RUNS_ROOT, activeAgentId);
      mkdirSync(activeRunDir, { recursive: true });
      activeRunFile = path.join(activeRunDir, `${activeRunId}.json`);
      writeFileSync(
        activeRunFile,
        JSON.stringify({
          runId: activeRunId,
          agentId: activeAgentId,
          issueId: brief.issue?.id || null,
          issueIdentifier: brief.issue?.identifier || null,
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }),
        "utf8",
      );
    } catch {
      activeRunFile = "";
    }
  }
  const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
  const chatArgs = appendHermesOverrides(
    ["chat", "--query-file", queryFile, "--oneshot", "-Q", ...forwardedArgs],
    resolvedRoute,
  );
  let res;
  let keepGoingNote = "";
  try {
    const runHermes = (limits = { defaultTimeoutMs: HERMES_TIMEOUT_MS }) => execChecked({
      executable: HERMES_EXE,
      args: chatArgs,
      env: childEnv,
      cwd: brief.projectCwd,
      ...limits,
    });
    res = await runWithOneRetry(runHermes, childEnv.PAPERCLIP_RUN_ID);
    ({ res, note: keepGoingNote } = await keepHermesGoing({ res, brief, task, startedAt, send: (text, timeoutMs) => {
      writeFileSync(queryFile, text + taskDeadlineNote(brief, HERMES_TIMEOUT_MS), "utf8");
      return runHermes({ defaultTimeoutMs: timeoutMs, allowEnvTimeoutOverride: false });
    } }));
  } finally {
    try {
      if (existsSync(queryFile)) unlinkSync(queryFile);
    } catch {
      // Ignore temp file cleanup errors.
    }
    try {
      if (activeRunFile && existsSync(activeRunFile)) unlinkSync(activeRunFile);
    } catch {
      // Ignore active-run cleanup errors.
    }
    cleanupStaleActiveRuns(ACTIVE_RUNS_ROOT);
  }

  const silentFailure =
    res.exitCode === 0 && !res.timedOut && !String(res.stdout || "").trim() && Boolean(String(res.stderr || "").trim());
  const effectiveExitCode = silentFailure ? 1 : res.exitCode;

  let reported = true;
  if (brief.issue?.id) {
    let disposition = effectiveExitCode === 0 && !res.timedOut ? localOutcome(res.stdout, brief.issue.id) : undefined;
    let summary = effectiveExitCode === 0
      ? `[hermes-local] ${disposition === 'done' ? 'Completed run' : 'Run result'}:\n${(res.stdout || "(no stdout)").trim()}`
      : `[hermes-local] Run exited ${effectiveExitCode}:\n${(res.stderr || res.stdout || "(no output)").trim().slice(0, 1500)}`;
    summary += keepGoingNote;
    if (hasSensitiveContent(summary).blocked) {
      disposition = 'blocked';
      summary = "[hermes-local] Run outcome withheld (output redacted by secret/PHI guard).";
    }
    if (route.routePresent && route.envelope) {
      summary = `${route.envelope}\n${summary}`;
    }
    const trustedIssueProof = disposition === "done"
      ? String(res.stdout || "").split(/\r?\n/).map((line) => line.trim()).find((line) => isIssueWideLocalProof(line, brief.issue.id))
      : undefined;
    reported = await reportRunResult(
      brief.issue,
      summary,
      disposition,
      { wakeReason: brief.wakeReason, trustedIssueProof },
    );
  }

  const finalExit = recordAdapterFinish({
    adapter: "run-hermes-local",
    model: modelLabel,
    transport: "local_cli",
    cliExitCode: effectiveExitCode,
    reported,
    timedOut: res.timedOut,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "hermes-local",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });
  process.exit(finalExit);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

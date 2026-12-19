import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendLongRunInstructions,
  checkAndAdvanceRoute,
  cleanupStaleActiveRuns,
  evaluateCliRunResult,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  parseWrapperArgs,
  reportRunResult,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";

const HERMES_START_RETRY_DELAY_MS = Number(process.env.HERMES_START_RETRY_DELAY_MS ?? 20_000);
const DEFAULT_WRAPPER_TIMEOUT_MS = 3_540_000; // 59 min: just under the 60-min Paperclip timeoutSec (16 Dec 2026)

export function shouldRetryStartFailure(res) {
  if (!res || res.exitCode === 0 || res.timedOut) return false;
  return !/session_id:/i.test(`${res.stdout || ""}\n${res.stderr || ""}`);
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
  /\b(?:notion|crosswalk|mcp|deploy|debug|implement|build|edit|patch|script|audit)\b/i;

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
      defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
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
  const execPrompt = brief.issue?.id ? appendLongRunInstructions(prompt) : prompt;
  const queryFile = path.join(os.tmpdir(), `paperclip-hermes-query-${process.pid}-${Date.now()}.txt`);
  writeFileSync(queryFile, execPrompt, "utf8");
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
  try {
    const runHermes = () => execChecked({
      executable: HERMES_EXE,
      args: chatArgs,
      env: childEnv,
      cwd: brief.projectCwd,
      defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
    });
    res = await runHermes();
    // 13 Dec 2026 (JOSA-445): Hermes's client gives a new session a fixed 30 s to start. When the
    // gateway is busy it quits before reaching the model, with no "session_id:" printed. That run
    // never started, so one retry after a short pause cannot duplicate any work.
    if (shouldRetryStartFailure(res)) {
      process.stderr.write("[run-hermes-local] Hermes session never started; retrying once in 20 s.\n");
      await new Promise((resolve) => setTimeout(resolve, HERMES_START_RETRY_DELAY_MS));
      res = await runHermes();
    }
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

  recordBridgeTelemetry({
    adapter: "run-hermes-local",
    model: modelLabel,
    transport: "local_cli",
    outcome: res.timedOut ? "timed_out" : effectiveExitCode === 0 ? "ok" : "error",
    exitCode: effectiveExitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "hermes-local",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });

  if (brief.issue?.id) {
    const evaluated = evaluateCliRunResult({
      adapter: "run-hermes-local",
      worker: "hermes-local",
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: effectiveExitCode,
      timedOut: res.timedOut,
    });
    let summary = evaluated.summary;
    let disposition = evaluated.disposition;
    if (hasSensitiveContent(summary).blocked) {
      summary = "[hermes-local] Run completed (output redacted by secret/PHI guard).";
      disposition = undefined;
    }
    if (route.routePresent && route.envelope) {
      summary = `${route.envelope}\n${summary}`;
    }
    await reportRunResult(
      brief.issue,
      summary,
      disposition,
      { wakeReason: brief.wakeReason },
    );
  }

  process.exit(effectiveExitCode);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectRun) {
  await main();
}

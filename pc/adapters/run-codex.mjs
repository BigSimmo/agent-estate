import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runCliWrapper } from "./spawn-wrapper.mjs";
import { switchboardModel } from "./model-switchboard.mjs";
import { resolveCodexApiLane } from "./codex-api-lane.mjs";
import { codexTaskDisposition } from "./codex-task-disposition.mjs";
import { codexGithubJob } from "./codex-github-job.mjs";
import { isInspectionRun, resolveCodexSandbox } from "./codex-sandbox.mjs";
import { codexMemorySpaceEnv } from "./codex-memory-space.mjs";
import {
  checkAndAdvanceRoute,
  computeRemainingRunTimeoutMs,
  deadlineNote,
  execChecked,
  paperclipFetch,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  isOwnReviewWake,
  reviewerPreamble,
  parseWrapperArgs,
  registerActiveRun,
  reportRunResult,
  recordAdapterFinish,
  recordBridgeTelemetry,
  resolvePaperclipMcpBypass,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { codexSessionId, reportRunUsage } from "./run-usage.mjs";

// Off Windows this runs under the server's coder worker, which has its own root-owned copy of Codex.
const IS_WINDOWS = process.platform === "win32";
const NODE_EXE = IS_WINDOWS ? "C:\\Program Files\\nodejs\\node.exe" : process.execPath;
const CODEX_JS = IS_WINDOWS
  ? "C:\\Users\\joshs\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"
  : process.env.PAPERCLIP_CODEX_JS?.trim() || "/opt/paperclip/coder/node_modules/@openai/codex/bin/codex.js";
const DEFAULT_CODEX_MODEL = switchboardModel("codex", "default");
// Preserve JOSA-636 installed routing for review and read-only tasks.
const LIGHT_CODEX_MODEL = switchboardModel("codex", "light");
const DEFAULT_CODEX_REASONING_EFFORT = "medium";
const DEFAULT_WRAPPER_TIMEOUT_MS = 3_480_000; // 58 min: 120s safety margin below 60-min Paperclip timeoutSec (16 Dec 2026)

function hasCliFlag(args, flagNames) {
  return args.some((arg) =>
    flagNames.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  );
}

const rawArgs = process.argv.slice(2);
const paperclipWrapperFlags = new Set(["--prompt", "--session", "--dry-run", "--paperclip", "--help", "-h"]);
const isPaperclipMode =
  process.env.PAPERCLIP_WRAPPER_DRY_RUN !== "1" &&
  (rawArgs.length === 0 ||
    (rawArgs.some((a) => paperclipWrapperFlags.has(a)) && !rawArgs.includes("--version") && !rawArgs.includes("-v")));

if (!isPaperclipMode) {
  runCliWrapper({
    executable: NODE_EXE,
    prefixArgs: [CODEX_JS],
  });
} else {
  const parsed = parseWrapperArgs(rawArgs.filter((a) => a !== "--paperclip"));
  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-codex.mjs [--prompt TEXT] [--dry-run] | [raw codex args]\n");
    process.exit(0);
  }

  let model = process.env.PAPERCLIP_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL;
  const reasoningEffort =
    process.env.PAPERCLIP_CODEX_REASONING_EFFORT?.trim() || DEFAULT_CODEX_REASONING_EFFORT;
  let sandbox = resolveCodexSandbox();
  const buildCodexArgs = (promptText, forwardedArgs = []) => {
    const args = [CODEX_JS, "exec"];
    if (!hasCliFlag(forwardedArgs, ["-m", "--model"])) {
      args.push("-m", model);
    }
    if (!forwardedArgs.some((a) => /model_reasoning_effort\s*=/.test(a))) {
      args.push("-c", `model_reasoning_effort=${reasoningEffort}`);
    }
    if (!hasCliFlag(forwardedArgs, ["--sandbox", "-s", "--dangerously-bypass-approvals-and-sandbox"])) {
      args.push(...sandbox.flags);
    }
    const bypass = resolvePaperclipMcpBypass({ env: process.env, envKey: "PAPERCLIP_AGENT_KEY_CODEX" });
    if (bypass.bypassHub) {
      args.push(...bypass.codexConfigArgs);
    }
    args.push(
      "--skip-git-repo-check",
      ...forwardedArgs,
      promptText,
    );
    return args;
  };

  if (parsed.dryRun) {
    const dryPrompt = parsed.promptArg || "<prompt>";
    const forwardedArgs = parsed.promptArg ? parsed.extraArgs : [];
    const res = await execChecked({
      executable: NODE_EXE,
      args: buildCodexArgs(dryPrompt, forwardedArgs),
      defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
      dryRun: true,
      dryRunMeta: {
        wrapper: "run-codex",
        model,
        reasoningEffort,
        sandbox: sandbox.label,
      },
    });
    process.exit(res.exitCode);
  }

  if (!existsSync(NODE_EXE) || !existsSync(CODEX_JS)) {
    process.stderr.write(`Codex executable not found: ${NODE_EXE} / ${CODEX_JS}\n`);
    process.exit(127);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed, supportsReview: true });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
  let prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(JSON.stringify({ ok: true, wrapper: "run-codex", skipped: "no_assigned_issue" }) + "\n");
    process.exit(0);
  }

  const reviewWake = Boolean(brief.issue && isOwnReviewWake(brief.issue, brief.wakeReason));
  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !reviewWake && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-codex","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }
  if (reviewWake) prompt = `${reviewerPreamble(brief.issue)}\n\n${prompt}`;
  const lightRun = isInspectionRun({ reviewWake, workMode: brief.issue?.workMode });
  sandbox = resolveCodexSandbox({ inspection: lightRun });
  if (lightRun && !process.env.PAPERCLIP_CODEX_MODEL?.trim()) {
    model = LIGHT_CODEX_MODEL;
  }

  const guard = hasSensitiveContent(prompt);
  if (guard.blocked) {
    process.stderr.write(`[run-codex] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-codex",
      model: `${model}:${reasoningEffort}`,
      transport: "local_cli",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "codex",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[codex] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "codex",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-codex] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-codex",
      model: `${model}:${reasoningEffort}`,
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "codex",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[codex] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
  const childEnv = route.routePresent ? { ...process.env, ...route.nextEnv } : process.env;
  // Codex API lane (josh 20 Dec 2026): PAPERCLIP_CODEX_HOME + US$200 spend guard, fails closed. Unset to undo.
  const lane = resolveCodexApiLane({ env: process.env });
  if (!lane.allowed) {
    process.stderr.write(`[run-codex] Blocked by codex API spend guard: ${lane.reason}\n`);
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[codex] Dispatch paused by the codex API spend guard (${lane.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }
  // A sandboxed task run gets its own checkout and the Git/GitHub helper. An explicit --sandbox or --cd is left alone.
  let githubJob = null;
  if (sandbox.sandboxed && brief.issue?.id && !hasCliFlag(forwardedArgs, ["--sandbox", "-s", "--cd", "-C"])) {
    try {
      githubJob = codexGithubJob({
        key: brief.issue.identifier || brief.issue.id,
        mode: sandbox.label,
        projectCwd: brief.projectCwd,
        text: [brief.issue.title, brief.issue.description].join("\n"),
        codexJs: CODEX_JS,
        helper: fileURLToPath(new URL("./codex-github-mcp.mjs", import.meta.url)),
      });
    } catch (error) {
      process.stderr.write(`[run-codex] Could not prepare the sandboxed checkout: ${error.message}\n`);
      await reportRunResult(
        brief.issue,
        "[codex] Run not started: its sandboxed checkout could not be prepared. Details are in the run log.",
        undefined,
        { wakeReason: brief.wakeReason },
      );
      process.exit(1);
    }
  }
  const runCwd = githubJob?.cwd ?? brief.projectCwd;
  const memoryEnv = codexMemorySpaceEnv({ cwd: runCwd, projectName: brief.projectName, env: childEnv });
  const runEnv = { ...childEnv, ...memoryEnv, ...(lane.active ? lane.envPatch : {}) };
  const jobPrompt = githubJob ? `${githubJob.notes}\n\n${prompt}` : prompt;
  const resultPrompt = brief.issue?.id && !reviewWake
    ? `${jobPrompt}\n\nIf you are reporting a task disposition in your final reply, start with a standalone line: Status: in_progress, Status: blocked, Status: in_review, or Status: done. Use one of those lines with the status you intend. Use Status: done only when the entire assignment is verified and the reply contains the required assignment proof. Follow the task's instructions for recording any blocker or review on Paperclip.`
    : jobPrompt;
  const timeoutBudget = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
    runStartedAtMs: brief.runStartedAtMs,
  });
  const activeRun = registerActiveRun({ issue: brief.issue });
  let res;
  try {
    res = timeoutBudget.preExpired
      ? {
          exitCode: 124,
          stdout: "",
          stderr: `[run-codex] Run queued ${Math.round(timeoutBudget.elapsedQueueMs / 1000)}s before PC lease; remaining server budget (${Math.round(timeoutBudget.remainingServerMs / 1000)}s) below safety margin.`,
          timedOut: true,
        }
      : await execChecked({
          executable: NODE_EXE,
          args: buildCodexArgs(brief.issue?.id ? resultPrompt + deadlineNote(timeoutBudget.timeoutMs) : resultPrompt, [...(githubJob?.args ?? []), ...forwardedArgs]),
          env: runEnv,
          cwd: runCwd,
          defaultTimeoutMs: timeoutBudget.timeoutMs,
          allowEnvTimeoutOverride: false,
        });
  } finally {
    activeRun.cleanup();
  }

  // B12: report the launched session's token use, with a 5 s timeout on posting.
  await reportRunUsage({ kind: "codex", startedAtMs: startedAt, post: paperclipFetch, env: runEnv, apiLane: lane.active,
    issueId: brief.issue?.id, cwd: runCwd ?? process.cwd(),
    sessionId: codexSessionId(res, { json: forwardedArgs.includes("--json") }) });

  const silentFailure =
    res.exitCode === 0 && !res.timedOut && !String(res.stdout || "").trim() && Boolean(String(res.stderr || "").trim());
  const effectiveExitCode = silentFailure ? 1 : res.exitCode;

  let reported = true;
  if (brief.issue?.id) {
    let disposition = codexTaskDisposition({ ...res, exitCode: effectiveExitCode }, brief.issue);
    let summary = effectiveExitCode === 0
      ? `[codex] Run result:\n${(res.stdout || "(no stdout)").trim()}`
      : `[codex] Run exited ${effectiveExitCode}:\n${(res.stderr || res.stdout || "(no output)").trim().slice(0, 1500)}`;
    if (hasSensitiveContent(summary).blocked) {
      summary = "[codex] Run completed (output redacted by secret/PHI guard).";
      disposition = undefined;
    }
    if (route.routePresent && route.envelope) {
      summary = `${route.envelope}\n${summary}`;
    }
    reported = await reportRunResult(
      brief.issue,
      summary,
      disposition,
      { wakeReason: brief.wakeReason, inlineProofOnly: true },
    );
  }

  process.exit(recordAdapterFinish({
    adapter: "run-codex",
    model: `${model}:${reasoningEffort}`,
    transport: "local_cli",
    cliExitCode: effectiveExitCode,
    reported,
    timedOut: res.timedOut,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "codex",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  }));
}

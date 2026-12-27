import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCliWrapper } from "./spawn-wrapper.mjs";
import { adapterTaskDisposition } from "./codex-task-disposition.mjs";
import {
  checkAndAdvanceRoute,
  computeRemainingRunTimeoutMs,
  deadlineNote,
  execChecked,
  paperclipFetch,
  hasSensitiveContent,
  isMentionWakeReason,
  isOwnReviewWake,
  ownsActiveIssue,
  parseWrapperArgs,
  registerActiveRun,
  reportRunResult,
  recordBridgeTelemetry,
  resolvePaperclipTaskBrief,
  reviewerPreamble,
} from "./paperclip-run-helper.mjs";
import { agySessionFromRun, readAgyLogText, reportRunUsage, snapshotAgyLog } from "./run-usage.mjs";

const AGY_CANDIDATES = [
  "C:\\Users\\joshs\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe\\agy.exe",
  "C:\\Users\\joshs\\AppData\\Local\\Microsoft\\WinGet\\Links\\agy.exe",
];

const executable =
  AGY_CANDIDATES.find((candidate) => existsSync(candidate)) ?? AGY_CANDIDATES[0];

function hasCliFlag(args, flagNames) {
  for (const arg of args) {
    if (arg === "--") break;
    if (flagNames.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return true;
  }
  return false;
}

function cliFlagValue(args, flagNames) {
  let found;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === "--") break;
    for (const flag of flagNames) {
      if (arg === flag) {
        if (i + 1 < args.length) {
          found = String(args[i + 1]);
          i += 1;
        }
        break;
      }
      if (arg.startsWith(`${flag}=`)) {
        found = arg.slice(flag.length + 1);
        break;
      }
    }
  }
  return found;
}

const rawArgs = process.argv.slice(2);
const paperclipWrapperFlags = new Set(["--prompt", "--session", "--dry-run", "--check", "--paperclip", "--help", "-h"]);
const isPaperclipMode =
  process.env.PAPERCLIP_WRAPPER_DRY_RUN !== "1" &&
  (rawArgs.length === 0 ||
    (rawArgs.some((a) => paperclipWrapperFlags.has(a)) && !rawArgs.includes("--version") && !rawArgs.includes("-v")));

if (!isPaperclipMode) {
  runCliWrapper({ executable });
} else {
  const parsed = parseWrapperArgs(rawArgs.filter((a) => a !== "--paperclip"));
  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-agy.mjs [--prompt TEXT] [--check] [--dry-run] | [raw agy.exe args]\n");
    process.exit(0);
  }
  if (parsed.checkOnly) {
    const ok = existsSync(executable);
    process.stdout.write(`${JSON.stringify({ ok, wrapper: "run-agy", executable })}\n`);
    process.exit(ok ? 0 : 127);
  }

  const agyModel = process.env.PAPERCLIP_AGY_MODEL?.trim() || "";
  const agyEffort = process.env.PAPERCLIP_AGY_EFFORT?.trim() || "";
  const modelLabel = agyModel
    ? agyEffort
      ? `${agyModel}:${agyEffort}`
      : agyModel
    : agyEffort
      ? `antigravity:${agyEffort}`
      : "antigravity";

  const buildAgyArgs = (promptText, forwardedArgs = [], logFile = "") => {
    const args = ["-p", promptText, "--output-format", "text", "--disable-slash-commands"];
    if (!hasCliFlag(forwardedArgs, ["--new-project"])) {
      args.push("--new-project");
    }
    if (logFile && !hasCliFlag(forwardedArgs, ["--log-file"])) {
      args.push("--log-file", logFile);
    }
    args.push(...forwardedArgs);
    if (agyModel && !hasCliFlag(args, ["--model"])) {
      args.push("--model", agyModel);
    }
    if (agyEffort && !hasCliFlag(args, ["--effort"])) {
      args.push("--effort", agyEffort);
    }
    return args;
  };

  if (parsed.dryRun) {
    const dryPrompt = parsed.promptArg || "<prompt>";
    const forwardedArgs = parsed.promptArg ? parsed.extraArgs : [];
    const res = await execChecked({
      executable,
      args: buildAgyArgs(dryPrompt, forwardedArgs),
      defaultTimeoutMs: 1_740_000, // 29 min: just under the 30-min Paperclip timeoutSec (13 Dec 2026)
      dryRun: true,
      dryRunMeta: {
        wrapper: "run-agy",
        ...(agyModel ? { model: agyModel } : {}),
        ...(agyEffort ? { effort: agyEffort } : {}),
      },
    });
    process.exit(res.exitCode);
  }

  if (!existsSync(executable)) {
    process.stderr.write(`Antigravity CLI executable not found: ${executable}\n`);
    process.exit(127);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed, supportsReview: true });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
  let prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(JSON.stringify({ ok: true, wrapper: "run-agy", skipped: "no_assigned_issue" }) + "\n");
    process.exit(0);
  }

  const reviewWake = Boolean(brief.issue && isOwnReviewWake(brief.issue, brief.wakeReason));
  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !reviewWake && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-agy","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }
  if (reviewWake) {
    prompt = `${reviewerPreamble(brief.issue)}\n\n${prompt}`;
  } else if (brief.issue?.id) {
    prompt = `${prompt}\n\nIf you are reporting a task disposition in your final reply, start with a standalone line: Status: in_progress, Status: blocked, Status: in_review, or Status: done. Use one of those lines with the status you intend. Use Status: done only when the entire assignment is verified and the reply contains the required assignment proof. Follow the task's instructions for recording any blocker or review on Paperclip.`;
  }

  const guard = hasSensitiveContent(prompt);
  if (guard.blocked) {
    process.stderr.write(`[run-agy] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-agy",
      model: modelLabel,
      transport: "local_cli",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "antigravity",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[antigravity] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "antigravity",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-agy] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-agy",
      model: modelLabel,
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "antigravity",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[antigravity] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
  const childEnv = route.routePresent ? { ...process.env, ...route.nextEnv } : process.env;
  const hasUserLogFile = hasCliFlag(forwardedArgs, ["--log-file"]);
  const userLogFile = cliFlagValue(forwardedArgs, ["--log-file"]);
  const maxAttempts = 3;
  const timeoutBudget = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: 1_740_000, // 29 min: just under the 30-min Paperclip timeoutSec (13 Dec 2026)
    runStartedAtMs: brief.runStartedAtMs,
  });
  let res;
  let agySession = { sessionId: undefined, subagentSessionIds: [] };
  const activeRun = registerActiveRun({ issue: brief.issue });
  try {
    if (timeoutBudget.preExpired) {
      res = {
        exitCode: 124,
        stdout: "",
        stderr: `[run-agy] Run queued ${Math.round(timeoutBudget.elapsedQueueMs / 1000)}s before PC lease; remaining server budget (${Math.round(timeoutBudget.remainingServerMs / 1000)}s) below safety margin.`,
        timedOut: true,
      };
    } else {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const tempLogFile = hasUserLogFile ? null : path.join(tmpdir(), `agy-run-${randomUUID()}.log`);
        const logFile = userLogFile
          ? path.resolve(brief.projectCwd || process.cwd(), userLogFile)
          : tempLogFile;
        const before = userLogFile ? snapshotAgyLog(logFile) : undefined;
        const agyArgs = buildAgyArgs(
          brief.issue?.id ? prompt + deadlineNote(timeoutBudget.timeoutMs) : prompt,
          forwardedArgs,
          tempLogFile || "",
        );
        try {
          res = await execChecked({
            executable,
            args: agyArgs,
            env: childEnv,
            cwd: brief.projectCwd,
            defaultTimeoutMs: timeoutBudget.timeoutMs,
            allowEnvTimeoutOverride: false,
          });
          agySession = agySessionFromRun({
            logText: readAgyLogText(logFile, { before }),
            stdout: res.stdout,
            args: agyArgs,
            ownLogFile: Boolean(tempLogFile),
          });
        } finally {
          if (tempLogFile) {
            try {
              rmSync(tempLogFile, { force: true });
            } catch {
              /* ignore */
            }
          }
        }
        const hasStdout = Boolean((res.stdout || "").trim());
        const combined = `${res.stderr || ""}\n${res.stdout || ""}`;
        const emptyConvErr = !res.timedOut && !hasStdout && /backend returned an empty conversation id/i.test(combined);
        if (!emptyConvErr || attempt >= maxAttempts) {
          break;
        }
        process.stderr.write(
          `[run-agy] Empty conversation id error on attempt ${attempt}/${maxAttempts}; retrying in 2s...\n`,
        );
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  } finally {
    activeRun.cleanup();
  }

  // B12: report the launched session's token use, with a 5 s timeout on posting.
  await reportRunUsage({
    kind: "agy",
    startedAtMs: startedAt,
    post: paperclipFetch,
    env: childEnv,
    issueId: brief.issue?.id,
    cwd: brief.projectCwd ?? process.cwd(),
    sessionId: agySession.sessionId,
    subagentSessionIds: agySession.subagentSessionIds,
  });

  const trimmedStdout = (res.stdout || "").trim();
  const trimmedStderr = (res.stderr || "").trim();
  const silentHeadlessFailure =
    res.exitCode === 0 && !res.timedOut && !trimmedStdout && Boolean(trimmedStderr);
  const effectiveExitCode = silentHeadlessFailure ? 1 : res.exitCode;
  const outcome = res.timedOut
    ? "timed_out"
    : silentHeadlessFailure
      ? "no_output_error"
      : effectiveExitCode === 0
        ? "ok"
        : "error";

  recordBridgeTelemetry({
    adapter: "run-agy",
    model: modelLabel,
    transport: "local_cli",
    outcome,
    exitCode: effectiveExitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "antigravity",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });

  let reported = true;
  if (brief.issue?.id) {
    let disposition = adapterTaskDisposition({ ...res, exitCode: effectiveExitCode }, brief.issue);
    let summary =
      effectiveExitCode === 0 && !res.timedOut
        ? `[antigravity] Completed run:\n${trimmedStdout || "(no stdout)"}`
        : silentHeadlessFailure
          ? `[antigravity] Run produced no stdout (exit 0; headless error):\n${trimmedStderr.slice(0, 1500)}`
          : `[antigravity] Run exited ${effectiveExitCode}:\n${(trimmedStderr || trimmedStdout || "(no output)").slice(0, 1500)}`;
    if (hasSensitiveContent(summary).blocked) {
      summary = "[antigravity] Run completed (output redacted by secret/PHI guard).";
      disposition = undefined;
    }
    if (route.routePresent && route.envelope) {
      summary = `${route.envelope}\n${summary}`;
    }
    reported = await reportRunResult(
      brief.issue,
      summary,
      disposition,
      {
        wakeReason: brief.wakeReason,
        needsStatedDone: true,
        ...(disposition === "blocked"
          ? { unblockAction: "Inspect the recorded blocker in the Antigravity run output before resuming." }
          : {}),
      },
    );
  }

  process.exit(effectiveExitCode || (reported ? 0 : 1));
}

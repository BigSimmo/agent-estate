import { existsSync } from "node:fs";
import { runCliWrapper } from "./spawn-wrapper.mjs";
import { switchboardModel } from "./model-switchboard.mjs";
import {
  checkAndAdvanceRoute,
  execChecked,
  hasSensitiveContent,
  isMentionWakeReason,
  ownsActiveIssue,
  parseWrapperArgs,
  recordAdapterFinish,
  recordBridgeTelemetry,
  reportRunResult,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { taskDeadlineNote } from "./run-budget.mjs";
import { grokOutOfUsage } from "./grok-usage.mjs";

const GROK_EXE = "C:\\Users\\joshs\\.grok\\bin\\grok.exe";
const DEFAULT_GROK_MODEL = switchboardModel("grok", "default");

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
  runCliWrapper({ executable: GROK_EXE });
} else {
  const parsed = parseWrapperArgs(rawArgs.filter((a) => a !== "--paperclip"));
  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-grok.mjs [--prompt TEXT] [--dry-run] | [raw grok.exe args]\n");
    process.exit(0);
  }

  const grokModel = process.env.PAPERCLIP_GROK_MODEL?.trim() || DEFAULT_GROK_MODEL;
  const grokEffort = process.env.PAPERCLIP_GROK_EFFORT?.trim() || "";
  const modelLabel = grokEffort ? `${grokModel}:${grokEffort}` : grokModel;

  const buildGrokArgs = (promptText, forwardedArgs = []) => {
    const args = ["-p", promptText, "--output-format", "plain", ...forwardedArgs];
    if (!hasCliFlag(args, ["-m", "--model"])) {
      args.push("-m", grokModel);
    }
    if (grokEffort && !hasCliFlag(args, ["--reasoning-effort", "--effort"])) {
      args.push("--reasoning-effort", grokEffort);
    }
    return args;
  };

  if (parsed.dryRun) {
    const dryPrompt = parsed.promptArg || "<prompt>";
    const forwardedArgs = parsed.promptArg ? parsed.extraArgs : [];
    const res = await execChecked({
      executable: GROK_EXE,
      args: buildGrokArgs(dryPrompt, forwardedArgs),
      defaultTimeoutMs: 1_740_000, // 29 min: just under the 30-min Paperclip timeoutSec (13 Dec 2026)
      dryRun: true,
      dryRunMeta: {
        wrapper: "run-grok",
        model: grokModel,
        ...(grokEffort ? { reasoningEffort: grokEffort } : {}),
      },
    });
    process.exit(res.exitCode);
  }

  if (!existsSync(GROK_EXE)) {
    process.stderr.write(`Grok executable not found: ${GROK_EXE}\n`);
    process.exit(127);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
  const prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(`${JSON.stringify({ ok: true, wrapper: "run-grok", skipped: "no_assigned_issue" })}\n`);
    process.exit(0);
  }

  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-grok","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }

  const guard = hasSensitiveContent(prompt);
  if (guard.blocked) {
    process.stderr.write(`[run-grok] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-grok",
      model: modelLabel,
      transport: "local_cli",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "grokbot",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[grokbot] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "grokbot",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-grok] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-grok",
      model: modelLabel,
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "grokbot",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[grokbot] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const forwardedArgs = brief.prompt ? parsed.extraArgs : [];
  const childEnv = route.routePresent ? { ...process.env, ...route.nextEnv } : process.env;
  const res = await execChecked({
    executable: GROK_EXE,
    args: buildGrokArgs(prompt + taskDeadlineNote(brief, 1_740_000), forwardedArgs),
    env: childEnv,
    cwd: brief.projectCwd,
    defaultTimeoutMs: 1_740_000, // 29 min: just under the 30-min Paperclip timeoutSec (13 Dec 2026)
  });

  const silentFailure =
    res.exitCode === 0 && !res.timedOut && !String(res.stdout || "").trim() && Boolean(String(res.stderr || "").trim());
  const effectiveExitCode = silentFailure ? 1 : res.exitCode;

  // Out of usage: park the task as blocked, or Paperclip starts the same job again and again (six times on 31 Dec 2026).
  const outOfUsage = grokOutOfUsage(res);
  let reported = true;
  if (brief.issue?.id) {
    let summary = effectiveExitCode === 0
      ? `[grokbot] Completed run:\n${(res.stdout || "(no stdout)").trim()}`
      : `[grokbot] Run exited ${effectiveExitCode}:\n${(res.stderr || res.stdout || "(no output)").trim().slice(0, 1500)}`;
    if (hasSensitiveContent(summary).blocked) {
      summary = "[grokbot] Run completed (output redacted by secret/PHI guard).";
    }
    if (route.routePresent && route.envelope) {
      summary = `${route.envelope}\n${summary}`;
    }
    reported = await reportRunResult(
      brief.issue,
      summary,
      outOfUsage ? "blocked" : effectiveExitCode === 0 && !res.timedOut ? "done" : undefined,
      { wakeReason: brief.wakeReason, needsStatedDone: true,
        ...(outOfUsage ? { unblockAction: "Grok has run out of usage. Move the task back to todo when its usage returns, or give it to another agent." } : {}) },
    );
  }

  process.exit(recordAdapterFinish({
    adapter: "run-grok",
    model: modelLabel,
    transport: "local_cli",
    cliExitCode: effectiveExitCode,
    reported,
    timedOut: res.timedOut,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "grokbot",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  }));
}

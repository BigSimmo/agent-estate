import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { runCliWrapper } from "./spawn-wrapper.mjs";
import { switchboardModel } from "./model-switchboard.mjs";
import {
  AGENTS_BROWSER_OFF_ACTION, AGENTS_BROWSER_OFF_NOTICE, agentsBrowserPreamble, agentsBrowserRequest, agentsBrowserRun,
} from "./agents-browser.mjs";
import { CLAUDE_QUOTA_EXIT, claudeQuotaNotice } from "./claude-quota.mjs";
import { allowanceWait, cooldownLine, watchAllowance } from "./claude-allowance.mjs";
import { adapterTaskDisposition } from "./codex-task-disposition.mjs";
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
  recordBridgeTelemetry,
  resolvePaperclipMcpBypass,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { claudeSessionFromArgs, reportRunUsage } from "./run-usage.mjs";

function parseSemverParts(name) {
  const match = String(name || "").trim().match(/^v?(\d+(?:\.\d+)*)/i);
  if (!match) return [0];
  return match[1].split(".").map((part) => Number.parseInt(part, 10) || 0);
}

function compareSemverDesc(a, b) {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b[i] || 0) - (a[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function resolveClaudeExe() {
  const candidates = [];
  const direct = "C:\\Users\\joshs\\.local\\bin\\claude.exe";
  if (existsSync(direct)) {
    candidates.push({ path: direct, semver: [0], priority: 1 });
  }

  const desktopBase = "C:\\Users\\joshs\\AppData\\Roaming\\Claude\\claude-code";
  if (existsSync(desktopBase)) {
    try {
      for (const ver of readdirSync(desktopBase, { withFileTypes: true })) {
        if (!ver.isDirectory()) continue;
        const verDir = path.join(desktopBase, ver.name);
        const semver = parseSemverParts(ver.name);
        const directExe = path.join(verDir, "claude.exe");
        if (existsSync(directExe)) {
          candidates.push({ path: directExe, semver, priority: 2 });
        }
        for (const sub of readdirSync(verDir, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const nestedExe = path.join(verDir, sub.name, "claude.exe");
          if (existsSync(nestedExe)) {
            candidates.push({ path: nestedExe, semver, priority: 0 });
          }
        }
      }
    } catch {
      // Fall back to PATH below if scanning desktop binaries fails.
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => compareSemverDesc(a.semver, b.semver) || b.priority - a.priority || b.path.localeCompare(a.path));
    return candidates[0].path;
  }
  return "claude.exe";
}

const DEFAULT_CLAUDE_MODEL = switchboardModel("claude", "default");
// Preserve JOSA-636 installed routing for review and read-only tasks.
const LIGHT_CLAUDE_MODEL = switchboardModel("claude", "light");
const SUBAGENT_CLAUDE_MODEL = switchboardModel("claude", "subagent");
const DEFAULT_WRAPPER_TIMEOUT_MS = 3_480_000; // 58 min: 120s safety margin below 60-min Paperclip timeoutSec (16 Dec 2026)

function hasCliFlag(args, flagNames) {
  return args.some((arg) =>
    flagNames.some((flag) => arg === flag || arg.startsWith(`${flag}=`)),
  );
}

const claudeExe = resolveClaudeExe();
const rawArgs = process.argv.slice(2);
const paperclipWrapperFlags = new Set(["--prompt", "--session", "--dry-run", "--paperclip", "--help", "-h"]);
const isPaperclipMode =
  process.env.PAPERCLIP_WRAPPER_DRY_RUN !== "1" &&
  (rawArgs.length === 0 ||
    (rawArgs.some((a) => paperclipWrapperFlags.has(a)) && !rawArgs.includes("--version") && !rawArgs.includes("-v")));

if (!isPaperclipMode) {
  runCliWrapper({
    executable: claudeExe,
    prefixArgs: [],
  });
} else {
  const parsed = parseWrapperArgs(rawArgs.filter((a) => a !== "--paperclip"));
  if (parsed.helpOnly) {
    process.stdout.write("Usage: node run-claude.mjs [--prompt TEXT] [--dry-run] | [raw claude args]\n");
    process.exit(0);
  }

  let claudeModel = process.env.PAPERCLIP_CLAUDE_MODEL?.trim() || DEFAULT_CLAUDE_MODEL;
  const claudeEffort = process.env.PAPERCLIP_CLAUDE_EFFORT?.trim() || "";
  let modelLabel = claudeEffort ? `${claudeModel}:${claudeEffort}` : claudeModel;

  const buildClaudeArgs = (promptText, forwardedArgs = []) => {
    const safeForwarded = [];
    for (let i = 0; i < forwardedArgs.length; i += 1) {
      const arg = forwardedArgs[i];
      if (arg === "--dangerously-skip-permissions") continue;
      if (arg === "--permission-mode" && i + 1 < forwardedArgs.length) {
        if (/^bypasspermissions$/i.test(forwardedArgs[i + 1])) {
          i += 1;
          continue;
        }
      }
      if (/^--permission-mode=bypasspermissions$/i.test(arg)) continue;
      safeForwarded.push(arg);
    }
    const args = ["-p", promptText, "--output-format", "text"];
    if (!hasCliFlag(safeForwarded, ["--permission-mode"])) {
      args.push("--permission-mode", "auto");
    }
    args.push(...safeForwarded);
    if (!hasCliFlag(args, ["--model"])) {
      args.push("--model", claudeModel);
    }
    if (claudeEffort && !hasCliFlag(args, ["--effort"])) {
      args.push("--effort", claudeEffort);
    }
    const paperclipMcp = resolvePaperclipMcpBypass({ envKey: "PAPERCLIP_AGENT_KEY_CLAUDE_CLI" });
    if (paperclipMcp.bypassHub && process.env.PAPERCLIP_API_KEY?.trim()) {
      // The shared HTTP server has no per-run environment. Use the same tool namespace
      // with the stdio launcher's run identity. Keep the token out of the CLI arguments.
      const env = {
        PAPERCLIP_RUN_ID: "${PAPERCLIP_RUN_ID}",
        PAPERCLIP_API_KEY: "${PAPERCLIP_API_KEY}",
      };
      for (const name of ["PAPERCLIP_API_URL", "PAPERCLIP_COMPANY_ID", "PAPERCLIP_AGENT_ID"]) {
        if (process.env[name]?.trim()) env[name] = "${" + name + "}";
      }
      args.push("--mcp-config", JSON.stringify({
        mcpServers: {
          paperclip: {
            type: "stdio",
            command: process.execPath,
            args: [paperclipMcp.launcherPath, "--env-key", paperclipMcp.envKey],
            env,
          },
        },
      }));
    }
    return args;
  };

  if (parsed.dryRun) {
    const dryPrompt = parsed.promptArg || "<prompt>";
    const forwardedArgs = parsed.promptArg ? parsed.extraArgs : [];
    const res = await execChecked({
      executable: claudeExe,
      args: buildClaudeArgs(dryPrompt, forwardedArgs),
      defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
      dryRun: true,
      dryRunMeta: {
        wrapper: "run-claude",
        claudeExe,
        model: claudeModel,
        ...(claudeEffort ? { effort: claudeEffort } : {}),
      },
    });
    process.exit(res.exitCode);
  }

  if (claudeExe !== "claude.exe" && !existsSync(claudeExe)) {
    process.stderr.write(`Claude executable not found: ${claudeExe}\n`);
    process.exit(127);
  }

  const startedAt = Date.now();
  const brief = await resolvePaperclipTaskBrief({ parsedArgs: parsed, supportsReview: true });
  if (brief.dispositionRecorded !== undefined) process.exit(brief.dispositionRecorded ? 0 : 1);
  let prompt = brief.prompt || parsed.extraArgs.join(" ").trim();
  if (!prompt) {
    process.stdout.write(JSON.stringify({ ok: true, wrapper: "run-claude", skipped: "no_assigned_issue" }) + "\n");
    process.exit(0);
  }

  const reviewWake = Boolean(brief.issue && isOwnReviewWake(brief.issue, brief.wakeReason));
  if (brief.issue && !isMentionWakeReason(brief.wakeReason) && !reviewWake && !ownsActiveIssue(brief.issue)) {
    process.stdout.write('{"ok":true,"wrapper":"run-claude","skipped":"issue_not_owned"}\n');
    process.exit(0);
  }
  const browser = agentsBrowserRequest(brief.issue);
  const browserJob = browser.requested && !reviewWake && ownsActiveIssue(brief.issue);
  const useBrowser = browserJob && browser.enabled;
  if (browserJob && !browser.enabled) {
    const recorded = await reportRunResult(brief.issue, AGENTS_BROWSER_OFF_NOTICE, "blocked",
      { wakeReason: brief.wakeReason, unblockAction: AGENTS_BROWSER_OFF_ACTION });
    process.exit(recorded ? 0 : 1);
  }
  if (useBrowser) prompt = `${agentsBrowserPreamble(browser.deviceId)}\n\n${prompt}`;
  if (reviewWake) {
    prompt = `${reviewerPreamble(brief.issue)}\n\n${prompt}`;
  } else if (brief.issue?.id) {
    prompt = `${prompt}\n\nIf you are reporting a task disposition in your final reply, start with a standalone line: Status: in_progress, Status: blocked, Status: in_review, or Status: done. Use one of those lines with the status you intend. Use Status: done only when the entire assignment is verified and the reply contains the required assignment proof. Follow the task's instructions for recording any blocker or review on Paperclip.`;
  }
  const lightRun = reviewWake || ["ask", "planning"].includes(String(brief.issue?.workMode || ""));
  if (lightRun && !process.env.PAPERCLIP_CLAUDE_MODEL?.trim()) {
    claudeModel = LIGHT_CLAUDE_MODEL;
    modelLabel = claudeEffort ? `${claudeModel}:${claudeEffort}` : claudeModel;
  }

  // 12 Dec 2026 (ai-rules PR 312): exclusion-aware label check for the dispatch guard only.
  // If the shared module cannot load, the guard stays strict.
  let labelCheck = null;
  try {
    ({ firstBlocking: labelCheck } = await import("file:///C:/Users/joshs/ai-rules/cloud-dispatch-labels.mjs"));
  } catch {
    labelCheck = null;
  }
  const guard = hasSensitiveContent(prompt, { labelCheck });
  if (guard.blocked) {
    process.stderr.write(`[run-claude] Blocked dispatch due to sensitive marker: ${guard.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-claude",
      model: modelLabel,
      transport: "local_cli",
      outcome: `blocked_${guard.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "claude-cli",
    });
    if (brief.issue?.id) {
      await reportRunResult(
        brief.issue,
        `[claude-cli] Dispatch blocked by safety guard (${guard.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  const route = checkAndAdvanceRoute({
    caller: "paperclip",
    target: "claude-cli",
    prompt,
    env: process.env,
  });
  if (!route.allowed) {
    process.stderr.write(`[run-claude] Blocked dispatch by route guard: ${route.reason}\n`);
    recordBridgeTelemetry({
      adapter: "run-claude",
      model: modelLabel,
      transport: "route-guard",
      outcome: `blocked_route_${route.reason}`,
      exitCode: 2,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "claude-cli",
      ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
    });
    if (brief.issue?.id) {
      const prefix = route.routePresent && route.envelope ? `${route.envelope}\n` : "";
      await reportRunResult(
        brief.issue,
        `${prefix}[claude-cli] Dispatch blocked by route guard (${route.reason}).`,
        undefined,
        { wakeReason: brief.wakeReason },
      );
    }
    process.exit(2);
  }

  // Item 7: only jobs Paperclip started wait for the allowance. A person's chat
  // (their own CLI, or a Paperclip conversation) is never held or interrupted.
  const backgroundJob = Boolean(process.env.PAPERCLIP_RUN_ID?.trim()) &&
    !(brief.issue?.conversationAgentId && brief.issue?.conversationUserId);
  const waitUntil = backgroundJob ? await allowanceWait({ executable: claudeExe }) : null;
  if (waitUntil) {
    recordBridgeTelemetry({
      adapter: "run-claude",
      model: modelLabel,
      transport: "local_cli",
      outcome: "allowance_wait",
      exitCode: CLAUDE_QUOTA_EXIT,
      durationMs: Date.now() - startedAt,
      issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
      worker: "claude-cli",
    });
    process.stdout.write(`\n${cooldownLine(waitUntil)}\n`);
    process.exit(CLAUDE_QUOTA_EXIT);
  }

  // Only a marked job gets the browser: drop any other way of turning it on.
  const browserRun = useBrowser ? agentsBrowserRun(browser.deviceId) : null;
  const extraArgs = (brief.prompt ? parsed.extraArgs : []).filter((arg) => !/^--(?:no-)?chrome(?:=|$)/.test(arg));
  const forwardedArgs = [...extraArgs, ...(browserRun?.args ?? [])];
  const selectsSession = hasCliFlag(forwardedArgs, [
    "--session-id", "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr", "--teleport",
  ]);
  // A session the args choose is still reported when they name its id (B12, JOSA-1286).
  const sessionId = selectsSession ? claudeSessionFromArgs(forwardedArgs) : randomUUID();
  const cliArgs = selectsSession ? forwardedArgs : ["--session-id", sessionId, ...forwardedArgs];
  const childEnv = { ...process.env, ...(route.routePresent ? route.nextEnv : {}), CLAUDE_CODE_SUBAGENT_MODEL: process.env.CLAUDE_CODE_SUBAGENT_MODEL || SUBAGENT_CLAUDE_MODEL };
  delete childEnv.CLAUDE_CODE_ENABLE_CFC;
  const timeoutBudget = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: DEFAULT_WRAPPER_TIMEOUT_MS,
    runStartedAtMs: brief.runStartedAtMs,
  });
  const allowance = backgroundJob && !timeoutBudget.preExpired
    ? watchAllowance({ args: cliArgs, executable: claudeExe, env: childEnv, cwd: brief.projectCwd })
    : { args: cliArgs, pausedUntil: () => null, stop: () => {} };
  const activeRun = registerActiveRun({ issue: brief.issue });
  let res;
  try {
    res = timeoutBudget.preExpired
      ? {
          exitCode: 124,
          stdout: "",
          stderr: `[run-claude] Run queued ${Math.round(timeoutBudget.elapsedQueueMs / 1000)}s before PC lease; remaining server budget (${Math.round(timeoutBudget.remainingServerMs / 1000)}s) below safety margin.`,
          timedOut: true,
        }
      : await execChecked({
          executable: claudeExe,
          args: buildClaudeArgs(brief.issue?.id ? prompt + deadlineNote(timeoutBudget.timeoutMs) : prompt, allowance.args),
          env: childEnv,
          cwd: brief.projectCwd,
          defaultTimeoutMs: timeoutBudget.timeoutMs,
          allowEnvTimeoutOverride: false,
        });
  } finally {
    activeRun.cleanup();
  }

  browserRun?.cleanUp();

  // B12: report the launched session's token use, with a 5 s timeout on posting.
  await reportRunUsage({ kind: "claude", startedAtMs: startedAt, post: paperclipFetch, env: childEnv,
    issueId: brief.issue?.id, cwd: brief.projectCwd ?? process.cwd(), sessionId });

  const silentFailure =
    res.exitCode === 0 && !res.timedOut && !String(res.stdout || "").trim() && Boolean(String(res.stderr || "").trim());
  const effectiveExitCode = silentFailure ? 1 : res.exitCode;
  const quotaReset = claudeQuotaNotice({ ...res, exitCode: effectiveExitCode });
  const pausedUntil = effectiveExitCode === 0 && !res.timedOut ? allowance.pausedUntil(res.stdout) : null;
  allowance.stop();

  recordBridgeTelemetry({
    adapter: "run-claude",
    model: modelLabel,
    transport: "local_cli",
    outcome: res.timedOut ? "timed_out" : effectiveExitCode === 0 ? "ok" : "error",
    exitCode: effectiveExitCode,
    durationMs: Date.now() - startedAt,
    issueIdentifier: brief.issue?.identifier || brief.issue?.id || null,
    worker: "claude-cli",
    ...(route.routePresent ? { correlationId: route.correlationId, routeHops: route.hops } : {}),
  });

  let reported = true;
  if (brief.issue?.id) {
    let disposition = !pausedUntil
      ? adapterTaskDisposition({ ...res, exitCode: effectiveExitCode }, brief.issue)
      : undefined;
    let summary = pausedUntil
      ? `[claude-cli] Paused for the Claude allowance until ${pausedUntil}:\n${res.stdout.trim()}`
      : effectiveExitCode === 0
      ? `[claude-cli] Completed run:\n${(res.stdout || "(no stdout)").trim()}`
      : `[claude-cli] Run exited ${effectiveExitCode}:\n${(res.stderr || res.stdout || "(no output)").trim().slice(0, 1500)}`;
    if (hasSensitiveContent(summary).blocked) {
      summary = "[claude-cli] Run completed (output redacted by secret/PHI guard).";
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
          ? { unblockAction: "Inspect the recorded blocker in the Claude run output before resuming." }
          : {}),
      },
    );
  }

  if (quotaReset !== null) {
    // The PC worker forwards the tail of stdout through the remote-run shim.
    process.stdout.write(`\n[claude-cli cooldown] ${quotaReset || "unknown"}\n`);
  }
  if (pausedUntil) process.stdout.write(`\n${cooldownLine(pausedUntil)}\n`);
  process.exitCode = pausedUntil || quotaReset !== null ? CLAUDE_QUOTA_EXIT : (effectiveExitCode || (reported ? 0 : 1));
}

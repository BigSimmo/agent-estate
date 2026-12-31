#!/usr/bin/env node
// Allows Public MCP task tools (paperclip_update_task / paperclip_finish_task) and interactive
// agent_key callers to:
//   1. Edit, update, reassign, reopen, resolve, and close tasks in `in_review` or with a pending
//      review stage (resolving/clearing the review stage instead of rejecting with 403 MCP_REVIEW_REQUIRED).
//   2. Clear stale queued / scheduled_retry runs (e.g. agent_at_capacity) via heartbeat.cancelRun.
//      A RUNNING execution still gets 409 MCP_ACTIVE_EXECUTION: active task ownership is preserved so
//      MCP writes never conflict with an agent that is actively working the task.
//   3. Cancel active runs when setting a task to `cancelled` via MCP.
//   4. Let an agent name another company agent, an active company user, or the board as
//      unblockDescriptor.owner. Membership checks stay; only the self-only 403 is lifted.
//   5. Allow authenticated interactive `agent_key` callers without a background `runId` (excluding
//      non-interactive `task_bridge` and `skill_test` scoped keys) to edit, comment on, and cancel
//      non-`in_progress` tasks under their own agent identity, logging `issue.runless_agent_key_write_allowed`
//      in activityLog. Default on; unset/"" or 1|true|on|yes enables, any other value (including
//      0|false|off|no or typos) fails closed to strict 403. Still keeps `agent_jwt`, explicit/spoofed
//      `runId`, missing `agentId`, and active `in_progress` locks enforced.
//      Routes still requiring a run ID by design: `in_progress` mutation/checkout locks (401),
//      `checkout`/`release`/create-interaction (401), `recovery-actions/resolve` (401), and
//      interaction resolution/withdrawal (422).
//      In-place upgrades from V1/V2 preserve the original backup referenced by `active-install.json`
//      (refusing to overwrite if that backup file is missing).
//
// Usage:
//   node ensure-mcp-task-ops-patch.mjs [--runtime-dir <dir>] [--backup-dir <dir>] [--apply|--check|--undo]
// Idempotent. Safe for paperclip.service ExecStartPre.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MARKER = "/* PAPERCLIP_MCP_TASK_OPS_PATCH_V1 */";
export const MARKER_V2 = "/* PAPERCLIP_MCP_TASK_OPS_PATCH_V2 */";
export const MARKER_RUNLESS = "/* PAPERCLIP_RUNLESS_AGENT_KEY_PATCH_V1 */";
export const TARGET_REL = path.join("routes", "issues.js");
export const KNOWN_LIVE_SHA256 = "504bcee0a60a2dab4e3f992b0069b7daaf667256b938369779493918e2338726";

export const OLD_ASSERT_MCP = `    async function assertMcpTaskParticipation(query, issue) {
        if (issue.status === "in_review" || issue.executionState?.status === "pending") {
            throw forbidden("Review decisions must be made in Paperclip", { code: "MCP_REVIEW_REQUIRED" });
        }
        const [active] = await query.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]), sql \`(\${heartbeatRuns.id} = \${issue.checkoutRunId ?? null}::uuid or \${heartbeatRuns.id} = \${issue.executionRunId ?? null}::uuid or \${heartbeatRuns.nativeIssueId} = \${issue.id}::uuid or \${heartbeatRuns.contextSnapshot}->>'issueId' = \${issue.id})\`)).limit(1);
        if (active)
            throw conflict("An agent currently owns execution. Wait for it to finish, or manage execution in Paperclip.", { code: "MCP_ACTIVE_EXECUTION" });
    }`;

export const NEW_ASSERT_MCP = `    async function assertMcpTaskParticipation(query, issue) { ${MARKER}
        const activeRuns = await query.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]), sql \`(\${heartbeatRuns.id} = \${issue.checkoutRunId ?? null}::uuid or \${heartbeatRuns.id} = \${issue.executionRunId ?? null}::uuid or \${heartbeatRuns.nativeIssueId} = \${issue.id}::uuid or \${heartbeatRuns.contextSnapshot}->>'issueId' = \${issue.id})\`));
        // Check for an actively running execution BEFORE cancelling anything, so a queued or
        // scheduled_retry run is never cancelled when a running run is present (activeRuns has no order).
        if (activeRuns.some((run) => run.status === "running")) {
            throw conflict("An agent currently owns execution. Wait for it to finish, or manage execution in Paperclip.", { code: "MCP_ACTIVE_EXECUTION" });
        }
        for (const run of activeRuns) {
            if (run.status === "queued" || run.status === "scheduled_retry") {
                await heartbeat.cancelRun(run.id, "Cleared stale queued run for MCP task update");
            }
        }
    }`;

export const OLD_BOARD_OVERRIDE = 'allowBoardOverride: req.actor.type === "board" && req.actor.source !== "mcp_oauth",';
export const NEW_BOARD_OVERRIDE = `allowBoardOverride: req.actor.type === "board", ${MARKER}`;

export const OLD_CANCEL_ACTIVE = 'const shouldCancelActiveRunForCancelledStatus = req.actor.source !== "mcp_oauth" && existing.status !== "cancelled" && updateFields.status === "cancelled";';
export const NEW_CANCEL_ACTIVE = `const shouldCancelActiveRunForCancelledStatus = existing.status !== "cancelled" && updateFields.status === "cancelled"; ${MARKER}`;

export const OLD_UNBLOCK_OWNER = `        const descriptor = updateFields.unblockDescriptor ?? null;
        if (descriptor && typeof descriptor === "object") {
            const owner = descriptor.owner;
            if (req.actor.type === "agent" &&
                (owner === "board" || "userId" in owner)) {
                throw forbidden("Agents may only name themselves as an unblock owner");
            }
            if (owner !== "board" && "agentId" in owner) {
                const target = await db
                    .select({ id: agents.id })
                    .from(agents)
                    .where(and(eq(agents.id, owner.agentId), eq(agents.companyId, existing.companyId)))
                    .limit(1)
                    .then((rows) => rows[0] ?? null);
                if (!target)
                    throw unprocessable("Unblock owner agent must belong to the issue company");
                if (req.actor.type === "agent" &&
                    req.actor.agentId !== owner.agentId) {
                    throw forbidden("Agents may only name themselves as an unblock owner");
                }
            }
            else if (owner !== "board" && "userId" in owner) {
                const member = await db
                    .select({ id: companyMemberships.id })
                    .from(companyMemberships)
                    .where(and(eq(companyMemberships.companyId, existing.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, owner.userId), eq(companyMemberships.status, "active")))
                    .limit(1)
                    .then((rows) => rows[0] ?? null);
                if (!member)
                    throw unprocessable("Unblock owner user must be an active company member");
            }
        }`;

export const NEW_UNBLOCK_OWNER = `        const descriptor = updateFields.unblockDescriptor ?? null;
        if (descriptor && typeof descriptor === "object") { ${MARKER_V2}
            const owner = descriptor.owner;
            if (owner !== "board" && owner && "agentId" in owner) {
                const target = await db
                    .select({ id: agents.id })
                    .from(agents)
                    .where(and(eq(agents.id, owner.agentId), eq(agents.companyId, existing.companyId)))
                    .limit(1)
                    .then((rows) => rows[0] ?? null);
                if (!target)
                    throw unprocessable("Unblock owner agent must belong to the issue company");
            }
            else if (owner !== "board" && owner && "userId" in owner) {
                const member = await db
                    .select({ id: companyMemberships.id })
                    .from(companyMemberships)
                    .where(and(eq(companyMemberships.companyId, existing.companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, owner.userId), eq(companyMemberships.status, "active")))
                    .limit(1)
                    .then((rows) => rows[0] ?? null);
                if (!member)
                    throw unprocessable("Unblock owner user must be an active company member");
            }
        }`;

export const OLD_RUN_CAP_GUARD = `    async function assertCrossIssueInfluenceWithinRunCap(req, res, issue, kind) {
        if (req.actor.type !== "agent")
            return true;
        if (!req.actor.agentId || !req.actor.runId)
            throw crossIssueInfluenceRunContextError();`;

export const NEW_RUN_CAP_GUARD = `    async function assertCrossIssueInfluenceWithinRunCap(req, res, issue, kind) { ${MARKER_RUNLESS}
        if (req.actor.type !== "agent")
            return true;
        if (!req.actor.agentId)
            throw crossIssueInfluenceRunContextError();
        if (!req.actor.runId) {
            const rawAllowRunless = String(process.env.PAPERCLIP_ALLOW_RUNLESS_AGENT_KEY_WRITES ?? "").trim();
            const allowRunless = rawAllowRunless === "" || /^(1|true|on|yes)$/i.test(rawAllowRunless);
            const keyScopeKind = req.actor.keyScope?.kind ?? null;
            const isScopedNonInteractive = keyScopeKind === "task_bridge" || keyScopeKind === "skill_test";
            if (allowRunless && req.actor.source === "agent_key" && !isScopedNonInteractive) {
                await logActivity(db, {
                    companyId: issue.companyId,
                    actorType: "agent",
                    actorId: req.actor.agentId,
                    agentId: req.actor.agentId,
                    agentApiKeyId: req.actor.keyId ?? null,
                    ...(req.actor.onBehalfOfUserId ? { responsibleUserIdOverride: req.actor.onBehalfOfUserId } : {}),
                    action: "issue.runless_agent_key_write_allowed",
                    entityType: "issue",
                    entityId: issue.id,
                    issueId: issue.id,
                    details: {
                        kind,
                        agentApiKeyId: req.actor.keyId ?? null,
                        targetIssueId: issue.id,
                        targetIssueIdentifier: issue.identifier ?? null,
                        keyScopeKind,
                    },
                });
                return true;
            }
            throw crossIssueInfluenceRunContextError();
        }`;

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function parseArg(argv, flag, fallback) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  const prefix = flag + "=";
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function countAnchor(src, anchor) {
  return src.split(anchor).length - 1;
}

function applyUnblockOwnerPatch(src) {
  if (src.includes(NEW_UNBLOCK_OWNER) && !src.includes(OLD_UNBLOCK_OWNER)) return src;
  const unblockCount = countAnchor(src, OLD_UNBLOCK_OWNER);
  if (unblockCount !== 1) {
    throw new Error(`unblockDescriptor owner anchor found ${unblockCount} times (expected 1)`);
  }
  return src.replace(OLD_UNBLOCK_OWNER, NEW_UNBLOCK_OWNER);
}

function applyRunCapPatch(src) {
  if (src.includes(NEW_RUN_CAP_GUARD) && !src.includes(OLD_RUN_CAP_GUARD)) return src;
  const runCapCount = countAnchor(src, OLD_RUN_CAP_GUARD);
  if (runCapCount !== 1) {
    throw new Error(`assertCrossIssueInfluenceWithinRunCap anchor found ${runCapCount} times (expected 1)`);
  }
  return src.replace(OLD_RUN_CAP_GUARD, NEW_RUN_CAP_GUARD);
}

export function applyPatchText(src) {
  if (isPatchedText(src)) {
    return { changed: false, text: src };
  }
  if (src.includes(MARKER) || src.includes(MARKER_V2) || src.includes(MARKER_RUNLESS)) {
    if (src.includes(MARKER_RUNLESS)) {
      throw new Error("partial or corrupted patch marker detected");
    }
    if (isV2PatchedText(src)) {
      return { changed: true, text: applyRunCapPatch(src) };
    }
    if (isV1PatchedText(src) && !src.includes(MARKER_V2)) {
      return { changed: true, text: applyRunCapPatch(applyUnblockOwnerPatch(src)) };
    }
    throw new Error("partial or corrupted patch marker detected");
  }
  const assertCount = countAnchor(src, OLD_ASSERT_MCP);
  if (assertCount !== 1) {
    throw new Error(`assertMcpTaskParticipation anchor found ${assertCount} times (expected 1)`);
  }
  const overrideCount = countAnchor(src, OLD_BOARD_OVERRIDE);
  if (overrideCount < 1) {
    throw new Error(`allowBoardOverride anchor found ${overrideCount} times (expected >= 1)`);
  }
  const cancelCount = countAnchor(src, OLD_CANCEL_ACTIVE);
  if (cancelCount !== 1) {
    throw new Error(`shouldCancelActiveRunForCancelledStatus anchor found ${cancelCount} times (expected 1)`);
  }
  const text = applyRunCapPatch(
    applyUnblockOwnerPatch(
      src
        .replace(OLD_ASSERT_MCP, NEW_ASSERT_MCP)
        .replaceAll(OLD_BOARD_OVERRIDE, NEW_BOARD_OVERRIDE)
        .replace(OLD_CANCEL_ACTIVE, NEW_CANCEL_ACTIVE),
    ),
  );
  return { changed: true, text };
}

export function isV1PatchedText(src) {
  return (
    src.includes(NEW_ASSERT_MCP) &&
    !src.includes(OLD_ASSERT_MCP) &&
    !src.includes(OLD_BOARD_OVERRIDE) &&
    src.includes(NEW_BOARD_OVERRIDE) &&
    !src.includes(OLD_CANCEL_ACTIVE) &&
    src.includes(NEW_CANCEL_ACTIVE)
  );
}

export function isV2PatchedText(src) {
  return (
    isV1PatchedText(src) &&
    src.includes(NEW_UNBLOCK_OWNER) &&
    !src.includes(OLD_UNBLOCK_OWNER) &&
    !src.includes('throw forbidden("Agents may only name themselves as an unblock owner")')
  );
}

/**
 * True when the only gate code left in the patched target is the known active-execution guard this patch
 * deliberately keeps: an agent that is actively working a task still owns execution.
 */
export function isKnownActiveExecutionGuardSite(src) {
  const hits = src.match(/code\s*:\s*['"]MCP_ACTIVE_EXECUTION['"]/g) ?? [];
  return hits.length === 1 && !/code\s*:\s*['"]MCP_REVIEW_REQUIRED['"]/.test(src);
}

export function isPatchedText(src) {
  return (
    isV2PatchedText(src) &&
    src.includes(NEW_RUN_CAP_GUARD) &&
    !src.includes(OLD_RUN_CAP_GUARD)
  );
}

/**
 * Every file under `dist` that still raises one of the two gates this patch exists to remove, with the codes it
 * raises. `routes/issues.js` is expected to be empty once patched; anything else is a gate this patch does not
 * cover, so `--check` reports it instead of passing silently.
 */
export function scanForTaskOpsGates(dist) {
  const codes = ["MCP_REVIEW_REQUIRED", "MCP_ACTIVE_EXECUTION"];
  const found = [];
  const unreadable = [];
  // Both quote styles and flexible spacing: the upstream emits `code: "X"` and `code:'X'`.
  const matches = (text, code) => new RegExp(`code\\s*:\\s*['"]${code}['"]`).test(text);
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable.push(path.relative(dist, dir).split(path.sep).join("/"));
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      let text;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        // An unreadable file cannot be proven clean, so it is reported rather than skipped.
        unreadable.push(path.relative(dist, full).split(path.sep).join("/"));
        continue;
      }
      const hits = codes.filter((code) => matches(text, code));
      // Normalise to POSIX so the comparison with TARGET_REL holds on Windows too.
      if (hits.length) found.push({ file: path.relative(dist, full).split(path.sep).join("/"), codes: hits });
    }
  };
  walk(dist);
  return { found, unreadable };
}

export function runPatchCli(argv = process.argv.slice(2), env = process.env) {
  const mode = argv.includes("--check") ? "check" : argv.includes("--undo") ? "undo" : "apply";
  const allowUnverifiedSha = argv.includes("--allow-unverified-sha");
  const runtimeDir = parseArg(argv, "--runtime-dir", env.PAPERCLIP_RUNTIME_DIR || "/home/paperclip/.paperclip/runtime");
  const backupDir = parseArg(argv, "--backup-dir", env.PAPERCLIP_PATCH_BACKUP_DIR || "/root/audit-fix-backups/mcp-task-ops");
  const dist = path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist");
  const target = path.join(dist, TARGET_REL);
  const recordPath = path.join(backupDir, "active-install.json");
  const isRoot = process.getuid?.() === 0;

  if (!fs.existsSync(target)) {
    throw new Error(`target file not found: ${target}`);
  }

  const src = fs.readFileSync(target, "utf8");
  const currentSha = sha256(src);

  if (mode === "check") {
    if (!isPatchedText(src)) {
      throw new Error("patch missing or incomplete");
    }
    // Verify the live file against the recorded patched hash, so a version bump or a hand edit is reported
    // instead of passing as a healthy install. Without a record, or a record with no patched hash, the install
    // cannot be verified at all, so the check fails rather than reporting ok.
    if (!allowUnverifiedSha) {
      if (!fs.existsSync(recordPath)) {
        throw new Error(`no install record at ${recordPath}, so the patched file cannot be verified`);
      }
      const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      if (!record.patchedSha256) {
        throw new Error("install record has no patchedSha256, so the patched file cannot be verified");
      }
      if (record.patchedSha256 !== currentSha) {
        throw new Error(
          `patched file drifted: ${TARGET_REL} is ${currentSha}, install record says ${record.patchedSha256} ` +
          "(re-run apply, or pass --allow-unverified-sha to accept the difference)",
        );
      }
    }
    // Report any file in dist other than this patch's own target that still raises one of the two gates, so a
    // deployment can prove no gate is left behind somewhere this patch does not cover. routes/issues.js keeps its
    // MCP_ACTIVE_EXECUTION on purpose: an agent that is actively working a task still owns execution. Any other
    // gate in that file, and any unreadable file, fails the check.
    const scan = scanForTaskOpsGates(dist);
    const targetRelPosix = TARGET_REL.split(path.sep).join("/");
    const remaining = scan.found.filter((hit) => hit.file !== targetRelPosix);
    // Only the known active-execution guard in the patched target is expected; every other occurrence there,
    // and any review gate, is a gate this patch does not cover.
    const knownTargetGate = isKnownActiveExecutionGuardSite(src);
    const unexpectedInTarget = scan.found.filter(
      (hit) => hit.file === targetRelPosix && (!knownTargetGate || hit.codes.includes("MCP_REVIEW_REQUIRED")),
    );
    if (scan.unreadable.length) {
      throw new Error(`cannot verify ${scan.unreadable.length} file(s) under dist: ${scan.unreadable.slice(0, 5).join(", ")}`);
    }
    if (unexpectedInTarget.length) {
      throw new Error(`unexpected gate still raised in ${targetRelPosix}: ${unexpectedInTarget[0].codes.join(", ")}`);
    }
    if (remaining.length && !allowUnverifiedSha) {
      throw new Error(`gates this patch does not cover are still raised: ${remaining.map((r) => `${r.file} (${r.codes.join(", ")})`).join("; ")}`);
    }
    return { status: "ok", mode, target, sha256: currentSha, remainingGates: remaining };
  }

  if (mode === "undo") {
    if (!fs.existsSync(recordPath)) {
      throw new Error(`no active install record at ${recordPath}`);
    }
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    const backupFile = path.join(backupDir, record.backupFile);
    if (!fs.existsSync(backupFile)) {
      throw new Error(`backup file missing: ${backupFile}`);
    }
    const original = fs.readFileSync(backupFile, "utf8");
    const originalSha = sha256(original);
    if (record.originalSha256 && originalSha !== record.originalSha256) {
      throw new Error(`backup SHA-256 mismatch: expected ${record.originalSha256}, got ${originalSha}`);
    }
    // Never overwrite a live file that is no longer the one this patch wrote (a version bump, or a later edit).
    // A record with no patched hash cannot prove what is installed, so it is refused too.
    if (!record.patchedSha256 && !allowUnverifiedSha) {
      throw new Error("refusing to undo: the install record has no patchedSha256, so the live file cannot be verified");
    }
    if (record.patchedSha256 && record.patchedSha256 !== currentSha && !allowUnverifiedSha) {
      throw new Error(
        `refusing to undo: ${TARGET_REL} is ${currentSha}, install record says ${record.patchedSha256}. ` +
        "The live file changed since this patch was applied; restore it by hand or pass --allow-unverified-sha.",
      );
    }
    const st = fs.statSync(target);
    const tmp = target + `.mcp-task-ops-undo-${process.pid}.mjs`;
    fs.writeFileSync(tmp, original, { mode: st.mode });
    if (isRoot) fs.chownSync(tmp, st.uid, st.gid);
    try {
      execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
      fs.renameSync(tmp, target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    fs.rmSync(recordPath, { force: true });
    return { status: "restored", mode, target, sha256: originalSha };
  }

  // mode === "apply"
  if (isPatchedText(src)) {
    // A file that looks patched but cannot be tied to an install record is not a healthy install: the target is
    // renamed before the record is written, so an interrupted install leaves exactly this state. --check already
    // rejects it, so --apply must too, using the same validation.
    if (!allowUnverifiedSha) {
      if (!fs.existsSync(recordPath)) {
        throw new Error(
          `no install record at ${recordPath}, so the patched file cannot be verified ` +
          "(re-run apply from a clean target, or pass --allow-unverified-sha to accept the difference)",
        );
      }
      const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      if (!record.patchedSha256) {
        throw new Error("install record has no patchedSha256, so the patched file cannot be verified");
      }
      if (record.patchedSha256 !== currentSha) {
        throw new Error(
          `patched file drifted: ${TARGET_REL} is ${currentSha}, install record says ${record.patchedSha256} ` +
          "(restore the recorded file, or pass --allow-unverified-sha to accept the difference)",
        );
      }
    }
    return { status: "already_applied", mode, target, sha256: currentSha };
  }
  const upgradingPrior = isV1PatchedText(src) || isV2PatchedText(src);
  if (!upgradingPrior && !allowUnverifiedSha && currentSha !== KNOWN_LIVE_SHA256) {
    throw new Error(`unexpected SHA-256 for ${TARGET_REL}: ${currentSha} (expected ${KNOWN_LIVE_SHA256}; pass --allow-unverified-sha for non-live fixtures)`);
  }

  const { text: patched } = applyPatchText(src);
  const st = fs.statSync(target);
  const tmp = target + `.mcp-task-ops-stage-${process.pid}.mjs`;
  fs.writeFileSync(tmp, patched, { mode: st.mode });
  if (isRoot) fs.chownSync(tmp, st.uid, st.gid);
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw new Error("syntax check failed: " + String(err.stderr || err.message).slice(-500));
  }

  fs.mkdirSync(backupDir, { recursive: true });
  let backupName;
  let originalSha256 = currentSha;
  if (upgradingPrior && fs.existsSync(recordPath)) {
    const prior = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    backupName = prior.backupFile;
    originalSha256 = prior.originalSha256 || currentSha;
    const backupFile = path.join(backupDir, backupName);
    if (!backupName || !fs.existsSync(backupFile)) {
      throw new Error(`Prior install record is missing its backup; refuse to overwrite ${recordPath}`);
    }
  } else {
    backupName = `issues.js.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
    fs.writeFileSync(path.join(backupDir, backupName), src, "utf8");
  }
  fs.renameSync(tmp, target);
  const patchedSha = sha256(patched);
  fs.writeFileSync(
    recordPath,
    JSON.stringify({
      target: TARGET_REL,
      backupFile: backupName,
      originalSha256,
      patchedSha256: patchedSha,
      appliedAt: new Date().toISOString(),
    }, null, 2),
    "utf8",
  );
  return { status: upgradingPrior ? "upgraded" : "applied", mode, target, originalSha256, patchedSha256: patchedSha };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const result = runPatchCli();
    console.log(`mcp-task-ops: ${result.status}`);
  } catch (err) {
    console.error(`mcp-task-ops: ${err.message}`);
    process.exit(1);
  }
}

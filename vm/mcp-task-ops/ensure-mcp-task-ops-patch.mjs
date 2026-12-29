#!/usr/bin/env node
// Allows Public MCP task tools (paperclip_update_task / paperclip_finish_task) to:
//   1. Edit, update, reassign, reopen, resolve, and close tasks in `in_review` or with a pending
//      review stage (resolving/clearing the review stage instead of rejecting with 403 MCP_REVIEW_REQUIRED).
//   2. Clear stale queued / scheduled_retry runs (e.g. agent_at_capacity) via heartbeat.cancelRun.
//      A RUNNING execution still gets 409 MCP_ACTIVE_EXECUTION: active task ownership is preserved so
//      MCP writes never conflict with an agent that is actively working the task.
//   3. Cancel active runs when setting a task to `cancelled` via MCP.
//   4. Let an agent name another company agent, an active company user, or the board as
//      unblockDescriptor.owner. Membership checks stay; only the self-only 403 is lifted.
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

export function applyPatchText(src) {
  if (isPatchedText(src)) {
    return { changed: false, text: src };
  }
  if (src.includes(MARKER) || src.includes(MARKER_V2)) {
    if (!isV1PatchedText(src) && !src.includes(OLD_UNBLOCK_OWNER)) {
      throw new Error("partial or corrupted patch marker detected");
    }
    if (isV1PatchedText(src)) {
      return { changed: true, text: applyUnblockOwnerPatch(src) };
    }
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
  const text = applyUnblockOwnerPatch(
    src
      .replace(OLD_ASSERT_MCP, NEW_ASSERT_MCP)
      .replaceAll(OLD_BOARD_OVERRIDE, NEW_BOARD_OVERRIDE)
      .replace(OLD_CANCEL_ACTIVE, NEW_CANCEL_ACTIVE),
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

export function isPatchedText(src) {
  return (
    isV1PatchedText(src) &&
    src.includes(NEW_UNBLOCK_OWNER) &&
    !src.includes(OLD_UNBLOCK_OWNER) &&
    !src.includes('throw forbidden("Agents may only name themselves as an unblock owner")')
  );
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
    return { status: "ok", mode, target, sha256: currentSha };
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
    return { status: "already_applied", mode, target, sha256: currentSha };
  }
  const upgradingV1 = isV1PatchedText(src);
  if (!upgradingV1 && !allowUnverifiedSha && currentSha !== KNOWN_LIVE_SHA256) {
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
  if (upgradingV1 && fs.existsSync(recordPath)) {
    const prior = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    backupName = prior.backupFile;
    originalSha256 = prior.originalSha256 || currentSha;
    const backupFile = path.join(backupDir, backupName);
    if (!backupName || !fs.existsSync(backupFile)) {
      throw new Error(`V1 install record is missing its backup; refuse to overwrite ${recordPath}`);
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
  return { status: upgradingV1 ? "upgraded" : "applied", mode, target, originalSha256, patchedSha256: patchedSha };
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

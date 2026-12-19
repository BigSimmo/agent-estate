#!/usr/bin/env node
// Validate X-Paperclip-Run-Id in both routes/issues.js POST /issues/:id/checkout
// (before assertCanAssignTasks, workspace reopen, svc.checkout, and logActivity)
// and services/issues.js checkout() (plus map PG FK violation 23503 to HTTP 400).
// Idempotent; --apply / --check compatible with paperclip.service ExecStartPre.
import fs from "node:fs";
import path from "node:path";
import {
  backupLiveFile,
  isLiveRuntimeTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  serverDistFromRuntime,
} from "./patch-common.mjs";

const PATCH_VERSION = 3;
const MARKER_VALIDATE = "/* PAPERCLIP_CHECKOUT_RUN_ID_VALIDATION_PATCH_V1 */";
const MARKER_FK = "/* PAPERCLIP_CHECKOUT_RUN_ID_FK_CATCH_PATCH_V1 */";
const MARKER_ROUTE_V1 = "/* PAPERCLIP_ROUTE_CHECKOUT_RUN_ID_VALIDATION_PATCH_V1 */";
const MARKER_ROUTE_V2 = "/* PAPERCLIP_ROUTE_CHECKOUT_RUN_ID_VALIDATION_PATCH_V2 */";
const BACKUP_DIR = "/var/lib/paperclip-data/patch-backups/checkout-run-id";

function serviceTarget(runtimeDir) {
  return path.join(serverDistFromRuntime(runtimeDir), "services", "issues.js");
}

function routeTarget(runtimeDir) {
  return path.join(serverDistFromRuntime(runtimeDir), "routes", "issues.js");
}

function hasServiceMarkers(src) {
  return src.includes(MARKER_VALIDATE) && src.includes(MARKER_FK);
}

function hasRouteMarkers(src) {
  return src.includes(MARKER_ROUTE_V2);
}

function applyServicePatch(src) {
  const anchor1 =
`            if (!issueCompany)
                throw notFound("Issue not found");
            await assertAssignableAgent(db, issueCompany.companyId, agentId, {`;

  const anchor2Start =
`            const updated = await db.transaction(async (tx) => {
                await assertAgentInteraction(tx, {`;

  const anchor2End =
`            throw conflict("Issue checkout conflict", {
                issueId: current.id,
                status: current.status,
                assigneeAgentId: current.assigneeAgentId,
                checkoutRunId: current.checkoutRunId,
                executionRunId: current.executionRunId,
            });
        },
        assertCheckoutOwner:`;

  let updated = src;

  if (!updated.includes(MARKER_VALIDATE)) {
    const count1 = updated.split(anchor1).length - 1;
    if (count1 !== 1) {
      return { ok: false, anchor: "checkout.issueCompany", count: count1 };
    }
    const replacement1 =
`            if (!issueCompany)
                throw notFound("Issue not found");
            ${MARKER_VALIDATE}
            if (checkoutRunId !== null && checkoutRunId !== undefined) {
                if (!isUuidLike(checkoutRunId)) {
                    throw new HttpError(400, "Invalid X-Paperclip-Run-Id: must be a valid UUID", {
                        code: "invalid_checkout_run_id",
                        checkoutRunId,
                    });
                }
                const [existingCheckoutRun] = await db
                    .select({ id: heartbeatRuns.id })
                    .from(heartbeatRuns)
                    .where(and(eq(heartbeatRuns.id, checkoutRunId), eq(heartbeatRuns.companyId, issueCompany.companyId)))
                    .limit(1);
                if (!existingCheckoutRun) {
                    throw new HttpError(400, "Invalid X-Paperclip-Run-Id: heartbeat run not found", {
                        code: "checkout_run_not_found",
                        checkoutRunId,
                    });
                }
            }
            await assertAssignableAgent(db, issueCompany.companyId, agentId, {`;
    updated = updated.replace(anchor1, replacement1);
  }

  if (!updated.includes(MARKER_FK)) {
    const cStart = updated.split(anchor2Start).length - 1;
    const cEnd = updated.split(anchor2End).length - 1;
    if (cStart !== 1 || cEnd !== 1) {
      return { ok: false, anchor: "checkout.txWrap", cStart, cEnd };
    }
    updated = updated.replace(
      anchor2Start,
`            ${MARKER_FK}
            try {
            const updated = await db.transaction(async (tx) => {
                await assertAgentInteraction(tx, {`
    );
    updated = updated.replace(
      anchor2End,
`            throw conflict("Issue checkout conflict", {
                issueId: current.id,
                status: current.status,
                assigneeAgentId: current.assigneeAgentId,
                checkoutRunId: current.checkoutRunId,
                executionRunId: current.executionRunId,
            });
            }
            catch (error) {
                if (isForeignKeyViolation(error)) {
                    throw new HttpError(400, "Invalid X-Paperclip-Run-Id: heartbeat run not found", {
                        code: "checkout_run_not_found",
                        checkoutRunId,
                    });
                }
                throw error;
            }
        },
        assertCheckoutOwner:`
    );
  }

  return hasServiceMarkers(updated) ? { ok: true, updated } : { ok: false, anchor: "servicePostCheck" };
}

function applyRoutePatch(src) {
  if (hasRouteMarkers(src)) return { ok: true, updated: src };
  let working = src;
  // Cleanly remove V1 block if present from earlier rollout
  if (working.includes(MARKER_ROUTE_V1)) {
    const v1BlockRe = /\r?\n[ \t]*\/\* PAPERCLIP_ROUTE_CHECKOUT_RUN_ID_VALIDATION_PATCH_V1 \*\/[\s\S]*?\r?\n[ \t]*\}[ \t]*(?=\r?\n[ \t]*if \(req\.body\.expectedStatuses)/;
    if (!v1BlockRe.test(working)) {
      return { ok: false, anchor: "route.stripV1" };
    }
    working = working.replace(v1BlockRe, "");
  }

  const anchor =
`        if (req.actor.type === "agent" &&
            req.actor.agentId !== req.body.agentId) {
            res.status(403).json({ error: "Agent can only checkout as itself" });
            return;
        }
        if (issue.assigneeAgentId !== req.body.agentId) {`;
  const count = working.split(anchor).length - 1;
  if (count !== 1) {
    return { ok: false, anchor: "route.preAssignCheck", count };
  }
  const replacement =
`        if (req.actor.type === "agent" &&
            req.actor.agentId !== req.body.agentId) {
            res.status(403).json({ error: "Agent can only checkout as itself" });
            return;
        }
        ${MARKER_ROUTE_V2}
        const suppliedRunId = req.actor.runId?.trim();
        if (suppliedRunId) {
            if (!isUuidLike(suppliedRunId)) {
                res.status(400).json({ error: "Invalid X-Paperclip-Run-Id: must be a valid UUID", code: "invalid_checkout_run_id" });
                return;
            }
            const [existingActorRun] = await db
                .select({ id: heartbeatRuns.id })
                .from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, suppliedRunId), eq(heartbeatRuns.companyId, issue.companyId)))
                .limit(1);
            if (!existingActorRun) {
                res.status(400).json({ error: "Invalid X-Paperclip-Run-Id: heartbeat run not found", code: "checkout_run_not_found" });
                return;
            }
        }
        if (issue.assigneeAgentId !== req.body.agentId) {`;
  const updated = working.replace(anchor, replacement);
  return hasRouteMarkers(updated) ? { ok: true, updated } : { ok: false, anchor: "routePostCheck" };
}

function ensureFile(filePath, liveDefault, backupPrefix, hasFn, applyFn) {
  if (!fs.existsSync(filePath)) {
    return { ok: false, status: "missing-target", filePath };
  }
  const original = fs.readFileSync(filePath, "utf8");
  if (hasFn(original) && runNodeSyntaxCheck(filePath).ok) {
    return { ok: true, status: "already-patched", filePath };
  }
  const res = applyFn(original);
  if (!res.ok) {
    return { ok: false, status: "upstream-drift", filePath, ...res };
  }
  if (isLiveRuntimeTarget(filePath, liveDefault)) {
    backupLiveFile(filePath, BACKUP_DIR, backupPrefix, original);
  }
  fs.writeFileSync(filePath, res.updated, "utf8");
  const syntax = runNodeSyntaxCheck(filePath);
  if (!syntax.ok) {
    fs.writeFileSync(filePath, original, "utf8");
    return { ok: false, status: "syntax-error-restored", filePath, error: syntax.error };
  }
  return { ok: true, status: "patched", filePath };
}

const { mode, runtimeDir } = parsePatchCliArgs(process.argv.slice(2), serviceTarget);
const svcFile = serviceTarget(runtimeDir);
const rtFile = routeTarget(runtimeDir);

if (mode === "check") {
  for (const [f, hasFn] of [[svcFile, hasServiceMarkers], [rtFile, hasRouteMarkers]]) {
    if (!fs.existsSync(f)) {
      console.error(JSON.stringify({ ok: false, status: "missing", file: f, version: PATCH_VERSION }));
      process.exit(1);
    }
    const src = fs.readFileSync(f, "utf8");
    if (!runNodeSyntaxCheck(f).ok) {
      console.error(JSON.stringify({ ok: false, status: "syntax-error", file: f, version: PATCH_VERSION }));
      process.exit(1);
    }
    if (!hasFn(src)) {
      console.error(JSON.stringify({ ok: false, status: "unpatched", file: f, version: PATCH_VERSION }));
      process.exit(1);
    }
  }
  console.log(JSON.stringify({ ok: true, status: "patched", version: PATCH_VERSION }));
  process.exit(0);
}

const r1 = ensureFile(svcFile, serviceTarget("/home/paperclip/.paperclip/runtime"), "services-issues", hasServiceMarkers, applyServicePatch);
if (!r1.ok) {
  console.error(JSON.stringify({ ...r1, version: PATCH_VERSION }));
  process.exit(2);
}
const r2 = ensureFile(rtFile, routeTarget("/home/paperclip/.paperclip/runtime"), "routes-issues", hasRouteMarkers, applyRoutePatch);
if (!r2.ok) {
  console.error(JSON.stringify({ ...r2, version: PATCH_VERSION }));
  process.exit(2);
}
console.log(JSON.stringify({ ok: true, status: r1.status === "patched" || r2.status === "patched" ? "patched" : "already-patched", version: PATCH_VERSION }));

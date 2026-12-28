import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const VALID_RUN_ID_RE = /^run_[a-f0-9]{32}$/i;
const VALID_PLAN_ID_RE = /^[A-Za-z0-9-]+$/;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

function syncDirectory(dir) {
  // Windows does not support opening directories for fsync via Node. File
  // contents are flushed there as well; the reservation survives process exit.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function cloudDispatchJournal(issue, reviewWake) {
  if (!issue?.id || !issue.companyId) throw new Error("Missing Cloud dispatch identity");
  const role = reviewWake ? "review" : "execution";
  // Do not key by run, assignee, working directory, or status version: any
  // later executor of this issue must see the unresolved execution.
  const key = createHash("sha256").update(JSON.stringify([issue.companyId, issue.id, role])).digest("hex");
  const dir = join(homedir(), ".paperclip", "cloud-dispatch-journal");
  const file = join(dir, `${key}.json`);
  const lockDir = `${file}.lock`;
  // Per-target directory lock (same serialization mechanism as owner-approval.mjs). Bounded wait; fails closed if held.
  const withLock = (fn, timeoutMs = 2000) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) return { locked: false, value: null };
        sleepMs(10);
      }
    }
    try {
      return { locked: true, value: fn() };
    } finally {
      try { rmdirSync(lockDir); } catch { /* ignore */ }
    }
  };
  const readRecord = () => {
    let st;
    try { st = lstatSync(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (!st.isFile()) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const runId = typeof parsed.runId === "string" && VALID_RUN_ID_RE.test(parsed.runId) ? parsed.runId : null;
      const planId = typeof parsed.planId === "string" && VALID_PLAN_ID_RE.test(parsed.planId) ? parsed.planId : null;
      const issueVersion = Number.isSafeInteger(parsed.issueVersion) ? parsed.issueVersion : null;
      const reservationId = typeof parsed.reservationId === "string" && parsed.reservationId.length > 0 ? parsed.reservationId : null;
      return { ...parsed, runId, planId, issueVersion, reservationId };
    } catch {
      return null;
    }
  };
  return {
    occupied() {
      // Even a partial file, directory, or broken symlink is a reservation.
      try { lstatSync(file); return true; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    },
    read: readRecord,
    // How long the reservation has stood, from the file itself, so a partial record still has an age. Null when there is none.
    ageMs(now = Date.now()) {
      try { return now - lstatSync(file).mtimeMs; }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    },
    reserve(transport, planId) {
      const planHash = createHash("sha256").update(planId).digest("hex");
      const reservationId = randomUUID();
      let reservedAt = null;
      const acquired = withLock(() => {
        let fd;
        try { fd = openSync(file, "wx", 0o600); }
        catch (error) { if (error.code === "EEXIST") return false; throw error; }
        reservedAt = new Date().toISOString();
        try {
          // No prompt, credentials, output, receipt body, or raw override values.
          writeFileSync(fd, JSON.stringify({ role, transport,
            planHash,
            reservationId,
            issueVersion: Number.isSafeInteger(issue.statusVersion) ? issue.statusVersion : null,
            reservedAt,
          }) + "\n");
          fsyncSync(fd);
        } finally { closeSync(fd); }
        if (process.platform !== "win32") {
          for (const parent of [dir, dirname(dir), dirname(dirname(dir))]) syncDirectory(parent);
        }
        return true;
      });
      if (!acquired.locked || !acquired.value) return null;
      // Only the process that created the reservation may release it; revalidate exact ownership inside the lock
      // so an older settlement can never unlink a newer reservation (even within the same millisecond).
      const release = () => {
        const res = withLock(() => {
          const current = readRecord();
          if (!current || current.reservationId !== reservationId || current.planHash !== planHash || current.reservedAt !== reservedAt) return false;
          try { unlinkSync(file); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
          syncDirectory(dir);
          return true;
        });
        return res.locked && res.value;
      };
      release.planHash = planHash;
      release.reservedAt = reservedAt;
      release.reservationId = reservationId;
      return release;
    },
    // Persist the accepted Hermes Cloud run_id atomically under the per-target lock so concurrent reconciliation
    // cannot overwrite or clobber a newer reservation. Never stores prompt text, credentials, or reply content.
    recordAccepted(runId, planId = null, expectedPlanHash = null, expectedReservedAt = null, expectedReservationId = null) {
      if (typeof runId !== "string" || !VALID_RUN_ID_RE.test(runId)) return false;
      const cleanPlanId = typeof planId === "string" && VALID_PLAN_ID_RE.test(planId) ? planId : null;
      const res = withLock(() => {
        const current = readRecord();
        if (!current) return false;
        if (expectedPlanHash !== null && expectedPlanHash !== undefined && current.planHash !== expectedPlanHash) return false;
        if (expectedReservedAt !== null && expectedReservedAt !== undefined && current.reservedAt !== expectedReservedAt) return false;
        if (expectedReservationId !== null && expectedReservationId !== undefined && current.reservationId !== expectedReservationId) return false;
        if (current.runId && current.runId !== runId) return false;
        if (current.runId === runId && current.planId === cleanPlanId) return true;
        const next = {
          role: current.role,
          transport: current.transport,
          planHash: current.planHash,
          ...(current.reservationId ? { reservationId: current.reservationId } : {}),
          issueVersion: current.issueVersion,
          reservedAt: current.reservedAt,
          runId,
          ...(cleanPlanId ? { planId: cleanPlanId } : {}),
          acceptedAt: new Date().toISOString(),
        };
        const tmp = join(dir, `.${key}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`);
        let fd;
        try {
          fd = openSync(tmp, "wx", 0o600);
          writeFileSync(fd, JSON.stringify(next) + "\n");
          fsyncSync(fd);
          closeSync(fd);
          fd = undefined;
          renameSync(tmp, file);
          syncDirectory(dir);
          return true;
        } catch {
          if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
          try { unlinkSync(tmp); } catch { /* ignore */ }
          return false;
        }
      });
      return res.locked && res.value;
    },
    // Release a reservation atomically under the per-target lock only after verifying it matches the exact
    // accepted run_id that was settled or handed off.
    releaseAccepted(expectedRunId) {
      if (typeof expectedRunId !== "string" || !VALID_RUN_ID_RE.test(expectedRunId)) return false;
      const res = withLock(() => {
        const current = readRecord();
        if (!current || current.runId !== expectedRunId) return false;
        try { unlinkSync(file); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
        syncDirectory(dir);
        return true;
      });
      return res.locked && res.value;
    },
  };
}

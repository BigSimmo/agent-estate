import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

const VALID_RUN_ID_RE = /^run_[a-f0-9]{32}$/i;
const VALID_PLAN_ID_RE = /^[A-Za-z0-9-]+$/;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ORPHAN_LOCK_GRACE_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const CURRENT_HOSTNAME = hostname();

function isJournalRecordOwnerAlive(record) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  if (record.hostname !== CURRENT_HOSTNAME) return false;
  if (CURRENT_BOOT_ID && record.bootId && record.bootId !== CURRENT_BOOT_ID) return false;
  if (!isProcessAlive(record.pid)) return false;
  if (record.pidStartTime) {
    const currentStartTime = readProcessStartTime(record.pid);
    if (currentStartTime && currentStartTime !== record.pidStartTime) return false;
  }
  return true;
}

function readBootId() {
  if (process.platform !== "linux") return null;
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id || null;
  } catch {
    return null;
  }
}
const CURRENT_BOOT_ID = readBootId();

function sleepMs(ms) {
  Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists under another UID; ESRCH means dead.
    return error?.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      if (/^State:\s*Z\b/m.test(status)) return false;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
    }
  }
  return true;
}

function readJsonFile(path) {
  let st;
  try { st = lstatSync(path); }
  catch { return null; }
  if (!st.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readProcessStartTime(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen < 0) return null;
    // Field 22 (starttime) is index 19 after the closing ')' of comm (field 2).
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}
const CURRENT_PID_START_TIME = readProcessStartTime(process.pid);

function readLockOwner(lockDir) {
  const parsed = readJsonFile(join(lockDir, "owner.json"));
  if (!parsed || typeof parsed.token !== "string" || !parsed.token) return null;
  return {
    pid: Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
    hostname: typeof parsed.hostname === "string" ? parsed.hostname : null,
    bootId: typeof parsed.bootId === "string" ? parsed.bootId : null,
    pidStartTime: typeof parsed.pidStartTime === "string" && /^\d+$/.test(parsed.pidStartTime) ? parsed.pidStartTime : null,
    token: parsed.token,
    acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : null,
    aborted: parsed.aborted === true,
    reclaimed: parsed.reclaimed === true,
  };
}

function isStaleLock(lockDir, st, owner, nowMs, { orphanGraceMs = ORPHAN_LOCK_GRACE_MS, staleLockMs = STALE_LOCK_MS } = {}) {
  const ageMs = nowMs - st.mtimeMs;
  if (!owner) {
    // Empty/corrupt lockDir (e.g., process killed right after mkdirSync or legacy bare lock dir):
    // give a live acquirer a brief grace window to finish writing owner.json before reclaiming.
    return ageMs >= orphanGraceMs;
  }
  if (owner.aborted || (owner.token && existsSync(join(lockDir, `.abort.${owner.token}`)))) return true;
  if (owner.hostname === CURRENT_HOSTNAME) {
    if (CURRENT_BOOT_ID && owner.bootId && owner.bootId !== CURRENT_BOOT_ID) return true;
    if (!isProcessAlive(owner.pid)) return true;
    if (owner.pidStartTime) {
      const currentStartTime = readProcessStartTime(owner.pid);
      if (currentStartTime && currentStartTime !== owner.pidStartTime) return true;
    }
    // Confirmed-live same-host/same-boot owner: never steal its lock solely because of age.
    return false;
  }
  return ageMs >= (owner.reclaimed ? orphanGraceMs : staleLockMs);
}

function removeLockDir(lockDir, tag, expectedIno = 0) {
  if (expectedIno !== 0) {
    try {
      const cur = lstatSync(lockDir);
      if (cur.ino !== 0 && cur.ino !== expectedIno) return false;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  }
  const trash = `${lockDir}.${tag}.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lockDir, trash);
    try { rmSync(trash, { recursive: true, force: true }); } catch { /* ignore */ }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    if (expectedIno !== 0) {
      try {
        const cur = lstatSync(lockDir);
        if (cur.ino !== 0 && cur.ino !== expectedIno) return false;
      } catch {
        return false;
      }
    }
    try {
      rmSync(lockDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

const RECLAIM_NAME_RE = /^\.reclaim(?:\.(\d+))?$/;

function listReclaimMarkers(lockDir) {
  let names;
  try { names = readdirSync(lockDir); }
  catch { return null; }
  const nameSet = new Set(names);
  const out = [];
  for (const name of names) {
    const m = RECLAIM_NAME_RE.exec(name);
    if (!m) continue;
    const seq = m[1] === undefined ? 0 : Number(m[1]);
    if (Number.isSafeInteger(seq)) {
      out.push({ seq, name, done: nameSet.has(`${name}.done`) });
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function hasActiveReclaimMarker(lockDir) {
  const markers = listReclaimMarkers(lockDir);
  return markers !== null && markers.some((m) => !m.done);
}

function isReclaimMarkerDead(owner, stat, nowMs, recGraceMs) {
  if (owner?.hostname === CURRENT_HOSTNAME) {
    if (CURRENT_BOOT_ID && owner.bootId && owner.bootId !== CURRENT_BOOT_ID) return true;
    if (!isProcessAlive(owner.pid)) return true;
    if (owner.pidStartTime) {
      const currentStartTime = readProcessStartTime(owner.pid);
      return Boolean(currentStartTime && currentStartTime !== owner.pidStartTime);
    }
    return false;
  }
  return (nowMs - stat.mtimeMs) >= recGraceMs;
}

function tryRecoverStaleLock(lockDir, nowMs, lockOpts = {}) {
  let beforeStat;
  try { beforeStat = lstatSync(lockDir); }
  catch { return false; }
  if (!beforeStat.isDirectory()) return false;
  const beforeOwner = readLockOwner(lockDir);
  if (!isStaleLock(lockDir, beforeStat, beforeOwner, nowMs, lockOpts)) return false;

  // Monotonic write-once .reclaim.<seq> protocol: markers are never unlinked or overwritten in place.
  const markers = listReclaimMarkers(lockDir);
  if (markers === null) return false;
  const recGraceMs = lockOpts.orphanGraceMs ?? ORPHAN_LOCK_GRACE_MS;
  let targetSeq = 0;
  let reclaimName = ".reclaim";
  if (markers.length > 0) {
    // Check EVERY unfinished marker (not only the tail) so a higher-sequence .done marker from a
    // delayed prior-generation reclaimer can never mask an earlier, still-live reclaimer.
    for (const marker of markers) {
      if (marker.done) continue;
      const markerPath = join(lockDir, marker.name);
      try {
        const recStat = lstatSync(markerPath);
        const recOwner = readJsonFile(markerPath);
        if (!isReclaimMarkerDead(recOwner, recStat, nowMs, recGraceMs)) {
          return false;
        }
      } catch {
        return false;
      }
    }
    targetSeq = markers[markers.length - 1].seq + 1;
    reclaimName = `.reclaim.${targetSeq}`;
  }

  const reclaimFile = join(lockDir, reclaimName);
  const reclaimDoneFile = `${reclaimFile}.done`;
  const reclaimToken = randomUUID();
  const markReclaimDone = () => {
    try {
      const dfd = openSync(reclaimDoneFile, "wx", 0o600);
      try { writeFileSync(dfd, reclaimToken + "\n"); }
      finally { try { closeSync(dfd); } catch { /* ignore */ } }
    } catch { /* ignore */ }
  };

  if (typeof lockOpts.onBeforeReclaimLink === "function") {
    lockOpts.onBeforeReclaimLink({ lockDir, reclaimFile, targetSeq, reclaimToken });
  }

  const reclaimTmp = `${lockDir}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let reclaimTmpFd;
  try {
    // Stage the full .reclaim payload outside lockDir and publish via atomic linkSync so
    // .reclaim never exists as an empty 0-byte file inside lockDir.
    reclaimTmpFd = openSync(reclaimTmp, "wx", 0o600);
    writeFileSync(reclaimTmpFd, JSON.stringify({
      pid: process.pid,
      hostname: CURRENT_HOSTNAME,
      bootId: CURRENT_BOOT_ID,
      pidStartTime: CURRENT_PID_START_TIME,
      token: reclaimToken,
    }) + "\n");
  } finally {
    if (reclaimTmpFd !== undefined) {
      try { closeSync(reclaimTmpFd); } catch { /* ignore */ }
    }
  }

  let reclaimIno = 0;
  try {
    try {
      linkSync(reclaimTmp, reclaimFile);
      reclaimIno = lstatSync(reclaimFile).ino;
    } catch {
      return false;
    }
  } finally {
    try { unlinkSync(reclaimTmp); } catch { /* ignore */ }
  }
  if (typeof lockOpts.onAfterReclaimOpen === "function") {
    lockOpts.onAfterReclaimOpen({ lockDir, reclaimFile, targetSeq, reclaimToken });
  }

  // Re-verify lockDir identity, monotonic reclaim ownership, and owner after winning .reclaim.<seq>.
  // Use beforeStat for mtime because creating .reclaim inside lockDir updates lockDir's own mtime.
  let afterStat;
  let reclaimAfterStat;
  try {
    afterStat = lstatSync(lockDir);
    reclaimAfterStat = lstatSync(reclaimFile);
  } catch { return false; }
  const afterMarkers = listReclaimMarkers(lockDir);
  const latestAfter = afterMarkers && afterMarkers.length > 0 ? afterMarkers[afterMarkers.length - 1] : null;
  const afterReclaim = readJsonFile(reclaimFile);
  const afterOwner = readLockOwner(lockDir);
  const sameInode = beforeStat.ino === 0 || afterStat.ino === 0 || beforeStat.ino === afterStat.ino;
  const sameReclaimInode = reclaimIno === 0 || reclaimAfterStat.ino === 0 || reclaimIno === reclaimAfterStat.ino;
  const isHighestReclaim = Boolean(latestAfter && latestAfter.seq === targetSeq && !latestAfter.done);
  const sameReclaimToken = afterReclaim?.token === reclaimToken;
  const sameToken = (beforeOwner?.token ?? null) === (afterOwner?.token ?? null);
  if (!sameInode || !sameReclaimInode || !isHighestReclaim || !sameReclaimToken || !sameToken || !isStaleLock(lockDir, beforeStat, afterOwner, Date.now(), lockOpts) || (readLockOwner(lockDir)?.token ?? null) !== (afterOwner?.token ?? null)) {
    if (sameReclaimInode && sameReclaimToken) markReclaimDone();
    return false;
  }
  if (!afterOwner) {
    // Claim owner.json exclusively before deleting an ownerless lock directory so an acquirer
    // that paused right after mkdirSync cannot publish owner.json and enter fn() concurrently.
    // If an empty/corrupt owner.json already exists on disk (crash between openSync and writeFileSync),
    // only treat it as abandoned after orphanGraceMs has elapsed.
    const ownerFile = join(lockDir, "owner.json");
    let existingOwnerStat = null;
    try { existingOwnerStat = lstatSync(ownerFile); }
    catch (statErr) {
      if (statErr?.code !== "ENOENT") {
        if (statErr?.code === "ENOTDIR") return false;
        throw statErr;
      }
    }
    if (existingOwnerStat) {
      const graceMs = lockOpts.orphanGraceMs ?? ORPHAN_LOCK_GRACE_MS;
      if ((Date.now() - existingOwnerStat.mtimeMs) < graceMs) {
        markReclaimDone();
        return false;
      }
    } else {
      let sentinelFd;
      try {
        sentinelFd = openSync(ownerFile, "wx", 0o600);
      } catch (claimErr) {
        if (claimErr?.code === "EEXIST") {
          markReclaimDone();
          return false;
        }
        if (claimErr?.code === "ENOENT" || claimErr?.code === "ENOTDIR") {
          return false;
        }
        throw claimErr;
      }
      try {
        // Use pid: 0 so if this recoverer crashes before removeLockDir, the sentinel is immediately stale.
        writeFileSync(sentinelFd, JSON.stringify({
          pid: 0,
          hostname: CURRENT_HOSTNAME,
          bootId: CURRENT_BOOT_ID,
          token: reclaimToken,
          reclaimed: true,
        }) + "\n");
      } finally {
        try { closeSync(sentinelFd); } catch { /* ignore */ }
      }
    }
  }
  const finalMarkers = listReclaimMarkers(lockDir);
  const finalLatest = finalMarkers && finalMarkers.length > 0 ? finalMarkers[finalMarkers.length - 1] : null;
  if (!finalLatest || finalLatest.seq !== targetSeq || finalLatest.done || readJsonFile(reclaimFile)?.token !== reclaimToken) {
    return false;
  }
  return removeLockDir(lockDir, "stale", beforeStat.ino);
}

function syncDirectory(dir) {
  // Windows does not support opening directories for fsync via Node. File
  // contents are flushed there as well; the reservation survives process exit.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function cloudDispatchJournal(issue, reviewWake, lockOpts = {}) {
  if (!issue?.id || !issue.companyId) throw new Error("Missing Cloud dispatch identity");
  const role = reviewWake ? "review" : "execution";
  // Do not key by run, assignee, working directory, or status version: any
  // later executor of this issue must see the unresolved execution.
  const key = createHash("sha256").update(JSON.stringify([issue.companyId, issue.id, role])).digest("hex");
  const dir = join(homedir(), ".paperclip", "cloud-dispatch-journal");
  const file = join(dir, `${key}.json`);
  const lockDir = `${file}.lock`;
  const ownerFile = join(lockDir, "owner.json");
  // Per-target directory lock with owner/PID/boot metadata for crash recovery. Bounded wait; fails closed if held live.
  const withLock = (fn, timeoutMs = lockOpts.timeoutMs ?? 2000) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const token = randomUUID();
    let ownerWritten = false;
    let createdIno = 0;
    const deadline = Date.now() + timeoutMs;
    const sameCreatedLock = () => {
      let st;
      try { st = lstatSync(lockDir); }
      catch { return false; }
      if (!st.isDirectory()) return false;
      return createdIno === 0 || st.ino === 0 || st.ino === createdIno;
    };
    while (true) {
      let createdHere = false;
      let lostLock = false;
      createdIno = 0;
      ownerWritten = false;
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        createdHere = true;
        const createdStat = lstatSync(lockDir);
        createdIno = createdStat.ino;
        if (typeof lockOpts.onAfterMkdir === "function") {
          lockOpts.onAfterMkdir({ lockDir, ownerFile, createdStat, token });
        }
        // Verify lockDir identity before creating owner.json so a stalled acquirer can never
        // overwrite or delete a live contender's lockDir/owner.json.
        if (!sameCreatedLock() || hasActiveReclaimMarker(lockDir)) {
          lostLock = true;
        } else {
          let ownerFd;
          try {
            ownerFd = openSync(ownerFile, "wx", 0o600);
          } catch (openErr) {
            if (openErr?.code === "EEXIST" || openErr?.code === "ENOENT" || openErr?.code === "ENOTDIR") {
              lostLock = true;
            } else {
              throw openErr;
            }
          }
          if (!lostLock) {
            if (typeof lockOpts.onAfterOwnerOpen === "function") {
              lockOpts.onAfterOwnerOpen({ lockDir, ownerFile, token });
            }
            try {
              writeFileSync(ownerFd, JSON.stringify({
                pid: process.pid,
                hostname: CURRENT_HOSTNAME,
                bootId: CURRENT_BOOT_ID,
                pidStartTime: CURRENT_PID_START_TIME,
                token,
                acquiredAt: new Date().toISOString(),
              }) + "\n");
            } finally {
              try { closeSync(ownerFd); } catch { /* ignore */ }
            }
            if (!sameCreatedLock() || hasActiveReclaimMarker(lockDir) || readLockOwner(lockDir)?.token !== token) {
              if (sameCreatedLock() && readLockOwner(lockDir)?.token === token) {
                if (typeof lockOpts.onBeforeAbortOwnerCleanup === "function") {
                  lockOpts.onBeforeAbortOwnerCleanup({ lockDir, ownerFile, token });
                }
                // Publish an immutable token-scoped abort marker (never unlinkSync(ownerFile) by path)
                // so a delayed acquirer whose lockDir was replaced can never unlink a successor's owner.json.
                if (sameCreatedLock()) {
                  try {
                    const afd = openSync(join(lockDir, `.abort.${token}`), "wx", 0o600);
                    try { writeFileSync(afd, "1\n"); }
                    finally { try { closeSync(afd); } catch { /* ignore */ } }
                  } catch { /* ignore */ }
                }
              }
              lostLock = true;
            } else {
              ownerWritten = true;
            }
          }
        }
        if (lostLock) {
          if (Date.now() >= deadline) return { locked: false, value: null };
          sleepMs(10);
          continue;
        }
        break;
      } catch (error) {
        if (createdHere) {
          if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
            if (Date.now() >= deadline) return { locked: false, value: null };
            sleepMs(10);
            continue;
          }
          const currentOwner = readLockOwner(lockDir);
          if (sameCreatedLock() && (!currentOwner || currentOwner.token === token)) {
            removeLockDir(lockDir, "abort", createdIno);
          }
          throw error;
        }
        if (error.code !== "EEXIST") throw error;
        if (tryRecoverStaleLock(lockDir, Date.now(), lockOpts)) continue;
        if (Date.now() >= deadline) return { locked: false, value: null };
        sleepMs(10);
      }
    }
    try {
      return { locked: true, value: fn() };
    } finally {
      const currentOwner = readLockOwner(lockDir);
      if (sameCreatedLock() && (ownerWritten ? currentOwner?.token === token : !currentOwner)) {
        removeLockDir(lockDir, "rel", createdIno);
      }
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
      const mentionWake = parsed.mentionWake === true;
      const seat = typeof parsed.seat === "string" && parsed.seat.trim().length > 0 ? parsed.seat.trim() : null;
      const pid = Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
      const hostname = typeof parsed.hostname === "string" ? parsed.hostname : null;
      const bootId = typeof parsed.bootId === "string" ? parsed.bootId : null;
      const pidStartTime = typeof parsed.pidStartTime === "string" && /^\d+$/.test(parsed.pidStartTime) ? parsed.pidStartTime : null;
      return { ...parsed, runId, planId, issueVersion, reservationId, mentionWake, seat, pid, hostname, bootId, pidStartTime };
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
    // How long the reservation has stood, preserving original age across recordAccepted/claimAccepted rewrites.
    ageMs(now = Date.now()) {
      try {
        const fileAge = now - lstatSync(file).mtimeMs;
        const rec = readRecord();
        const reservedAtMs = rec?.reservedAt ? Date.parse(rec.reservedAt) : NaN;
        return Number.isFinite(reservedAtMs) ? Math.max(fileAge, now - reservedAtMs) : fileAge;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    reserve(transport, planId, mentionWake = false) {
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
            ...(mentionWake ? { mentionWake: true } : {}),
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
    recordAccepted(runId, planId = null, expectedPlanHash = null, expectedReservedAt = null, expectedReservationId = null, expectedSeat = null) {
      if (typeof runId !== "string" || !VALID_RUN_ID_RE.test(runId)) return false;
      const cleanPlanId = typeof planId === "string" && VALID_PLAN_ID_RE.test(planId) ? planId : null;
      const cleanSeat = typeof expectedSeat === "string" && expectedSeat.trim().length > 0 ? expectedSeat.trim() : null;
      const res = withLock(() => {
        const current = readRecord();
        if (!current) return false;
        if (expectedPlanHash !== null && expectedPlanHash !== undefined && current.planHash !== expectedPlanHash) return false;
        if (expectedReservedAt !== null && expectedReservedAt !== undefined && current.reservedAt !== expectedReservedAt) return false;
        if (expectedReservationId !== null && expectedReservationId !== undefined && current.reservationId !== expectedReservationId) return false;
        if (current.runId && current.runId !== runId) return false;
        if (current.runId === runId && current.planId === cleanPlanId && (!cleanSeat || current.seat === cleanSeat) &&
            current.pid === process.pid && current.hostname === CURRENT_HOSTNAME &&
            (!CURRENT_BOOT_ID || !current.bootId || current.bootId === CURRENT_BOOT_ID) &&
            (!CURRENT_PID_START_TIME || !current.pidStartTime || current.pidStartTime === CURRENT_PID_START_TIME)) return true;
        const next = {
          role: current.role,
          transport: current.transport,
          ...(current.mentionWake ? { mentionWake: true } : {}),
          ...((cleanSeat ?? current.seat) ? { seat: cleanSeat ?? current.seat } : {}),
          planHash: current.planHash,
          ...(current.reservationId ? { reservationId: current.reservationId } : {}),
          issueVersion: current.issueVersion,
          reservedAt: current.reservedAt,
          runId,
          ...(cleanPlanId ? { planId: cleanPlanId } : {}),
          pid: process.pid,
          hostname: CURRENT_HOSTNAME,
          ...(CURRENT_BOOT_ID ? { bootId: CURRENT_BOOT_ID } : {}),
          ...(CURRENT_PID_START_TIME ? { pidStartTime: CURRENT_PID_START_TIME } : {}),
          acceptedAt: new Date().toISOString(),
        };
        const beforeStat = lstatSync(file);
        const tmp = join(dir, `.${key}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`);
        let fd;
        try {
          fd = openSync(tmp, "wx", 0o600);
          writeFileSync(fd, JSON.stringify(next) + "\n");
          fsyncSync(fd);
          try { futimesSync(fd, beforeStat.atime, beforeStat.mtime); } catch { /* ignore */ }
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
    // Claim exclusive reconciliation ownership for an accepted run when no live dispatcher holds it.
    claimAccepted(expectedRunId) {
      if (typeof expectedRunId !== "string" || !VALID_RUN_ID_RE.test(expectedRunId)) return false;
      const res = withLock(() => {
        const current = readRecord();
        if (!current || current.runId !== expectedRunId) return false;
        if (current.pid === process.pid && current.hostname === CURRENT_HOSTNAME &&
            (!CURRENT_BOOT_ID || !current.bootId || current.bootId === CURRENT_BOOT_ID) &&
            (!CURRENT_PID_START_TIME || !current.pidStartTime || current.pidStartTime === CURRENT_PID_START_TIME)) {
          return true;
        }
        if (isJournalRecordOwnerAlive(current)) return false;
        const next = {
          ...current,
          pid: process.pid,
          hostname: CURRENT_HOSTNAME,
          ...(CURRENT_BOOT_ID ? { bootId: CURRENT_BOOT_ID } : {}),
          ...(CURRENT_PID_START_TIME ? { pidStartTime: CURRENT_PID_START_TIME } : {}),
          claimedAt: new Date().toISOString(),
        };
        const beforeStat = lstatSync(file);
        const tmp = join(dir, `.${key}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`);
        let fd;
        try {
          fd = openSync(tmp, "wx", 0o600);
          writeFileSync(fd, JSON.stringify(next) + "\n");
          fsyncSync(fd);
          try { futimesSync(fd, beforeStat.atime, beforeStat.mtime); } catch { /* ignore */ }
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
        const sameProcess = current.pid === process.pid && current.hostname === CURRENT_HOSTNAME &&
          (!CURRENT_BOOT_ID || !current.bootId || current.bootId === CURRENT_BOOT_ID) &&
          (!CURRENT_PID_START_TIME || !current.pidStartTime || current.pidStartTime === CURRENT_PID_START_TIME);
        if (current.pid && !sameProcess && isJournalRecordOwnerAlive(current)) return false;
        try { unlinkSync(file); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
        syncDirectory(dir);
        return true;
      });
      return res.locked && res.value;
    },
  };
}

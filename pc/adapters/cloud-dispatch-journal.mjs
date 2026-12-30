import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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
  return {
    occupied() {
      // Even a partial file, directory, or broken symlink is a reservation.
      try { lstatSync(file); return true; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    },
    // How long the reservation has stood, from the file itself, so a partial record still has an age. Null when there is none.
    ageMs(now = Date.now()) {
      try { return now - lstatSync(file).mtimeMs; }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    },
    reserve(transport, planId) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      let fd;
      try { fd = openSync(file, "wx", 0o600); }
      catch (error) { if (error.code === "EEXIST") return null; throw error; }
      try {
        // No prompt, credentials, output, receipt body, or raw override values.
        writeFileSync(fd, JSON.stringify({ role, transport,
          planHash: createHash("sha256").update(planId).digest("hex"),
          issueVersion: Number.isSafeInteger(issue.statusVersion) ? issue.statusVersion : null,
          reservedAt: new Date().toISOString(),
        }) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (process.platform !== "win32") {
        for (const parent of [dir, dirname(dir), dirname(dirname(dir))]) syncDirectory(parent);
      }
      // Only the process that created the reservation may release it. Neither
      // lease expiry nor another wake may infer that nothing was submitted.
      return () => { unlinkSync(file); syncDirectory(dir); };
    },
    // A later wake may settle a reservation whose sender can no longer be alive, so a retry is not blocked forever.
    settle() {
      try { unlinkSync(file); syncDirectory(dir); return true; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    },
  };
}

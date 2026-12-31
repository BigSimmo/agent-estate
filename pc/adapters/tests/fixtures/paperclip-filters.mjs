// Importing this turns both Paperclip filter switches on for this test process and the processes it starts, so a test of
// a run adapter's guard does not depend on the host's own switch file. setPaperclipFilters changes them mid-test.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-filters-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

let count = 0;
export function setPaperclipFilters({ secret, privacy }) {
  // A new file each time: the reader caches a path for up to 250 ms.
  const file = path.join(dir, `switches-${count += 1}.json`);
  writeFileSync(file, JSON.stringify({ paperclip_secret_filter: secret, paperclip_privacy_filter: privacy }));
  process.env.JOSH_FILTER_SWITCHES_PATH = file;
}
setPaperclipFilters({ secret: true, privacy: true });

// Made-up text of each kind the guards refuse, joined here so no scanner reads it as real.
export const FILTER_SAMPLES = [
  ["secret", "Token " + "pcp" + "_example_secret_123456"],
  ["secret", "ghp_" + "A1b2".repeat(9)],
  ["privacy", "Medicare 2123 45678 1 expiry 09/28"],
  ["privacy", "UMRN A1234567 for Jane Citizen"],
];

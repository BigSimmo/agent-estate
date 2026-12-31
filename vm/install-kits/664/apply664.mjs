// node apply664.mjs <live file>          shows what would change
// node apply664.mjs <live file> --write  backs up to <file>.bak-664, then patches. Refuses if any anchor isn't found exactly once.
import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto";
const [file, flag] = process.argv.slice(2); const name = path.basename(file);
const EDITS = {
  "paperclip-agent-error-recover.mjs": [
    ["export const PROBE_STALE_MS = 2 * HOUR_MS;", "export const PROBE_STALE_MS = 5 * HOUR_MS; // inside the 6 h work-eligibility limit"],
    ["export const PROBE_EVERY_MS = 2 * HOUR_MS;", "export const PROBE_EVERY_MS = 5 * HOUR_MS;"]],
  "paperclip-sweeper.mjs": [
    ["\\b(?:http|status(?: code)?)\\s*[:=]?\\s*429\\b/i;", "\\b(?:http|status(?: code)?)\\s*[:=]?\\s*(?:429\\b|402 payment required\\b)|\\busage balance (?:is )?exhausted\\b/i;"]],
  "run-grok.mjs": [
    ['import { taskDeadlineNote } from "./run-budget.mjs";', 'import { taskDeadlineNote } from "./run-budget.mjs";\nimport { grokOutOfUsage } from "./grok-usage.mjs";'],
    ["  let reported = true;", "  const outOfUsage = grokOutOfUsage(res);\n  let reported = true;"],
    ['      effectiveExitCode === 0 && !res.timedOut ? "done" : undefined,', '      outOfUsage ? "blocked" : effectiveExitCode === 0 && !res.timedOut ? "done" : undefined,'],
    ["{ wakeReason: brief.wakeReason, needsStatedDone: true }", '{ wakeReason: brief.wakeReason, needsStatedDone: true,\n        ...(outOfUsage ? { unblockAction: "Grok has run out of usage. Move the task back to todo when its usage returns, or give it to another agent." } : {}) }']],
}[name];
// The PC runs an older run-grok (20 Dec), without run-budget: same behaviour, different anchors.
const OLD_GROK = [
  ['import { switchboardModel } from "./model-switchboard.mjs";', 'import { switchboardModel } from "./model-switchboard.mjs";\nimport { grokOutOfUsage } from "./grok-usage.mjs";'],
  ["  let reported = true;", "  const outOfUsage = grokOutOfUsage(res);\n  let reported = true;"],
  ['      effectiveExitCode === 0 && !res.timedOut ? "done" : undefined,\n      { wakeReason: brief.wakeReason },', '      outOfUsage ? "blocked" : effectiveExitCode === 0 && !res.timedOut ? "done" : undefined,\n      { wakeReason: brief.wakeReason,\n        ...(outOfUsage ? { unblockAction: "Grok has run out of usage. Move the task back to todo when its usage returns, or give it to another agent." } : {}) },'],
];
if (!EDITS) throw new Error(`no edits for ${name}`);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const raw = fs.readFileSync(file, "utf8"); const crlf = raw.includes("\r\n"); let text = raw.replace(/\r\n/g, "\n");
for (const [from, to] of name === "run-grok.mjs" && !text.includes("./run-budget.mjs") ? OLD_GROK : EDITS) {
  const n = text.split(from).length - 1; if (n !== 1) { console.error(`REFUSED: anchor found ${n} times: ${from.slice(0, 70)}`); process.exit(2); }
  text = text.replace(from, () => to);
}
const out = crlf ? text.replace(/\n/g, "\r\n") : text;
console.log(`${name} before ${sha(raw)} after ${sha(out)}`);
if (flag === "--write") {
  if (fs.existsSync(`${file}.bak-664`)) { console.error("REFUSED: .bak-664 already exists"); process.exit(3); }
  fs.copyFileSync(file, `${file}.bak-664`); fs.writeFileSync(file, out); console.log("written; undo: copy .bak-664 back");
}

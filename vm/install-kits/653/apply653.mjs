// Usage: node apply653.mjs <file> [--write]. Works on the LIVE file. Prints SHA-256 before and after. Refuses if any
// anchor isn't found exactly once, or the change is already in. --write saves <file>.bak-653 first, then replaces the file.
import { readFileSync, writeFileSync, copyFileSync, renameSync, existsSync, mkdtempSync } from "node:fs";
import { createHash } from "node:crypto"; import { basename, join, dirname } from "node:path"; import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const [file, flag] = process.argv.slice(2); const name = basename(file); const raw = readFileSync(file, "utf8");
const sha = (t) => createHash("sha256").update(t).digest("hex"); const crlf = raw.includes("\r\n"); let s = raw.replace(/\r\n/g, "\n");
const has = (a) => s.split(a).length - 1;
const swap = (a, b) => { if (has(a) !== 1) throw new Error(`${name}: anchor found ${has(a)} times: ${a.slice(0, 70)}`); s = s.replace(a, () => b); };
const part = (n) => readFileSync(join(here, n), "utf8");
if (/reviewVerdict|MISSED_CHECKS_LIMIT|historyRead/.test(s)) { console.log(`${name}: already changed, sha ${sha(raw)}`); process.exit(3); }
if (name === "paperclip-completion-evidence.mjs") {
  swap("export const isNonFinalEvidence = text => isNonFinalResult(text) || saysUnfinished(text);\n", "export const isNonFinalEvidence = text => isNonFinalResult(text) || saysUnfinished(text);\n" + part("verdict-block.txt"));
  swap("  if (typeof text !== 'string' || !text || isNonFinalEvidence(text)) return;\n", "  if (typeof text !== 'string' || !text) return;\n  if (isNonFinalEvidence(text) && !(issue && reviewVerdict(text, issue) === 'CHANGES')) return;\n");
} else if (name === "paperclip-run-helper.mjs") {
  swap("isNonFinalResult, PROOF_LINE } = await import(", "isNonFinalResult, reviewVerdict, PROOF_LINE } = await import(");
  swap("export { isNonFinalEvidence };", "export { isNonFinalEvidence, reviewVerdict };");
} else if (name === "run-hermes-cloud.mjs") {
  swap("  isNonFinalEvidence,\n", "  isNonFinalEvidence,\n  reviewVerdict,\n");
  swap("export function statedOutcome(reply) {", "export function statedOutcome(reply, issue) {");
  swap('  return notDone || isNonFinalEvidence(String(reply)) ? "unclear" : first;', '  // A finished review that asks for changes is done, though its findings read like unfinished work.\n  const findings = !notDone && issue && reviewVerdict(String(reply), issue) === "CHANGES";\n  return notDone || (!findings && isNonFinalEvidence(String(reply))) ? "unclear" : first;');
  swap("useApi ? statedOutcome(reply) : undefined", "useApi ? statedOutcome(reply, brief.issue) : undefined");
} else if (name === "run-openclaw.mjs") {
  swap("export function classifyRewait(res) {", part("missed-block.txt") + "export function classifyRewait(res) {");
  const t = "    recordTelemetry(waitRes, `openclaw-${target}`, { outcome: `rewait_${kind}` });\n"; swap(t, t + part("missed-call.txt"));
} else if (name === "openclaw-dpapi-task.py") {
  const note = "        # Tells the wrapper whether this wait really saw the run, or only failed to read it.\n        extra[\"historyRead\"] = history_ok or bool(last_window)\n";
  const judge = "        # Only judge the run from a successful, fresh read; on a failed read stay pending.\n";
  if (!has("        history_ok = history is not None\n")) {
    swap("    if started_at:\n        # Re-attach only: before", "    extra = {}\n    if started_at:\n        # Re-attach only: before");
    swap("        if scoped_history(poll, session_key) is not None:\n            last = select_new(", "        history_ok = scoped_history(poll, session_key) is not None\n        if history_ok:\n            last = select_new(");
    swap("**progress_marker(last_window)}, 1,", "**progress_marker(last_window), **extra}, 1,");
  }
  swap(judge, note + judge);
} else throw new Error("not one of the five files: " + name);
const out = crlf ? s.replace(/\n/g, "\r\n") : s;
console.log(`${name}: before ${sha(raw)} after ${sha(out)}${crlf ? " (crlf)" : ""}`);
if (flag === "--write") { const bak = file + ".bak-653"; if (existsSync(bak)) throw new Error("backup exists: " + bak); copyFileSync(file, bak); writeFileSync(file, out); console.log("written; undo: put back " + bak); }

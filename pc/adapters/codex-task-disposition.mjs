import { completionProof, isAckOnlyIssue, parseStatedEnding } from "./paperclip-run-helper.mjs";

export function codexTaskDisposition({ stdout, exitCode, timedOut }, issue) {
  if (exitCode !== 0 || timedOut) return undefined;

  const lines = String(stdout ?? "").trim().split(/\r?\n/);
  const statusLine = /^Status:[ \t]*(done|in_progress|blocked|in_review)[ \t]*$/i;
  const status = lines[0].match(statusLine)?.[1].toLowerCase();
  if (!status || status === "in_progress" || lines.slice(1).some((line) => statusLine.test(line))) {
    return undefined;
  }
  if (status === "done" && !completionProof(stdout, issue)) return undefined;
  return status;
}

export function adapterTaskDisposition({ stdout, exitCode, timedOut }, issue) {
  if (exitCode !== 0 || timedOut) return undefined;
  if (isAckOnlyIssue(issue)) return "done";

  const { ending, conflict } = parseStatedEnding(stdout);
  if (conflict) return undefined;
  if (!ending) return "done";
  return ending.status === "in_progress" ? undefined : ending.status;
}

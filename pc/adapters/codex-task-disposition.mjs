import { completionProof } from "./paperclip-run-helper.mjs";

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

export function adapterTaskDisposition({ stdout, exitCode, timedOut }, _issue) {
  if (exitCode !== 0 || timedOut) return undefined;

  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "done";

  const statusLine = /^Status:[ \t]*(done|in_progress|blocked|in_review)[ \t]*$/i;
  const firstMatch = lines[0].match(statusLine);
  if (firstMatch) {
    if (lines.slice(1).some((line) => statusLine.test(line))) {
      return undefined;
    }
    const status = firstMatch[1].toLowerCase();
    return status === "in_progress" ? undefined : status;
  }

  if (!lines[0].startsWith("```")) {
    const cleanedFirst = lines[0].replace(/[*_`]+/g, "").trim();
    if (/^(?:status|outcome)\s*:\s*blocked\b/i.test(cleanedFirst)) {
      return "blocked";
    }
  }

  return "done";
}

import { ownsActiveIssue, paperclipFetch, setIssueMonitor } from "./paperclip-run-helper.mjs";

// A dated refusal is known before any work starts. A mid-turn allowance
// pause has a checkpoint and must stay on the normal reporting path.
export async function monitorWeeklyRefusal(issue, reset, fetchImpl = paperclipFetch, now = Date.now()) {
  if (!reset?.endsWith("Z") || !issue?.id) return false;
  const delay = Date.parse(reset) - now;
  if (!(delay > 0 && delay <= 8 * 86400000)) return false;
  const eligible = current => current?.id === issue.id && ownsActiveIssue(current) &&
    !current.executionPolicy?.monitor && !current.monitorNextCheckAt;
  if (!eligible(issue)) return false;
  const notes = "Claude CLI weekly limit. Recheck the same assignment after " + reset;
  const seconds = Math.ceil(delay / 1000);
  const wait = await setIssueMonitor(issue.id, null, seconds, {
    fetchImpl, now, notes, stillCurrent: eligible, comparePolicy: true,
  });
  if (!wait.ok && !wait.reason?.startsWith("patch_http_")) return false;
  // Reconcile even a lost PATCH response. Never send a second PATCH here.
  const saved = await fetchImpl("/issues/" + encodeURIComponent(issue.id));
  const due = saved.body?.monitorNextCheckAt ?? saved.body?.executionPolicy?.monitor?.nextCheckAt;
  return saved.ok && saved.body?.id === issue.id && saved.body.assigneeAgentId === issue.assigneeAgentId &&
    saved.body.status === "in_progress" && saved.body.executionPolicy?.monitor?.notes === notes &&
    Date.parse(due) === now + seconds * 1000;
}

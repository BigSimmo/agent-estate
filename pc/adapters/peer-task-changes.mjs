// Lets an agent with no Paperclip tools of its own (OpenClaw) change another agent's ordinary task. Josh, 31 Dec 2026 23:33 AWST:
// "ensure any agent can edit any other agents tasks easily". It writes one line in its reply; the adapter makes the change with
// the run's own Paperclip identity, so the guard proxy judges it like any other agent's write. No key goes to the agent.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agentTaskOpsAllowed, checkFreezeMarker, hasExternalSensitiveContent, ownerClosesOnly, paperclipFetch } from "./paperclip-run-helper.mjs";

// The guard proxy's own checks, from the server's services folder (the second path is this repository). Without them no change is made.
const GUARD = ["../../services/paperclip-ops-common.mjs", "../../vm/services/paperclip-ops-common.mjs"].map((path) => new URL(path, import.meta.url));
let guard;
const loadGuard = () => guard ??= (async () => {
  const url = GUARD.find((one) => existsSync(fileURLToPath(one)));
  const checks = url ? await import(url) : {};
  return ["doubtMarks", "ownerClosesOnly", "takenFromOwner"].every((name) => typeof checks[name] === "function") ? checks : null;
})().catch(() => null);

const WAITS_ON_JOSH = /\b(wait\w*|needs?|ask\w*|awaiting|pending|held|holds?|blocked)\b[^.!?\n]{0,40}\b(josh|owner)\b|\b(josh|owner)\b[^.!?\n]{0,40}\b(decid\w*|approv\w*|only|must|needs? to|has to|to (do|close|check|confirm|sign))\b/i;
/** Why a person, not an agent, decides this task, or null. Stricter than the guard, which lets agents tidy tasks marked for Josh. */
export function personHolds(target, activity, checks) {
  if (!checks) return "the check for tasks that wait on a person isn't available here";
  if (target.assigneeUserId) return "that task is assigned to a person";
  if (target.status === "in_review") return "that task is in review";
  const owner = target.unblockDescriptor?.owner;
  if (target.unblockDescriptor && !owner?.agentId) return "that task waits on a person";
  // Ordinary words in a description ("owner", "approve") don't count by themselves; words that say it waits on Josh do.
  if (checks.ownerClosesOnly(target) || checks.doubtMarks(target).some((mark) => !mark.startsWith("description=")) ||
      WAITS_ON_JOSH.test(`${target.title ?? ""}\n${target.description ?? ""}`)) return "that task is private, clinical or waiting on Josh";
  if (!Array.isArray(activity)) return "the task's history couldn't be read";
  return checks.takenFromOwner(target, activity) ? "that task was taken from a person" : null;
}

const LINE = /^TASK-CHANGE:\s+([A-Z]{2,10}-\d{1,7})\s+(\{.*\})\s*$/gm;
const STATUSES = new Set(["backlog", "todo", "done", "cancelled"]);
const PRIORITIES = new Set(["critical", "high", "medium", "low"]);
const FIELDS = new Set(["status", "priority", "assignee", "comment"]);
export const MAX_TASK_CHANGES = 5;

export const TASK_CHANGE_NOTE = "To change a different Paperclip task that this job names, put one line per task in your reply and the adapter "
  + "makes the change as you: TASK-CHANGE: JOSA-123 {\"status\":\"done\",\"priority\":\"low\",\"assignee\":\"codex\",\"comment\":\"why\"} "
  + "Use only the fields you need; status is backlog, todo, done or cancelled. The outcome is added under your reply, so don't look for a key or another route. "
  + "If those changes are the whole job, also write the line CHANGES-ARE-THE-JOB and end with Status: done: the adapter reads each change back, "
  + "adds the proof itself and keeps your job open if any was not made, so don't say that one is still to come. ";

// The agent can't see its own changes land, so it used to leave a finished job open (JOSA-2517). The adapter did see them: when
// the agent says they are the whole job and every one was read back, this is that proof. Otherwise the ordinary rules apply.
/** The reply without code blocks: a line shown there is an example or a quote, not an instruction. */
export function withoutQuotes(text) {
  let fence = null;
  return String(text ?? "").replace(/\r\n?/g, "\n").split("\n").filter((line) => {
    const mark = line.match(/^[\s>*+-]*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      return false;
    }
    if (mark) fence = mark[1];
    return !mark;
  }).join("\n").replace(/<(pre|code|blockquote)\b[\s\S]*?(<\/\1>|$)|<!--[\s\S]*?(-->|$)/gi, "");
}
const WHOLE_JOB = /^CHANGES-ARE-THE-JOB[ \t\r]*$/m;
export function changesProof(reply, { lines, failed }, now = new Date()) {
  if (failed || !lines.length || !WHOLE_JOB.test(withoutQuotes(reply))) return "";
  return `[PROOF] command=paperclip-task-change targets=${lines.map((line) => line.split(":")[0]).join(",")} exit_code=0 verified_at=${now.toISOString()} scope=assignment`;
}

const VERB = /\b(clos\w*|cancel\w*|chang\w*|edit\w*|updat\w*|set|mov\w*|hand\w*|giv\w*|assign\w*|reassign\w*|reopen\w*|finish\w*|complet\w*|mark\w*|put|rais\w*|lower\w*|comment\w*|priorit\w*|status|done)\b/i;
const NOT = /\b(don['\u2018\u2019]?t|do not|not|never|no|without|except\w*|exclud\w*|leav\w*|skip\w*|avoid\w*|ignor\w*|untouched|unchanged|alone|keep|can['\u2018\u2019]?t|cannot|rather than|instead of|other than|read[- ]only|only read)\b/i;
const NOTHING_AT_ALL = /\b(don['\u2018\u2019]?t|do not|never|must not)\s+(chang\w*|edit|updat\w*|clos\w*|touch|modify)\s+(any|anything|a|other|another)\b(?!\s+(else|other))|\b(chang\w*|edit|updat\w*|clos\w*|touch|modify)\s+nothing\b(?!\s+else)|\bread[- ]only\b/i;
/**
 * Why this job doesn't ask for a change to that task, or null. Some sentence must name the task with a word for a change, and
 * no sentence that names it may say to leave something alone. In doubt it refuses. A line ending in ":" covers the list below it.
 */
export function notAsked(job, identifier) {
  const id = new RegExp(`(^|[^A-Z0-9-])${identifier}(?![0-9])`, "i");
  const text = withoutQuotes([job?.title, job?.description, job?.wakeComment].map((part) => part ?? "").join("\n\n"));
  if (String(job?.kvLabels?.read_only ?? "").toLowerCase() === "true" || NOTHING_AT_ALL.test(text)) return "this job says to change nothing";
  const parts = [];
  let heading = "";
  for (const line of text.split("\n")) {
    if (!line.trim()) { heading = ""; continue; }
    for (const part of line.split(/(?<=[.!?;])\s+/)) parts.push(`${heading} ${part}`);
    if (/:\s*$/.test(line)) heading = line;
  }
  const naming = parts.map((part, at) => ({ part, next: parts[at + 1] ?? "" })).filter(({ part }) => id.test(part));
  if (!naming.length) return "this job doesn't name that task";
  const left = ({ part, next }) => NOT.test(part) || (NOT.test(next) && /\b(it|that|this|them|those|these|either|both|one)\b/i.test(next));
  if (naming.some(left)) return "this job may say to leave that task alone";
  return naming.some(({ part }) => VERB.test(part)) ? null : "this job names that task but doesn't ask for a change to it";
}
// The comment that woke this run is part of the job (as in the brief). Other comments are not, nor is one the agent wrote itself.
async function wakeComment(job, fetchImpl, env) {
  const id = String(env.PAPERCLIP_WAKE_COMMENT_ID ?? "").trim();
  if (!id) return "";
  const res = await fetchImpl(`/issues/${encodeURIComponent(job.id)}/comments/${encodeURIComponent(id)}`).catch(() => null);
  const woke = res?.body?.comment ?? res?.body;
  const own = [woke?.derivedAuthorAgentId, woke?.authorAgentId].includes(job.assigneeAgentId);
  return res?.ok && woke?.id === id && (!woke.issueId || woke.issueId === job.id) && !own ? String(woke.body ?? "") : "";
}
const refusal = (res) => String(res?.body?.message || res?.body?.error || "no answer").replace(/\s+/g, " ").slice(0, 300);

async function applyOne(identifier, json, { job, fetchImpl, checks }) {
  let want;
  try { want = JSON.parse(json); } catch { return "not made: the line isn't valid JSON"; }
  const keys = Object.keys(want);
  if (!keys.length || keys.some((key) => !FIELDS.has(key) || typeof want[key] !== "string")) return "not made: only status, priority, assignee and comment can be set";
  if (want.status && !STATUSES.has(want.status)) return "not made: status must be backlog, todo, done or cancelled";
  if (want.priority && !PRIORITIES.has(want.priority)) return "not made: unknown priority";
  if (want.comment && hasExternalSensitiveContent(want.comment).blocked) return "not made: the comment looks private";
  if (identifier.toUpperCase() === String(job.identifier ?? "").toUpperCase()) return "not made: that is this job's own task";
  const unasked = notAsked(job, identifier);
  if (unasked) return `not made: ${unasked}`;
  const read = await fetchImpl(`/issues/${encodeURIComponent(identifier)}`);
  const target = read?.body?.issue ?? read?.body;
  if (!read?.ok || !target?.id || String(target.identifier ?? "").toUpperCase() !== identifier.toUpperCase()) return "not made: the task couldn't be read";
  if (target.id === job.id || (job.companyId && target.companyId !== job.companyId)) return "not made: wrong task";
  if (target.visibility === "private" || ownerClosesOnly(target)) return "not made: that task is private, clinical or waiting on Josh";
  // A question or approval still open on the task is waiting on a person. 404 means this server has no such list.
  for (const [list, open] of [["interactions", ["pending"]], ["approvals", ["pending", "revision_requested"]]]) {
    const res = await fetchImpl(`/issues/${encodeURIComponent(target.id)}/${list}`);
    if (res?.status === 404) continue;
    if (!res?.ok || !Array.isArray(res.body)) return `not made: the task's ${list} couldn't be read`;
    if (res.body.some((item) => open.includes(item?.status))) return "not made: that task waits on a person's answer";
  }
  const history = await fetchImpl(`/issues/${encodeURIComponent(target.id)}/activity`);
  const held = personHolds(target, history?.ok ? history.body?.activity ?? history.body : null, await checks());
  if (held) return `not made: ${held}`;
  if (target.status === "in_progress" || target.executionRunId || target.checkoutRunId) return "not made: another agent is working on it now";
  const { assignee, ...body } = want;
  if (assignee) {
    const list = await fetchImpl(`/companies/${encodeURIComponent(target.companyId)}/agents`);
    const agents = (Array.isArray(list?.body) ? list.body : list?.body?.agents ?? []).filter((a) => String(a?.name ?? "").toLowerCase() === assignee.toLowerCase());
    if (agents.length !== 1) return "not made: no single agent has that name";
    body.assigneeAgentId = agents[0].id;
  }
  const route = `/issues/${encodeURIComponent(target.id)}`;
  const saved = await fetchImpl(route, { method: "PATCH", body });
  // No answer doesn't mean no save, so look before saying either way.
  if (!saved?.ok && saved?.status !== 0) return `refused by Paperclip (${saved?.status}): ${refusal(saved)}`;
  const after = await fetchImpl(route);
  const now = after?.body?.issue ?? after?.body;
  const kept = after?.ok && ["status", "priority", "assigneeAgentId"].every((key) => body[key] === undefined || now?.[key] === body[key]);
  if (!kept || (!saved?.ok && body.comment)) return "not confirmed: check the task before trying again";
  return null;
}

// Returns { lines, failed }. Nothing is sent when the reply has no TASK-CHANGE line.
export async function applyTaskChanges(reply, { job, fetchImpl = paperclipFetch, frozen = () => checkFreezeMarker().frozen, env = process.env, checks = loadGuard } = {}) {
  const wanted = [...withoutQuotes(reply).matchAll(LINE)];
  // The job may have been cancelled, finished or given to someone else while the agent was answering.
  const mine = wanted.length && job?.id ? await fetchImpl(`/issues/${encodeURIComponent(job.id)}`).catch(() => null) : null;
  const jobNow = mine?.body?.issue ?? mine?.body;
  const current = mine?.ok && jobNow?.id === job.id && jobNow.assigneeAgentId === job.assigneeAgentId && !["done", "cancelled"].includes(jobNow.status);
  const asked = current ? { ...job, wakeComment: await wakeComment(job, fetchImpl, env) } : job;
  const lines = [];
  let failed = false;
  const seen = new Set();
  for (const [, identifier, json] of wanted) {
    let why;
    if (seen.has(identifier)) why = "not made: one line per task";
    else if (seen.size >= MAX_TASK_CHANGES) why = `not made: at most ${MAX_TASK_CHANGES} tasks per reply`;
    else if (!job?.id || !agentTaskOpsAllowed(env)) why = "not made: task changes are switched off here";
    else if (!current) why = "not made: this job is no longer this agent's open task";
    else if (frozen()) why = "not made: the emergency stop is on";
    else why = await applyOne(identifier, json, { job: asked, fetchImpl, checks }).catch(() => "not confirmed: check the task before trying again");
    seen.add(identifier);
    if (why) failed = true;
    lines.push(`${identifier}: ${why ?? "changed"}`);
  }
  return { lines, failed };
}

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
  return ["clinicalOrPrivateMarks", "doubtMarks", "ownerClosesOnly", "takenFromOwner"].every((name) => typeof checks[name] === "function") ? checks : null;
})().catch(() => null);

const JOSH_DECIDES = /\b(wait\w*|needs?|ask\w*|awaiting|pending|held|holds?|blocked)\b[^.!?\n]{0,40}\b(josh|owner)\b|\b(josh|owner)\b[^.!?\n]{0,40}\b(decid\w*|answer\w*|approv\w*|only|must|needs? to|has to|to (do|close|check|confirm|sign))\b/i;
const ON_HOLD = /\b(on hold|hold(ing)? (until|for)|(wait\w*|await\w*|paus\w*|park\w*) (on|for|until)|sign(ed)?[- ]?off|do not (close|touch|change)|don['\u2018\u2019]?t (close|touch|change))\b/i;
const HOLD_WORD = /(^|[^a-z])(paus\w*|human|person|people|user|manual\w*|wait\w*|await\w*|pending|block\w*|freez\w*|frozen|lock\w*|keep|touch|dont|do[^a-z]not|needs?|park\w*|stop\w*)([^a-z]|$)/i;
/** Why a person, not an agent, decides this task, or null. Stricter than the guard, which lets agents tidy tasks marked for Josh. */
export function personHolds(target, activity, checks) {
  if (!checks) return "the check for tasks that wait on a person isn't available here";
  if (target.assigneeUserId) return "that task is assigned to a person";
  if (target.status === "in_review") return "that task is in review";
  const block = target.unblockDescriptor;
  if (block && (!block.owner?.agentId || block.owner.userId || /\b(josh|owner|person|human|user|approv\w*|sign\w*|decid\w*|decision|answer\w*)\b/i.test(JSON.stringify(block.action ?? "")))) return "that task waits on a person";
  const kv = Object.entries(target.kvLabels ?? {}).map(([key, value]) => `${key} ${value}`);
  if ([...(target.labels ?? []).map((label) => String(label?.name ?? label)), ...kv].some((mark) => HOLD_WORD.test(mark.replace(/_/g, " ")))) return "that task is marked as held or waiting";
  // Ordinary words in a description ("owner", "approve") don't count by themselves; words that say it waits on Josh do.
  if (checks.ownerClosesOnly(target) || checks.clinicalOrPrivateMarks(target).length || checks.doubtMarks(target).some((mark) => !mark.startsWith("description=")) ||
      [JOSH_DECIDES, ON_HOLD].some((words) => words.test(`${target.title ?? ""}\n${target.description ?? ""}`))) return "that task is private, clinical or waiting on Josh";
  if (!Array.isArray(activity)) return "the task's history couldn't be read";
  return checks.takenFromOwner(target, activity) ? "that task was taken from a person" : null;
}

const LINE = /^TASK-CHANGE:.*$/gm;
const PARTS = /^TASK-CHANGE:[ \t]+([A-Z]{2,10}-\d{1,7})[ \t]+(\{.*\})[ \t]*$/;
const STATUSES = new Set(["backlog", "todo", "done", "cancelled"]);
const PRIORITIES = new Set(["critical", "high", "medium", "low"]);
const FIELDS = new Set(["status", "priority", "assignee", "comment"]);
export const MAX_TASK_CHANGES = 5;

export const TASK_CHANGE_NOTE = "To change a different Paperclip task that this job plainly asks you to change, put one line per task in your reply and the adapter "
  + "makes the change as you: TASK-CHANGE: JOSA-123 {\"status\":\"done\",\"priority\":\"low\",\"assignee\":\"codex\",\"comment\":\"why\"} "
  + "Put these lines first, before any code block or quote. Use only the fields you need; status is backlog, todo, done or cancelled. The outcome is added under your reply, so don't look for a key or another route. "
  + "If those changes are the whole job, also write the line CHANGES-ARE-THE-JOB and end with Status: done: the adapter reads each change back, "
  + "adds the proof itself and keeps your job open if any was not made, so don't say that one is still to come. ";

// The agent can't see its own changes land, so it used to leave a finished job open (JOSA-2517). The adapter did see them: when
// the agent says they are the whole job and every one was read back, this is that proof. Otherwise the ordinary rules apply.
/**
 * The text that is surely the writer's own instruction. Nothing after the first code block, HTML quote or comment counts, because
 * where a block ends can be unclear, and a line quoted with ">" takes the lines under it along, up to the next empty line.
 */
export function ownWords(text) {
  const plain = String(text ?? "").replace(/\r\n/g, "\n").replace(/[\r\u2028\u2029\v\f\u0085]/g, " ");
  const kept = [];
  let quoted = false;
  for (const line of plain.split("\n")) {
    if (/`{3}|~{3}|<\s*(pre|code|blockquote|q|details)\b|<!--/i.test(line)) break;
    quoted = line.trim() !== "" && (quoted || /^[\s*+-]*>/.test(line));
    if (!quoted) kept.push(line);
  }
  return kept.join("\n");
}
const WHOLE_JOB = /^CHANGES-ARE-THE-JOB[ \t\r]*$/m;
export function changesProof(reply, { lines, failed }, now = new Date()) {
  // Every TASK-CHANGE in the reply must have been carried out, including any that was quoted or badly written.
  const written = String(reply ?? "").match(/TASK-CHANGE:/g)?.length ?? 0;
  if (failed || !lines.length || written !== lines.length || !WHOLE_JOB.test(ownWords(reply))) return "";
  return `[PROOF] command=paperclip-task-change targets=${lines.map((line) => line.split(":")[0]).join(",")} exit_code=0 verified_at=${now.toISOString()} scope=assignment`;
}

const ID = "[A-Z]{2,10}-\\d{1,7}";
const IDS = `${ID}(?:(?:,? and |, ?| ?& ?)${ID})*`;
const WORD = "[a-z0-9-]{1,40}";
// The whole sentence must be one of these. Free English can't be read safely, so anything else needs the MAY-CHANGE line.
const ASKS = [`(?:close|cancel|reopen|finish|complete|resolve) ${IDS}(?: as (?:done|finished|cancelled|a duplicate))?`,
  `(?:hand|give|assign|reassign|move) ${IDS}(?: over)? to ${WORD}`, `(?:set|mark|move|change|put) ${IDS} (?:to|as|in|back to) (?:backlog|to-?do|done|cancelled)`,
  `(?:set|change|raise|lower) (?:the )?priority of ${IDS} to (?:critical|high|medium|low)`, `(?:comment on|add a comment to) ${IDS}`]
  .map((ask) => new RegExp(`^(?:please )?${ask}$`, "i"));
const MAY = new RegExp(`^MAY-CHANGE:[ \\t]*(${IDS})[ \\t]*$`, "gm");
const NOT = /n['\u2018\u2019]t\b|\b(not|dont|never|no|nor|without|unless|until|except\w*|exclud\w*|but|leav\w*|skip\w*|avoid\w*|ignor\w*|stays?|untouched|unchanged|alone|keep\w*|cannot|cant|instead|rather|other than|only)\b/i;
/**
 * Why this job doesn't plainly ask for a change to that task, or null. Either a line of its own says "MAY-CHANGE: JOSA-20, JOSA-21",
 * or a whole sentence is a plain request such as "Close JOSA-20." in a job with no word for leaving something alone.
 */
export function notAsked(job, identifier) {
  const has = (text) => new RegExp(`(^|[^A-Z0-9-])${identifier}(?![0-9])`, "i").test(text);
  const text = [job?.title, job?.description, job?.wakeComment].map(ownWords).join("\n\n");
  const how = `add a line to the job: MAY-CHANGE: ${identifier}`;
  if (!has(text)) return "this job doesn't name that task";
  if (String(job?.kvLabels?.read_only ?? "").toLowerCase() === "true") return "this job is read only";
  const may = [...text.matchAll(MAY)].some(([, ids]) => has(ids));
  const rest = text.replace(MAY, "\n");
  if (may) {
    // Joined up, so a sentence that runs over a line break is still read as one.
    const against = rest.replace(/\s+/g, " ").split(/(?<=[.!?])\s/).some((part) => has(part) && NOT.test(part));
    return against ? "this job may also say to leave that task alone" : null;
  }
  if (NOT.test(rest)) return `this job says to leave something alone, so it must name the task plainly; ${how}`;
  const sentences = rest.split(/\n|(?<=[.!?;])\s+/).map((part) => part.trim().replace(/[.!]$/, "").replace(/\s+/g, " ")).filter(Boolean);
  const naming = sentences.filter(has);
  return naming.every((part) => ASKS.some((ask) => ask.test(part))) ? null : `this job doesn't plainly ask for that change; ${how}`;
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
  if (!want || typeof want !== "object") return "not made: the line isn't valid JSON";
  const keys = Object.keys(want);
  if (!keys.length || keys.some((key) => !FIELDS.has(key) || typeof want[key] !== "string" || !want[key].trim())) return "not made: only status, priority, assignee and comment can be set";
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
  // A question or approval still open on the task is waiting on a person.
  for (const [list, open] of [["interactions", ["pending"]], ["approvals", ["pending", "revision_requested"]]]) {
    const res = await fetchImpl(`/issues/${encodeURIComponent(target.id)}/${list}`);
    if (!res?.ok || !Array.isArray(res.body)) return `not made: the task's ${list} couldn't be read`;
    if (res.body.some((item) => open.includes(item?.status))) return "not made: that task waits on a person's answer";
  }
  const history = await fetchImpl(`/issues/${encodeURIComponent(target.id)}/activity`);
  const held = personHolds(target, history?.ok ? history.body : null, await checks());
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
  // Someone may have changed it while it was being checked.
  const again = await fetchImpl(route);
  const latest = again?.body?.issue ?? again?.body;
  if (!again?.ok || latest?.id !== target.id || JSON.stringify(latest) !== JSON.stringify(target)) return "not made: the task changed while it was being checked";
  const saved = await fetchImpl(route, { method: "PATCH", body });
  // No answer doesn't mean no save, so look before saying either way.
  if (!saved?.ok && saved?.status >= 400 && saved.status < 500) return `refused by Paperclip (${saved?.status}): ${refusal(saved)}`;
  const after = await fetchImpl(route);
  const now = after?.body?.issue ?? after?.body;
  const kept = after?.ok && ["status", "priority", "assigneeAgentId"].every((key) => body[key] === undefined || now?.[key] === body[key]);
  if (!kept || (!saved?.ok && body.comment)) return "not confirmed: check the task before trying again";
  return null;
}

// Returns { lines, failed }. Nothing is sent when the reply has no TASK-CHANGE line.
export async function applyTaskChanges(reply, { job, fetchImpl = paperclipFetch, frozen = () => checkFreezeMarker().frozen, env = process.env, checks = loadGuard } = {}) {
  const wanted = [...ownWords(reply).matchAll(LINE)].map(([line]) => PARTS.exec(line) ?? [line, null, null]);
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
    if (!identifier) why = "not made: the line isn't in the right form";
    else if (seen.has(identifier)) why = "not made: one line per task";
    else if (seen.size >= MAX_TASK_CHANGES) why = `not made: at most ${MAX_TASK_CHANGES} tasks per reply`;
    else if (!job?.id || !agentTaskOpsAllowed(env)) why = "not made: task changes are switched off here";
    else if (!current) why = "not made: this job is no longer this agent's open task";
    else if (frozen()) why = "not made: the emergency stop is on";
    else why = await applyOne(identifier, json, { job: asked, fetchImpl, checks }).catch(() => "not confirmed: check the task before trying again");
    if (identifier) seen.add(identifier);
    if (why) failed = true;
    lines.push(`${identifier ?? "TASK-CHANGE"}: ${why ?? "changed"}`);
  }
  return { lines, failed };
}

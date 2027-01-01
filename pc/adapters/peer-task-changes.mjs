// Lets an agent with no Paperclip tools of its own (OpenClaw) change another agent's ordinary task. Josh, 31 Dec 2026 23:33 AWST:
// "ensure any agent can edit any other agents tasks easily". It writes one line in its reply; the adapter makes the change with
// the run's own Paperclip identity, so the guard proxy judges it like any other agent's write. No key goes to the agent.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as helper from "./paperclip-run-helper.mjs";

const { agentTaskOpsAllowed, checkFreezeMarker, ownerClosesOnly, paperclipFetch } = helper;

// The guard proxy's own checks, from the server's services folder, this repository, or a copy beside this file (the PC). Without them no change is made.
const GUARD = ["../../services/paperclip-ops-common.mjs", "../../vm/services/paperclip-ops-common.mjs", "./paperclip-ops-common.mjs"].map((path) => new URL(path, import.meta.url));
let guard;
const loadGuard = () => guard ??= (async () => {
  const url = GUARD.find((one) => existsSync(fileURLToPath(one)));
  const checks = url ? await import(url) : {};
  return ["clinicalOrPrivateMarks", "doubtMarks", "ownerClosesOnly", "takenFromOwner"].every((name) => typeof checks[name] === "function") ? checks : null;
})().catch(() => null);

/**
 * Whether a comment looks private. The server's run helper has this scan only as hasSensitiveContent, where it is always on; in
 * newer copies that name can be switched off, so hasExternalSensitiveContent is used when it exists. Either way the scan must
 * first catch a made-up patient number and a made-up key, or no comment is posted.
 */
export function looksPrivate(text, source = helper) {
  const scan = source.hasExternalSensitiveContent ?? source.hasSensitiveContent;
  const made = [["Patient Jane Citizen UMRN ", "A1", "234567"], ["sk-", "ant-", "api03-", "x".repeat(40)]].map((parts) => parts.join(""));
  return typeof scan !== "function" || !made.every((sample) => scan(sample)?.blocked === true) || scan(text)?.blocked !== false;
}
const JOSH_DECIDES = /\b(wait\w*|needs?|ask\w*|awaiting|pending|held|holds?|blocked)\b[^.!?\n]{0,40}\b(josh|owner)\b|\b(josh|owner)\b[^.!?\n]{0,40}\b(decid\w*|answer\w*|approv\w*|only|must|needs? to|has to|to (do|close|check|confirm|sign))\b/i;
const ON_HOLD = /\b(awaiting|private|confidential|patients?|do not share|on hold|hold(ing)? (until|for)|(wait\w*|await\w*|paus\w*|park\w*) (on|for|until)|sign(ed)?[- ]?off|do not (close|touch|change)|don['\u2018\u2019]?t (close|touch|change))\b/i;
const HOLD_WORD = /(^|[^a-z])(paus\w*|human|person|people|user|manual\w*|wait\w*|await\w*|pending|block\w*|freez\w*|frozen|lock\w*|keep|touch|dont|do[^a-z]not|needs?|park\w*|stop\w*)([^a-z]|$)/i;
const HOLD_TITLE = /^\W*(hold|keep|stop|leave)\b|\b(await\w*|pending|paused?|blocked|frozen|parked|held|on hold|waiting|private|do[- ]?not|don['\u2018\u2019]?t|leave|decides?|question for|your call)\b|\bneeds? [^.!?]*\b(person|human|someone|answer|decision|reply|yes|approval|sign\w*)\b/i;
/** Marks that say only true or false; for these, "false" means the task isn't held. */
const YES_NO = /^(on_?)?(hold|held|paused?|blocked|frozen|parked|waiting|private|clinical)$/i;
/** Why a person, not an agent, decides this task, or null. Stricter than the guard, which lets agents tidy tasks marked for Josh. */
export function personHolds(target, activity, checks) {
  if (!checks) return "the check for tasks that wait on a person isn't available here";
  if (target.assigneeUserId) return "that task is assigned to a person";
  if (target.status === "in_review") return "that task is in review";
  if (/"userId":\s*"/.test(JSON.stringify(target.executionState ?? ""))) return "that task waits on a person";
  const block = target.unblockDescriptor;
  if (block && (!block.owner?.agentId || block.owner.userId || /\b(josh|owner|person|human|user|approv\w*|sign\w*|decid\w*|decision|answer\w*|reply|his|her|their|someone)\b/i.test(JSON.stringify(block.action ?? "")))) return "that task waits on a person";
  const pairs = [target.kvLabels, target.metadata].flatMap((set) => Object.entries(set ?? {}))
    .filter(([key, value]) => key !== "keep_going" && (!YES_NO.test(key) || !["", "false", "0", "no", "none", "null"].includes(String(value ?? "").trim().toLowerCase())))
    .map(([key, value]) => `${key} ${typeof value === "object" ? JSON.stringify(value) : value}`);
  const marks = [...(target.labels ?? []).map((label) => String(label?.name ?? label)), ...pairs];
  if (HOLD_TITLE.test(target.title ?? "") || marks.some((mark) => HOLD_WORD.test(mark.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ")))) return "that task is marked as held or waiting";
  // Ordinary words in a description ("owner", "approve") don't count by themselves; words that say it waits on Josh do.
  if (checks.ownerClosesOnly(target) || checks.clinicalOrPrivateMarks(target).length || checks.doubtMarks(target).some((mark) => !mark.startsWith("description=")) ||
      [JOSH_DECIDES, ON_HOLD].some((words) => words.test(`${target.title ?? ""}\n${target.description ?? ""}`))) return "that task is private, clinical or waiting on Josh";
  if (!Array.isArray(activity)) return "the task's history couldn't be read";
  return checks.takenFromOwner(target, activity) ? "that task was taken from a person" : null;
}

const PARTS = /^TASK-CHANGE:[ \t]+([A-Z]{2,10}-\d{1,7})[ \t]+(\{.*\})[ \t]*$/;
const STATUSES = new Set(["backlog", "todo", "done", "cancelled"]);
const PRIORITIES = new Set(["critical", "high", "medium", "low"]);
const FIELDS = new Set(["status", "priority", "assignee", "comment"]);
export const MAX_TASK_CHANGES = 5;

export const TASK_CHANGE_NOTE = "To change a different Paperclip task that this job asks you to change, put one line per task in your reply and the adapter "
  + "makes the change as you: TASK-CHANGE: JOSA-123 {\"status\":\"done\",\"priority\":\"low\",\"assignee\":\"codex\",\"comment\":\"why\"} "
  + "They must be the very first lines of your reply, before anything else. Use only the fields you need; status is backlog, todo, done or cancelled. The outcome is added under your reply, so don't look for a key or another route. "
  + "If those changes are the whole job, also write the line CHANGES-ARE-THE-JOB and end with Status: done: the adapter reads each change back, "
  + "adds the proof itself and keeps your job open if any was not made, so don't say that one is still to come. ";

// The agent can't see its own changes land, so it used to leave a finished job open (JOSA-2517). The adapter did see them: when
// the agent says they are the whole job and every one was read back, this is that proof. Otherwise the ordinary rules apply.
const plainLines = (text) => String(text ?? "").replace(/\r\n/g, "\n").replace(/[\r\u2028\u2029\v\f\u0085]/g, " ").split("\n");
/** The TASK-CHANGE lines at the very top of the reply. Further down, a line could be a quote or an example, so none counts. */
export function topLines(reply) {
  const lines = plainLines(reply).filter((line) => line.trim());
  const end = lines.findIndex((line) => !line.startsWith("TASK-CHANGE:"));
  return end < 0 ? lines : lines.slice(0, end);
}
const written = (reply) => String(reply ?? "").match(/TASK-CHANGE\s*:/gi)?.length ?? 0;
const WHOLE_JOB = /^CHANGES-ARE-THE-JOB[ \t\r]*$/m;
export function changesProof(reply, { lines, failed }, now = new Date()) {
  // Every TASK-CHANGE in the reply must have been carried out, including any that was quoted or badly written.
  if (failed || !lines.length || written(reply) !== lines.length || !WHOLE_JOB.test(String(reply ?? ""))) return "";
  return `[PROOF] command=paperclip-task-change targets=${lines.map((line) => line.split(":")[0]).join(",")} exit_code=0 verified_at=${now.toISOString()} scope=assignment`;
}

const ID = "[A-Z]{2,10}-\\d{1,7}";
const IDS = `${ID}(?:(?:,? and |, ?| ?& ?)${ID})*`;
const WORD = "[a-z0-9-]{1,40}";
// Free English can't be read safely. A job made only of sentences like these is plain; any other needs the MAY-CHANGE line.
const ASKS = [`(?:close|cancel|reopen|finish|complete|resolve) ${IDS}(?: as (?:done|finished|cancelled|a duplicate))?`,
  `(?:hand|give|assign|reassign|move) ${IDS}(?: over)? to ${WORD}`, `(?:set|mark|move|change|put) ${IDS} (?:to|as|in|back to) (?:backlog|to-?do|done|cancelled)`,
  `(?:set|change|raise|lower) (?:the )?priority of ${IDS} to (?:critical|high|medium|low)`, `(?:comment on|add a comment to) ${IDS}`]
  .map((ask) => new RegExp(`^(?:please )?${ask}(?:,? (?:and|then|and then) report back)?$`, "i"));
const MAY = new RegExp(`^MAY-CHANGE:[ \\t]*(${IDS})[ \\t]*$`);
const NOT = /n['\u2018\u2019]t\b|\b(not|dont|never|no|nothing|none|nor|without|unless|until|except\w*|exclud\w*|but|leav\w*|skip\w*|avoid\w*|ignor\w*|stays?|untouched|unchanged|alone|keep\w*|cannot|cant|instead|rather|only|hands off|stop|wait\w*|ask\w*|if|once|after|before|first|whether|when)\b/i;
const ASK_JOSH = /\b(ask|check with|wait for|confirm with|tell)\b[^.!?]{0,40}\b(josh|owner|me)\b|\b(josh|owner)\b[^.!?]{0,40}\b(first|before|agrees?|says|approv\w*|decid\w*)\b/i;
const AGAINST = /\b(nothing|read[- ]only|dry run|josh\w*|owner\w*|not yet|(will|should|must|to) (handle|do|close|decide|sort)|refrain\w*|hold|held|paus\w*|cancel (that|this|it|the (request|change|job))|off[- ]limits|call\w* off|scrap\w*|forget|revok\w*|withdr[ae]w\w*|for now)\b/i;
const CHANGE = /\b(chang\w*|clos\w*|touch\w*|edit\w*|alter\w*|modif\w*|updat\w*|mov\w*|cancel\w*|reopen\w*|reassign\w*|tasks?)\b(?! else)/i;
const ALL_OF_IT = /\b(it|this|that|them|those|these|both|either|any|anything|all|tasks?)\b(?! else)/i;
const FINE = /^(?:change nothing else|(?:please )?go ahead|then finish(?: this task)?|(?:then )?report back(?: when (?:it is |it's )?done)?|(?:it is|it's|they are|they're) (?:no longer needed|finished|done|out of date|duplicates?|a duplicate)|thanks?|thank you)$/i;
const sentences = (line) => line.split(/(?<=[.!?;])\s+/).map((part) => part.trim().replace(/[.!]$/, "").replace(/\s+/g, " ")).filter(Boolean);
/**
 * Why this job doesn't ask for a change to that task, or null. Either the description or the waking comment opens with
 * "MAY-CHANGE: JOSA-20, JOSA-21" and nothing in the job speaks against it, or the job is made only of plain requests such as "Close JOSA-20."
 */
export function notAsked(job, identifier) {
  const has = (text) => new RegExp(`(^|[^A-Z0-9-])${identifier}(?![0-9])`, "i").test(text);
  const how = `put this line first in the job: MAY-CHANGE: ${identifier}`;
  const plain = (part) => FINE.test(part) || ASKS.some((ask) => ask.test(part));
  if (String(job?.kvLabels?.read_only ?? "").toLowerCase() === "true") return "this job is read only";
  // Only lines at the very top can allow a change: further down, one could be a quote or an example.
  const [title, description, woke] = [job?.title, job?.description, job?.wakeComment].map((text) => {
    const lines = plainLines(text);
    const end = lines.findIndex((line) => line.trim() && !MAY.test(line)); // blank lines at the top don't matter
    const rest = end < 0 ? [] : lines.slice(end);
    // Read line by line, and joined up, so a sentence that runs over a line break is still read as one.
    return { allows: (end < 0 ? lines : lines.slice(0, end)).some((line) => has(MAY.exec(line)?.[1] ?? "")),
      lines: rest.flatMap(sentences), joined: sentences(rest.join(" ").replace(/[>*#`]/g, " ").replace(/\s+/g, " ")) };
  });
  if (![title, description, woke].some((part) => part.allows || part.lines.some(has))) return "this job doesn't name that task";
  // The comment that woke this run is the newest word on the job, so it must be plain.
  if (!woke.lines.every(plain)) return "the comment that started this run says something besides a plain request";
  const against = (part) => AGAINST.test(part) || ASK_JOSH.test(part) ||
    // "Don't change JOSA-22" speaks only of JOSA-22; "Don't change it" or "Make no changes" may mean this task.
    (NOT.test(part) && (ALL_OF_IT.test(part) || ((CHANGE.test(part) || part.split(" ").length < 4) && !/\bJOSA-\d+\b/i.test(part))));
  if (description.allows || woke.allows) {
    return [title, description].some((text) => text.joined.some((part) => !plain(part) && (has(part) || against(part))))
      ? "this job may also say to leave that task alone" : null;
  }
  // Without that line the whole description must be plain requests, unless the plain comment that started this run names the task.
  // Any other text, the title included, must hold no word against it.
  const quiet = ({ lines }) => lines.every(plain) || !lines.some((part) => has(part) || NOT.test(part) || against(part));
  return quiet(title) && (description.lines.every(plain) || (woke.lines.some(has) && quiet(description)))
    ? null : `this job doesn't plainly ask for that change and nothing else; ${how}`;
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
  if (want.comment && looksPrivate(want.comment)) return "not made: the comment looks private";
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
  const wanted = topLines(reply).map((line) => PARTS.exec(line) ?? [line, null, null]);
  const missed = written(reply) > wanted.length && WHOLE_JOB.test(String(reply ?? ""));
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
  if (missed) lines.push("TASK-CHANGE: not made: every such line must be at the very top of the reply");
  return { lines, failed: failed || missed };
}

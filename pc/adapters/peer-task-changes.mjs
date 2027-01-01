// Lets an agent with no Paperclip tools of its own (OpenClaw) change another agent's ordinary task. Josh, 31 Dec 2026 23:33 AWST:
// "ensure any agent can edit any other agents tasks easily". It writes one line in its reply; the adapter makes the change with
// the run's own Paperclip identity, so the guard proxy judges it like any other agent's write. No key goes to the agent.
import { agentTaskOpsAllowed, checkFreezeMarker, hasExternalSensitiveContent, ownerClosesOnly, paperclipFetch } from "./paperclip-run-helper.mjs";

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
const WHOLE_JOB = /^CHANGES-ARE-THE-JOB[ \t\r]*$/m;
export function changesProof(reply, { lines, failed }, now = new Date()) {
  if (failed || !lines.length || !WHOLE_JOB.test(String(reply ?? ""))) return "";
  return `[PROOF] command=paperclip-task-change targets=${lines.map((line) => line.split(":")[0]).join(",")} exit_code=0 verified_at=${now.toISOString()} scope=assignment`;
}

const named = (job, identifier) => new RegExp(`(^|[^A-Z0-9-])${identifier}(?![0-9])`, "i").test(`${job?.title ?? ""}\n${job?.description ?? ""}\n${job?.wakeComment ?? ""}`);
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

async function applyOne(identifier, json, { job, fetchImpl }) {
  let want;
  try { want = JSON.parse(json); } catch { return "not made: the line isn't valid JSON"; }
  const keys = Object.keys(want);
  if (!keys.length || keys.some((key) => !FIELDS.has(key) || typeof want[key] !== "string")) return "not made: only status, priority, assignee and comment can be set";
  if (want.status && !STATUSES.has(want.status)) return "not made: status must be backlog, todo, done or cancelled";
  if (want.priority && !PRIORITIES.has(want.priority)) return "not made: unknown priority";
  if (want.comment && hasExternalSensitiveContent(want.comment).blocked) return "not made: the comment looks private";
  if (identifier.toUpperCase() === String(job.identifier ?? "").toUpperCase()) return "not made: that is this job's own task";
  if (!named(job, identifier)) return "not made: this job doesn't name that task";
  const read = await fetchImpl(`/issues/${encodeURIComponent(identifier)}`);
  const target = read?.body?.issue ?? read?.body;
  if (!read?.ok || !target?.id || String(target.identifier ?? "").toUpperCase() !== identifier.toUpperCase()) return "not made: the task couldn't be read";
  if (target.id === job.id || (job.companyId && target.companyId !== job.companyId)) return "not made: wrong task";
  if (target.visibility === "private" || ownerClosesOnly(target)) return "not made: that task is private, clinical or waiting on Josh";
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
  const held = after?.ok && ["status", "priority", "assigneeAgentId"].every((key) => body[key] === undefined || now?.[key] === body[key]);
  if (!held || (!saved?.ok && body.comment)) return "not confirmed: check the task before trying again";
  return null;
}

// Returns { lines, failed }. Nothing is sent when the reply has no TASK-CHANGE line.
export async function applyTaskChanges(reply, { job, fetchImpl = paperclipFetch, frozen = () => checkFreezeMarker().frozen, env = process.env } = {}) {
  const wanted = [...String(reply ?? "").matchAll(LINE)];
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
    else why = await applyOne(identifier, json, { job: asked, fetchImpl }).catch(() => "not confirmed: check the task before trying again");
    seen.add(identifier);
    if (why) failed = true;
    lines.push(`${identifier}: ${why ?? "changed"}`);
  }
  return { lines, failed };
}

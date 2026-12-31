// Operator tools for Josh's own Claude connection to Paperclip (josh, 22 Dec 2026: "make it so you have full
// control to edit and control [Paperclip tasks] so nothing is required for me to log in there").
// Installed beside capabilities.js by ensure-mcp-operator-patch.mjs. No new key: calls run through Paperclip's own
// dispatcher as the signed-in person, so its access checks and activity log apply.
//
// ALLOW_FILE switches the tools on, one connection id per line. It must be a root-owned file that only root can
// write, and it is read on every call, so emptying or removing it switches the tools off at once:
//   <connection id>            list and cancel runs, cancel a busy task, pause agents, clear an agent's error, read service status and logs
//   <connection id> resume     the same, and resume agents
//   <connection id> resume-limited  list and cancel runs, pause or resume agents, clear an agent's error
//   <connection id> read       worker state, runs and service status
//   <connection id> action     read plus submission of a host-approved worker job
// `admitted` runs in the patched executor before any stored result is looked up, and hides the tools elsewhere.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { McpApiError, company, requestId, boundedLimit, object, pick, rows, pathId } from "./contracts.js";

// Fixed paths, not environment variables. The tests change this object.
export const operatorSettings = {
    allowFile: "/etc/paperclip/mcp-operator-connections",
    allowFileOwner: 0,
    jobFile: "/etc/paperclip/mcp-worker-job.json",
    workerFile: "/opt/paperclip/worker/paperclip-cloud-worker.mjs",
    estopFile: "/var/lib/paperclip-control/ESTOP", // Same marker as the guard proxy.
    filterFile: "/opt/paperclip/services/paperclip-phi.mjs", // Loads the vendored patient filter beside it.
    // No shell, fixed programs, arguments built only from the allow-list below.
    run: (file, args) => new Promise((resolve, reject) => execFile(file, args,
        { timeout: 15_000, maxBuffer: 1024 * 1024, env: { PATH: "/usr/bin:/bin", LANG: "C" } },
        (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))),
};
// The only units these tools can name.
const SERVICES = ["paperclip", "paperclip-guard-proxy", "paperclip-lease-sidecar", "paperclip-sweeper", "paperclip-cloud-worker",
    "paperclip-hub-estop-relay", "paperclip-alert-routes", "paperclip-runaway-stop", "paperclip-b10-gate"];
const service = z.enum(SERVICES);
const LOG_LINES_DEFAULT = 40;
const LOG_LINES_MAX = 100;
const LOG_LINE_CHARS = 500;
const STATUS_FIELDS = ["LoadState", "ActiveState", "SubState", "Result", "NRestarts", "ExecMainStatus", "ActiveEnterTimestamp"];
const WITHHELD = "[line withheld]";
// Shapes the shared secret check does not cover. These only ever hide more.
const EXTRA_SECRET = /\bbearer\s+\S{8,}|\bauthorization\b|\bcookie\b|\beyJ[A-Za-z0-9_-]{8,}\.|:\/\/[^\/\s:@]*:[^\/\s@]+@|[?&](?:key|token|secret|code|sig)=|\b(?:ntn|sbp)_[A-Za-z0-9]{8,}|\bctx7sk-|[A-Za-z0-9+/]{64,}/i;
const agent = { ...company, agentId: z.uuid() };
const recordTaskId = z.uuid().describe("The Paperclip task where you have already written why, when and, for a resume, Josh's own words.");
const agentFields = ["id", "name", "status", "pauseReason", "pausedAt"];
const runFields = ["id", "agentId", "agentName", "issueId", "status", "errorCode", "createdAt", "startedAt", "finishedAt"];

/** An unknown role grants nothing. Worker roles are separate from the legacy operator roles. */
export function operatorLevel(connectionId) {
    let fd;
    try {
        fd = openSync(operatorSettings.allowFile, constants.O_RDONLY | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || st.uid !== operatorSettings.allowFileOwner || (st.mode & 0o022) !== 0)
            return "";
        for (const line of readFileSync(fd, "utf8").split("\n")) {
            const words = line.replace(/#.*/, "").trim().split(/\s+/);
            if (words[0] === "" || words[0] !== connectionId)
                continue;
            return words.length === 1 ? "basic" : words.length === 2 && ["resume", "resume-limited", "read", "action"].includes(words[1]) ? words[1] : "";
        }
        return "";
    }
    catch {
        return "";
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}

const listed = (principal) => principal.actor?.type === "board" && ["basic", "resume"].includes(operatorLevel(principal.grant.id));
const mayManageRunsAndAgents = (principal) => principal.actor?.type === "board"
    && ["basic", "resume", "resume-limited"].includes(operatorLevel(principal.grant.id));
const mayResume = (principal) => principal.actor?.type === "board" && ["resume", "resume-limited"].includes(operatorLevel(principal.grant.id));

// The one form the relay writes: a full UTC time. Date.parse alone also accepts loose dates such as "2020".
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** False only when there is certainly no file. A broken link, or a folder that can't be reached, counts as a stop. */
function markerPresent(file) {
    try {
        lstatSync(file);
        return true;
    }
    catch (error) {
        return error?.code !== "ENOENT";
    }
}

/** The guard proxy also blocks these calls. This covers a stop set after the request passed it, or another way in. */
export function estopActive() {
    // The relay renames the file while it lifts a stop. Until that has finished, readEstop still counts it as a stop, and so does this.
    if (!markerPresent(operatorSettings.estopFile))
        return markerPresent(`${operatorSettings.estopFile}.releasing`)
            || markerPresent(operatorSettings.estopFile); // put back between the first two looks
    try {
        const { expires_at: until, reason = "" } = JSON.parse(readFileSync(operatorSettings.estopFile, "utf8"));
        // The shared reader (readEstop) keeps the stop when it cannot turn the reason into text. Any reason but text keeps it here.
        if (typeof reason !== "string")
            return true;
        // The date must survive a round trip, so 30 February is not read as 2 March.
        return !(typeof until === "string" && UTC_TIME.test(until) && new Date(until).toISOString().slice(0, 19) === until.slice(0, 19)
            && Date.now() >= Date.parse(until));
    }
    catch {
        return true;
    }
}

// The executor reports an McpApiError as "rejected", but any other error as "outcome unknown".
function refuse(message, status = 409) {
    const error = new McpApiError(status);
    error.message = message;
    throw error;
}

async function readAgent(principal, args, api) {
    const found = object(await api(principal, "GET", `/agents/${pathId(args.agentId)}`));
    if (found.companyId !== args.companyId)
        refuse("Agent is not in the authorized company.", 403);
    return found;
}

function serviceName(name) {
    if (!SERVICES.includes(name))
        refuse("That service is not on the list.", 403);
    return name;
}

/** Without the patient filter nothing from the server is shown. */
async function patientFilter() {
    try {
        const filter = await import(pathToFileURL(operatorSettings.filterFile).href);
        if (typeof filter.checkStoreSendEgress === "function" && typeof filter.checkPaperclipPhi === "function" && typeof filter.checkSecrets === "function")
            return filter;
    }
    catch { /* refused below */ }
    return refuse("The patient filter could not load, so nothing is shown.", 503);
}

/** Drops each line the filter or the secret checks dislike. A filter error drops everything. */
function redact(filter, lines) {
    try {
        const shown = lines.map((line) => filter.checkStoreSendEgress(line).blocked === false && filter.checkSecrets(line).blocked === false
            && !EXTRA_SECRET.test(line) ? line : WITHHELD);
        // A name and a number, or a private key, can be spread over several lines: check what is left as one piece.
        if (filter.checkPaperclipPhi(shown.join("\n")).blocked !== false || /PRIVATE KEY-----/.test(lines.join("\n")))
            return lines.map(() => WITHHELD);
        return shown.map((line) => line.slice(0, LOG_LINE_CHARS));
    }
    catch {
        return refuse("The patient filter failed, so nothing is shown.", 503);
    }
}

/** Runs one read-only command. The command's own error text is never passed on. */
async function command(file, args) {
    try {
        return await operatorSettings.run(file, args);
    }
    catch {
        return refuse("The server could not be read.", 503);
    }
}

/** Company access is checked by Paperclip itself, and each read is noted in the journal. */
async function readServer(principal, args, api, what) {
    await api(principal, "GET", `/companies/${pathId(args.companyId)}`);
    const filter = await patientFilter();
    console.log(`[mcp-operator] read ${what} connection=${principal.grant.id}`);
    return filter;
}

/**
 * Checks the record task and ESTOP, then sends the one change. The journal shows the attempt and how it ended.
 * `recheck` is the last read before the change: it refuses by throwing, or returns false when there is nothing to do.
 * An error thrown after the change was sent, and that Paperclip did not clearly refuse, carries `outcomeUnknown`.
 */
async function change(principal, args, api, action, target, path, allowed, method = "POST", body = {}, recheck = async () => true) {
    const record = object(await api(principal, "GET", `/issues/${pathId(args.recordTaskId)}`));
    if (record.companyId !== args.companyId)
        refuse("The record task is not in the authorized company.", 403);
    if (!await recheck(record))
        return undefined;
    if (!allowed(principal))
        refuse("Operator tools are switched off for this connection.", 403);
    if (estopActive())
        refuse("The emergency stop is on. Only Josh clears it.", 423);
    const log = (state) => console.log(`[mcp-operator] ${state} ${action} ${target} connection=${principal.grant.id} request=${args.requestId} record=${args.recordTaskId}`);
    log("attempt");
    try {
        const result = await api(principal, method, path, body);
        log("done");
        return result;
    }
    catch (error) {
        const refused = error instanceof McpApiError && error.status < 500 && error.details?.code !== "native_stop_pending";
        log(refused ? "refused" : "unknown");
        if (!refused && error instanceof Error)
            error.outcomeUnknown = true;
        throw error;
    }
}

export const cancelTaskTiming = { rounds: 6, waitMs: 2000 }; // The tests change this object.
const ACTIVE_RUN = ["queued", "running", "scheduled_retry"];

/**
 * Cancels one task even while an agent is working on it. Paperclip refuses that from this connection in one step, and a
 * new run can start between two. So each round reads the task, stops its runs, then unassigns and cancels it in one
 * update, and goes round again if Paperclip says it is still held or too busy. It never deletes anything. Once a stop
 * or the close has been sent, the answer always says so: what was confirmed, what was not, and the task's status now.
 *
 * Known gap: Paperclip cannot stop a run only if its task is still not in review. If a listed run moves its task to review
 * between the last read and the stop, that run is stopped. The review itself stays open, because Paperclip checks it again
 * under its own lock at the close, and the answer names the stopped run and says the task is in review.
 */
async function cancelTask(principal, args, api) {
    const get = (path) => api(principal, "GET", path);
    const stopped = [];
    const unconfirmed = new Set(); // Stops that were sent without a clear answer.
    let closeSent = false; // The same for the close.
    let first;
    let held = false; // Paperclip still sees a run that the short list did not show.
    const answer = (closed, message, taskStatus = "cancelled") => ({
        closed, message, taskStatus, // taskStatus is what was read last; null when it could not be read.
        stoppedRuns: stopped, unconfirmedRuns: [...unconfirmed],
        // What to put back to undo it.
        task: { ...pick(first, ["id", "identifier", "title"]), previousStatus: first.status,
            previousAssigneeAgentId: first.assigneeAgentId ?? null, previousAssigneeUserId: first.assigneeUserId ?? null },
    });
    // Read again just before every change, because a task can go to review at any moment.
    const readTask = async (id) => {
        // view=core leaves out the slow parts of a task page, so this works while Paperclip is overloaded.
        const task = object(await get(`/issues/${pathId(id)}?view=core`));
        if (task.companyId !== args.companyId)
            refuse("Task is not in the authorized company.", 403);
        first ??= task;
        if (["done", "cancelled"].includes(task.status))
            refuse(`That task is already ${task.status}.`);
        if (task.status === "in_review" || object(task.executionState).status === "pending")
            refuse("That task is waiting for a review, so it was not cancelled. Use a CLOSE-REQUEST: cancelled comment.", 403);
        return task;
    };
    // True only for a live run that belongs to this task and no other. A run can name its task in four places,
    // the same ones the lease sidecar and the run helper read (contextSnapshot.taskId included).
    const ownsLiveRun = async (id, taskId) => {
        const run = object(await get(`/heartbeat-runs/${pathId(id)}`));
        if (run.companyId !== args.companyId)
            return false;
        if (!ACTIVE_RUN.includes(run.status)) {
            // An earlier stop without a clear answer has now ended one way or the other.
            if (unconfirmed.delete(id) && run.status === "cancelled")
                stopped.push(id);
            return false;
        }
        const snapshot = object(run.contextSnapshot ?? run.context_snapshot);
        const named = [run.issueId, run.nativeIssueId, snapshot.issueId, snapshot.taskId].filter(Boolean);
        if (!named.length || named.some((name) => name !== taskId))
            refuse("That task is held by a run that names another task, or none, so nothing more was stopped.");
        return true;
    };
    // The record goes on another task. Compared by the ids Paperclip returns, so another spelling cannot get past it.
    const recheckTask = async (id, record) => {
        const task = await readTask(id);
        if (record.id === task.id)
            refuse("Write the record on a different task. A comment on this one can start it again.");
        return true;
    };
    for (let round = 1;; round += 1) {
        let sending = null;
        try {
            const task = await readTask(args.taskId);
            if (task.id === args.recordTaskId)
                refuse("Write the record on a different task. A comment on this one can start it again.");
            const issue = `/issues/${pathId(task.id)}`;
            const ids = rows(await get(`${issue}/live-runs`)).map((run) => run.id);
            if (held)
                ids.push(...rows(await get(`${issue}/runs`)).filter((run) => ACTIVE_RUN.includes(run.status)).map((run) => run.runId));
            for (const id of new Set([...ids, task.executionRunId, task.checkoutRunId, ...unconfirmed])) {
                if (!id || stopped.includes(id))
                    continue;
                sending = id;
                const sent = await change(principal, args, api, "cancel_run", id, `/heartbeat-runs/${pathId(id)}/cancel`, listed,
                    "POST", {}, async (record) => await recheckTask(task.id, record) && ownsLiveRun(id, task.id));
                if (sent !== undefined) {
                    unconfirmed.delete(id);
                    stopped.push(id);
                }
            }
            sending = "close";
            await change(principal, args, api, "cancel_task", task.id, issue, listed, "PATCH", { assigneeAgentId: null, assigneeUserId: null, status: "cancelled" },
                (record) => recheckTask(task.id, record));
            return answer(true, "Cancelled and unassigned. Its record is kept.");
        }
        catch (error) {
            const known = error instanceof McpApiError;
            if (error?.outcomeUnknown && sending === "close")
                closeSent = true;
            else if (error?.outcomeUnknown)
                unconfirmed.add(sending);
            const code = known ? error.details?.code : "";
            held ||= code === "MCP_ACTIVE_EXECUTION";
            if (known && round < cancelTaskTiming.rounds && (error.status === 429 || ["MCP_ACTIVE_EXECUTION", "native_stop_pending"].includes(code))) {
                await new Promise((resolve) => setTimeout(resolve, cancelTaskTiming.waitMs));
                continue;
            }
            if (!stopped.length && !unconfirmed.size && !closeSent)
                throw error;
            // Say what the task is now, not what the error suggests. If that cannot be read, say it is unknown.
            const now = await get(`/issues/${pathId(first.id)}?view=core`).then((task) => object(task).status, () => undefined);
            const why = known && error.status < 500 ? ` ${error.message}` : "";
            if (now === "cancelled")
                return answer(true, "The task is cancelled, but this request may not be what closed it.", now);
            if (closeSent || !now)
                return answer(null, `Paperclip did not confirm the last step.${why} ${now ? `The task's status was ${now} just afterwards, but the change may still land.`
                    : "The task's status could not be read."} Read the task before doing anything else.`, now ?? null);
            return answer(false, `The task was not cancelled. Its status is ${now}.${why}`, now);
        }
    }
}

const mayOperate = (p) => p.actor?.type === "board" && operatorLevel(p.grant.id) === "action";
const workerReader = (p) => p.actor?.type === "board" && ["read", "action"].includes(operatorLevel(p.grant.id));
const operations = ["deploy", "rollback", "verify"];
const jobUnit = (j) => `paperclip-worker-${j.operation}-${j.commit}-${j.requestId}.service`;
const revision = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// The host publishes one short-lived job. No caller-supplied paths or unit names.
function approvedJob(p, a) {
    let fd;
    try {
        fd = openSync(operatorSettings.jobFile, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        const st = fstatSync(fd);
        if (!st.isFile() || st.uid !== operatorSettings.allowFileOwner || (st.mode & 0o022) || st.size > 4096) return null;
        const j = JSON.parse(readFileSync(fd, "utf8"));
        const now = Date.now();
        if (j.connectionId !== p.grant.id || j.companyId !== a.companyId ||
            !operations.includes(j.operation) || typeof j.commit !== "string" || !revision.test(j.commit) ||
            typeof j.requestId !== "string" || !uuid.test(j.requestId) || typeof j.recordTaskId !== "string" ||
            !uuid.test(j.recordTaskId) || !Number.isSafeInteger(j.from) || !Number.isSafeInteger(j.until) ||
            j.from > now || now >= j.until || j.until - j.from > 900000) return null;
        return pick(j, ["operation", "commit", "requestId", "recordTaskId", "until"]);
    } catch {
        return null;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

async function workerState(p, a, api) {
    await api(p, "GET", `/companies/${pathId(a.companyId)}`);
    if (!workerReader(p)) refuse("Worker access disabled.", 403);
    let sha256 = null;
    try {
        sha256 = createHash("sha256").update(readFileSync(operatorSettings.workerFile)).digest("hex");
    } catch { /* unavailable is different from verified */ }
    const job = mayOperate(p) ? approvedJob(p, a) : null;
    let jobState = null;
    if (job) {
        try {
            const result = await operatorSettings.run("/usr/bin/systemctl",
                ["show", jobUnit(job), "--property=ActiveState", "--value", "--no-pager"]);
            const value = result.stdout.trim();
            if (["active", "activating", "failed", "inactive", "deactivating"].includes(value)) jobState = value;
        } catch { /* never forward system errors */ }
        if (!mayOperate(p) || approvedJob(p, a)?.requestId !== job.requestId) refuse("Worker approval changed.", 403);
    }
    return { installedFileSha256: sha256, stopped: estopActive(), approvedJob: job, jobState };
}

async function runWorkerJob(p, a, api) {
    const record = object(await api(p, "GET", `/issues/${pathId(a.recordTaskId)}`));
    if (record.companyId !== a.companyId || record.id !== a.recordTaskId) refuse("Invalid change record.", 403);
    if (!mayOperate(p)) refuse("Worker actions disabled.", 403);
    if (estopActive()) refuse("Emergency stop active.", 423);
    const job = approvedJob(p, a);
    if (!job || !["operation", "commit", "requestId", "recordTaskId"].every(k => job[k] === a[k]))
        refuse("No matching host approval in the current window.", 403);
    const unit = jobUnit(job);
    const audit = `[mcp-operator] ${unit} commit=${job.commit} record=${job.recordTaskId} connection=${p.grant.id}`;
    console.log(audit, "request");
    try {
        await operatorSettings.run("/usr/bin/systemctl", ["--no-ask-password", "--no-block", "start", unit]);
        console.log(audit, "submitted");
        return { submitted: true, operation: job.operation, requestId: job.requestId, commit: job.commit };
    } catch {
        console.log(audit, "unknown");
        throw Object.assign(new Error("Job submission unconfirmed. Check the host before retrying."), { outcomeUnknown: true });
    }
}

const readable = (p) => listed(p) || workerReader(p);
export const operatorMcpCapabilities = [
    {
        name: "paperclip_worker_state", admitted: workerReader,
        description: "Read the installed worker file digest, local stop state and any job approved for this action connection.",
        schema: z.object({ ...company }).strict(), run: workerState,
    },
    {
        name: "paperclip_worker_job", admitted: mayOperate, configure: true, destructive: true,
        description: "Submit the exact pre-approved host job once. Use the request ID from worker state. Submission does not verify completion.",
        schema: z.object({ ...company, requestId, recordTaskId, operation: z.enum(operations), commit: z.string().regex(revision) }).strict(),
        run: runWorkerJob,
    },
    {
        name: "paperclip_list_runs", admitted: (p) => mayManageRunsAndAgents(p) || workerReader(p),
        description: "List recent agent runs, newest first, to find a stuck run before cancelling it. Read only.",
        schema: z.object({ ...company, agentId: z.uuid().optional(), limit: boundedLimit }).strict(),
        run: async (p, a, api) => {
            const query = new URLSearchParams({ limit: String(a.limit), summary: "true" });
            if (a.agentId)
                query.set("agentId", a.agentId);
            return { runs: rows(await api(p, "GET", `/companies/${pathId(a.companyId)}/heartbeat-runs?${query}`)).map((v) => pick(v, runFields)) };
        },
    },
    {
        name: "paperclip_service_status", admitted: readable,
        description: "Show whether the Paperclip server's own services are running. Read only: it cannot restart or stop anything.",
        schema: z.object({ ...company, service: service.optional() }).strict(),
        run: async (p, a, api) => {
            const names = a.service === undefined ? SERVICES : [serviceName(a.service)];
            const filter = await readServer(p, a, api, `service_status ${a.service ?? "all"}`);
            const services = [];
            for (const name of names) {
                const { stdout } = await command("/usr/bin/systemctl", ["show", `${name}.service`, `--property=${STATUS_FIELDS.join(",")}`, "--no-pager"]);
                const values = new Map(String(stdout).split("\n").map((line) => [line.split("=", 1)[0], line.slice(line.indexOf("=") + 1)]));
                const kept = STATUS_FIELDS.filter((key) => values.has(key));
                const clean = redact(filter, kept.map((key) => values.get(key)));
                services.push({ service: name, ...Object.fromEntries(kept.map((key, i) => [key, clean[i]])) });
            }
            return { services };
        },
    },
    {
        name: "paperclip_service_logs", admitted: listed,
        description: `Show the latest log lines of one Paperclip server service, at most ${LOG_LINES_MAX}. Lines with patient details or secrets are withheld. Read only.`,
        schema: z.object({ ...company, service, lines: z.number().int().min(1).max(LOG_LINES_MAX).default(LOG_LINES_DEFAULT) }).strict(),
        run: async (p, a, api) => {
            const name = serviceName(a.service);
            const count = a.lines ?? LOG_LINES_DEFAULT;
            if (!Number.isInteger(count) || count < 1 || count > LOG_LINES_MAX)
                refuse(`Ask for 1 to ${LOG_LINES_MAX} lines.`, 400);
            const filter = await readServer(p, a, api, `service_logs ${name}`);
            const { stdout, stderr } = await command("/usr/bin/journalctl", [`--unit=${name}.service`, `--lines=${count}`, "--no-pager", "--output=short-iso"]);
            // journalctl succeeds with little or nothing when it may not read the system journal.
            if (/not seeing messages|insufficient permissions|No journal files were/i.test(String(stderr)))
                refuse("The Paperclip service user is not allowed to read this log. No permission was added.", 503);
            const lines = String(stdout).split("\n").filter((line) => line !== "").slice(-count);
            return { service: name, lines: redact(filter, lines) };
        },
    },
    {
        name: "paperclip_cancel_run", admitted: mayManageRunsAndAgents, configure: true, destructive: true,
        description: "Cancel one queued or running agent run. Unsaved work in that run is lost. Then set the task's status separately.",
        schema: z.object({ ...company, runId: z.uuid(), requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = object(await api(p, "GET", `/heartbeat-runs/${pathId(a.runId)}`));
            if (found.companyId !== a.companyId)
                refuse("Run is not in the authorized company.");
            if (!ACTIVE_RUN.includes(found.status))
                refuse("That run has already ended.");
            return { run: pick(await change(p, a, api, "cancel_run", a.runId, `/heartbeat-runs/${pathId(a.runId)}/cancel`, mayManageRunsAndAgents), runFields) };
        },
    },
    {
        name: "paperclip_cancel_task", admitted: listed, configure: true, destructive: true,
        description: "Cancel one task even while an agent is working on it: stops its queued and running work, then unassigns and cancels it. Unsaved work in those runs is lost; the task and its history are kept. Paperclip stops its own side: a remote worker that has already started may still finish. Never for a task waiting for review. Check `closed` in the answer.",
        schema: z.object({ ...company, taskId: z.string().regex(/^([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z][a-z0-9]*-\d+)$/i).describe("The task's UUID or its identifier, such as JOSA-123."), requestId, recordTaskId }).strict(),
        run: cancelTask,
    },
    {
        name: "paperclip_pause_agent", admitted: mayManageRunsAndAgents, configure: true, destructive: true,
        description: "Pause one agent. This also cancels its queued and running work. Undo with paperclip_resume_agent.",
        schema: z.object({ ...agent, requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = await readAgent(p, a, api);
            if (found.status === "paused")
                refuse("That agent is already paused.");
            return { agent: pick(await change(p, a, api, "pause_agent", a.agentId, `/agents/${pathId(a.agentId)}/pause`, mayManageRunsAndAgents), agentFields) };
        },
    },
    {
        name: "paperclip_resume_agent", admitted: mayResume, configure: true, destructive: true,
        description: "Resume one paused agent. Only when Josh has told you in his own chat to resume that named agent, even if you paused it yourself. Never for a budget pause, or an agent stopped by an emergency stop. Undo with paperclip_pause_agent.",
        schema: z.object({ ...agent, requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = await readAgent(p, a, api);
            if (found.status !== "paused")
                refuse("That agent is not paused.");
            // Fail closed: only an ordinary pause. Paperclip also keeps budget and company holds itself, inside its locked update.
            const holds = Array.isArray(found.lifecycleHolds) ? found.lifecycleHolds : [found.pauseReason];
            if (found.pauseReason !== "manual" || holds.some((hold) => hold !== "manual"))
                refuse("That agent is held for its budget, its setup or its company, not by an ordinary pause. Ask Josh.");
            return { agent: pick(await change(p, a, api, "resume_agent", a.agentId, `/agents/${pathId(a.agentId)}/resume`, mayResume), agentFields) };
        },
    },
    {
        name: "paperclip_clear_agent_error", admitted: mayManageRunsAndAgents, configure: true, destructive: true,
        description: "Clear one agent's error state so it can take work again. Fix the cause first.",
        schema: z.object({ ...agent, requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = await readAgent(p, a, api);
            if (found.status !== "error")
                refuse("That agent is not in an error state.");
            return { agent: pick(await change(p, a, api, "clear_agent_error", a.agentId, `/agents/${pathId(a.agentId)}/clear-error`, mayManageRunsAndAgents), agentFields) };
        },
    },
];

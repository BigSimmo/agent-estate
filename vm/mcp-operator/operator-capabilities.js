// Operator tools for Josh's own Claude connection to Paperclip (josh, 22 Dec 2026: "make it so you have full
// control to edit and control [Paperclip tasks] so nothing is required for me to log in there").
// Installed beside capabilities.js by ensure-mcp-operator-patch.mjs. No new key: calls run through Paperclip's own
// dispatcher as the signed-in person, so its access checks and activity log apply.
//
// ALLOW_FILE switches the tools on, one connection id per line. It must be a root-owned file that only root can
// write, and it is read on every call, so emptying or removing it switches the tools off at once:
//   <connection id>            list and cancel runs, pause agents, clear an agent's error
//   <connection id> resume     the same, and resume agents
// `admitted` runs in the patched executor before any stored result is looked up, and hides the tools elsewhere.
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { McpApiError, company, requestId, boundedLimit, object, pick, rows, pathId } from "./contracts.js";

// Fixed paths, not environment variables. The tests change this object.
export const operatorSettings = {
    allowFile: "/etc/paperclip/mcp-operator-connections",
    allowFileOwner: 0,
    estopFile: "/var/lib/paperclip-control/ESTOP", // Same marker as the guard proxy.
};
const agent = { ...company, agentId: z.uuid() };
const recordTaskId = z.uuid().describe("The Paperclip task where you have already written why, when and, for a resume, Josh's own words.");
const agentFields = ["id", "name", "status", "pauseReason", "pausedAt"];
const runFields = ["id", "agentId", "agentName", "issueId", "status", "errorCode", "createdAt", "startedAt", "finishedAt"];

/** "" is not listed, "basic" is listed, "resume" may also resume agents. Anything doubtful means not listed. */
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
            return words.length === 1 ? "basic" : words.length === 2 && words[1] === "resume" ? "resume" : "";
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

const listed = (principal) => principal.actor?.type === "board" && operatorLevel(principal.grant.id) !== "";
const mayResume = (principal) => principal.actor?.type === "board" && operatorLevel(principal.grant.id) === "resume";

// The one form the relay writes: a full UTC time. Date.parse alone also accepts loose dates such as "2020".
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** The guard proxy also blocks these calls. This covers a stop set after the request passed it, or another way in. */
export function estopActive() {
    try {
        statSync(operatorSettings.estopFile);
    }
    catch (error) {
        return error?.code !== "ENOENT"; // Cannot tell means stopped.
    }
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

/** Checks the record task and ESTOP, then sends the one change. The journal shows the attempt and how it ended. */
async function change(principal, args, api, action, target, path, allowed) {
    const record = object(await api(principal, "GET", `/issues/${pathId(args.recordTaskId)}`));
    if (record.companyId !== args.companyId)
        refuse("The record task is not in the authorized company.", 403);
    if (!allowed(principal))
        refuse("Operator tools are switched off for this connection.", 403);
    if (estopActive())
        refuse("The emergency stop is on. Only Josh clears it.", 423);
    const log = (state) => console.log(`[mcp-operator] ${state} ${action} ${target} connection=${principal.grant.id} request=${args.requestId} record=${args.recordTaskId}`);
    log("attempt");
    try {
        const result = await api(principal, "POST", path, {});
        log("done");
        return result;
    }
    catch (error) {
        log(error instanceof McpApiError && error.status < 500 ? "refused" : "unknown");
        throw error;
    }
}

export const operatorMcpCapabilities = [
    {
        name: "paperclip_list_runs", admitted: listed,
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
        name: "paperclip_cancel_run", admitted: listed, configure: true, destructive: true,
        description: "Cancel one queued or running agent run. Unsaved work in that run is lost. Then set the task's status separately.",
        schema: z.object({ ...company, runId: z.uuid(), requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = object(await api(p, "GET", `/heartbeat-runs/${pathId(a.runId)}`));
            if (found.companyId !== a.companyId)
                refuse("Run is not in the authorized company.");
            if (!["queued", "running", "scheduled_retry"].includes(found.status))
                refuse("That run has already ended.");
            return { run: pick(await change(p, a, api, "cancel_run", a.runId, `/heartbeat-runs/${pathId(a.runId)}/cancel`, listed), runFields) };
        },
    },
    {
        name: "paperclip_pause_agent", admitted: listed, configure: true, destructive: true,
        description: "Pause one agent. This also cancels its queued and running work. Undo with paperclip_resume_agent.",
        schema: z.object({ ...agent, requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = await readAgent(p, a, api);
            if (found.status === "paused")
                refuse("That agent is already paused.");
            return { agent: pick(await change(p, a, api, "pause_agent", a.agentId, `/agents/${pathId(a.agentId)}/pause`, listed), agentFields) };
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
        name: "paperclip_clear_agent_error", admitted: listed, configure: true, destructive: true,
        description: "Clear one agent's error state so it can take work again. Fix the cause first.",
        schema: z.object({ ...agent, requestId, recordTaskId }).strict(),
        run: async (p, a, api) => {
            const found = await readAgent(p, a, api);
            if (found.status !== "error")
                refuse("That agent is not in an error state.");
            return { agent: pick(await change(p, a, api, "clear_agent_error", a.agentId, `/agents/${pathId(a.agentId)}/clear-error`, listed), agentFields) };
        },
    },
];

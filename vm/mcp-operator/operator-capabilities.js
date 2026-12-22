// Operator tools for Josh's own Claude connection to Paperclip (josh, 22 Dec 2026: "make it so you have full
// control to edit and control [Paperclip tasks] so nothing is required for me to log in there").
// Installed beside capabilities.js by ensure-mcp-operator-patch.mjs. No new key: calls run through Paperclip's own
// dispatcher as the signed-in person, so its access checks and activity log apply.
// Off unless the connection id is listed in ALLOW_FILE (root-owned, read on every call): empty or remove it to
// switch these tools off at once, with no restart. ESTOP blocks them earlier, at the guard proxy.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpCapabilityError, company, requestId, boundedLimit, object, pick, rows, pathId } from "./contracts.js";

const allowFile = () => process.env.PAPERCLIP_MCP_OPERATOR_FILE || "/etc/paperclip/mcp-operator-connections";
const agent = { ...company, agentId: z.uuid() };
const reason = z.string().trim().min(8).max(300).describe("Why, in plain words. For a resume, quote Josh's request.");
const agentFields = ["id", "name", "status", "pauseReason", "pausedAt", "errorReason"];
const runFields = ["id", "agentId", "agentName", "issueId", "status", "errorCode", "createdAt", "startedAt", "finishedAt"];

export function operatorAllowed(connectionId) {
    try {
        return readFileSync(allowFile(), "utf8").split("\n").some((line) => {
            const id = line.replace(/#.*/, "").trim();
            return id !== "" && id === connectionId;
        });
    }
    catch {
        return false; // Missing or unreadable means off.
    }
}

function admit(principal) {
    if (principal.actor?.type !== "board" || !operatorAllowed(principal.grant.id))
        throw new McpCapabilityError("Operator tools are switched off for this connection.");
}

function audit(principal, action, target, args) {
    // JSON.stringify keeps the reason on one line, so it cannot forge a journal entry.
    console.log(`[mcp-operator] ${action} ${target} connection=${principal.grant.id} request=${args.requestId} reason=${JSON.stringify(args.reason)}`);
}

async function readAgent(principal, args, api) {
    const found = object(await api(principal, "GET", `/agents/${pathId(args.agentId)}`));
    if (found.companyId !== args.companyId)
        throw new McpCapabilityError("Agent is not in the authorized company.");
    return found;
}

export const operatorMcpCapabilities = [
    {
        name: "paperclip_list_runs",
        description: "List recent agent runs, newest first, to find a stuck run before cancelling it. Read only.",
        schema: z.object({ ...company, agentId: z.uuid().optional(), limit: boundedLimit }).strict(),
        run: async (p, a, api) => {
            admit(p);
            const query = new URLSearchParams({ limit: String(a.limit), summary: "true" });
            if (a.agentId)
                query.set("agentId", a.agentId);
            return { runs: rows(await api(p, "GET", `/companies/${pathId(a.companyId)}/heartbeat-runs?${query}`)).map((v) => pick(v, runFields)) };
        },
    },
    {
        name: "paperclip_cancel_run", configure: true, destructive: true,
        description: "Cancel one queued or running agent run. Unsaved work in that run is lost. Then set the task's status separately.",
        schema: z.object({ ...company, runId: z.uuid(), requestId, reason }).strict(),
        run: async (p, a, api) => {
            admit(p);
            const found = object(await api(p, "GET", `/heartbeat-runs/${pathId(a.runId)}`));
            if (found.companyId !== a.companyId)
                throw new McpCapabilityError("Run is not in the authorized company.");
            if (!["queued", "running", "scheduled_retry"].includes(found.status))
                throw new McpCapabilityError("That run has already ended.");
            audit(p, "cancel_run", a.runId, a);
            return { run: pick(await api(p, "POST", `/heartbeat-runs/${pathId(a.runId)}/cancel`, {}), runFields) };
        },
    },
    {
        name: "paperclip_pause_agent", configure: true, destructive: true,
        description: "Pause one agent. This also cancels its queued and running work. Undo with paperclip_resume_agent.",
        schema: z.object({ ...agent, requestId, reason }).strict(),
        run: async (p, a, api) => {
            admit(p);
            const found = await readAgent(p, a, api);
            if (found.status === "paused")
                throw new McpCapabilityError("That agent is already paused.");
            audit(p, "pause_agent", a.agentId, a);
            return { agent: pick(await api(p, "POST", `/agents/${pathId(a.agentId)}/pause`, {}), agentFields) };
        },
    },
    {
        name: "paperclip_resume_agent", configure: true, destructive: true,
        description: "Resume one paused agent. Only when Josh has asked for that agent by name in his own chat, or to undo a pause you made yourself. Never for a budget pause or after an emergency stop. Undo with paperclip_pause_agent.",
        schema: z.object({ ...agent, requestId, reason }).strict(),
        run: async (p, a, api) => {
            admit(p);
            const found = await readAgent(p, a, api);
            if (found.status !== "paused")
                throw new McpCapabilityError("That agent is not paused.");
            if (found.pauseReason === "budget")
                throw new McpCapabilityError("That agent is paused for its budget. Josh changes budgets himself.");
            audit(p, "resume_agent", a.agentId, a);
            return { agent: pick(await api(p, "POST", `/agents/${pathId(a.agentId)}/resume`, {}), agentFields) };
        },
    },
    {
        name: "paperclip_clear_agent_error", configure: true, destructive: true,
        description: "Clear one agent's error state so it can take work again. Fix the cause first.",
        schema: z.object({ ...agent, requestId, reason }).strict(),
        run: async (p, a, api) => {
            admit(p);
            const found = await readAgent(p, a, api);
            if (found.status !== "error")
                throw new McpCapabilityError("That agent is not in an error state.");
            audit(p, "clear_agent_error", a.agentId, a);
            return { agent: pick(await api(p, "POST", `/agents/${pathId(a.agentId)}/clear-error`, {}), agentFields) };
        },
    },
];

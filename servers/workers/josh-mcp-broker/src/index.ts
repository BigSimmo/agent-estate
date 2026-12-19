import { createMcpHandler } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  guardMcpRequest,
  READ_ONLY_ANNOTATIONS,
  type GuardEnv,
} from "../../shared/guard.ts";

export type Env = GuardEnv;

export const REGISTERED_TOOLS = [
  "broker_health",
  "broker_route_table",
  "broker_agent_capabilities",
  "broker_queue_backlog_summary",
  "broker_workflow_effect_status",
  "broker_q75_manifest_summary",
] as const;

export function buildServer(env: Env): McpServer {
  const server = new McpServer({
    name: "josh-mcp-broker",
    version: "0.1.0",
  });

  server.tool(
    "broker_health",
    "Read-only health check for the A13 broker MCP Worker.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            service: "josh-mcp-broker",
            readOnly: env.READ_ONLY_MODE !== "false",
            standard: "createMcpHandler",
          }),
        },
      ],
    }),
  );

  server.tool(
    "broker_route_table",
    "Read-only summary of remote Workers vs PC-only MCP routes (Q75 / L2-25).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            remoteWorkers: ["josh-mcp-control", "josh-mcp-comms", "josh-mcp-broker"],
            pcOnly: ["outlook-draft-only:8742", "clinical-rag-shared:8748", "clinical-rag-codex:8746", "zotero:8744"],
          }),
        },
      ],
    }),
  );

  server.tool(
    "broker_agent_capabilities",
    "Read-only summary of estate agent roles (Hermes Cloud, Hermes Local, OpenClaw, Codex).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            coordinators: ["hermes-cloud"],
            backups: ["hermes-local"],
            workers: ["openclaw", "codex"],
          }),
        },
      ],
    }),
  );

  server.tool(
    "broker_queue_backlog_summary",
    "Read-only count summary of Edge Hub intake queue backlog (never auto-applies approvals).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            source: `${env.EDGE_HUB_URL}/api/inbox`,
            autoApplyApprovals: false,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "broker_workflow_effect_status",
    "Read-only P-02 idempotent workflow effect status lookup by delivery/workflow ID.",
    {
      workflowId: z
        .string()
        .regex(/^wh_github_workflow_(?:[1-9][0-9]{0,15}_){3}completed_(?:failure|timed_out|action_required)$/),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workflowId }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            workflowId,
            source: `${env.EDGE_HUB_URL}/api/webhooks/github-workflow-effects`,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "broker_q75_manifest_summary",
    "Read-only Q75 tool manifest summary for the A13 servers.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            manifestVersion: "q75-v1-draft",
            serverCount: 3,
            totalTools: 18,
            allReadOnly: true,
          }),
        },
      ],
    }),
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const blocked = await guardMcpRequest(request, env, {
      serviceName: "josh-mcp-broker",
      registeredTools: REGISTERED_TOOLS,
    });
    if (blocked) {
      return blocked;
    }
    return createMcpHandler(buildServer(env))(request, env, ctx);
  },
};

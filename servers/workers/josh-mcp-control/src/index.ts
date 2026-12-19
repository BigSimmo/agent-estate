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
  "control_health",
  "control_estop_status",
  "control_monitor_summary",
  "control_deadman_status",
  "control_prod_window_status",
  "control_version_info",
] as const;

export function buildServer(env: Env): McpServer {
  const server = new McpServer({
    name: "josh-mcp-control",
    version: "0.1.0",
  });

  server.tool(
    "control_health",
    "Read-only health check for the A13 control MCP Worker.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            service: "josh-mcp-control",
            readOnly: env.READ_ONLY_MODE !== "false",
            standard: "createMcpHandler",
          }),
        },
      ],
    }),
  );

  server.tool(
    "control_estop_status",
    "Read-only summary of global ESTOP v2 status (never mutates ESTOP).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            source: `${env.EDGE_HUB_URL}/api/estop`,
            mode: "read_only_scaffold",
            note: "Wire Edge Hub service binding on live deploy; never expose /stop or /go mutations here.",
          }),
        },
      ],
    }),
  );

  server.tool(
    "control_monitor_summary",
    "Read-only truthful monitor summary (deferred targets excluded).",
    { includeHistory: z.boolean().optional().default(false) },
    READ_ONLY_ANNOTATIONS,
    async ({ includeHistory }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            includeHistory,
            deferredTargetsExcluded: true,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "control_deadman_status",
    "Read-only status of the PC-independent cloud dead-man heartbeat.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            source: `${env.EDGE_HUB_URL}/api/monitor/deadman`,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "control_prod_window_status",
    "Read-only check of whether a D13 / L1.15 prod-open window is active.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            prodWindowOpen: false,
            defaultPolicy: "read_only",
          }),
        },
      ],
    }),
  );

  server.tool(
    "control_version_info",
    "Read-only metadata for the A13 control server.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            name: "josh-mcp-control",
            version: "0.1.0",
            hostStandard: "L2-25/C116/createMcpHandler",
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
      serviceName: "josh-mcp-control",
      registeredTools: REGISTERED_TOOLS,
    });
    if (blocked) {
      return blocked;
    }
    return createMcpHandler(buildServer(env))(request, env, ctx);
  },
};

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
  "comms_health",
  "comms_recent_webhooks",
  "comms_watcher_snapshots",
  "comms_crosswalk_status",
  "comms_alert_channels_summary",
  "comms_draft_policy_status",
] as const;

export function buildServer(env: Env): McpServer {
  const server = new McpServer({
    name: "josh-mcp-comms",
    version: "0.1.0",
  });

  server.tool(
    "comms_health",
    "Read-only health check for the A13 comms MCP Worker (non-PHI only).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            service: "josh-mcp-comms",
            readOnly: env.READ_ONLY_MODE !== "false",
            phiAllowed: false,
            standard: "createMcpHandler",
          }),
        },
      ],
    }),
  );

  server.tool(
    "comms_recent_webhooks",
    "Read-only summary of recent non-PHI operational webhook deliveries.",
    { limit: z.number().int().min(1).max(25).optional().default(10) },
    READ_ONLY_ANNOTATIONS,
    async ({ limit }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            limit,
            source: `${env.EDGE_HUB_URL}/api/webhooks/recent`,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "comms_watcher_snapshots",
    "Read-only status of public guideline watchers (TGA, RANZCP, WA MHA 2014).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            source: `${env.EDGE_HUB_URL}/api/watchers`,
            mode: "read_only_scaffold",
          }),
        },
      ],
    }),
  );

  server.tool(
    "comms_crosswalk_status",
    "Read-only status summary of Crosswalk relay connectivity.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            mode: "read_only_scaffold",
            note: "Never exposes Crosswalk write/send mutations in read-only default.",
          }),
        },
      ],
    }),
  );

  server.tool(
    "comms_alert_channels_summary",
    "Read-only list of configured operational alert channel IDs (no secrets).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            channels: ["telegram_ops_alerts", "telegram_dm_approvals"],
            sendingEnabled: false,
          }),
        },
      ],
    }),
  );

  server.tool(
    "comms_draft_policy_status",
    "Read-only confirmation that WA Health mail remains PC-only and strictly Draft-Only.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            waHealthMailOnWorkers: false,
            policy: "PC-only Outlook Draft-Only (:8742); never migrated to Workers.",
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
      serviceName: "josh-mcp-comms",
      registeredTools: REGISTERED_TOOLS,
    });
    if (blocked) {
      return blocked;
    }
    return createMcpHandler(buildServer(env))(request, env, ctx);
  },
};

// One Paperclip MCP operation that carries Josh's typed chat approval through
// to applyVerifiedOwnerChange. Installed beside capabilities.js by
// ensure-mcp-owner-change-patch.mjs. No new key: the existing public-key file
// named by OWNER_APPROVAL_PUBKEYS_PATH is enough. Not installed by this PR.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { McpCapabilityError, company, requestId } from "./contracts.js";
import {
  ChangeError,
  applyVerifiedOwnerChange,
  loadOwnerPublicKeys,
} from "./verified-change.mjs";

export const ownerChangeSettings = {
  estopFile: "/var/lib/paperclip-control/ESTOP",
  keysPath: process.env.OWNER_APPROVAL_PUBKEYS_PATH || "",
  board: null, // Tests inject the isolated board. Live use builds one from the API.
  receipts: new Map(),
};

const taskId = z.string().uuid();
const changeSchema = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  status: z.string().optional(),
  acceptCompletedReview: z.boolean().optional(),
}).strict();

function estopActive() {
  try {
    if (!existsSync(ownerChangeSettings.estopFile)) return false;
    return readFileSync(ownerChangeSettings.estopFile, "utf8").trim().length > 0;
  } catch {
    return true; // Unreadable ESTOP is treated as on.
  }
}

function refuse(message) {
  throw new McpCapabilityError(message);
}

async function boardFromApi(principal, args, api) {
  if (ownerChangeSettings.board) {
    ownerChangeSettings.board.estopActive = estopActive();
    return ownerChangeSettings.board;
  }
  const issue = await api(principal, "GET", `/issues/${encodeURIComponent(args.taskId)}?view=core`);
  if (!issue || issue.companyId !== args.companyId) refuse("Task is not in the authorized company.");
  return {
    now: Date.now(),
    estopActive: estopActive(),
    issues: new Map([[issue.id, issue], [issue.identifier, issue]]),
    receipts: ownerChangeSettings.receipts ?? new Map(),
    audit: [],
    wakes: [],
    mutations: 0,
  };
}

async function writeIssue(principal, args, api, result) {
  if (ownerChangeSettings.board) return;
  await api(principal, "PATCH", `/issues/${encodeURIComponent(args.taskId)}`, {
    title: result.issue.title,
    description: result.issue.description,
    status: result.issue.status,
  });
}

export const ownerChangeMcpCapabilities = [
  {
    name: "paperclip_apply_verified_owner_change",
    description: "Apply one Paperclip change after Josh's typed chat approval. The signed v2 record is verified on the server. Review gates, ESTOP and role boundaries still apply.",
    schema: z.object({
      ...company,
      taskId,
      requestId,
      action: z.enum(["edit", "close-done"]),
      change: changeSchema,
      issueVersion: z.string().min(1),
      executor: z.string().min(1),
      record: z.record(z.unknown()),
    }).strict(),
    write: true,
    run: async (principal, args, api) => {
      if (principal?.actor?.type === "agent") refuse("An agent connection cannot apply an owner approval.");
      if (estopActive()) refuse("Emergency stop is active.");
      if (args.change?.status === "in_progress") refuse("This path never sets a task to in_progress.");
      const keys = loadOwnerPublicKeys({ path: ownerChangeSettings.keysPath });
      const board = await boardFromApi(principal, args, api);
      try {
        const result = applyVerifiedOwnerChange(board, {
          requestId: args.requestId,
          issueId: args.taskId,
          action: args.action,
          change: args.change,
          issueVersion: args.issueVersion,
          executor: args.executor,
          record: args.record,
          publicKeys: keys,
        });
        await writeIssue(principal, args, api, result);
        return result;
      } catch (error) {
        if (error instanceof ChangeError) refuse(`${error.code}: ${error.message}`);
        throw error;
      }
    },
  },
];

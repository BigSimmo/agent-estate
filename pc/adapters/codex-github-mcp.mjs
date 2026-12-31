// MCP server for codex-github-job.mjs. Codex starts it, outside its own sandbox, with the job record as the one argument.
import { createInterface } from "node:readline";
import { createGithubJob } from "./codex-github-job.mjs";
import { checkFreezeMarker, hasExternalSensitiveContent } from "./paperclip-run-helper.mjs";

const text = (description) => ({ type: "string", description });
const repo = text("Repository name, e.g. agent-estate. Optional when the job has one repository.");
const number = { type: "integer", minimum: 1 };
const tool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
});
const TOOLS = [
  tool("fetch", "Fetch the latest branches from GitHub.", { repo }),
  tool("github_read", "Read from the GitHub REST API, e.g. repos/BigSimmo/agent-estate/pulls/1/files?per_page=50.",
    { path: text("API path starting repos/BigSimmo/"), format: { type: "string", enum: ["json", "diff", "raw"] } }, ["path"]),
  tool("comment", "Comment on a pull request or issue.", { repo, number, body: text("Comment text") }, ["repo", "number", "body"]),
  tool("commit", "Commit the named files on this job's branch. Repository checks run first.",
    { repo, message: text("Commit message"), files: { type: "array", items: { type: "string" }, description: "Files, relative to the checkout. Include deleted files." } }, ["message", "files"]),
  tool("push", "Push this job's branch. Never forces.", { repo }),
  tool("open_pull_request", "Open a pull request from this job's branch.",
    { repo, title: text("Title"), body: text("Description"), draft: { type: "boolean" } }, ["title", "body"]),
  tool("update_pull_request", "Change the title or description of this job's own pull request.",
    { repo, number, title: text("Title"), body: text("Description") }, ["number"]),
];
const INSPECTION = new Set(["fetch", "github_read", "comment"]);

const config = JSON.parse(Buffer.from(process.argv[2] || "", "base64url").toString("utf8"));
const job = createGithubJob(config, { frozen: () => checkFreezeMarker(), sensitive: (value) => hasExternalSensitiveContent(value ?? "") });
const tools = config.mode === "workspace-write" ? TOOLS : TOOLS.filter((t) => INSPECTION.has(t.name));

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "github_job", version: "1" } } });
  } else if (m.method === "tools/list") {
    send({ id: m.id, result: { tools } });
  } else if (m.method === "tools/call") {
    let result;
    try {
      if (!tools.some((t) => t.name === m.params?.name)) throw new Error("No such tool for this job.");
      result = { content: [{ type: "text", text: job[m.params.name](m.params.arguments || {}) }] };
    } catch (error) {
      result = { isError: true, content: [{ type: "text", text: `Not done. ${error.message}` }] };
    }
    send({ id: m.id, result });
  } else if (m.method === "ping") {
    send({ id: m.id, result: {} });
  } else {
    send({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});

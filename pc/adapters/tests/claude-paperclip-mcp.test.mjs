import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const wrapper = fileURLToPath(new URL("../run-claude.mjs", import.meta.url));
const runId = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const comment = { issueId: "JOSA-1215", body: "Synthetic regression test" };
const refusal = "cross_issue_influence_run_context_required";
const serverEntry = "C:/Users/joshs/.paperclip/runtime/node_modules/@paperclipai/mcp-server/dist/index.js";
const integration = { skip: !existsSync(serverEntry) && "requires the installed PC Paperclip MCP runtime" };

function claudeArgs(t, context) {
  const cwd = mkdtempSync(path.join(tmpdir(), "claude-paperclip-mcp-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, "claude.exe"), "");
  const env = { ...process.env };
  delete env.PAPERCLIP_WRAPPER_DRY_RUN;
  delete env.PAPERCLIP_RUN_ID;
  delete env.PAPERCLIP_API_KEY;
  const output = execFileSync(process.execPath, [wrapper, "--dry-run"], {
    cwd, env: { ...env, ...context }, encoding: "utf8",
  });
  return JSON.parse(output).args;
}

function paperclipConfig(t) {
  const args = claudeArgs(t, {
    PAPERCLIP_RUN_ID: runId,
    PAPERCLIP_API_KEY: "synthetic-key",
    PAPERCLIP_API_URL: "http://127.0.0.1:1/api",
  });
  const index = args.indexOf("--mcp-config");
  assert.notEqual(index, -1, "Claude should receive a per-run Paperclip MCP configuration");
  const config = args[index + 1];
  assert.ok(!config.includes("synthetic-key"), "The run token stays in the process environment");
  return JSON.parse(config).mcpServers.paperclip;
}

async function paperclipFixture(t) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, runId: req.headers["x-paperclip-run-id"] });
    const accepted = req.headers["x-paperclip-run-id"] === runId;
    res.writeHead(accepted ? 201 : 403, { "Content-Type": "application/json" });
    res.end(JSON.stringify(accepted ? { id: "synthetic-comment" } : { error: refusal }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", resolve);
  });
  return { requests, apiUrl: `http://[::1]:${server.address().port}/api` };
}

test("a bound Claude run configures the Paperclip stdio server under its existing name", (t) => {
  const config = paperclipConfig(t);
  assert.equal(config.type, "stdio");
  assert.equal(config.command, process.execPath);
  assert.match(config.args[0], /launch-paperclip-mcp\.mjs$/);
  assert.equal(config.env.PAPERCLIP_RUN_ID, "${PAPERCLIP_RUN_ID}");
  assert.equal(config.env.PAPERCLIP_API_KEY, "${PAPERCLIP_API_KEY}");
  assert.equal(config.env.PAPERCLIP_API_URL, "${PAPERCLIP_API_URL}");
});

test("Claude keeps its normal MCP configuration without a complete run context", (t) => {
  assert.ok(!claudeArgs(t, {}).includes("--mcp-config"));
  assert.ok(!claudeArgs(t, { PAPERCLIP_RUN_ID: runId }).includes("--mcp-config"));
});

test("the Claude run's Paperclip MCP comment sends X-Paperclip-Run-Id", integration, async (t) => {
  const config = paperclipConfig(t);
  const { requests, apiUrl } = await paperclipFixture(t);
  const resolve = createRequire(pathToFileURL(serverEntry)).resolve;
  const { Client } = await import(pathToFileURL(resolve("@modelcontextprotocol/sdk/client/index.js")));
  const { StdioClientTransport } = await import(pathToFileURL(resolve("@modelcontextprotocol/sdk/client/stdio.js")));
  const values = { PAPERCLIP_RUN_ID: runId, PAPERCLIP_API_KEY: "synthetic-key", PAPERCLIP_API_URL: apiUrl };
  // The installed launcher can prefer a host-wide API URL. Fence the test process to the fixture.
  const fence = `
    const fetchFixture = globalThis.fetch;
    const fixtureOrigin = new URL(process.env.PAPERCLIP_API_URL).origin;
    globalThis.fetch = (input, init) => {
      if (new URL(input).origin !== fixtureOrigin) {
        throw new Error("Unexpected fetch outside the loopback fixture");
      }
      return fetchFixture(input, { ...init, redirect: "error" });
    };
  `;
  const env = Object.fromEntries(Object.entries(values).map(([key, value]) => {
    assert.equal(config.env[key], "${" + key + "}");
    return [key, value];
  }));
  const transport = new StdioClientTransport({
    command: config.command,
    args: ["--import", `data:text/javascript,${encodeURIComponent(fence)}`, ...config.args],
    env,
  });
  const client = new Client({ name: "claude-paperclip-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: "paperclipAddComment", arguments: comment });
  assert.match(result.content[0].text, /synthetic-comment/);
  assert.deepEqual(requests, [{ method: "POST", path: "/api/issues/JOSA-1215/comments", runId }]);
});

test("Paperclip MCP propagates the loopback fixture's 403 for a comment without a run ID", integration, async (t) => {
  const { requests, apiUrl } = await paperclipFixture(t);
  const { createPaperclipMcpServer } = await import(pathToFileURL(serverEntry));
  const { tools } = createPaperclipMcpServer({ apiUrl, apiKey: "synthetic-key", runId: null });
  const result = await tools.find(({ name }) => name === "paperclipAddComment").execute(comment);
  assert.deepEqual(requests, [{ method: "POST", path: "/api/issues/JOSA-1215/comments", runId: undefined }]);
  assert.match(result.content[0].text, /403/);
  assert.match(result.content[0].text, new RegExp(refusal));
});

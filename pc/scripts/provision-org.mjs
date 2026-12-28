import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_API_BASE = "https://paperclip-mcp.joshsimpson.me"; // cloud since 11 Dec 2026 (was http://127.0.0.1:3100)
const DEFAULT_COMPANY_NAME = "Josh Agents";
const ON_DEMAND_ONLY = Object.freeze({
  heartbeat: {
    enabled: false,
    intervalSec: 0,
    wakeOnDemand: true,
  },
});

const PROJECTS = [
  {
    name: "Agent Ops",
    status: "in_progress",
    description:
      "Cross-agent coordination, Paperclip ops, and estate infrastructure",
    workspace: {
      name: "Agent Ops",
      sourceType: "local_path",
      cwd: "C:\\Users\\joshs\\ai-rules",
      isPrimary: true,
    },
  },
  {
    name: "PsychSift",
    status: "in_progress",
    description: "PsychSift application and Database worktree",
    workspace: {
      name: "PsychSift",
      sourceType: "local_path",
      cwd: "D:\\Worktrees\\Database",
      isPrimary: true,
    },
  },
  {
    name: "Ward Flow",
    status: "in_progress",
    description: "Ward Flow synthetic-only workspace",
    workspace: {
      name: "Ward Flow",
      sourceType: "local_path",
      cwd: "D:\\Worktrees\\Ward-Flow",
      isPrimary: true,
    },
  },
  {
    name: "Caring Contacts",
    status: "in_progress",
    description: "Caring Contacts standalone repository",
    workspace: {
      name: "Caring Contacts",
      sourceType: "local_path",
      cwd: "D:\\Repos\\Caring-contacts",
      isPrimary: true,
    },
  },
];

function stripAgentMeta(spec) {
  const { keySuffix: _keySuffix, boardKeyName: _boardKeyName, ...payload } = spec;
  return payload;
}

function buildAgentSpecs(ceoId) {
  return [
    {
      name: "hermes-cloud",
      keySuffix: "HERMES_CLOUD",
      boardKeyName: "paperclip-ceo-hermes-cloud",
      role: "ceo",
      title: "CEO / Master Controller",
      reportsTo: null,
      capabilities:
        "Cloud master controller coordinating all local and cloud agents over Tailscale HTTPS :3100.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-cloud.mjs"],
        cwd: "C:\\Users\\joshs\\.paperclip",
        timeoutSec: 1800, // aligned with sidecar maxExecutionMs (30m; docs/money-and-limits.md)
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "hermes-local",
      keySuffix: "HERMES_LOCAL",
      role: "devops",
      title: "Local Hands & PC Ops",
      reportsTo: ceoId,
      capabilities:
        "PC hands, local watchdog/gateway ops, Notion sync, and local mailbox review.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-local.mjs"],
        cwd: "C:\\Users\\joshs\\.paperclip",
        env: {
          HERMES_HOME: "C:\\Users\\joshs\\AppData\\Local\\hermes",
        },
        timeoutSec: 1800, // aligned with sidecar maxExecutionMs (30m)
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "claude-cli",
      keySuffix: "CLAUDE_CLI",
      role: "engineer",
      title: "Claude Code CLI Worker",
      reportsTo: ceoId,
      capabilities: "Claude Code local CLI coding, debugging, and reviews.",
      adapterType: "claude_local",
      adapterConfig: {
        command: "C:\\Users\\joshs\\.local\\bin\\claude.exe",
        cwd: "D:\\Worktrees\\Database",
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "claude-desktop",
      keySuffix: "CLAUDE_DESKTOP",
      role: "general",
      title: "Claude Desktop Interactive",
      reportsTo: ceoId,
      capabilities:
        "Interactive Claude Desktop MCP client (operated directly by Josh).",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["-e", "console.log('claude-desktop operates via MCP')"],
        cwd: "C:\\Users\\joshs\\.paperclip",
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "codex",
      keySuffix: "CODEX",
      role: "engineer",
      title: "Codex CLI Worker",
      reportsTo: ceoId,
      capabilities: "Codex CLI engineering worker and reviewer.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs"],
        cwd: "D:\\Worktrees\\Database",
        timeoutSec: 1800,
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "antigravity",
      keySuffix: "ANTIGRAVITY",
      role: "engineer",
      title: "Antigravity IDE / CLI Worker",
      reportsTo: ceoId,
      capabilities:
        "Antigravity IDE and agy CLI worker connected via Paperclip MCP.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["C:\\Users\\joshs\\.paperclip\\adapters\\run-agy.mjs"],
        cwd: "C:\\Users\\joshs\\.paperclip",
        timeoutSec: 1800, // aligned with sidecar maxExecutionMs (30m)
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "grokbot",
      keySuffix: "GROKBOT",
      role: "researcher",
      title: "Grok CLI Worker",
      reportsTo: ceoId,
      capabilities: "Grok CLI research and engineering worker.",
      adapterType: "grok_local",
      adapterConfig: {
        command: "C:\\Users\\joshs\\.grok\\bin\\grok.exe",
        cwd: "C:\\Users\\joshs\\.paperclip",
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "openclaw-local",
      keySuffix: "OPENCLAW_LOCAL",
      role: "general",
      title: "OpenClaw Local Browser & Node Worker",
      reportsTo: ceoId,
      capabilities: "Windows browser node and local OpenClaw relay worker.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [
          "C:\\Users\\joshs\\.paperclip\\adapters\\run-openclaw.mjs",
          "--target",
          "local",
        ],
        cwd: "C:\\Users\\joshs\\.paperclip",
        timeoutSec: 1800, // aligned with sidecar maxExecutionMs (30m); run-openclaw still caps --wait at 780s (840s < 900s)
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
    {
      name: "openclaw-cloud",
      keySuffix: "OPENCLAW_CLOUD",
      role: "general",
      title: "OpenClaw Cloud Worker",
      reportsTo: ceoId,
      capabilities: "Hostinger Cloud OpenClaw gateway worker via Tailnet WS relay.",
      adapterType: "process",
      adapterConfig: {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [
          "C:\\Users\\joshs\\.paperclip\\adapters\\run-openclaw.mjs",
          "--target",
          "cloud",
        ],
        cwd: "C:\\Users\\joshs\\.paperclip",
        timeoutSec: 1800, // aligned with sidecar maxExecutionMs (30m); run-openclaw still caps --wait at 780s (840s < 900s)
      },
      runtimeConfig: ON_DEMAND_ONLY,
    },
  ];
}

export const ORG_DEFINITION = {
  company: {
    name: DEFAULT_COMPANY_NAME,
    description:
      "Multi-agent orchestration hub for PsychSift, Ward Flow, Caring Contacts, and Agent Ops",
    budgetMonthlyCents: 0,
  },
  projects: PROJECTS,
  buildAgentSpecs,
};

function parseCliArgs(argv) {
  const opts = {
    apiBase: process.env.PAPERCLIP_API_URL?.trim() || DEFAULT_API_BASE,
    checkOnly: false,
    timeoutSec: 300,
    validateSchemas: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--api-base" && argv[i + 1]) {
      opts.apiBase = argv[++i].trim();
    } else if (a === "--timeout-sec" && argv[i + 1]) {
      opts.timeoutSec = Math.max(10, Number(argv[++i]) || 300);
    } else if (a === "--check-only") {
      opts.checkOnly = true;
    } else if (a === "--validate-schemas") {
      opts.validateSchemas = true;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node provision-org.mjs [--api-base URL] [--timeout-sec N] [--check-only] [--validate-schemas]",
      );
      process.exit(0);
    }
  }
  opts.apiBase = opts.apiBase.replace(/\/+$/, "").replace(/\/api$/, "");
  return opts;
}

function readHkcuEnvVar(name) {
  try {
    const out = execFileSync("reg.exe", ["query", "HKCU\\Environment", "/v", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const line = out
      .split(/\r?\n/)
      .find((l) => l.trim().toLowerCase().startsWith(name.toLowerCase()));
    if (!line) return null;
    const match = /^\s*\S+\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i.exec(line);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function writeHkcuEnvVarSilent(name, value) {
  execFileSync(
    "reg.exe",
    ["add", "HKCU\\Environment", "/v", name, "/t", "REG_SZ", "/d", value, "/f"],
    {
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

async function apiJson(apiBase, routePath, { method = "GET", token, body } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = ["Bearer", token].join(" ");
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${apiBase}/api${routePath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const detail =
      json && typeof json === "object" && "error" in json
        ? String(json.error)
        : `HTTP ${res.status}`;
    const err = new Error(`${method} /api${routePath} failed (${res.status}): ${detail}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function resolveBoardToken(apiBase, timeoutSec) {
  const envToken = process.env.PAPERCLIP_BOARD_TOKEN?.trim();
  if (envToken) {
    await apiJson(apiBase, "/cli-auth/me", { token: envToken });
    return { token: envToken, ephemeral: false };
  }

  const candidateStores = [
    process.env.PAPERCLIP_AUTH_STORE?.trim(),
    path.join(os.homedir(), ".paperclip", "auth.json"),
  ].filter(Boolean);

  for (const storePath of candidateStores) {
    if (!fs.existsSync(storePath)) continue;
    try {
      const store = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const cred = store?.credentials?.[apiBase];
      if (cred?.token) {
        await apiJson(apiBase, "/cli-auth/me", { token: cred.token });
        return { token: cred.token, ephemeral: false };
      }
    } catch {
      // Try next source or start a new challenge.
    }
  }

  const challenge = await apiJson(apiBase, "/cli-auth/challenges", {
    method: "POST",
    body: {
      command: "node provision-org.mjs",
      clientName: "paperclip provision-org",
      requestedAccess: "instance_admin_required",
      requestedCompanyId: null,
    },
  });

  const approvalUrl =
    challenge.approvalUrl || `${apiBase}${challenge.approvalPath}`;
  console.log(`BOARD_AUTH_APPROVAL_URL=${approvalUrl}`);
  console.log(
    `Waiting up to ${timeoutSec}s for Josh to approve board CLI access in browser...`,
  );

  const deadline = Math.min(
    Date.now() + timeoutSec * 1000,
    Date.parse(challenge.expiresAt) || Date.now() + timeoutSec * 1000,
  );
  const pollMs = Math.max(1000, challenge.suggestedPollIntervalMs || 1500);

  while (Date.now() < deadline) {
    const status = await apiJson(
      apiBase,
      `${challenge.pollPath}?token=${encodeURIComponent(challenge.token)}`,
    );
    if (status.status === "approved") {
      await apiJson(apiBase, "/cli-auth/me", {
        token: challenge.boardApiToken,
      });
      return { token: challenge.boardApiToken, ephemeral: true };
    }
    if (status.status === "cancelled" || status.status === "expired") {
      throw new Error(`CLI auth challenge ${status.status}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error("Timed out waiting for CLI auth challenge approval.");
}

async function ensureNamedBoardApiKey({
  apiBase,
  authToken,
  companyId,
  existingBoardKeys,
  boardEnvKey,
  boardKeyName,
}) {
  const existingToken = readHkcuEnvVar(boardEnvKey);
  if (existingToken) {
    try {
      const me = await apiJson(apiBase, "/cli-auth/me", { token: existingToken });
      const matchesName = existingBoardKeys.some(
        (k) => k.id === me?.keyId && k.name === boardKeyName,
      );
      if (me?.source === "board_key" && matchesName) {
        console.log(
          `Verified existing HKCU\\Environment ${boardEnvKey} (${boardKeyName}).`,
        );
        return;
      }
    } catch {
      // Missing, invalid, or legacy non-board token: mint a named board key below.
    }
  }

  const keyResp = await apiJson(apiBase, "/board-api-keys", {
    method: "POST",
    token: authToken,
    body: {
      name: boardKeyName,
      expiresAt: null,
      requestedCompanyId: companyId,
    },
  });
  if (!keyResp?.token) {
    throw new Error(`No token returned creating board key ${boardKeyName}`);
  }
  writeHkcuEnvVarSilent(boardEnvKey, keyResp.token);
  console.log(
    `Stored named Board API key ${boardEnvKey} (${boardKeyName}) in HKCU\\Environment (redacted).`,
  );
}

async function ensureAgentApiKey({ apiBase, authToken, agent, agentKeyEnvKey }) {
  const existingToken = readHkcuEnvVar(agentKeyEnvKey);
  if (existingToken) {
    try {
      const me = await apiJson(apiBase, "/agents/me", { token: existingToken });
      if (me?.id === agent.id) {
        console.log(
          `Verified existing HKCU\\Environment ${agentKeyEnvKey} for ${agent.name}.`,
        );
        return;
      }
    } catch {
      // Missing or invalid agent token: mint below.
    }
  }

  const keyResp = await apiJson(apiBase, `/agents/${agent.id}/keys`, {
    method: "POST",
    token: authToken,
    body: { name: "paperclip-agent-run", scope: { kind: "standard" } },
  });
  if (!keyResp?.token) {
    throw new Error(`No token returned creating agent key for ${agent.name}`);
  }
  writeHkcuEnvVarSilent(agentKeyEnvKey, keyResp.token);
  console.log(
    `Stored Agent API key ${agentKeyEnvKey} in HKCU\\Environment for ${agent.name} (redacted).`,
  );
}

async function runSchemaValidation() {
  const shared = await import(
    "file:///C:/Users/joshs/.paperclip/runtime/node_modules/@paperclipai/shared/dist/index.js"
  );
  shared.createCompanySchema.parse(ORG_DEFINITION.company);
  for (const project of ORG_DEFINITION.projects) {
    shared.createProjectSchema.parse(project);
  }
  const fakeUuid = "00000000-0000-4000-8000-000000000001";
  const agents = ORG_DEFINITION.buildAgentSpecs(fakeUuid);
  for (const spec of agents) {
    shared.createAgentSchema.parse(stripAgentMeta(spec));
  }
  shared.updateAgentSchema.parse({ runtimeConfig: ON_DEMAND_ONLY });
  shared.createBoardApiKeySchema.parse({
    name: "paperclip-ceo-hermes-cloud",
    expiresAt: null,
    requestedCompanyId: fakeUuid,
  });
  shared.createAgentKeySchema.parse({
    name: "paperclip-agent-run",
    scope: { kind: "standard" },
  });
  console.log(
    `Schema validation PASSED: 1 company, ${ORG_DEFINITION.projects.length} projects, ${agents.length} agents, board/agent key schemas.`,
  );
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.validateSchemas) {
    await runSchemaValidation();
    return;
  }

  const health = await apiJson(opts.apiBase, "/health");
  console.log(
    `Health: status=${health.status}, mode=${health.deploymentMode}, bootstrapStatus=${health.bootstrapStatus}`,
  );
  if (health.bootstrapStatus !== "ready") {
    console.error(
      "Bootstrap CEO sign-up is still pending. Ask Josh to complete the one-time bootstrap-ceo URL first.",
    );
    process.exit(2);
  }
  if (opts.checkOnly) {
    return;
  }

  const auth = await resolveBoardToken(opts.apiBase, opts.timeoutSec);
  try {
    const companies = await apiJson(opts.apiBase, "/companies", {
      token: auth.token,
    });
    let company = companies.find(
      (c) => c.name === ORG_DEFINITION.company.name,
    );
    if (!company) {
      company = await apiJson(opts.apiBase, "/companies", {
        method: "POST",
        token: auth.token,
        body: ORG_DEFINITION.company,
      });
      console.log(`Created company "${company.name}" (${company.id})`);
    } else {
      console.log(`Reusing company "${company.name}" (${company.id})`);
    }

    const existingProjects = await apiJson(
      opts.apiBase,
      `/companies/${company.id}/projects`,
      { token: auth.token },
    );
    for (const projSpec of ORG_DEFINITION.projects) {
      let proj = existingProjects.find((p) => p.name === projSpec.name);
      if (!proj) {
        proj = await apiJson(
          opts.apiBase,
          `/companies/${company.id}/projects`,
          { method: "POST", token: auth.token, body: projSpec },
        );
        console.log(`Created project "${proj.name}" (${proj.id})`);
      } else {
        console.log(`Reusing project "${proj.name}" (${proj.id})`);
      }
    }

    const existingAgents = await apiJson(
      opts.apiBase,
      `/companies/${company.id}/agents`,
      { token: auth.token },
    );

    const ensureAgent = async (spec) => {
      const payload = stripAgentMeta(spec);
      let agent = existingAgents.find((a) => a.name === payload.name);
      if (!agent) {
        agent = await apiJson(
          opts.apiBase,
          `/companies/${company.id}/agents`,
          { method: "POST", token: auth.token, body: payload },
        );
        existingAgents.push(agent);
        console.log(
          `Created agent "${agent.name}" (${agent.id}, adapter=${agent.adapterType}, role=${agent.role})`,
        );
      } else {
        const hb = agent.runtimeConfig?.heartbeat;
        if (
          hb?.enabled !== false ||
          hb?.intervalSec !== 0 ||
          hb?.wakeOnDemand !== true
        ) {
          agent = await apiJson(opts.apiBase, `/agents/${agent.id}`, {
            method: "PATCH",
            token: auth.token,
            body: { runtimeConfig: ON_DEMAND_ONLY },
          });
          console.log(`Updated runtimeConfig (on-demand only) for "${agent.name}".`);
        } else {
          console.log(
            `Reusing agent "${agent.name}" (${agent.id}, adapter=${agent.adapterType}, role=${agent.role})`,
          );
        }
      }
      return agent;
    };

    const ceoSpec = buildAgentSpecs(null)[0];
    const ceoAgent = await ensureAgent(ceoSpec);
    const fullSpecs = buildAgentSpecs(ceoAgent.id);

    const provisionedAgents = [{ spec: ceoSpec, agent: ceoAgent }];
    for (const spec of fullSpecs.slice(1)) {
      const agent = await ensureAgent(spec);
      provisionedAgents.push({ spec, agent });
    }

    writeHkcuEnvVarSilent("PAPERCLIP_API_URL", opts.apiBase);
    writeHkcuEnvVarSilent("PAPERCLIP_COMPANY_ID", company.id);
    console.log("Stored PAPERCLIP_API_URL and PAPERCLIP_COMPANY_ID in HKCU\\Environment.");

    const existingBoardKeys = await apiJson(opts.apiBase, "/board-api-keys", {
      token: auth.token,
    });

    for (const { spec, agent } of provisionedAgents) {
      const boardEnvKey = `PAPERCLIP_KEY_${spec.keySuffix}`;
      const agentIdEnvKey = `PAPERCLIP_AGENT_ID_${spec.keySuffix}`;
      const agentKeyEnvKey = `PAPERCLIP_AGENT_KEY_${spec.keySuffix}`;
      const boardKeyName = spec.boardKeyName ?? `paperclip-mcp-${agent.name}`;

      writeHkcuEnvVarSilent(agentIdEnvKey, agent.id);
      await ensureNamedBoardApiKey({
        apiBase: opts.apiBase,
        authToken: auth.token,
        companyId: company.id,
        existingBoardKeys,
        boardEnvKey,
        boardKeyName,
      });
      await ensureAgentApiKey({
        apiBase: opts.apiBase,
        authToken: auth.token,
        agent,
        agentKeyEnvKey,
      });
    }

    console.log(
      "Org provisioning COMPLETE (on-demand only: enabled=false, intervalSec=0, wakeOnDemand=true across all 9 agents).",
    );
  } finally {
    if (auth.ephemeral) {
      try {
        await apiJson(opts.apiBase, "/cli-auth/revoke-current", {
          method: "POST",
          token: auth.token,
          body: {},
        });
        console.log("Revoked ephemeral provisioning board token.");
      } catch {
        // Non-fatal cleanup.
      }
    }
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url.toLowerCase() ===
    pathToFileURL(fs.realpathSync(process.argv[1])).href.toLowerCase();

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

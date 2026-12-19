#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { audit } from "./mcp-config-audit.mjs";

const PORTAL = "https://mcp-portal.joshsimpson.me/mcp";
const GATEWAY = "https://mcp.joshsimpson.me/mcp";
const CLIENT_FORMAT = {
  claude: "json",
  codex: "toml",
  antigravity: "json",
  hermes: "yaml",
  openclaw: "json",
  grok: "json",
};
const FORMATS = new Set(Object.values(CLIENT_FORMAT));
const REF_FIELDS = ["portalClientId", "portalClientSecret", "gatewayMailToken"];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const USAGE = [
  "Usage: node vm/verification/door-config-gen.mjs --manifest <json> --out-dir <staging directory>",
  "       [--portal-proof-passed] [--mail-via-portal]",
  "See vm/verification/fixtures/doors-manifest.example.json for the input format.",
  "secretRefs must be environment variable names. The generator never reads their values.",
  "Antigravity output is a plugin MCP snippet with declared credential variables.",
  "Grok output is a JSON reference for the hosted connector setup.",
  "Existing snippets are protected from overwrite.",
].join("\n");

function render(client, servers) {
  if (client === "codex") {
    return Object.entries(servers).map(([name, { url, tokens, bearer }]) => {
      const auth = bearer
        ? ["bearer_token_env_var = " + JSON.stringify(bearer)]
        : ["[mcp_servers." + name + ".env_http_headers]",
          ...Object.entries(tokens).map(([header, ref]) => JSON.stringify(header) + " = " + JSON.stringify(ref))];
      return ["[mcp_servers." + name + "]", "url = " + JSON.stringify(url), ...auth].join("\n");
    }).join("\n\n") + "\n";
  }

  const placeholder = (ref) => "$" + "{" + ref + "}";
  const entries = Object.entries(servers).map(([name, { url, tokens, bearer }]) => {
    const headers = bearer
      ? { Authorization: "Bearer " + placeholder(bearer) }
      : Object.fromEntries(Object.entries(tokens).map(([header, ref]) => [header, placeholder(ref)]));
    const server = { url, headers };
    if (client === "claude" || client === "grok") server.type = "http";
    if (client === "openclaw") server.transport = "streamable-http";
    if (client === "antigravity") {
      server.variables = [...new Set(bearer ? [bearer] : Object.values(tokens))].map((ref) => ({ name: ref }));
    }
    return [name, server];
  });

  if (client === "hermes") {
    const lines = entries.flatMap(([name, { url, headers }]) => [
      "    " + name + ":",
      "        url: " + JSON.stringify(url),
      "        headers:",
      ...Object.entries(headers).map(([header, value]) => "            " + header + ": " + JSON.stringify(value)),
    ]);
    return ["mcp_servers:", ...lines, ""].join("\n");
  }
  const map = Object.fromEntries(entries);
  const config = client === "openclaw" ? { mcp: { servers: map } } : { mcpServers: map };
  return JSON.stringify(config, null, 2) + "\n";
}

function snippets(manifest, mailViaPortal) {
  if (!Array.isArray(manifest?.agents) || manifest.agents.length === 0) {
    throw new Error("manifest must contain a non-empty agents array");
  }
  const ids = new Set();
  return manifest.agents.map((agent, index) => {
    const { id, client, format, secretRefs } = agent ?? {};
    const label = "agents[" + index + "]";
    if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ||
        id.length > 64 || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id)) {
      throw new Error(label + " must have a valid lowercase agent ID");
    }
    if (ids.has(id)) throw new Error(label + " has a duplicate agent ID");
    ids.add(id);
    if (!FORMATS.has(format)) throw new Error(label + " has an unknown format. Use json, toml, or yaml.");
    if (typeof client !== "string" || !Object.hasOwn(CLIENT_FORMAT, client) || CLIENT_FORMAT[client] !== format) {
      throw new Error(label + " has an unknown client or incompatible format");
    }
    for (const field of REF_FIELDS) {
      if (typeof secretRefs?.[field] !== "string" || !ENV_NAME.test(secretRefs[field])) {
        throw new Error(label + ".secretRefs." + field + " must be an environment variable name");
      }
    }

    const portal = { url: PORTAL, tokens: {
      "CF-Access-Client-Id": secretRefs.portalClientId,
      "CF-Access-Client-Secret": secretRefs.portalClientSecret,
    } };
    // Once both routes use the same endpoint and credentials, register it only once.
    const servers = mailViaPortal
      ? { "portal-tools-and-mail": portal }
      : { "portal-tools": portal, "gateway-mail": { url: GATEWAY, bearer: secretRefs.gatewayMailToken } };
    const file = id + "." + format;
    const content = render(client, servers);
    const { counts } = audit(file, content);
    if (counts.portal !== 1 ||
        counts.gateway !== (mailViaPortal ? 0 : 1) ||
        counts.mailViaPortal !== Number(mailViaPortal)) {
      throw new Error(label + " failed the MCP routing audit");
    }
    return { file, content };
  });
}

function main() {
  const { values: flags } = parseArgs({
    options: {
      manifest: { type: "string" },
      "out-dir": { type: "string" },
      "portal-proof-passed": { type: "boolean" },
      "mail-via-portal": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (flags.help) { console.log(USAGE); return; }
  if (!flags.manifest || !flags["out-dir"]) throw new Error(USAGE);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(flags.manifest, "utf8"));
  } catch (error) {
    throw new Error(error.code ? "cannot read manifest (" + error.code + ")" : "manifest is not valid JSON");
  }

  // Validate and audit the complete batch before touching the output directory.
  const mailViaPortal = Boolean(flags["portal-proof-passed"] && flags["mail-via-portal"]);
  const out = flags["out-dir"];
  const output = snippets(manifest, mailViaPortal);
  if (output.some(({ file }) => existsSync(join(out, file)))) {
    throw new Error("output already contains a generated filename. Choose a fresh staging directory.");
  }
  mkdirSync(out, { recursive: true });
  for (const { file, content } of output) writeFileSync(join(out, file), content, { flag: "wx" });
  console.log("Wrote " + output.length + " MCP snippets. Mail route: " + (mailViaPortal ? "portal" : "gateway"));
}

try {
  main();
} catch (error) {
  console.error("door-config-gen: " + (error.code ?? error.message));
  process.exitCode = 2;
}

#!/usr/bin/env node
// Audits MCP client configs (claude/codex/hermes/openclaw): classifies servers, flags mail via portal.
// Never prints env/header values or secret-looking args.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";

const PORTAL_HOST = "mcp-portal.joshsimpson.me";
const GATEWAY_HOST = "mcp.joshsimpson.me";
const FORMATS = ["claude", "codex", "hermes", "openclaw", "auto"];
const SECRET_FLAGS = new Set(["--token", "--key", "--secret", "--password"]);

class AuditError extends Error {}
const fail = (m) => { throw new AuditError(m); };

// ---- flow-value parser shared by TOML (sep "=") and YAML flow (sep ":") ----
function makeFlow(src, sep, what) {
  let i = 0;
  const err = (m) => fail(`${what}: ${m}`);
  const ws = () => { while (i < src.length && /[ \t\r\n]/.test(src[i])) i++; };
  function str() {
    const q = src[i++];
    let out = "";
    if (q === "'") {
      while (i < src.length && src[i] !== "'") out += src[i++];
      if (src[i] !== "'") err("unterminated string");
      i++;
      return out;
    }
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") {
        const c = src[++i];
        const m = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
        if (!(c in m)) err("unsupported escape");
        out += m[c];
      } else out += src[i];
      i++;
    }
    if (src[i] !== '"') err("unterminated string");
    i++;
    return out;
  }
  function bare(stops) {
    let s = "";
    while (i < src.length && !stops.includes(src[i])) s += src[i++];
    s = s.trim();
    if (!s) err("empty value");
    return s;
  }
  function scalar(s) {
    if (s === "true") return true;
    if (s === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (sep === ":" ) {
      if (/[\[\]{}]/.test(s) || /:\s/.test(s)) err(`unsupported value "${s.slice(0, 20)}"`);
      return s;
    }
    err("unsupported bare value");
  }
  function value() {
    ws();
    const c = src[i];
    if (c === undefined) err("missing value");
    if (c === '"' || c === "'") return str();
    if (c === "[") {
      i++;
      const arr = [];
      for (;;) {
        ws();
        if (src[i] === "]") { i++; return arr; }
        arr.push(value());
        ws();
        if (src[i] === ",") i++;
        else if (src[i] !== "]") err("bad array");
      }
    }
    if (c === "{") {
      i++;
      const obj = {};
      for (;;) {
        ws();
        if (src[i] === "}") { i++; return obj; }
        let k;
        if (src[i] === '"' || src[i] === "'") k = str();
        else k = bare([sep, ",", "}", " ", "\t"]);
        ws();
        if (src[i] !== sep) err("bad inline table");
        i++;
        obj[k] = value();
        ws();
        if (src[i] === ",") i++;
        else if (src[i] !== "}") err("bad inline table");
      }
    }
    return scalar(bare([",", "]", "}", "\n"]));
  }
  return { value, done: () => { ws(); return i >= src.length; }, pos: () => i };
}

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

// ---- TOML ----
function parseKeyPath(s, what) {
  const parts = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === " ") i++;
    let k = "";
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      while (i < s.length && s[i] !== q) k += s[i++];
      if (s[i] !== q) fail(`${what}: unterminated quoted key`);
      i++;
    } else {
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) k += s[i++];
    }
    if (!k) fail(`${what}: bad key`);
    parts.push(k);
    while (s[i] === " ") i++;
    if (i < s.length) { if (s[i] !== ".") fail(`${what}: bad key`); i++; }
  }
  if (!parts.length) fail(`${what}: empty key`);
  return parts;
}
function descend(root, path, what) {
  let cur = root;
  for (const p of path) {
    if (cur[p] === undefined) cur[p] = {};
    else if (Array.isArray(cur[p]) && cur[p].length > 0 && typeof cur[p].at(-1) === "object" && !Array.isArray(cur[p].at(-1))) {
      cur = cur[p].at(-1);
      continue;
    } else if (typeof cur[p] !== "object" || cur[p] === null || Array.isArray(cur[p])) fail(`${what}: key conflict at ${p}`);
    cur = cur[p];
  }
  return cur;
}
function descendArray(root, path, what) {
  const parent = descend(root, path.slice(0, -1), what);
  const last = path.at(-1);
  if (parent[last] === undefined) parent[last] = [];
  else if (!Array.isArray(parent[last])) fail(`${what}: key conflict at ${last}`);
  const item = {};
  parent[last].push(item);
  return item;
}
export function parseToml(text) {
  const root = {};
  let cur = root;
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const what = `TOML line ${n + 1}`;
    let line = stripComment(lines[n]).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      if (line.startsWith("[[")) {
        if (!line.endsWith("]]")) fail(`${what}: malformed array-of-tables header`);
        cur = descendArray(root, parseKeyPath(line.slice(2, -2), what), what);
        continue;
      }
      if (!line.endsWith("]")) fail(`${what}: unsupported or malformed table header`);
      cur = descend(root, parseKeyPath(line.slice(1, -1), what), what);
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) fail(`${what}: expected key = value`);
    const keyPath = parseKeyPath(line.slice(0, eq).trim(), what);
    let rest = line.slice(eq + 1).trim();
    // multi-line arrays / inline tables
    const depth = (s) => { let d = 0, q = null; for (let i = 0; i < s.length; i++) { const c = s[i]; if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === "[" || c === "{") d++; else if (c === "]" || c === "}") d--; } return d; };
    while (depth(rest) > 0 && n + 1 < lines.length) rest += " " + stripComment(lines[++n]).trim();
    const f = makeFlow(rest, "=", what);
    const v = f.value();
    if (!f.done()) fail(`${what}: trailing characters`);
    const parent = descend(cur, keyPath.slice(0, -1), what);
    parent[keyPath.at(-1)] = v;
  }
  return root;
}

// ---- YAML (block maps, block lists of scalars, block scalars, flow values) ----
const BLOCK_SCALAR_RE = /^([|>])([+-]?[1-9]?|[1-9][+-]?)$/;
export function parseYaml(text) {
  const rawLines = text.split(/\r?\n/);
  const rows = [];
  rawLines.forEach((raw, idx) => {
    if (/\t/.test(raw.match(/^\s*/)[0])) fail(`YAML line ${idx + 1}: tab indentation`);
    const l = stripComment(raw).replace(/\s+$/, "");
    if (!l.trim() || l.trim() === "---") return;
    rows.push({ indent: l.match(/^ */)[0].length, text: l.trim(), n: idx + 1, rawIdx: idx });
  });
  let p = 0;
  function readBlockScalar(header, parentIndent, afterRawIdx) {
    const m = BLOCK_SCALAR_RE.exec(header);
    const style = m[1];
    const ind = m[2];
    const chomp = ind.includes("-") ? "strip" : ind.includes("+") ? "keep" : "clip";
    const explicitDigit = ind.match(/[1-9]/);
    let blockIndent = explicitDigit ? parentIndent + Number(explicitDigit[0]) : null;
    const collected = [];
    let lastRaw = afterRawIdx;
    for (let idx = afterRawIdx + 1; idx < rawLines.length; idx++) {
      const raw = rawLines[idx];
      if (/^\s*$/.test(raw)) {
        collected.push({ blank: true, content: "" });
        lastRaw = idx;
        continue;
      }
      if (/\t/.test(raw.match(/^\s*/)[0])) fail(`YAML line ${idx + 1}: tab indentation`);
      const spaces = raw.match(/^ */)[0].length;
      if (blockIndent === null) {
        if (spaces <= parentIndent) break;
        blockIndent = spaces;
      } else if (spaces < blockIndent) {
        break;
      }
      collected.push({ blank: false, content: raw.slice(blockIndent) });
      lastRaw = idx;
    }
    while (p < rows.length && rows[p].rawIdx <= lastRaw) p++;
    let trailingBlanks = 0;
    while (collected.length && collected.at(-1).blank) {
      collected.pop();
      trailingBlanks++;
    }
    if (!collected.length) return chomp === "keep" ? "\n".repeat(trailingBlanks) : "";
    let body;
    if (style === "|") {
      body = collected.map((item) => item.content).join("\n");
    } else {
      body = "";
      for (let i = 0; i < collected.length; i++) {
        const cur = collected[i];
        if (i === 0) body = cur.content;
        else if (cur.blank) body += "\n";
        else if (collected[i - 1].blank) body += cur.content;
        else body += ` ${cur.content}`;
      }
    }
    if (chomp === "strip") return body;
    if (chomp === "keep") return `${body}\n${"\n".repeat(trailingBlanks)}`;
    return `${body}\n`;
  }
  function scalarOrFlow(s, n, parentIndent = 0, rawIdx = -1) {
    const what = `YAML line ${n}`;
    if (BLOCK_SCALAR_RE.test(s)) return readBlockScalar(s, parentIndent, rawIdx);
    const f = makeFlow(s, ":", what);
    if (/^["'\[{]/.test(s)) {
      const v = f.value();
      if (!f.done()) fail(`${what}: trailing characters`);
      return v;
    }
    if (s === "" || s === "~" || s === "null") return null;
    if (/^[|>&*!]/.test(s)) fail(`${what}: unsupported YAML construct`);
    const v = f.value();
    if (!f.done()) fail(`${what}: trailing characters`);
    return v;
  }
  function block(indent) {
    if (p >= rows.length) return {};
    if (rows[p].text.startsWith("- ") || rows[p].text === "-") {
      const arr = [];
      while (p < rows.length && rows[p].indent === indent && rows[p].text.startsWith("- ")) {
        const row = rows[p++];
        arr.push(scalarOrFlow(row.text.slice(2).trim(), row.n, row.indent, row.rawIdx));
      }
      return arr;
    }
    const obj = {};
    while (p < rows.length && rows[p].indent === indent) {
      const { text: t, n, rawIdx } = rows[p];
      let k, rest;
      if (t[0] === '"' || t[0] === "'") {
        const m = t.match(/^("([^"]*)"|'([^']*)')\s*:(\s+(.*))?$/);
        if (!m) fail(`YAML line ${n}: bad key`);
        k = m[2] ?? m[3]; rest = (m[5] ?? "").trim();
      } else {
        const m = t.match(/^([A-Za-z0-9_.\-/]+)\s*:(\s+(.*))?$/);
        if (!m) fail(`YAML line ${n}: expected "key: value"`);
        k = m[1]; rest = (m[3] ?? "").trim();
      }
      p++;
      if (rest === "") {
        if (p < rows.length && rows[p].indent > indent) obj[k] = block(rows[p].indent);
        else if (p < rows.length && rows[p].indent === indent && rows[p].text.startsWith("- ")) obj[k] = block(indent);
        else obj[k] = null;
      } else obj[k] = scalarOrFlow(rest, n, indent, rawIdx);
    }
    if (p < rows.length && rows[p].indent > indent) fail(`YAML line ${rows[p].n}: unexpected indentation`);
    return obj;
  }
  if (!rows.length) return {};
  const v = block(rows[0].indent);
  if (p < rows.length) fail(`YAML line ${rows[p].n}: unexpected content`);
  return v;
}

// ---- format handling ----
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

function detect(file, text) {
  const ext = extname(file).toLowerCase();
  if (ext === ".toml") return "codex";
  if (ext === ".yaml" || ext === ".yml") return "hermes";
  let j;
  try { j = JSON.parse(text); } catch { fail("cannot auto-detect format: not JSON/TOML/YAML"); }
  if (isObj(j) && isObj(j.mcpServers)) return "claude";
  if (isObj(j) && isObj(j.mcp)) return "openclaw";
  return fail("cannot auto-detect format: no mcpServers or mcp object");
}

function extractServers(format, text) {
  let map;
  if (format === "codex") map = parseToml(text).mcp_servers;
  else if (format === "hermes") map = parseYaml(text).mcp_servers;
  else {
    let j;
    try { j = JSON.parse(text); } catch (e) { fail(`invalid JSON: ${e.message}`); }
    if (format === "claude") map = j?.mcpServers;
    else map = isObj(j?.mcp?.servers) ? j.mcp.servers : j?.mcp?.mcpServers ?? (isObj(j?.mcp) && !("servers" in j.mcp) ? j.mcp : undefined);
  }
  if (map === undefined || map === null) return {};
  if (!isObj(map)) fail(`${format}: servers section is not a map`);
  for (const [k, v] of Object.entries(map)) if (!isObj(v)) fail(`${format}: server "${k}" is not a map`);
  return map;
}

const SENSITIVE_HEADER_RE = /^([A-Za-z0-9-]*(?:authorization|token|secret|key|cookie|password)[A-Za-z0-9-]*\s*:\s*).+$/i;
function redactArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args)) fail("args must be an array");
  const out = [];
  let hide = false;
  for (const a of args) {
    const s = String(a);
    if (hide) { out.push("[REDACTED]"); hide = false; continue; }
    if (SECRET_FLAGS.has(s.toLowerCase())) { out.push(s); hide = true; continue; }
    const eq = s.indexOf("=");
    if (eq >= 0) { out.push(`${s.slice(0, eq)}=[REDACTED]`); continue; }
    if (/\bbearer\s+\S+/i.test(s)) { out.push(s.replace(/\b(bearer\s+)\S+/gi, "$1[REDACTED]")); continue; }
    const hdr = SENSITIVE_HEADER_RE.exec(s);
    if (hdr) { out.push(`${hdr[1]}[REDACTED]`); continue; }
    if (/^[A-Za-z0-9+/_-]{20,}={0,2}$/.test(s)) { out.push("[REDACTED]"); continue; }
    out.push(s);
  }
  return out;
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return fail(`invalid server url`); }
}

function hostsInArgs(args) {
  if (!Array.isArray(args)) return [];
  const hosts = [];
  for (const a of args) {
    const matches = String(a).match(/https?:\/\/[^\s"'<>]+/ig);
    if (!matches) continue;
    for (const raw of matches) {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        if (h) hosts.push(h);
      } catch {
        // Ignore unparseable URL-like tokens in stdio args.
      }
    }
  }
  return hosts;
}

const isLocalHost = (h) => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";

function classify(name, cfg) {
  const url = cfg.url ?? cfg.httpUrl ?? cfg.serverUrl;
  let host = null;
  let transport = "stdio";
  if (typeof url === "string") {
    host = hostOf(url);
    transport = cfg.type === "sse" || cfg.transport === "sse" ? "sse" : "http";
  } else if (typeof cfg.command !== "string") fail(`server "${name}" has neither command nor url`);
  else {
    const argHosts = hostsInArgs(cfg.args);
    if (argHosts.includes(PORTAL_HOST)) host = PORTAL_HOST;
    else if (argHosts.includes(GATEWAY_HOST)) host = GATEWAY_HOST;
    else {
      const remote = argHosts.find((h) => !isLocalHost(h));
      if (remote) host = remote;
    }
  }
  let cls;
  if (host === PORTAL_HOST) cls = "portal";
  else if (host === GATEWAY_HOST) cls = "gateway";
  else if (host === null && transport === "stdio" && lname(name) === "josh-mcp-gateway") cls = "gateway";
  else if (host === null || isLocalHost(host)) cls = "local";
  else cls = "other";
  return { cls, host, transport };
}

function toolList(cfg, keys) {
  const out = [];
  for (const k of keys) {
    if (Array.isArray(cfg[k])) out.push(...cfg[k].map(String));
    else if (isObj(cfg[k])) out.push(...Object.keys(cfg[k]));
  }
  return out;
}

function isExcludedTool(tool, excluded) {
  const t = tool.toLowerCase();
  for (const ex of excluded) {
    if (ex.endsWith("*") ? t.startsWith(ex.slice(0, -1)) : t === ex) return true;
  }
  return false;
}

function allowedTools(cfg) {
  const included = toolList(cfg, ["allowedTools", "allowed_tools", "enabledTools", "enabled_tools", "alwaysAllow", "tools"]);
  const excluded = toolList(cfg, ["excludedTools", "excluded_tools", "disabledTools", "disabled_tools"]).map((t) => t.toLowerCase());
  if (!excluded.length) return included;
  return included.filter((t) => !isExcludedTool(t, excluded));
}

const MAIL_SERVER_RE = /(?:mail|outlook|gmail|wa[_-]?health)/i;
const MAIL_TOOL_RE = /(?:^|[:._-])(?:mail|outlook|gmail|wa[_-]?health)(?:[:._-]|$)/i;

export function audit(file, text, requested = "auto") {
  const format = requested === "auto" ? detect(file, text) : requested;
  const map = extractServers(format, text);
  const servers = [];
  const flags = [];
  const counts = { portal: 0, gateway: 0, local: 0, other: 0, mailViaPortal: 0 };
  for (const [name, cfg] of Object.entries(map)) {
    const { cls, host, transport } = classify(name, cfg);
    counts[cls]++;
    const entry = { name, class: cls, transport, host };
    if (transport === "stdio") entry.args = redactArgs(cfg.args);
    const env = cfg.env;
    if (isObj(env)) entry.envKeys = Object.keys(env);
    const hdr = cfg.headers ?? cfg.http_headers;
    if (isObj(hdr)) entry.headerKeys = Object.keys(hdr);
    servers.push(entry);
    if (cls === "portal") {
      if (MAIL_SERVER_RE.test(name)) flags.push({ flag: "mailViaPortal", server: name, reason: "server name hints mail" });
      else if (allowedTools(cfg).some((t) => MAIL_TOOL_RE.test(t)))
        flags.push({ flag: "mailViaPortal", server: name, reason: "allowed tools include mail/outlook/wa_health" });
    }
  }
  counts.mailViaPortal = flags.filter((f) => f.flag === "mailViaPortal").length;
  return { file: basename(file), format, servers, counts, flags };
}
const lname = (s) => s.toLowerCase();

export function proofLine(r) {
  const c = r.counts;
  return `[PROOF] mcp_config_audit file=${r.file} portal=${c.portal} gateway=${c.gateway} local=${c.local} other=${c.other} mail_via_portal=${c.mailViaPortal}`;
}

function main(argv) {
  let config, format = "auto";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") config = argv[++i];
    else if (argv[i] === "--format") format = argv[++i];
    else fail(`unknown argument ${argv[i]}`);
  }
  if (!config) fail("usage: mcp-config-audit.mjs --config <path> [--format claude|codex|hermes|openclaw|auto]");
  if (!FORMATS.includes(format)) fail(`unknown format ${format}`);
  let text;
  try { text = readFileSync(config, "utf8"); } catch (e) { fail(`cannot read ${basename(config)}: ${e.code ?? "error"}`); }
  const report = audit(config, text, format);
  console.log(JSON.stringify(report, null, 2));
  console.log(proofLine(report));
  return report.counts.mailViaPortal > 0 ? 3 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("mcp-config-audit.mjs")) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) {
    if (!(e instanceof AuditError)) throw e;
    console.error(`mcp-config-audit: ${e.message}`);
    process.exitCode = 2;
  }
}

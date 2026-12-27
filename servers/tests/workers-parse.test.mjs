import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSecrets } from "../../vm/services/paperclip-phi.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVERS_DIR = path.resolve(TEST_DIR, "..");
const WORKERS_DIR = path.join(SERVERS_DIR, "workers");
const PORTAL_DIR = path.join(SERVERS_DIR, "portal");

const EXPECTED_WORKERS = [
  "josh-mcp-broker",
  "josh-mcp-comms",
  "josh-mcp-control",
];

const ENTRY_CANDIDATES = [
  "src/index.ts",
  "src/index.mts",
  "src/index.mjs",
  "src/index.js",
];

const CONFIG_CANDIDATES = [
  "wrangler.toml",
  "wrangler.jsonc",
  "wrangler.json",
  "cloudflare.config.ts",
];

const FORBIDDEN_EXACT_NAMES = new Set([
  ".dev.vars",
  ".env",
  "node_modules",
  ".wrangler",
  ".cloudflare",
  "dist",
  "build",
  "tokens.json",
  "paperclip-hub",
]);

const FORBIDDEN_EXTENSIONS = [".dpapi", ".pem"];

const EXTRA_SECRET_PATTERNS = [
  {
    id: "jwt_literal",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: "bearer_literal",
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  },
];

const ASSIGNED_SECRET_RE =
  /(?:["'`]?(?:cf-access-client-secret|client[_-]?secret|api[_-]?key|auth[_-]?token|access[_-]?token|private[_-]?key)["'`]?\s*(?::|=)\s*)(?:(["'`])([^"'`\r\n]{16,})\1|([^\s"'`${}<>#;,]{16,}))/gi;

const PLACEHOLDER_VALUE_RE =
  /^(?:your[-_]|replace[-_]|example[-_]|placeholder|dummy|redacted|changeme|<|\$\{|process\.env|env\.|[xX*.-]{12,}$)/i;

/**
 * Strip TypeScript types when needed and syntax-check ESM output via Node.
 * Optionally validates `cloudflare.config.ts` worker metadata when `expectedWorkerName` is set.
 */
export function parseTsModule(text, options = {}) {
  const source = String(text ?? "");
  const jsSource = stripTypeScriptTypes(source);
  try {
    execFileSync(process.execPath, ["--input-type=module", "--check"], {
      input: jsSource,
      stdio: "pipe",
    });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : err.message;
    throw new SyntaxError(`Module syntax check failed: ${stderr}`);
  }

  if (options.expectedWorkerName) {
    validateCloudflareConfigMetadata(jsSource, options.expectedWorkerName);
  }
  return { jsSource };
}

function findMatchingBraceEnd(source, openBraceIndex) {
  let depth = 0;
  let inString = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inString = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function validateCloudflareConfigMetadata(jsSource, expectedWorkerName) {
  const workerMatch = /\bworker\s*:\s*\{/.exec(jsSource);
  assert.ok(workerMatch, "cloudflare.config.ts missing worker object");

  const openBrace = jsSource.indexOf("{", workerMatch.index);
  const closeBrace = findMatchingBraceEnd(jsSource, openBrace);
  assert.ok(closeBrace > openBrace, "cloudflare.config.ts has unclosed worker block");

  const workerBlock = jsSource.slice(openBrace, closeBrace + 1);
  const nameMatch = /\bname\s*:\s*(["'])([^"']+)\1/.exec(workerBlock);
  assert.ok(nameMatch, "cloudflare.config.ts missing worker.name");
  assert.equal(
    nameMatch[2],
    expectedWorkerName,
    `worker.name (${nameMatch[2]}) must match directory name (${expectedWorkerName})`,
  );

  const compatMatch = /\bcompatibilityDate\s*:\s*(["'])(\d{4}-\d{2}-\d{2})\1/.exec(
    workerBlock,
  );
  assert.ok(compatMatch, "cloudflare.config.ts missing valid worker.compatibilityDate (YYYY-MM-DD)");

  const domainsMatch = /\bdomains\s*:\s*\[([^\]]*)\]/s.exec(workerBlock);
  assert.ok(domainsMatch, "cloudflare.config.ts missing worker.domains array");
  const domains = [...domainsMatch[1].matchAll(/(["'])([^"']+)\1/g)].map((m) => m[2].trim());
  assert.ok(domains.length > 0 && domains.every((d) => d.length > 0 && d.includes(".")),
    "cloudflare.config.ts worker.domains must contain at least one domain");
}

/**
 * Strip `//` and `/* *\/` comments plus trailing commas outside string literals, then JSON.parse.
 */
export function parseJsonc(text) {
  const src = String(text ?? "");
  let withoutComments = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") {
        i += 1;
      }
      if (i < src.length && src[i] === "\n") {
        withoutComments += "\n";
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < src.length) {
        if (src[i] === "*" && src[i + 1] === "/") {
          closed = true;
          i += 1;
          break;
        }
        if (src[i] === "\n") {
          withoutComments += "\n";
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError("Unterminated block comment in JSONC");
      }
      continue;
    }

    withoutComments += ch;
  }

  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j += 1;
      }
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        continue;
      }
    }

    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }

  if (inDouble || inSingle) {
    throw new SyntaxError("Unterminated string literal in TOML");
  }
  return line;
}

function splitTopLevelCommas(inner) {
  const parts = [];
  let current = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) throw new SyntaxError("Unmatched ']' in TOML value");
    } else if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) throw new SyntaxError("Unmatched '}' in TOML value");
    }

    if (ch === "," && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (inDouble || inSingle) throw new SyntaxError("Unterminated string in TOML value");
  if (bracketDepth !== 0) throw new SyntaxError("Unclosed '[' in TOML array");
  if (braceDepth !== 0) throw new SyntaxError("Unclosed '{' in TOML inline table");

  const tail = current.trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function parseTomlValue(raw) {
  const val = raw.trim();
  if (!val) throw new SyntaxError("Empty TOML value");

  if (val.startsWith('"')) {
    if (val.length < 2 || !val.endsWith('"')) {
      throw new SyntaxError(`Malformed double-quoted string: ${val}`);
    }
    return JSON.parse(val);
  }

  if (val.startsWith("'")) {
    if (val.length < 2 || !val.endsWith("'") || val.slice(1, -1).includes("'")) {
      throw new SyntaxError(`Malformed single-quoted string: ${val}`);
    }
    return val.slice(1, -1);
  }

  if (val === "true") return true;
  if (val === "false") return false;

  if (/^[+-]?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?$/.test(val)) {
    return Number(val.replace(/_/g, ""));
  }

  if (val.startsWith("[")) {
    if (!val.endsWith("]")) {
      throw new SyntaxError(`Unclosed array in TOML: ${val}`);
    }
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitTopLevelCommas(inner);
    return items.map((item) => parseTomlValue(item));
  }

  if (val.startsWith("{")) {
    if (!val.endsWith("}")) {
      throw new SyntaxError(`Unclosed inline table in TOML: ${val}`);
    }
    const inner = val.slice(1, -1).trim();
    if (!inner) return {};
    const table = {};
    for (const pair of splitTopLevelCommas(inner)) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) throw new SyntaxError(`Invalid inline table entry: ${pair}`);
      const k = pair.slice(0, eqIdx).trim();
      const v = pair.slice(eqIdx + 1).trim();
      if (!/^[A-Za-z0-9_-]+$/.test(k)) {
        throw new SyntaxError(`Invalid TOML key in inline table: ${k}`);
      }
      table[k] = parseTomlValue(v);
    }
    return table;
  }

  throw new SyntaxError(`Invalid TOML value: ${val}`);
}

function countUnclosedDelimiters(text) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let brackets = 0;
  let braces = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[") brackets += 1;
    else if (ch === "]") brackets -= 1;
    else if (ch === "{") braces += 1;
    else if (ch === "}") braces -= 1;
  }

  return { brackets, braces };
}

function assignTomlPath(target, dottedKey, value) {
  const parts = dottedKey.split(".").map((p) => p.trim());
  for (const p of parts) {
    if (!/^[A-Za-z0-9_-]+$/.test(p)) {
      throw new SyntaxError(`Invalid TOML key segment: ${p}`);
    }
  }
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (cursor[part] === undefined) {
      cursor[part] = {};
    } else if (typeof cursor[part] !== "object" || Array.isArray(cursor[part])) {
      throw new SyntaxError(`Key conflict at ${part}`);
    }
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

/**
 * Basic strict TOML parser for wrangler.toml configs.
 * Supports sections [a.b], [[array]], strings, arrays (incl. multiline), inline tables, booleans, and numbers.
 */
export function parseTomlBasic(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const root = {};
  let currentSection = root;

  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripTomlComment(lines[i]).trim();
    if (!clean) continue;

    if (clean.startsWith("[")) {
      const isArrayTable = clean.startsWith("[[");
      const validClose = isArrayTable ? clean.endsWith("]]") : clean.endsWith("]");
      if (!validClose) {
        throw new SyntaxError(`Malformed TOML section header on line ${i + 1}: ${clean}`);
      }
      const headerBody = (isArrayTable ? clean.slice(2, -2) : clean.slice(1, -1)).trim();
      if (!headerBody) {
        throw new SyntaxError(`Empty TOML section header on line ${i + 1}`);
      }
      const segments = headerBody.split(".").map((s) => s.trim());
      for (const seg of segments) {
        if (!/^[A-Za-z0-9_-]+$/.test(seg)) {
          throw new SyntaxError(`Invalid TOML section name "${seg}" on line ${i + 1}`);
        }
      }

      let cursor = root;
      for (let s = 0; s < segments.length - 1; s += 1) {
        const seg = segments[s];
        if (cursor[seg] === undefined) cursor[seg] = {};
        cursor = Array.isArray(cursor[seg])
          ? cursor[seg][cursor[seg].length - 1]
          : cursor[seg];
        if (typeof cursor !== "object" || cursor === null) {
          throw new SyntaxError(`Invalid TOML table nesting at ${seg}`);
        }
      }
      const last = segments[segments.length - 1];
      if (isArrayTable) {
        if (cursor[last] === undefined) cursor[last] = [];
        if (!Array.isArray(cursor[last])) {
          throw new SyntaxError(`Cannot redefine table "${last}" as array of tables`);
        }
        const entry = {};
        cursor[last].push(entry);
        currentSection = entry;
      } else {
        if (cursor[last] === undefined) cursor[last] = {};
        if (typeof cursor[last] !== "object" || Array.isArray(cursor[last])) {
          throw new SyntaxError(`Invalid TOML table "${last}"`);
        }
        currentSection = cursor[last];
      }
      continue;
    }

    const eqIndex = clean.indexOf("=");
    if (eqIndex <= 0) {
      throw new SyntaxError(`Expected key = value on line ${i + 1}: ${clean}`);
    }

    const key = clean.slice(0, eqIndex).trim();
    let valueText = clean.slice(eqIndex + 1).trim();

    if (!valueText) {
      throw new SyntaxError(`Missing value for key "${key}" on line ${i + 1}`);
    }

    let counts = countUnclosedDelimiters(valueText);
    while ((counts.brackets > 0 || counts.braces > 0) && i + 1 < lines.length) {
      i += 1;
      const nextClean = stripTomlComment(lines[i]).trim();
      if (nextClean) {
        valueText += ` ${nextClean}`;
      }
      counts = countUnclosedDelimiters(valueText);
    }
    if (counts.brackets !== 0 || counts.braces !== 0) {
      throw new SyntaxError(`Unclosed bracket or brace for key "${key}"`);
    }

    assignTomlPath(currentSection, key, parseTomlValue(valueText));
  }

  return root;
}

function extractRelativeImports(source) {
  const specs = new Set();
  const importFromRe =
    /(?:^|[;\n])\s*(?:import|export)\b[^;'"]*?\bfrom\s*(['"])(\.\.?\/[^'"]+\.(?:ts|mts|mjs|js))\1/gm;
  const bareImportRe =
    /(?:^|[;\n])\s*import\s*(['"])(\.\.?\/[^'"]+\.(?:ts|mts|mjs|js))\1/gm;
  const dynamicImportRe =
    /\bimport\s*\(\s*(['"])(\.\.?\/[^'"]+\.(?:ts|mts|mjs|js))\1\s*\)/g;

  for (const re of [importFromRe, bareImportRe, dynamicImportRe]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source)) !== null) {
      specs.add(m[2]);
    }
  }
  return [...specs];
}

function parseScriptFile(filePath) {
  const content = readFileSync(filePath, "utf8");
  if (filePath.endsWith(".ts") || filePath.endsWith(".mts")) {
    parseTsModule(content);
  } else {
    execFileSync(process.execPath, ["--input-type=module", "--check"], {
      input: content,
      stdio: "pipe",
    });
  }
  return content;
}

function verifyFileAndRelativeImports(filePath, visited = new Set()) {
  const resolved = path.resolve(filePath);
  if (visited.has(resolved)) return;
  visited.add(resolved);

  assert.ok(
    existsSync(resolved) && statSync(resolved).isFile(),
    `Missing source file: ${resolved}`,
  );
  const content = parseScriptFile(resolved);

  for (const spec of extractRelativeImports(content)) {
    const target = path.resolve(path.dirname(resolved), spec);
    assert.ok(
      existsSync(target) && statSync(target).isFile(),
      `Unresolved relative import "${spec}" in ${resolved} -> ${target}`,
    );
    verifyFileAndRelativeImports(target, visited);
  }
}

export function checkForbiddenPathName(relPath) {
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  const reasons = [];

  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (FORBIDDEN_EXACT_NAMES.has(lower) || /^\.env(?:\..+)?$/i.test(lower)) {
      reasons.push(`forbidden_segment:${seg}`);
    }
    if (lower.includes("paperclip-hub") && !reasons.includes(`forbidden_segment:${seg}`)) {
      reasons.push(`forbidden_hub_name:${seg}`);
    }
  }

  const base = segments[segments.length - 1] ?? "";
  const lowerBase = base.toLowerCase();
  for (const ext of FORBIDDEN_EXTENSIONS) {
    if (lowerBase.endsWith(ext)) {
      reasons.push(`forbidden_extension:${ext}`);
    }
  }

  return { blocked: reasons.length > 0, reasons };
}

export function scanContentForSecrets(content) {
  const text = String(content ?? "");
  const reasons = [];

  const phiSecretCheck = checkSecrets(text);
  if (phiSecretCheck.blocked) {
    reasons.push(...phiSecretCheck.reasons);
  }

  for (const { id, re } of EXTRA_SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) {
      reasons.push(id);
    }
  }

  ASSIGNED_SECRET_RE.lastIndex = 0;
  let m;
  while ((m = ASSIGNED_SECRET_RE.exec(text)) !== null) {
    const val = (m[2] ?? m[3] ?? "").trim();
    if (!val || PLACEHOLDER_VALUE_RE.test(val)) continue;
    reasons.push("assigned_secret_literal");
    break;
  }

  return { blocked: reasons.length > 0, reasons: [...new Set(reasons)] };
}

function collectTreeEntries(dirPath, rootDir = dirPath, out = []) {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    const relPath = path.relative(rootDir, fullPath);
    out.push({
      fullPath,
      relPath,
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
    });
    if (entry.isDirectory()) {
      collectTreeEntries(fullPath, rootDir, out);
    }
  }
  return out;
}

test("1. Expected directory layout and no paperclip-hub under servers/", () => {
  for (const worker of EXPECTED_WORKERS) {
    const workerPath = path.join(WORKERS_DIR, worker);
    assert.ok(
      existsSync(workerPath) && statSync(workerPath).isDirectory(),
      `Missing worker directory: ${workerPath}`,
    );
  }

  const guardPath = path.join(WORKERS_DIR, "shared", "guard.ts");
  assert.ok(existsSync(guardPath) && statSync(guardPath).isFile(), `Missing ${guardPath}`);
  parseScriptFile(guardPath);

  const entries = collectTreeEntries(SERVERS_DIR);
  const hubHits = entries.filter((e) => e.name.toLowerCase().includes("paperclip-hub"));
  assert.deepEqual(
    hubHits.map((e) => e.relPath),
    [],
    "paperclip-hub must not exist anywhere under servers/",
  );
});

test("2. Worker entrypoints and relative imports parse cleanly", () => {
  for (const worker of EXPECTED_WORKERS) {
    const workerPath = path.join(WORKERS_DIR, worker);
    const entryRel = ENTRY_CANDIDATES.find((rel) => existsSync(path.join(workerPath, rel)));
    assert.ok(entryRel, `Missing entrypoint (${ENTRY_CANDIDATES.join(", ")}) in ${worker}`);
    verifyFileAndRelativeImports(path.join(workerPath, entryRel));
  }
});

test("3. Worker configs (cloudflare.config.ts / wrangler.*) and package JSON files parse cleanly", () => {
  for (const worker of EXPECTED_WORKERS) {
    const workerPath = path.join(WORKERS_DIR, worker);
    const presentConfigs = CONFIG_CANDIDATES.filter((file) =>
      existsSync(path.join(workerPath, file)),
    );
    assert.ok(
      presentConfigs.length >= 1,
      `Worker ${worker} must contain at least one of ${CONFIG_CANDIDATES.join(", ")}`,
    );

    for (const cfgFile of presentConfigs) {
      const fullPath = path.join(workerPath, cfgFile);
      const text = readFileSync(fullPath, "utf8");
      if (cfgFile === "wrangler.toml") {
        const parsed = parseTomlBasic(text);
        assert.equal(parsed.name, worker, `wrangler.toml name mismatch in ${worker}`);
      } else if (cfgFile === "wrangler.jsonc" || cfgFile === "wrangler.json") {
        const parsed = parseJsonc(text);
        assert.equal(parsed.name, worker, `${cfgFile} name mismatch in ${worker}`);
      } else if (cfgFile === "cloudflare.config.ts") {
        parseTsModule(text, { expectedWorkerName: worker });
        verifyFileAndRelativeImports(fullPath);
      }
    }

    const pkgPath = path.join(workerPath, "package.json");
    assert.ok(existsSync(pkgPath), `Missing package.json in ${worker}`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    assert.equal(pkg.name, worker, `package.json name must equal ${worker}`);

    for (const optionalJson of ["tsconfig.json", "package-lock.json"]) {
      const jsonPath = path.join(workerPath, optionalJson);
      if (existsSync(jsonPath)) {
        JSON.parse(readFileSync(jsonPath, "utf8"));
      }
    }
  }
});

test("4. Portal config and policy.ts pass fail-closed and parse checks", () => {
  const portalConfigPath = path.join(PORTAL_DIR, "portal-config.json");
  assert.ok(existsSync(portalConfigPath), "Missing servers/portal/portal-config.json");
  const config = JSON.parse(readFileSync(portalConfigPath, "utf8"));

  assert.equal(config.authPolicy?.requireCloudflareAccess, true);
  assert.equal(config.authPolicy?.allowUnauthenticated, false);
  assert.equal(config.guardrails?.phiAllowed, false);
  assert.equal(config.guardrails?.waHealthMailAllowed, false);

  const upstreamWorkers = new Set(
    (config.upstreams ?? []).map((upstream) => upstream.worker),
  );
  for (const worker of EXPECTED_WORKERS) {
    assert.ok(
      upstreamWorkers.has(worker),
      `portal-config.json upstreams missing worker "${worker}"`,
    );
  }

  const policyPath = path.join(PORTAL_DIR, "policy.ts");
  assert.ok(existsSync(policyPath), "Missing servers/portal/policy.ts");
  const policyText = readFileSync(policyPath, "utf8");
  parseTsModule(policyText);

  const expectedGuardImport = path.resolve(PORTAL_DIR, "../workers/shared/guard.ts");
  assert.ok(
    existsSync(expectedGuardImport),
    "Relative import ../workers/shared/guard.ts from policy.ts does not exist",
  );
  verifyFileAndRelativeImports(policyPath);
});

test("5. Zero forbidden filenames under servers/ and zero secret literals under servers/{workers,portal}/", () => {
  const entries = collectTreeEntries(SERVERS_DIR);

  for (const entry of entries) {
    const pathCheck = checkForbiddenPathName(entry.relPath);
    assert.equal(
      pathCheck.blocked,
      false,
      `Forbidden path under servers/: ${entry.relPath} (${pathCheck.reasons.join(", ")})`,
    );
  }

  // Secret-literal scan stays scoped to the rescued A13 workers and C115 portal trees (PR #175);
  // servers/pc/browser-use/ Python helpers/tests contain sanitizer regexes and keyword arguments
  // that trip pattern-based secret checks and are covered by GitGuardian instead.
  for (const rootDir of [WORKERS_DIR, PORTAL_DIR]) {
    for (const entry of collectTreeEntries(rootDir, SERVERS_DIR)) {
      if (entry.isFile) {
        const content = readFileSync(entry.fullPath, "utf8");
        const secretCheck = scanContentForSecrets(content);
        assert.equal(
          secretCheck.blocked,
          false,
          `Secret pattern detected in ${entry.relPath}: ${secretCheck.reasons.join(", ")}`,
        );
      }
    }
  }
});

test("6a. Negative & positive unit tests for parseTomlBasic", () => {
  const validToml = `
# Worker config
name = "josh-mcp-test"
compatibility_date = "2026-12-01"
workers_dev = false
routes = [
  "mcp-test.joshsimpson.me/*", # trailing comment
]

[vars]
READ_ONLY_MODE = "true"
MAX_ITEMS = 25
`;
  const parsed = parseTomlBasic(validToml);
  assert.equal(parsed.name, "josh-mcp-test");
  assert.equal(parsed.workers_dev, false);
  assert.deepEqual(parsed.routes, ["mcp-test.joshsimpson.me/*"]);
  assert.equal(parsed.vars.READ_ONLY_MODE, "true");
  assert.equal(parsed.vars.MAX_ITEMS, 25);

  assert.throws(() => parseTomlBasic('name = "unclosed\n'), SyntaxError);
  assert.throws(() => parseTomlBasic("routes = [\"a\"\n"), SyntaxError);
  assert.throws(() => parseTomlBasic("[unclosed_section\nname = \"x\""), SyntaxError);
  assert.throws(() => parseTomlBasic("bare invalid line without equals\n"), SyntaxError);
  assert.throws(() => parseTomlBasic("name = unquoted_bareword\n"), SyntaxError);
});

test("6b. Negative & positive unit tests for parseJsonc", () => {
  const validJsonc = `{
    // Line comment with URL https://example.com/a//b
    "name": "josh-mcp-test",
    /* Block comment */
    "compatibility_date": "2026-12-01",
    "vars": {
      "NOTE": "keep /* literal */ and // intact",
    },
  }`;
  const parsed = parseJsonc(validJsonc);
  assert.equal(parsed.name, "josh-mcp-test");
  assert.equal(parsed.vars.NOTE, "keep /* literal */ and // intact");

  assert.throws(() => parseJsonc('{\n  /* unterminated comment\n  "name": "x"\n}'), SyntaxError);
  assert.throws(() => parseJsonc('{\n  "name": "x"\n  "bad": 1\n}'), SyntaxError);
  assert.throws(() => parseJsonc('{\n  "name": ,\n}'), SyntaxError);
});

test("6c. Negative unit tests for parseTsModule", () => {
  assert.throws(
    () => parseTsModule("export function broken(: string { return 1; }"),
    SyntaxError,
  );
  assert.throws(
    () => parseTsModule("const x = { unclosed: [1, 2;"),
    SyntaxError,
  );
  assert.throws(
    () =>
      parseTsModule(
        'export default { worker: { name: "wrong-name", compatibilityDate: "2026-12-01", domains: ["a.example.com"] } };',
        { expectedWorkerName: "josh-mcp-comms" },
      ),
    /must match directory name/,
  );
});

test("6d. Negative unit tests for secret and exclusion scanners", () => {
  // Construct synthetic secret strings via concatenation so scanners never flag this test file
  const fakeOpenAi = ["sk", "proj", "a".repeat(24)].join("-");
  const fakeJwt = [`eyJ${"a".repeat(12)}`, `eyJ${"b".repeat(12)}`, "c".repeat(14)].join(".");
  const fakeBearer = ["Bearer", "z".repeat(24)].join(" ");
  const fakeSecretAssign = `${["client", "secret"].join("_")} = "${"q".repeat(22)}"`;

  assert.equal(scanContentForSecrets(`TOKEN=${fakeOpenAi}`).blocked, true);
  assert.equal(scanContentForSecrets(`auth: ${fakeJwt}`).blocked, true);
  assert.equal(scanContentForSecrets(`Authorization: ${fakeBearer}`).blocked, true);
  assert.equal(scanContentForSecrets(fakeSecretAssign).blocked, true);

  // Normal code identifiers & prose mentions must not false-positive
  assert.equal(
    scanContentForSecrets("const domain = env.ACCESS_TEAM_DOMAIN;\n// never print `client_secret`").blocked,
    false,
  );

  // Forbidden paths
  for (const badPath of [
    "workers/josh-mcp-comms/.dev.vars",
    "workers/josh-mcp-comms/.env",
    "workers/josh-mcp-comms/.env.local",
    "workers/josh-mcp-comms/node_modules/zod/index.js",
    "workers/paperclip-hub/index.ts",
    "portal/cert.pem",
    "portal/secret.dpapi",
  ]) {
    assert.equal(
      checkForbiddenPathName(badPath).blocked,
      true,
      `Expected forbidden path to be flagged: ${badPath}`,
    );
  }
});

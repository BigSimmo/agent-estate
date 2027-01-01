#!/usr/bin/env node
// Read-only Cloudflare inventory export (JOSA-1102). GET requests only.
// Usage: CLOUDFLARE_API_TOKEN=... node registry/cloudflare-export.mjs [--out-dir DIR] [--repos a,b,c | --repos-file FILE] [--dry-run] [--worker-source] [--d1-schema]
// Opt-in extras (JOSA-1294; off by default, also CLOUDFLARE_EXPORT_WORKER_SOURCE=1 / CLOUDFLARE_EXPORT_D1_SCHEMA=1):
//   --worker-source  GET /accounts/{id}/workers/scripts/{name}/content/v2 -> workers/<account>/<name>.js (or workers/<account>/<name>/<part> when multipart)
//     https://developers.cloudflare.com/api/workers/legacy/scripts/content/methods/get/
//   --d1-schema      one fixed read-only SELECT on sqlite_master per D1 database via
//     POST /accounts/{id}/d1/database/{db}/query -> d1/<account>/<name>.sql (schema SQL only, no data rows)
//     https://developers.cloudflare.com/api/d1/methods/query/
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://api.cloudflare.com/client/v4";
export const PAGES_PER_PAGE = 10; // Cloudflare Pages list projects: per_page max 10
const SECRET_KEY = /secret|token|key|password|value/i;

export function stripSecrets(v) {
  if (Array.isArray(v)) return v.map(stripSecrets);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) if (!SECRET_KEY.test(k)) out[k] = stripSecrets(val);
    return out;
  }
  return v;
}

const EMAIL_RE = /[^\s@"']+@[^\s@"']+\.[^\s@"']+/g;
const TOKEN_TYPE = /token/i;

// Redact one Access policy rule list (include/exclude/require): keep rule types, drop identities/ids.
export function redactAccessRules(rules) {
  if (!Array.isArray(rules)) return rules;
  const redactAll = (v) =>
    Array.isArray(v) ? v.map(redactAll)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactAll(x)]))
    : v == null ? v : "<redacted>";
  const scrub = (v) =>
    Array.isArray(v) ? v.map(scrub)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(stripSecrets(v)).map(([k, x]) => [k, scrub(x)]))
    : typeof v === "string" ? v.replace(EMAIL_RE, "<redacted-email>")
    : v;
  return rules.map((rule) => {
    if (!rule || typeof rule !== "object") return rule;
    return Object.fromEntries(Object.entries(rule).map(([type, body]) => [
      type,
      TOKEN_TYPE.test(type) ? redactAll(body)
        : type === "email" ? (body && typeof body === "object" ? { ...scrub(body), email: "<redacted-email>" } : "<redacted-email>")
        : scrub(body),
    ]));
  });
}

// One-way mark of a rule list, taken before redaction, so a swapped key or person shows as a change without being named.
export const ruleMark = (rules) => createHash("sha256").update(JSON.stringify(sortKeys(rules ?? []))).digest("hex").slice(0, 16);

// Zone settings worth keeping: how visitors are met. Values are plain words such as "strict", never secrets.
const ZONE_SETTINGS = ["always_use_https", "browser_check", "min_tls_version", "security_level", "ssl", "tls_1_3"];

export function createClient({ fetch: fetchImpl = globalThis.fetch, token, timeoutMs = 30000 }) {
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
  async function request(method, p, params = {}) {
    if (String(method).toUpperCase() !== "GET") throw new Error(`Refusing non-GET request (${method}); this exporter is read-only`);
    const url = new URL(BASE + p);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const signal = AbortSignal.timeout(timeoutMs);
    let res, body = null;
    try {
      res = await fetchImpl(url.toString(), { method: "GET", signal, headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
      try { body = await res.json(); } catch (e) { if (signal.aborted) throw e; /* handled below */ }
    } catch (e) {
      const timedOut = signal.aborted || e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new Error(`Cloudflare GET ${p} failed: ${timedOut ? `timed out after ${timeoutMs}ms` : "network error"}`);
    }
    if (!res.ok || !body || body.success === false) {
      const msg = (body?.errors || []).map((e) => e.message).join("; ") || "no detail";
      throw new Error(`Cloudflare GET ${p} failed: HTTP ${res.status}: ${msg}`);
    }
    return body;
  }
  // perPage: most list endpoints accept 50, but Pages projects rejects anything above 10.
  async function list(p, params = {}, pick = (r) => r, perPage = 50) {
    const all = [];
    for (let page = 1; page <= 1000; page++) {
      const body = await request("GET", p, { ...params, page, per_page: perPage });
      all.push(...(pick(body.result) || []));
      const total = body.result_info?.total_pages ?? 1;
      if (page >= total) break;
    }
    return all;
  }
  // Cursor paging (R2): follow result_info.cursor until absent.
  async function listCursor(p, params = {}, pick = (r) => r) {
    const all = [];
    let cursor;
    const seen = new Set();
    for (let i = 0; i < 1000; i++) {
      const body = await request("GET", p, { ...params, per_page: 50, ...(cursor ? { cursor } : {}) });
      all.push(...(pick(body.result) || []));
      cursor = body.result_info?.cursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return all;
  }
  // Raw GET returning bytes + Content-Type (Worker content may be a single script or multipart/form-data). 204 => null (e.g. assets-only Worker).
  async function requestRaw(p) {
    const signal = AbortSignal.timeout(timeoutMs);
    let res, out = null;
    try {
      res = await fetchImpl(BASE + p, { method: "GET", signal, headers: { Authorization: `Bearer ${token}` } });
      if (res.ok && res.status !== 204) out = { contentType: res.headers.get("content-type") || "", buffer: Buffer.from(await res.arrayBuffer()) };
    } catch (e) {
      const timedOut = signal.aborted || e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new Error(`Cloudflare GET ${p} failed: ${timedOut ? `timed out after ${timeoutMs}ms` : "network error"}`);
    }
    if (!res.ok) throw new Error(`Cloudflare GET ${p} failed: HTTP ${res.status}`);
    return out;
  }
  // The one documented non-GET call: a D1 read query. Pinned to the fixed schema SELECT; anything else is refused before any request.
  async function d1Query(accountId, dbId, sql) {
    assertSelectOnly(sql);
    if (sql !== D1_SCHEMA_SQL) throw new Error("Refusing D1 query: only the fixed schema query may run");
    const p = `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(dbId)}/query`;
    const signal = AbortSignal.timeout(timeoutMs);
    let res, body = null;
    try {
      res = await fetchImpl(BASE + p, {
        method: "POST", signal,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ sql }),
      });
      try { body = await res.json(); } catch { /* handled below */ }
    } catch (e) {
      const timedOut = signal.aborted || e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new Error(`Cloudflare D1 query failed: ${timedOut ? `timed out after ${timeoutMs}ms` : "network error"}`);
    }
    if (!res.ok || !body || body.success === false) {
      throw new Error(`Cloudflare D1 query failed: HTTP ${res.status}: ${(body?.errors || []).map((e) => e.message).join("; ") || "no detail"}`);
    }
    return body.result?.[0]?.results ?? [];
  }
  return { request, requestRaw, d1Query, list, listCursor };
}

export function assertSelectOnly(sql) {
  const s = String(sql ?? "").trim().replace(/;\s*$/, "");
  if (!/^select\s/i.test(s) || s.includes(";")) throw new Error("Refusing D1 query: only a single SELECT statement is allowed");
  return s;
}

// Fixed schema query: table/index/view/trigger DDL only, tables first so replaying the file works. No user tables are read, so no data rows can be returned.
export const D1_SCHEMA_SQL =
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 WHEN 'trigger' THEN 3 ELSE 4 END, name";

const shortHash = (n) => createHash("sha256").update(String(n)).digest("hex").slice(0, 8);
// Collision-safe path segment: never traversal, never empty; a hash of the raw name is added whenever sanitising changed it.
const safeFile = (n) => {
  const raw = String(n ?? "");
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  if (clean === "") return `unnamed-${shortHash(raw)}`;
  if (clean === raw) return clean;
  const i = clean.lastIndexOf(".");
  return i > 0 ? `${clean.slice(0, i)}-${shortHash(raw)}${clean.slice(i)}` : `${clean}-${shortHash(raw)}`;
};
// Multipart part filename -> relative path (subfolders kept, "." / ".." / empty segments dropped).
const safePartPath = (n) => {
  const segs = String(n ?? "").split(/[\\/]+/).filter((x) => x && x !== "." && x !== "..").map(safeFile);
  return segs.length ? path.join(...segs) : safeFile("");
};
const isMultipart = (ct) => /^multipart\/form-data/i.test(ct);

const byKey = (...keys) => (a, b) => {
  for (const k of keys) {
    const x = String(a[k] ?? ""), y = String(b[k] ?? "");
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const render = (v) => JSON.stringify(sortKeys(v), null, 2) + "\n";
const githubTag = (tags) => {
  const t = (tags || []).find((x) => /^github:/i.test(x));
  return t ? t.slice(7) : null;
};
const repoName = (full) => (full ? full.split("/").pop() : null);

export async function runExport({ fetch, token, outDir = "registry/cloudflare", repos = null, dryRun = false, workerSource = false, d1Schema = false }) {
  const c = createClient({ fetch, token });
  const accounts = (await c.list("/accounts")).map((a) => ({ id: a.id, name: a.name }));
  const zones = (await c.list("/zones")).map((z) => ({ id: z.id, name: z.name, accountId: z.account?.id ?? null }));

  const extras = {}; // relative path -> bytes or text (opt-in)
  const extraPaths = new Set();
  const extraOwners = new Map();
  const registerExtraOwner = (root, accountId, hasOutput = false) => {
    const ownerKey = root.toLowerCase();
    const owner = extraOwners.get(ownerKey);
    if (owner && owner.accountId !== accountId) throw new Error("Cloudflare export has an ambiguous account directory");
    extraOwners.set(ownerKey, { root, accountId, hasOutput: hasOutput || owner?.hasOutput || false });
  };
  const addExtra = (relative, content, accountId) => {
    const root = path.join(...relative.split(path.sep).slice(0, 2));
    registerExtraOwner(root, accountId, true);
    const key = relative.toLowerCase();
    if (extraPaths.has(key)) throw new Error("Cloudflare export has a duplicate output path");
    extraPaths.add(key);
    extras[relative] = content;
  };
  const dns = [], routesByScript = {}, access = [], workers = [], pages = [], r2 = [], protection = [];
  // The export key may lack a permission for these newer lists. No fault here may lose the rest of the backup, so the
  // file says "could not be read" instead: silence would look like "no rules".
  const optional = async (label, read, none = false) => {
    try { return { label, readable: true, data: await read() }; } catch (e) {
      if (none && /HTTP 404:/.test(e.message)) return { label, readable: true, data: [] }; // no rules were ever made
      return { label, readable: false, data: null };
    }
  };
  for (const z of zones) {
    for (const r of await c.list(`/zones/${z.id}/dns_records`)) {
      const rec = { zone: z.name, type: r.type, name: r.name, proxied: r.proxied ?? null, ttl: r.ttl ?? null };
      if (r.type !== "TXT") rec.content = r.content; // TXT content can carry tokens
      dns.push(rec);
    }
    for (const [label, phase] of [["firewall rules", "http_request_firewall_custom"], ["visitor limits", "http_ratelimit"]]) {
      protection.push({ where: z.name, ...await optional(label, async () =>
        ((await c.request("GET", `/zones/${z.id}/rulesets/phases/${phase}/entrypoint`)).result?.rules || []).map((r) =>
          ({ description: r.description ?? null, action: r.action, enabled: r.enabled ?? true, expression: r.expression, ratelimit: r.ratelimit ?? null, details: r.action_parameters ?? null })), true) });
    }
    protection.push({ where: z.name, ...await optional("security settings", async () =>
      ((await c.request("GET", `/zones/${z.id}/settings`)).result || []).filter((x) => ZONE_SETTINGS.includes(x.id))
        .map((x) => ({ id: x.id, setting: x.value })).sort(byKey("id"))) });
    for (const r of await c.list(`/zones/${z.id}/workers/routes`)) {
      if (r.script) (routesByScript[r.script] ||= []).push(r.pattern);
    }
  }
  for (const a of accounts) {
    const acctDir = safeFile(a.id);
    if (workerSource) registerExtraOwner(path.join("workers", acctDir), a.id);
    if (d1Schema) registerExtraOwner(path.join("d1", acctDir), a.id);
    for (const app of await c.list(`/accounts/${a.id}/access/apps`)) {
      const policies = (await c.list(`/accounts/${a.id}/access/apps/${app.id}/policies`)).map((p) =>
        ({ name: p.name, decision: p.decision, mark: ruleMark([p.include, p.exclude, p.require]), include: redactAccessRules(p.include), exclude: redactAccessRules(p.exclude), require: redactAccessRules(p.require) })
      ).sort(byKey("name"));
      access.push({ account: a.name, name: app.name, domain: app.domain, policies });
    }
    for (const s of await c.list(`/accounts/${a.id}/workers/scripts`)) {
      const name = s.id || s.name;
      const worker = { account: a.name, name, routes: (routesByScript[name] || []).sort(), repo: githubTag(s.tags) };
      workers.push(worker);
      const script = `/accounts/${encodeURIComponent(a.id)}/workers/scripts/${encodeURIComponent(name)}`;
      // Two accounts can each hold a program of the same name; keep them apart when comparing.
      const where = accounts.length > 1 ? `${name} (account ${a.name || a.id}, ${a.id.slice(0, 8)})` : name;
      protection.push({ where, ...await optional("program settings", async () => {
        const settings = (await c.request("GET", `${script}/settings`)).result;
        const timers = (await c.request("GET", `${script}/schedules`)).result;
        const open = (await c.request("GET", `${script}/subdomain`)).result;
        return { // names and kinds only: the settings' contents can be private
          bindings: (settings?.bindings || []).map((b) => `${b.type}: ${b.name}`).sort(),
          timers: (timers?.schedules || []).map((t) => t.cron).sort(),
          publicTestAddress: open?.enabled ?? null,
        };
      }) });
      if (workerSource) {
        const src = await c.requestRaw(`/accounts/${encodeURIComponent(a.id)}/workers/scripts/${encodeURIComponent(name)}/content/v2`);
        // HTTP 204: files only, no program. Marked so that a check can tell it from code that went missing.
        if (!src && s.has_assets !== false) worker.assetsOnly = true;
        if (src && isMultipart(src.contentType)) {
          const form = await new Response(src.buffer, { headers: { "content-type": src.contentType } }).formData();
          for (const [key, part] of form.entries()) {
            const bytes = typeof part === "string" ? Buffer.from(part, "utf8") : Buffer.from(await part.arrayBuffer());
            addExtra(path.join("workers", acctDir, safeFile(name), safePartPath(typeof part === "string" ? key : part.name || key)), bytes, a.id);
          }
        } else if (src) {
          addExtra(path.join("workers", acctDir, `${safeFile(name)}.js`), src.buffer, a.id);
        }
      }
    }
    protection.push({ where: a.name, ...await optional("web addresses of programs", async () =>
      ((await c.request("GET", `/accounts/${a.id}/workers/domains`)).result || []).map((d) => `${d.hostname} -> ${d.service}`).sort()) });
    protection.push({ where: a.name, ...await optional("private links (tunnels)", async () =>
      (await c.list(`/accounts/${a.id}/cfd_tunnel`, { is_deleted: false })).map((t) => ({ id: t.id, name: t.name })).sort(byKey("name"))) });
    if (d1Schema) {
      for (const db of await c.list(`/accounts/${a.id}/d1/database`)) {
        const rows = await c.d1Query(a.id, db.uuid || db.id, D1_SCHEMA_SQL);
        const ddl = rows.map((r) => String(r.sql).replace(/;?\s*$/, ";")).join("\n\n");
        addExtra(path.join("d1", acctDir, `${safeFile(db.name)}.sql`), `-- D1 schema only (no data): ${db.name}\n${ddl}\n`, a.id);
      }
    }
    for (const p of await c.list(`/accounts/${a.id}/pages/projects`, {}, (r) => r, PAGES_PER_PAGE)) {
      const cfg = p.source?.config;
      pages.push({ account: a.name, name: p.name, repo: cfg?.owner && cfg?.repo_name ? `${cfg.owner}/${cfg.repo_name}` : null });
    }
    for (const b of await c.listCursor(`/accounts/${a.id}/r2/buckets`, {}, (r) => r?.buckets)) r2.push({ account: a.name, name: b.name });
  }

  const files = {
    "accounts.json": accounts.sort(byKey("name", "id")),
    "zones.json": zones.sort(byKey("name")),
    "dns.json": dns.sort(byKey("zone", "type", "name", "content")),
    "access.json": access.sort(byKey("account", "name", "domain")),
    "workers.json": workers.sort(byKey("account", "name")),
    "pages.json": pages.sort(byKey("account", "name")),
    "r2.json": r2.sort(byKey("account", "name")),
  };
  for (const k of Object.keys(files)) if (k !== "access.json") files[k] = stripSecrets(files[k]); // access.json is redacted rule-by-rule

  files["protection.json"] = protection.sort(byKey("where", "label")); // built from named fields above, nothing to strip

  const known = repos ? new Set(repos.map((r) => r.toLowerCase())) : null;
  const i71 = [];
  for (const [kind, items] of [["worker", workers], ["pages", pages]]) {
    for (const it of items) {
      if (!it.repo) i71.push({ kind, account: it.account, name: it.name, reason: "no-linked-repo" });
      else if (known && !known.has(repoName(it.repo).toLowerCase())) i71.push({ kind, account: it.account, name: it.name, repo: it.repo, reason: "repo-not-in-list" });
    }
  }
  i71.sort(byKey("kind", "account", "name"));

  // Ownership of existing optional export directories cannot be inferred from a legacy name.
  const newOwners = [];
  for (const { root, accountId, hasOutput } of extraOwners.values()) {
    const dir = path.join(outDir, root);
    const marker = path.join(dir, ".account-id");
    const expected = JSON.stringify({ accountId }) + "\n";
    if (fs.existsSync(marker)) {
      if (fs.readFileSync(marker, "utf8") !== expected) throw new Error("Cloudflare export has an ambiguous account directory; use a fresh --out-dir");
    } else {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error("Cloudflare export has an unmarked existing account directory; use a fresh --out-dir");
      if (hasOutput) newOwners.push({ dir, marker, expected });
    }
  }

  const written = [];
  if (!dryRun) {
    for (const { dir, marker, expected } of newOwners) {
      fs.mkdirSync(dir, { recursive: true });
      try {
        fs.writeFileSync(marker, expected, { flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST" || fs.readFileSync(marker, "utf8") !== expected) throw err;
      }
      written.push(marker);
    }
    fs.mkdirSync(outDir, { recursive: true });
    for (const [f, data] of Object.entries(files)) {
      const text = render(data);
      const p = path.join(outDir, f);
      if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== text) fs.writeFileSync(p, text);
      written.push(p);
    }
    for (const [rel, text] of Object.entries(extras)) {
      const p = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const buf = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
      if (!fs.existsSync(p) || Buffer.compare(fs.readFileSync(p), buf) !== 0) fs.writeFileSync(p, buf);
      written.push(p);
    }
  }
  const summary = Object.fromEntries(Object.entries(files).map(([f, d]) => [f.replace(".json", ""), d.length]));
  if (workerSource || d1Schema) summary.extras = Object.keys(extras).length;
  return { summary, i71, written, dryRun };
}

function parseArgs(argv) {
  const o = { dryRun: false, outDir: "registry/cloudflare", repos: null, workerSource: process.env.CLOUDFLARE_EXPORT_WORKER_SOURCE === "1", d1Schema: process.env.CLOUDFLARE_EXPORT_D1_SCHEMA === "1" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--worker-source") o.workerSource = true;
    else if (a === "--d1-schema") o.d1Schema = true;
    else if (a === "--out-dir") o.outDir = argv[++i];
    else if (a === "--repos") o.repos = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--repos-file") o.repos = fs.readFileSync(argv[++i], "utf8").split(/[\s,]+/).filter(Boolean);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    const r = await runExport({ ...o, token: process.env.CLOUDFLARE_API_TOKEN });
    console.error(`${o.dryRun ? "DRY RUN (nothing written): " : `Wrote ${r.written.length} files to ${o.outDir}: `}${JSON.stringify(r.summary)}`);
    console.log(JSON.stringify(r.i71, null, 2));
  } catch (e) {
    console.error(String(e.message));
    process.exit(1);
  }
}

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createClient, runExport, stripSecrets, assertSelectOnly, D1_SCHEMA_SQL } from "./cloudflare-export.mjs";

const shortHash = (n) => createHash("sha256").update(n).digest("hex").slice(0, 8);
const TOKEN = "tok-SHOULD-NEVER-APPEAR-123";

function page(result, p = 1, total = 1) {
  return { success: true, errors: [], result, result_info: { page: p, total_pages: total } };
}

function makeFetch(log = []) {
  const routes = {
    "/accounts": () => page([{ id: "a1", name: "Acct", settings: { api_token: "x" } }]),
    "/zones": () => page([{ id: "z1", name: "example.com", account: { id: "a1" } }]),
    "/zones/z1/dns_records": (u) => {
      const p = Number(u.searchParams.get("page") || 1);
      return p === 1
        ? page([{ id: "d2", type: "A", name: "b.example.com", content: "1.2.3.4", proxied: true, ttl: 1 }], 1, 2)
        : page([{ id: "d1", type: "A", name: "a.example.com", content: "1.2.3.5", proxied: false, ttl: 300 }], 2, 2);
    },
    "/zones/z1/workers/routes": () => page([{ pattern: "api.example.com/*", script: "with-repo" }]),
    "/accounts/a1/access/apps": () =>
      page([{ id: "app1", name: "Hub", domain: "hub.example.com", client_secret: "s", session_duration: "24h" }]),
    "/accounts/a1/access/apps/app1/policies": () =>
      page([{ id: "p1", name: "Josh", decision: "allow", include: [{ email: { email: "j@example.com" } }], secret_value: "z" }]),
    "/accounts/a1/workers/scripts": () =>
      page([
        { id: "with-repo", tags: ["github:BigSimmo/with-repo"], bindings: [{ name: "X", text: "secretvalue" }] },
        { id: "orphan", tags: [] },
      ]),
    "/accounts/a1/pages/projects": (u) =>
      Number(u.searchParams.get("per_page")) > 10
        ? { success: false, errors: [{ message: "per_page must be <= 10" }] }
        : page([
        { name: "site", source: { type: "github", config: { owner: "BigSimmo", repo_name: "site" } }, env_vars: { A: { value: "v" } } },
        { name: "nosrc", source: null },
      ]),
    "/accounts/a1/r2/buckets": () => page({ buckets: [{ name: "bkt", location: "apac", access_key: "k" }] }),
  };
  return async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/client\/v4/, "");
    log.push({ method: init.method || "GET", path: p, auth: init.headers?.Authorization });
    const h = routes[p];
    if (!h) return new Response(JSON.stringify({ success: false, errors: [{ message: "nf " + p }] }), { status: 404 });
    return new Response(JSON.stringify(h(u)), { status: 200 });
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cfexp-"));
const snapshot = (d) =>
  Object.fromEntries(fs.readdirSync(d).sort().map((f) => [f, fs.readFileSync(path.join(d, f), "utf8")]));

test("secret-looking fields are stripped recursively, case-insensitively", () => {
  const out = stripSecrets({ a: 1, Api_Token: "x", n: { PassWord: "p", ok: 2, l: [{ clientSecret: "s", keep: 1 }] }, SomeValue: 3, myKey: 4 });
  assert.deepEqual(out, { a: 1, n: { ok: 2, l: [{ keep: 1 }] } });
});

test("export output contains no secrets, binding/env values or token", async () => {
  const dir = tmp();
  await runExport({ fetch: makeFetch(), token: TOKEN, outDir: dir });
  const all = Object.values(snapshot(dir)).join("\n");
  for (const bad of [TOKEN, "secretvalue", "client_secret", "env_vars", "access_key"]) assert.ok(!all.includes(bad), bad);
  assert.ok(all.includes("hub.example.com"));
  assert.deepEqual(Object.keys(snapshot(dir)), ["access.json", "accounts.json", "dns.json", "pages.json", "protection.json", "r2.json", "workers.json", "zones.json"]);
});

test("pagination is followed and records are sorted", async () => {
  const dir = tmp();
  await runExport({ fetch: makeFetch(), token: TOKEN, outDir: dir });
  const dns = JSON.parse(fs.readFileSync(path.join(dir, "dns.json"), "utf8"));
  assert.deepEqual(dns.map((r) => r.name), ["a.example.com", "b.example.com"]);
});

test("output is byte-identical on a second run", async () => {
  const dir = tmp();
  await runExport({ fetch: makeFetch(), token: TOKEN, outDir: dir });
  const first = snapshot(dir);
  await runExport({ fetch: makeFetch(), token: TOKEN, outDir: dir });
  assert.deepEqual(snapshot(dir), first);
});

test("Worker and Pages project with no linked repo are flagged (I71)", async () => {
  const r = await runExport({ fetch: makeFetch(), token: TOKEN, outDir: tmp(), repos: ["with-repo", "site"] });
  assert.deepEqual(
    r.i71.map((x) => [x.kind, x.name, x.reason]),
    [["pages", "nosrc", "no-linked-repo"], ["worker", "orphan", "no-linked-repo"]]
  );
});

test("linked repo missing from the repo list is flagged", async () => {
  const r = await runExport({ fetch: makeFetch(), token: TOKEN, outDir: tmp(), repos: ["site"] });
  assert.ok(r.i71.some((x) => x.name === "with-repo" && x.reason === "repo-not-in-list"));
  assert.ok(!r.i71.some((x) => x.name === "site"));
});

test("any non-GET request throws and sends nothing", async () => {
  const log = [];
  const c = createClient({ fetch: makeFetch(log), token: TOKEN });
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) await assert.rejects(() => c.request(m, "/zones"), /GET/);
  assert.equal(log.length, 0);
});

test("only GET requests are made during an export, token sent as bearer", async () => {
  const log = [];
  await runExport({ fetch: makeFetch(log), token: TOKEN, outDir: tmp() });
  assert.ok(log.length > 5);
  assert.ok(log.every((l) => l.method === "GET" && l.auth === `Bearer ${TOKEN}`));
});

test("dry-run writes nothing and prints no token", async () => {
  const dir = path.join(tmp(), "out");
  const r = await runExport({ fetch: makeFetch(), token: TOKEN, outDir: dir, dryRun: true });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(r.written.length, 0);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  assert.equal(r.summary.workers, 2);
});

test("a failed API call throws without leaking the token", async () => {
  const f = async () => new Response(JSON.stringify({ success: false, errors: [{ message: "bad" }] }), { status: 403 });
  await assert.rejects(() => runExport({ fetch: f, token: TOKEN, outDir: tmp() }), (e) => !e.message.includes(TOKEN));
});

test("every fetch carries an abort signal and a timeout surfaces cleanly without the token", async () => {
  let sawSignal = false;
  const hang = (url, init) => new Promise((_, rej) => {
    sawSignal = !!init.signal;
    const keep = setTimeout(() => {}, 1000); // AbortSignal.timeout is unref'd; keep the loop alive in the test
    init.signal.addEventListener("abort", () => clearTimeout(keep));
    init.signal.addEventListener("abort", () => rej(Object.assign(new Error(`aborted ${init.headers.Authorization}`), { name: "TimeoutError" })));
  });
  const c = createClient({ fetch: hang, token: TOKEN, timeoutMs: 20 });
  await assert.rejects(() => c.request("GET", "/accounts"), (e) => /timed out after 20ms/.test(e.message) && !e.message.includes(TOKEN));
  assert.ok(sawSignal);
  const net = async () => { throw new Error(`boom ${TOKEN}`); };
  await assert.rejects(() => createClient({ fetch: net, token: TOKEN }).request("GET", "/x"), (e) => !e.message.includes(TOKEN));
});

test("R2 bucket list follows result_info.cursor across pages", async () => {
  const calls = [];
  const base = makeFetch();
  const f = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/r2/buckets")) {
      calls.push(u.searchParams.get("cursor"));
      const cur = u.searchParams.get("cursor");
      const body = !cur
        ? { success: true, result: { buckets: [{ name: "b1" }] }, result_info: { cursor: "c2" } }
        : cur === "c2"
          ? { success: true, result: { buckets: [{ name: "b2" }] }, result_info: { cursor: "c3" } }
          : { success: true, result: { buckets: [{ name: "b3" }] }, result_info: {} };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return base(url, init);
  };
  const out = tmp();
  await runExport({ fetch: f, token: TOKEN, outDir: out });
  assert.deepEqual(calls, [null, "c2", "c3"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "r2.json"), "utf8")).map((b) => b.name), ["b1", "b2", "b3"]);
});

test("access rules: emails redacted, token rule types kept with id/value redacted", async () => {
  const base = makeFetch();
  const f = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/policies")) {
      return new Response(JSON.stringify(page([{
        id: "p1", name: "P", decision: "allow",
        include: [{ email: { email: "j@example.com" } }, { service_token: { token_id: "tid-123" } }, { any_valid_service_token: {} }, { email_domain: { domain: "example.com" } }],
        exclude: [{ email: { email: "x@example.com" } }],
      }])), { status: 200 });
    }
    return base(url, init);
  };
  const out = tmp();
  await runExport({ fetch: f, token: TOKEN, outDir: out });
  const text = fs.readFileSync(path.join(out, "access.json"), "utf8");
  assert.ok(!text.includes("example.com\"") || text.includes("email_domain"));
  assert.ok(!text.includes("j@example.com") && !text.includes("x@example.com") && !text.includes("tid-123"));
  const pol = JSON.parse(text)[0].policies[0];
  assert.deepEqual(pol.include[0], { email: { email: "<redacted-email>" } });
  assert.deepEqual(pol.include[1], { service_token: { token_id: "<redacted>" } });
  assert.deepEqual(pol.include[2], { any_valid_service_token: {} });
  assert.deepEqual(pol.exclude[0], { email: { email: "<redacted-email>" } });
});

test("pages projects are listed with per_page within the Pages limit", async () => {
  const dir = tmp();
  const log = [];
  await runExport({ fetch: makeFetch(log), token: TOKEN, outDir: dir });
  const pages = JSON.parse(fs.readFileSync(path.join(dir, "pages.json"), "utf8"));
  assert.deepEqual(pages.map((p) => p.name), ["nosrc", "site"]);
  assert.ok(log.some((l) => l.path === "/accounts/a1/pages/projects"));
});

// ---- JOSA-1294: opt-in worker source + D1 schema (all mocked, no network) ----
function extrasFetch(log) {
  const base = makeFetch(log);
  return async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/client\/v4/, "");
    if (p.endsWith("/content/v2")) {
      log.push({ method: init.method || "GET", path: p });
      return p.includes("/orphan/") ? new Response(null, { status: 204 }) : new Response("export default { fetch() { return new Response('hi'); } };", { status: 200 });
    }
    if (p === "/accounts/a1/d1/database") {
      log.push({ method: "GET", path: p });
      return new Response(JSON.stringify(page([{ uuid: "db-uuid-1", name: "my/db" }])), { status: 200 });
    }
    if (p === "/accounts/a1/d1/database/db-uuid-1/query") {
      log.push({ method: init.method, path: p, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ success: true, errors: [], result: [{ results: [
        { type: "table", name: "t", tbl_name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" },
        { type: "index", name: "i", tbl_name: "t", sql: "CREATE INDEX i ON t(id)" },
      ] }] }), { status: 200 });
    }
    return base(url, init);
  };
}

test("extras are off by default: no content or D1 requests, no extra files", async () => {
  const dir = tmp(), log = [];
  await runExport({ fetch: extrasFetch(log), token: TOKEN, outDir: dir });
  assert.ok(!log.some((l) => l.path.includes("/content/v2") || l.path.includes("/d1/")));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.endsWith(".json")), []);
});

test("workerSource downloads each script to workers/<name>.js via GET only; 204 is skipped", async () => {
  const dir = tmp(), log = [];
  const r = await runExport({ fetch: extrasFetch(log), token: TOKEN, outDir: dir, workerSource: true });
  assert.ok(fs.readFileSync(path.join(dir, "workers", "a1", "with-repo.js"), "utf8").includes("export default"));
  assert.ok(!fs.existsSync(path.join(dir, "workers", "a1", "orphan.js")));
  assert.equal(r.summary.extras, 1);
  assert.ok(log.filter((l) => l.path.includes("/content/v2")).every((l) => l.method === "GET"));
  assert.ok(!fs.readFileSync(path.join(dir, "workers", "a1", "with-repo.js"), "utf8").includes(TOKEN));
});

test("a program that answers 204 is marked files-only; one with code, or known to have no files, is not", async () => {
  const marks = async (fetchImpl) => {
    const dir = tmp();
    await runExport({ fetch: fetchImpl, token: TOKEN, outDir: dir, workerSource: true });
    return JSON.parse(fs.readFileSync(path.join(dir, "workers.json"), "utf8")).filter((w) => w.assetsOnly).map((w) => w.name);
  };
  const base = extrasFetch([]);
  assert.deepEqual(await marks(base), ["orphan"]);
  assert.deepEqual(await marks(async (url, init) => {
    const res = await base(url, init);
    if (!new URL(url).pathname.endsWith("/workers/scripts")) return res;
    const body = await res.json();
    return new Response(JSON.stringify({ ...body, result: body.result.map((s) => ({ ...s, has_assets: false })) }), { status: 200 });
  }), []);
});

test("d1Schema writes schema SQL only, with a single fixed SELECT as the only non-GET call", async () => {
  const dir = tmp(), log = [];
  await runExport({ fetch: extrasFetch(log), token: TOKEN, outDir: dir, d1Schema: true });
  const sql = fs.readFileSync(path.join(dir, "d1", "a1", `my_db-${shortHash("my/db")}.sql`), "utf8");
  assert.ok(sql.includes("CREATE TABLE t") && sql.includes("CREATE INDEX i"));
  assert.ok(sql.indexOf("CREATE TABLE") < sql.indexOf("CREATE INDEX"));
  assert.match(D1_SCHEMA_SQL, /ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1/);
  assert.ok(sql.includes("no data"));
  const nonGet = log.filter((l) => l.method !== "GET");
  assert.equal(nonGet.length, 1);
  assert.equal(nonGet[0].path, "/accounts/a1/d1/database/db-uuid-1/query");
  assert.equal(nonGet[0].body.sql, D1_SCHEMA_SQL);
  assert.ok(/^select /i.test(nonGet[0].body.sql) && /sqlite_master/.test(nonGet[0].body.sql));
});

test("a non-SELECT D1 query is refused before any request is sent", async () => {
  const log = [];
  const c = createClient({ fetch: async (...a) => { log.push(a); return new Response("{}"); }, token: TOKEN });
  for (const sql of ["DROP TABLE t", "INSERT INTO t VALUES (1)", "DELETE FROM t", "UPDATE t SET a=1", "SELECT 1; DROP TABLE t", "PRAGMA writable_schema=1", "", "WITH x AS (SELECT 1) DELETE FROM t"]) {
    await assert.rejects(() => c.d1Query("a1", "db", sql), /only a single SELECT/, sql);
  }
  assert.equal(log.length, 0);
  assert.equal(assertSelectOnly("select * from sqlite_master;"), "select * from sqlite_master");
});

test("d1Query only runs the pinned schema constant, even for another SELECT", async () => {
  const log = [];
  const c = createClient({ fetch: async (...a) => { log.push(a); return new Response("{}"); }, token: TOKEN });
  await assert.rejects(() => c.d1Query("a1", "db", "SELECT * FROM users"), /fixed schema query/);
  assert.equal(log.length, 0);
});

test("multipart Worker content is split per part, bytes preserved, filenames sanitised", async () => {
  const dir = tmp(), log = [];
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80]);
  const base = extrasFetch(log);
  const fetchMock = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/client\/v4/, "");
    if (p.endsWith("/with-repo/content/v2")) {
      const fd = new FormData();
      fd.append("index.js", new Blob(["export default {};"], { type: "application/javascript+module" }), "index.js");
      fd.append("mod.wasm", new Blob([wasm], { type: "application/wasm" }), "../../evil/mod.wasm");
      const r = new Response(fd);
      return new Response(await r.arrayBuffer(), { status: 200, headers: { "content-type": r.headers.get("content-type") } });
    }
    return base(url, init);
  };
  await runExport({ fetch: fetchMock, token: TOKEN, outDir: dir, workerSource: true });
  const wdir = path.join(dir, "workers", "a1", "with-repo");
  assert.equal(fs.readFileSync(path.join(wdir, "index.js"), "utf8"), "export default {};");
  const wasmRel = fs.readdirSync(wdir, { recursive: true }).find((f) => f.endsWith("mod.wasm"));
  assert.ok(wasmRel, "wasm part written inside the worker folder");
  assert.equal(Buffer.compare(fs.readFileSync(path.join(wdir, wasmRel)), wasm), 0);
  assert.ok(!fs.existsSync(path.join(dir, "evil")) && !fs.existsSync(path.join(dir, "workers", "evil")));
});

test("Worker and D1 exports keep matching names in different accounts separate", async () => {
  const dir = tmp();
  const fetchMock = async (url) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/client\/v4/, "");
    const ok = (r) => new Response(JSON.stringify(page(r)), { status: 200 });
    if (p === "/accounts") return ok([{ id: "a1", name: "Acct" }, { id: "a2", name: "Acct" }, { id: "a3", name: "Acct-a1" }]);
    if (p === "/zones") return ok([]);
    if (p.endsWith("/workers/scripts")) return ok([{ id: "same" }, { id: "a/b" }, { id: "a_b" }]);
    if (p.endsWith("/content/v2")) return new Response("// " + p, { status: 200, headers: { "content-type": "application/javascript" } });
    if (p.endsWith("/r2/buckets")) return ok({ buckets: [] });
    if (p.endsWith("/d1/database")) return ok([{ uuid: "db1", name: "same" }]);
    if (p.endsWith("/db1/query")) return ok([{ results: [{ sql: `CREATE TABLE ${p.split("/")[2]} (id INTEGER)` }] }]);
    return ok([]);
  };
  const r = await runExport({ fetch: fetchMock, token: TOKEN, outDir: dir, workerSource: true, d1Schema: true });
  const all = fs.readdirSync(path.join(dir, "workers"), { recursive: true }).filter((f) => f.endsWith(".js"));
  assert.equal(all.length, 9, all.join(","));
  for (const id of ["a1", "a2", "a3"]) {
    assert.match(fs.readFileSync(path.join(dir, "workers", id, "same.js"), "utf8"), new RegExp(`/accounts/${id}/`));
    assert.match(fs.readFileSync(path.join(dir, "d1", id, "same.sql"), "utf8"), new RegExp(`CREATE TABLE ${id}`));
  }
  assert.equal(r.summary.extras, 12);
});

test("legacy extras in an account-id destination refuse migration without writing or deleting", async () => {
  for (const kind of ["workers", "d1"]) {
    const dir = tmp(), legacyDir = path.join(dir, kind, "a1");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacy = path.join(legacyDir, kind === "workers" ? "legacy-only.js" : "legacy-only.sql");
    fs.writeFileSync(legacy, "historical synthetic data");
    const opts = { fetch: extrasFetch([]), token: TOKEN, outDir: dir, workerSource: true, d1Schema: true };
    await assert.rejects(runExport(opts), /unmarked existing account directory/);
    assert.equal(fs.readFileSync(legacy, "utf8"), "historical synthetic data");
    assert.deepEqual(fs.readdirSync(legacyDir), [path.basename(legacy)]);
    assert.ok(!fs.existsSync(path.join(dir, "accounts.json")));
    await assert.rejects(runExport({ ...opts, dryRun: true }), /unmarked existing account directory/);
    assert.ok(!fs.existsSync(path.join(dir, "accounts.json")));
  }
});

test("empty optional exports still check legacy destinations without creating empty markers", async () => {
  const base = extrasFetch([]);
  const emptyFetch = async (url, init = {}) => {
    const p = new URL(url).pathname.replace(/^\/client\/v4/, "");
    if (p.endsWith("/workers/scripts") || p.endsWith("/d1/database"))
      return new Response(JSON.stringify(page([])), { status: 200 });
    return base(url, init);
  };
  for (const kind of ["workers", "d1"]) {
    const dir = tmp(), legacyDir = path.join(dir, kind, "a1");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacy = path.join(legacyDir, "legacy-only.txt");
    fs.writeFileSync(legacy, "historical synthetic data");
    const opts = { fetch: emptyFetch, token: TOKEN, outDir: dir, workerSource: kind === "workers", d1Schema: kind === "d1" };
    await assert.rejects(runExport(opts), /unmarked existing account directory/);
    assert.equal(fs.readFileSync(legacy, "utf8"), "historical synthetic data");
    assert.ok(!fs.existsSync(path.join(dir, "accounts.json")));
    const fresh = tmp();
    await runExport({ ...opts, outDir: fresh });
    assert.ok(!fs.existsSync(path.join(fresh, kind)), "no directory or marker for a genuinely empty export");
  }
});

test("marked account-id destinations allow same-account reruns, but not mismatched ownership", async () => {
  const dir = tmp(), opts = { fetch: extrasFetch([]), token: TOKEN, outDir: dir, workerSource: true, d1Schema: true };
  await runExport(opts);
  const marker = kind => path.join(dir, kind, "a1", ".account-id");
  for (const kind of ["workers", "d1"]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(marker(kind), "utf8")), { accountId: "a1" });
  }
  await runExport(opts);
  assert.ok(fs.existsSync(path.join(dir, "workers", "a1", "with-repo.js")));
  const originalAccounts = fs.readFileSync(path.join(dir, "accounts.json"), "utf8");
  fs.writeFileSync(marker("d1"), JSON.stringify({ accountId: "other-account" }) + "\n");
  await assert.rejects(runExport(opts), /ambiguous account directory/);
  assert.equal(fs.readFileSync(path.join(dir, "accounts.json"), "utf8"), originalAccounts);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker("d1"), "utf8")), { accountId: "other-account" });
});

test("duplicate sanitised output paths refuse the export", async () => {
  const fetchMock = async (url, init) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/workers/scripts")) {
      return new Response(JSON.stringify(page([{ id: "a/b" }, { id: `a_b-${shortHash("a/b")}` }])));
    }
    if (p.endsWith("/content/v2")) return new Response("// Worker");
    return base(url, init);
  };
  const base = extrasFetch([]);
  await assert.rejects(runExport({ fetch: fetchMock, token: TOKEN, outDir: tmp(), workerSource: true }), /duplicate output path/);
});

test("D1_SCHEMA_SQL replays cleanly: tables, then indexes, views, then triggers (INSTEAD OF trigger sorting before its view)", async (t) => {
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch { t.skip("node:sqlite not available"); return; }
  const src = new sqlite.DatabaseSync(":memory:");
  src.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); CREATE INDEX a_idx ON t(id); CREATE VIEW z_view AS SELECT id FROM t; CREATE TRIGGER a_trigger INSTEAD OF INSERT ON z_view BEGIN INSERT INTO t(id) VALUES (NEW.id); END;");
  const rows = src.prepare(D1_SCHEMA_SQL).all();
  assert.deepEqual(rows.map((r) => r.type), ["table", "index", "view", "trigger"]);
  const dst = new sqlite.DatabaseSync(":memory:");
  for (const r of rows) dst.exec(r.sql);
  assert.equal(dst.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type IN ('table','index','view','trigger')").get().n, 4);
});

const PROTECTION = {
  "/zones/z1/rulesets/phases/http_request_firewall_custom/entrypoint": { rules: [{ id: "x", description: "Block", action: "skip", enabled: true, expression: "(ssl)", action_parameters: { ruleset: "current" } }] },
  "/zones/z1/settings": [{ id: "ssl", value: "strict" }, { id: "unlisted", value: "PRIVATE-SETTING" }],
  "/accounts/a1/workers/scripts/orphan/settings": { bindings: [{ type: "plain_text", name: "X", text: "PRIVATE-TEXT" }, { type: "secret_text", name: "HUB_KEY" }] },
  "/accounts/a1/workers/scripts/orphan/schedules": { schedules: [{ cron: "*/5 * * * *", created_on: "2026-01-01" }] },
  "/accounts/a1/workers/scripts/orphan/subdomain": { enabled: false },
  "/accounts/a1/workers/domains": [{ hostname: "hub.example.com", service: "with-repo", cert_id: "c" }],
};
const withProtection = (status = {}) => async (url, init) => {
  const p = new URL(url).pathname.replace(/^\/client\/v4/, "");
  if (status[p]) return new Response(JSON.stringify({ success: false, errors: [{ message: "no" }] }), { status: status[p] });
  return PROTECTION[p] ? new Response(JSON.stringify(page(PROTECTION[p]))) : makeFetch()(url, init);
};
const protectionOf = async (fetch) => {
  const dir = tmp();
  await runExport({ fetch, token: TOKEN, outDir: dir });
  const text = fs.readFileSync(path.join(dir, "protection.json"), "utf8");
  return { dir, text, get: (label, where) => JSON.parse(text).find((r) => r.label === label && r.where === where) };
};

test("protection settings are saved by name, without the contents of settings", async () => {
  const { text, get } = await protectionOf(withProtection());
  assert.equal(get("firewall rules", "example.com").data[0].expression, "(ssl)");
  assert.deepEqual(get("firewall rules", "example.com").data[0].details, { ruleset: "current" });
  assert.deepEqual(get("security settings", "example.com").data, [{ id: "ssl", setting: "strict" }]);
  assert.deepEqual(get("program settings", "orphan").data,
    { bindings: ["plain_text: X", "secret_text: HUB_KEY"], publicTestAddress: false, timers: ["*/5 * * * *"] });
  assert.deepEqual(get("web addresses of programs", "Acct").data, ["hub.example.com -> with-repo"]);
  assert.ok(!text.includes("PRIVATE"));
});

test("no rules and unreadable rules are told apart, and neither loses the export", async () => {
  const limits = "/zones/z1/rulesets/phases/http_ratelimit/entrypoint";
  const none = (await protectionOf(withProtection())).get("visitor limits", "example.com"); // the fake answers 404
  assert.deepEqual([none.readable, none.data], [true, []]);
  for (const code of [403, 500]) {
    const { dir, get } = await protectionOf(withProtection({ [limits]: code }));
    assert.deepEqual([get("visitor limits", "example.com").readable, get("visitor limits", "example.com").data], [false, null]);
    assert.ok(fs.existsSync(path.join(dir, "dns.json")));
  }
});

test("a swapped person in a sign-in rule changes its mark without naming them", async () => {
  const run = async (email) => {
    const dir = tmp();
    await runExport({ token: TOKEN, outDir: dir, fetch: async (url, init) => (new URL(url).pathname.endsWith("/app1/policies")
      ? new Response(JSON.stringify(page([{ name: "Josh", decision: "allow", include: [{ email: { email } }] }]))) : makeFetch()(url, init)) });
    return fs.readFileSync(path.join(dir, "access.json"), "utf8");
  };
  const [a, b] = [await run("one@example.com"), await run("two@example.com")];
  assert.notEqual(a, b);
  assert.ok(!(a + b).includes("@example.com"));
});

test("two accounts with a program of the same name keep separate settings", async () => {
  const fetch = async (url, init) => {
    const u = new URL(url), p = u.pathname.replace(/^\/client\/v4/, "");
    if (p === "/accounts") return new Response(JSON.stringify(page([{ id: "a1", name: "Acct" }, { id: "a2", name: "Acct" }])));
    if (p.startsWith("/accounts/a2/")) u.pathname = u.pathname.replace("/accounts/a2/", "/accounts/a1/");
    return withProtection()(u.href, init);
  };
  const { text } = await protectionOf(fetch);
  const places = JSON.parse(text).filter((r) => r.label === "program settings").map((r) => r.where);
  assert.equal(new Set(places).size, places.length);
  assert.ok(places.includes("orphan (account Acct, a1)") && places.includes("orphan (account Acct, a2)"), places.join());
});

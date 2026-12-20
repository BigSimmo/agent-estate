import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient, runExport, stripSecrets } from "./cloudflare-export.mjs";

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
  assert.deepEqual(Object.keys(snapshot(dir)), ["access.json", "accounts.json", "dns.json", "pages.json", "r2.json", "workers.json", "zones.json"]);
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

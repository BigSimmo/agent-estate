import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "b16-library-gate.mjs");
const CANARY = "Zebra Canary Quokka 0001";
const ATTACH = "attach-canary-quokka-0002.pdf";
const LIB_TITLE = "Made Up Library Title 0003";
const SECRET_SNIPPET = "SNIPPET-SECRET-XYZ";
const TOKEN_ID = ["fake", "id", "1"].join("-");
const TOKEN_VAL = ["fake", "val", "2"].join("-");
const ALL = ["library", "drive", "notion", "mail"];

function rpc(res, id, result) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
const text = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });

// behaviour: { reach: sources[], leakIn: tool names that return the attachment canary,
//   libraryTop: titles in order, toolError: tool names that return isError }
function fakeServer(b = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
    if (body.method === "initialize") return rpc(res, body.id, { protocolVersion: "2025-03-26", capabilities: {} });
    if (body.method === "tools/list") return rpc(res, body.id, { tools: [{ name: "x" }] });
    if (body.method !== "tools/call") { res.writeHead(202).end(); return; }
    const { name, arguments: args } = body.params;
    seen.push({ name, query: args.query, auth: req.headers["cf-access-client-id"], bearer: req.headers.authorization });
    if ((b.toolError ?? []).includes(name)) return rpc(res, body.id, { isError: true, content: [{ type: "text", text: SECRET_SNIPPET }] });
    if (b.rawFor && b.rawFor[name] !== undefined && args.query === ATTACH) return rpc(res, body.id, text(b.rawFor[name]));
    if (name === "search_everywhere") {
      if (args.query === CANARY) {
        return rpc(res, body.id, text({ results: (b.reach ?? ALL).map((s) => ({ source: s, title: CANARY, snippet: SECRET_SNIPPET })) }));
      }
      const leak = (b.leakIn ?? []).includes(name) && args.query === ATTACH;
      return rpc(res, body.id, text({ results: leak ? [{ source: "drive", title: ATTACH, snippet: SECRET_SNIPPET }] : [] }));
    }
    if (name === "library_search") {
      if (args.query === ATTACH) {
        const leak = (b.leakIn ?? []).includes(name);
        return rpc(res, body.id, text({ results: leak ? [{ source: "library", title: ATTACH }] : [] }));
      }
      const top = b.libraryTop ?? [LIB_TITLE, "a", "b"];
      return rpc(res, body.id, text({ results: top.map((t) => ({ source: "library", title: t, snippet: SECRET_SNIPPET })) }));
    }
    if (name === "memory_search") {
      const leak = (b.leakIn ?? []).includes(name) && args.query === ATTACH;
      return rpc(res, body.id, text({ results: leak ? [{ source: "memory", title: ATTACH }] : [] }));
    }
    rpc(res, body.id, text({ results: [] }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}/mcp`, seen,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); })
  })));
}

const envFor = (url, extra = {}) => ({
  PATH: process.env.PATH,
  B16_SEARCH_URL: url,
  GATEWAY_CF_ACCESS_CLIENT_ID: TOKEN_ID,
  GATEWAY_CF_ACCESS_CLIENT_SECRET: TOKEN_VAL,
  B16_CANARY_TITLE: CANARY,
  B16_ATTACH_CANARY_NAME: ATTACH,
  B16_LIBRARY_TITLE: LIB_TITLE,
  ...extra
});

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const checkOf = (report, id) => report.checks.find((c) => c.check === id);

async function withServer(b, args, extraEnv, fn) {
  const s = await fakeServer(b);
  try { const r = await run(args, envFor(s.url, extraEnv)); await fn(r, s); } finally { await s.close(); }
}

test("all pass: exit 0, save round trip is expected-pending", async () => {
  await withServer({}, ["--json"], {}, (r) => {
    assert.equal(r.code, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.status, "PASS");
    assert.equal(checkOf(rep, "search-reach").status, "PASS");
    assert.equal(checkOf(rep, "work-attachment-privacy").status, "PASS");
    assert.equal(checkOf(rep, "library-daily-test").status, "PASS");
    const save = checkOf(rep, "save-round-trip");
    assert.equal(save.status, "PENDING");
    assert.match(save.detail, /L3 not built/);
  });
});

test("search reach FAILs when a source is missing, naming only the source", async () => {
  await withServer({ reach: ["library", "drive", "mail"] }, ["--json"], {}, (r) => {
    assert.equal(r.code, 1);
    const c = checkOf(JSON.parse(r.stdout), "search-reach");
    assert.equal(c.status, "FAIL");
    assert.match(c.detail, /missing=notion/);
  });
});

for (const tool of ["search_everywhere", "library_search", "memory_search"]) {
  test(`attachment canary leak via ${tool} FAILs and never prints the name or snippet`, async () => {
    await withServer({ leakIn: [tool] }, ["--json"], {}, (r) => {
      assert.equal(r.code, 1);
      const c = checkOf(JSON.parse(r.stdout), "work-attachment-privacy");
      assert.equal(c.status, "FAIL");
      assert.ok(!r.stdout.includes(ATTACH) && !r.stdout.includes(SECRET_SNIPPET));
    });
  });
}

test("library daily test FAILs when the title is outside the top 5", async () => {
  const top = ["a", "b", "c", "d", "e", LIB_TITLE];
  await withServer({ libraryTop: top }, ["--json"], {}, (r) => {
    assert.equal(r.code, 1);
    assert.equal(checkOf(JSON.parse(r.stdout), "library-daily-test").status, "FAIL");
  });
});

test("library daily test PASSes at rank 5", async () => {
  await withServer({ libraryTop: ["a", "b", "c", "d", LIB_TITLE] }, ["--json"], {}, (r) => {
    assert.equal(checkOf(JSON.parse(r.stdout), "library-daily-test").status, "PASS");
  });
});

test("tool error FAILs the check and does not echo result text or tokens", async () => {
  await withServer({ toolError: ["library_search"] }, [], {}, (r) => {
    assert.equal(r.code, 1);
    for (const bad of [SECRET_SNIPPET, TOKEN_ID, TOKEN_VAL, CANARY, ATTACH, LIB_TITLE]) {
      assert.ok(!r.stdout.includes(bad) && !r.stderr.includes(bad), `leaked ${bad}`);
    }
    assert.match(r.stdout, /FAIL/);
  });
});

test("missing token FAILs search checks without network", async () => {
  const r = await run(["--json"], { ...envFor("http://127.0.0.1:9/mcp"), GATEWAY_CF_ACCESS_CLIENT_ID: "" });
  assert.equal(r.code, 1);
  assert.equal(checkOf(JSON.parse(r.stdout), "search-reach").status, "FAIL");
});

test("bearer key: sent as Authorization, no CF pair needed, never printed", async () => {
  const BEARER = ["fake", "bearer", "3"].join("-");
  const extra = { B16_GATEWAY_TOKEN: BEARER, GATEWAY_CF_ACCESS_CLIENT_ID: "", GATEWAY_CF_ACCESS_CLIENT_SECRET: "" };
  await withServer({ toolError: ["library_search"] }, ["--only", "library-daily-test"], extra, (r, s) => {
    assert.equal(r.code, 1);
    assert.ok(s.seen.length > 0 && s.seen.every((x) => x.bearer === `Bearer ${BEARER}` && x.auth === undefined));
    assert.ok(!r.stdout.includes(BEARER) && !r.stderr.includes(BEARER));
  });
  await withServer({}, ["--only", "library-daily-test", "--json"], extra, (r) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(checkOf(JSON.parse(r.stdout), "library-daily-test").status, "PASS");
  });
});

test("half a CF pair and no bearer key FAILs without network", async () => {
  const r = await run(["--only", "library-daily-test", "--json"], { ...envFor("http://127.0.0.1:9/mcp"), GATEWAY_CF_ACCESS_CLIENT_SECRET: "" });
  assert.equal(r.code, 1);
  assert.match(checkOf(JSON.parse(r.stdout), "library-daily-test").detail, /B16_GATEWAY_TOKEN/);
});

test("--dry-run makes no requests, prints env names only, exits 0", async () => {
  await withServer({}, ["--dry-run", "--json"], {}, (r, s) => {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(s.seen.length, 0);
    const rep = JSON.parse(r.stdout);
    assert.equal(rep.dryRun, true);
    assert.ok(rep.checks.length === 4);
    for (const bad of [TOKEN_ID, TOKEN_VAL, CANARY, ATTACH, LIB_TITLE]) assert.ok(!r.stdout.includes(bad));
  });
});

test("unknown flag exits 2", async () => {
  const r = await run(["--nope"], { PATH: process.env.PATH });
  assert.equal(r.code, 2);
});

test("save entry configured but round trip not implemented FAILs for real", async () => {
  await withServer({}, ["--json"], { B16_SAVE_ENTRY_TOOL: "save_this" }, (r) => {
    assert.equal(r.code, 1);
    assert.equal(checkOf(JSON.parse(r.stdout), "save-round-trip").status, "FAIL");
  });
});

test("attachment hit with no source field still FAILs the privacy check", async () => {
  await withServer({ rawFor: { search_everywhere: { results: [{ title: ATTACH }] } } }, ["--json"], {}, (r) => {
    assert.equal(r.code, 1);
    const c = checkOf(JSON.parse(r.stdout), "work-attachment-privacy");
    assert.equal(c.status, "FAIL");
    assert.match(c.detail, /leak in search/);
    assert.ok(!r.stdout.includes(ATTACH));
  });
});

test("attachment hit in a bare array with no source FAILs", async () => {
  await withServer({ rawFor: { memory_search: [{ name: ATTACH }] } }, ["--json"], {}, (r) => {
    assert.equal(r.code, 1);
    assert.equal(checkOf(JSON.parse(r.stdout), "work-attachment-privacy").status, "FAIL");
  });
});

test("unrecognised response shape fails closed instead of PASS", async () => {
  for (const raw of [{ results: "oops" }, { hello: "world" }, "plain string", 42]) {
    await withServer({ rawFor: { library_search: raw } }, ["--json"], {}, (r) => {
      assert.equal(r.code, 1);
      const c = checkOf(JSON.parse(r.stdout), "work-attachment-privacy");
      assert.equal(c.status, "FAIL");
      assert.match(c.detail, /unrecognised response shape/);
    });
  }
});

test("--only library-daily-test runs one check and needs no other env", async () => {
  await withServer({}, ["--only", "library-daily-test", "--json"], { B16_CANARY_TITLE: "", B16_ATTACH_CANARY_NAME: "" }, (r, s) => {
    assert.equal(r.code, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    assert.deepEqual(rep.checks.map((c) => c.check), ["library-daily-test"]);
    assert.equal(rep.status, "PASS");
    assert.deepEqual([...new Set(s.seen.map((x) => x.name))], ["library_search"]);
  });
});

test("--only with several ids runs just those, in gate order", async () => {
  await withServer({}, ["--only", "save-round-trip,library-daily-test", "--json"], {}, (r) => {
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).checks.map((c) => c.check), ["library-daily-test", "save-round-trip"]);
  });
});

test("--only still FAILs (exit 1) when the selected check fails", async () => {
  await withServer({ libraryTop: ["a"] }, ["--only", "library-daily-test", "--json"], {}, (r) => {
    assert.equal(r.code, 1);
  });
});

test("--only with an unknown id exits 2 and makes no request", async () => {
  await withServer({}, ["--only", "nope"], {}, (r, s) => {
    assert.equal(r.code, 2);
    assert.equal(s.seen.length, 0);
  });
  const r2 = await run(["--only"], { PATH: process.env.PATH });
  assert.equal(r2.code, 2);
});

test("--only with --dry-run lists only the selected check", async () => {
  await withServer({}, ["--only", "library-daily-test", "--dry-run", "--json"], {}, (r, s) => {
    assert.equal(r.code, 0);
    assert.equal(s.seen.length, 0);
    assert.deepEqual(JSON.parse(r.stdout).checks.map((c) => c.check), ["library-daily-test"]);
  });
});

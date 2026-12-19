import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "doors-gate.mjs");

const SECRET_MAIL = "SECRET-MAIL-BODY-123";
const SOURCES = ["library", "drive", "notion", "mail"];
const tokenFor = (n) => ({ id: `id-${n}-aaaa1111`, secret: `secret-${n}-bbbb2222` });

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
      await handler({ req, res, body });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); })
      });
    });
  });
}

function rpc(res, id, result) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

// Portal: accepts only tokens in `allowed` (client ids); echoes headers in tool output.
function portal({ refuse = [] } = {}) {
  return startServer(({ req, res, body }) => {
    const cid = req.headers["cf-access-client-id"];
    if (!cid || refuse.some((n) => cid === tokenFor(n).id)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`forbidden ${JSON.stringify(req.headers)}`);
      return;
    }
    if (body.method === "initialize") return rpc(res, body.id, { protocolVersion: "2025-03-26", capabilities: {} });
    if (body.method === "tools/list") return rpc(res, body.id, { tools: [{ name: "ping" }] });
    if (body.method === "tools/call") {
      return rpc(res, body.id, { content: [{ type: "text", text: JSON.stringify(req.headers) }] });
    }
    res.writeHead(202).end();
  });
}

function gateway({ sources = SOURCES, shape = "flat", leak = true } = {}) {
  return startServer(({ req, res, body }) => {
    if (body.method === "initialize") return rpc(res, body.id, { protocolVersion: "2025-03-26", capabilities: {} });
    if (body.method === "tools/list") return rpc(res, body.id, { tools: [{ name: "search_everywhere" }] });
    if (body.method === "tools/call") {
      const mk = (s, i) => ({
        source: s,
        title: leak && s === "mail" ? SECRET_MAIL : `t${i}`,
        snippet: leak ? `${SECRET_MAIL} ${JSON.stringify(req.headers)}` : "x",
        body: SECRET_MAIL,
        url: `https://example.invalid/${s}`
      });
      let payload;
      if (shape === "grouped") {
        payload = { results: Object.fromEntries(sources.map((s) => [s, [mk(s, 1), mk(s, 2)]])) };
      } else {
        payload = { results: sources.flatMap((s) => [mk(s, 1), mk(s, 2)]) };
      }
      return rpc(res, body.id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
    }
    res.writeHead(202).end();
  });
}

function checkin(msAgo) {
  return startServer(({ res }) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ lastSeen: new Date(Date.now() - msAgo).toISOString() }));
  });
}

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const e = { PATH: process.env.PATH, ...env };
    const child = spawn(process.execPath, [script, ...args], { env: e });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const baseEnv = () => {
  const env = { GATEWAY_CF_ACCESS_CLIENT_ID: ["fake", "gw", "id"].join("-"), GATEWAY_CF_ACCESS_CLIENT_SECRET: ["fake", "gw", "value"].join("-") };
  for (const n of ["alpha", "beta-two"]) {
    const t = tokenFor(n);
    const N = n.toUpperCase().replace(/-/g, "_");
    env[`CF_ACCESS_CLIENT_ID_${N}`] = t.id;
    env[`CF_ACCESS_CLIENT_SECRET_${N}`] = t.secret;
  }
  return env;
};

function args(p, g, c, extra = []) {
  return [
    "--portal-url", `${p.url}/mcp`, "--agents", "alpha,beta-two", "--probe-tool", "ping",
    "--gateway-url", `${g.url}/mcp`, "--search-tool", "search_everywhere", "--query", "harmless fixed query",
    "--expect-sources", SOURCES.join(","), "--pc-checkin-url", `${c.url}/checkin`, ...extra
  ];
}

async function withServers(opts, fn) {
  const p = await portal(opts.portal);
  const g = await gateway(opts.gateway);
  const c = await checkin(opts.checkinMsAgo ?? 3 * 3600 * 1000);
  try { return await fn(p, g, c); } finally { await Promise.all([p.close(), g.close(), c.close()]); }
}

const allSecrets = () => {
  const e = baseEnv();
  return Object.values(e);
};

function assertNoSecrets(...texts) {
  for (const t of texts) {
    assert.ok(!t.includes(SECRET_MAIL), "mail text leaked");
    for (const s of allSecrets()) assert.ok(!t.includes(s), `token leaked: ${s.slice(0, 6)}`);
  }
}

test("all checks pass", async () => {
  await withServers({}, async (p, g, c) => {
    const r = await run(args(p, g, c), baseEnv());
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\[PROOF\] doors_gate check=agent-reach:alpha status=PASS/);
    assert.match(r.stdout, /check=agent-reach:beta-two status=PASS/);
    assert.match(r.stdout, /check=search status=PASS/);
    assert.match(r.stdout, /check=pc-off status=PASS/);
    assertNoSecrets(r.stdout, r.stderr);
  });
});

test("grouped search results are accepted and counted per source", async () => {
  await withServers({ gateway: { shape: "grouped" } }, async (p, g, c) => {
    const dir = mkdtempSync(join(tmpdir(), "doors-"));
    try {
      const out = join(dir, "r.json");
      const r = await run(args(p, g, c, ["--out", out]), baseEnv());
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const report = JSON.parse(readFileSync(out, "utf8"));
      assert.deepEqual(report.checks.search.counts, { library: 2, drive: 2, notion: 2, mail: 2 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test("one agent refused with 403 fails the gate", async () => {
  await withServers({ portal: { refuse: ["beta-two"] } }, async (p, g, c) => {
    const r = await run(args(p, g, c), baseEnv());
    assert.equal(r.code, 1);
    assert.match(r.stdout, /check=agent-reach:alpha status=PASS/);
    assert.match(r.stdout, /check=agent-reach:beta-two status=FAIL/);
    assertNoSecrets(r.stdout, r.stderr);
  });
});

test("missing agent token env fails that agent with 'no token'", async () => {
  await withServers({}, async (p, g, c) => {
    const env = baseEnv();
    delete env.CF_ACCESS_CLIENT_SECRET_ALPHA;
    const r = await run(args(p, g, c), env);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /check=agent-reach:alpha status=FAIL.*no token/);
  });
});

test("missing expected source fails search", async () => {
  await withServers({ gateway: { sources: ["library", "drive", "notion"] } }, async (p, g, c) => {
    const r = await run(args(p, g, c), baseEnv());
    assert.equal(r.code, 1);
    assert.match(r.stdout, /check=search status=FAIL.*missing=mail/);
    assertNoSecrets(r.stdout, r.stderr);
  });
});

test("PC awake fails check 3", async () => {
  await withServers({ checkinMsAgo: 60 * 1000 }, async (p, g, c) => {
    const r = await run(args(p, g, c), baseEnv());
    assert.equal(r.code, 1);
    assert.match(r.stdout, /check=pc-off status=FAIL/);
  });
});

test("no --pc-checkin-url reports not checked and fails", async () => {
  await withServers({}, async (p, g, c) => {
    const a = args(p, g, c);
    const i = a.indexOf("--pc-checkin-url");
    a.splice(i, 2);
    const r = await run(a, baseEnv());
    assert.equal(r.code, 1);
    assert.match(r.stdout, /check=pc-off status=FAIL.*not checked/);
  });
});

test("planted mail text and tokens never reach stdout, stderr or --out", async () => {
  await withServers({}, async (p, g, c) => {
    const dir = mkdtempSync(join(tmpdir(), "doors-"));
    try {
      const out = join(dir, "r.json");
      const r = await run(args(p, g, c, ["--out", out]), baseEnv());
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.ok(existsSync(out));
      assertNoSecrets(r.stdout, r.stderr, readFileSync(out, "utf8"));
      assert.ok(!r.stdout.includes("example.invalid"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test("token values not printed when server echoes headers in a 403 body", async () => {
  await withServers({ portal: { refuse: ["alpha", "beta-two"] } }, async (p, g, c) => {
    const r = await run(args(p, g, c), baseEnv());
    assert.equal(r.code, 1);
    assertNoSecrets(r.stdout, r.stderr);
  });
});

test("mail_ tool names are refused with exit 2", async () => {
  await withServers({}, async (p, g, c) => {
    const a = run(args(p, g, c).map((x) => (x === "ping" ? "mail_outlook_list" : x)), baseEnv());
    const ra = await a;
    assert.equal(ra.code, 2);
    const rb = await run(args(p, g, c).map((x) => (x === "search_everywhere" ? "Mail_search" : x)), baseEnv());
    assert.equal(rb.code, 2);
  });
});

test("bad input exits 2", async () => {
  const r = await run(["--agents", "alpha"], baseEnv());
  assert.equal(r.code, 2);
});

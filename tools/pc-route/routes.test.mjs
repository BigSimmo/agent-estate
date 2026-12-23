import test from "node:test";
import assert from "node:assert/strict";
import { ROUTES, isSameLan, orderRoutes, runOnce, sshArgs, tokenEnv } from "./routes.mjs";

const names = (list) => list.map((r) => r.name);
const [CF, TS, QUEUE] = ROUTES;
const ID = "TUNNEL_SERVICE_TOKEN_ID", SECRET = "TUNNEL_SERVICE_TOKEN_SECRET";
const FAKE_SECRET = "fake-secret-value-123";

// A made-up PC: which routes connect, and what a send does.
function fake({ up = [], estop = false, estopThrows = false, sendWith = { code: 0, stdout: "ok", stderr: "" } } = {}) {
  const f = { probes: [], sends: [], checks: 0 };
  f.probe = async (r) => { f.probes.push(r.name); if (!up.includes(r.name)) throw new Error("no connect"); };
  f.send = async (r) => {
    f.sends.push(r.name);
    if (sendWith instanceof Error) throw sendWith;
    return sendWith;
  };
  f.estop = () => { f.checks += 1; if (estopThrows) throw new Error("unreadable"); return estop; };
  f.run = () => runOnce({ routes: orderRoutes(ROUTES, { sameLan: false }), probe: f.probe, send: f.send, estop: f.estop });
  return f;
}

test("routes are ordered Cloudflare, Tailscale, queue, and Tailscale first on the same LAN", () => {
  const shuffled = [QUEUE, TS, CF];
  assert.deepEqual(names(orderRoutes(shuffled, { sameLan: false })), ["cloudflare-ssh", "tailscale-ssh", "paperclip-queue"]);
  assert.deepEqual(names(orderRoutes(shuffled, { sameLan: true })), ["tailscale-ssh", "cloudflare-ssh", "paperclip-queue"]);
});

test("each route has an honest dependency", () => {
  assert.deepEqual(ROUTES.map((r) => r.dependency), ["cloudflare", "tailscale", "cloudflare"]);
});

test("only a private LAN address is local", () => {
  for (const a of ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.5", "192.168.1.5:22", "fc00::1", "fdab:1::2", "[fd12:3456::1]:22", "[fe80::1]:22", "fe80::1%eth0", "::ffff:192.168.0.9"]) {
    assert.equal(isSameLan(a), true, a);
  }
  for (const a of ["100.64.0.1", "100.127.255.255", "100.100.100.100:22", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0:ab12::5]:22", "8.8.8.8", "203.0.113.7:22", "172.32.0.1", "172.15.0.1", "11.0.0.1", "2001:db8::1", "[2001:db8::1]:22", "::1", "127.0.0.1", "", undefined, "not an address"]) {
    assert.equal(isSameLan(a), false, String(a));
  }
});

test("each route alone carries the command", async () => {
  for (const r of ROUTES) {
    const f = fake({ up: [r.name] });
    const out = await runOnce({ routes: [r], probe: f.probe, send: f.send, estop: f.estop });
    assert.deepEqual(out, { state: "completed", route: r.name, code: 0, stdout: "ok", stderr: "" });
    assert.deepEqual(f.sends, [r.name]);
  }
});

test("failover works both ways, and a local peer prefers Tailscale", async () => {
  let f = fake({ up: ["tailscale-ssh"] });
  assert.equal((await f.run()).route, "tailscale-ssh");
  f = fake({ up: ["cloudflare-ssh"] });
  assert.equal((await f.run()).route, "cloudflare-ssh");
  f = fake({ up: ["cloudflare-ssh", "tailscale-ssh"] });
  const out = await runOnce({ routes: orderRoutes(ROUTES, { sameLan: isSameLan("192.168.1.9:22") }), probe: f.probe, send: f.send, estop: f.estop });
  assert.equal(out.route, "tailscale-ssh");
});

test("a route sharing a failed dependency is skipped without a probe", async () => {
  const f = fake({ up: ["paperclip-queue"] });
  assert.deepEqual(await f.run(), { state: "no_route" });
  assert.deepEqual(f.probes, ["cloudflare-ssh", "tailscale-ssh"]);
  assert.deepEqual(f.sends, []);
});

test("every route down gives no_route and sends nothing", async () => {
  const f = fake();
  assert.deepEqual(await f.run(), { state: "no_route" });
  assert.deepEqual(f.sends, []);
});

test("a cut connection after sending is uncertain, with exactly one send", async () => {
  const f = fake({ up: ["cloudflare-ssh", "tailscale-ssh", "paperclip-queue"], sendWith: new Error("connection reset") });
  assert.deepEqual(await f.run(), { state: "uncertain", route: "cloudflare-ssh" });
  assert.deepEqual(f.sends, ["cloudflare-ssh"]);
});

test("a timeout after sending is uncertain, and ssh exit 255 is uncertain", async () => {
  let f = fake({ up: ["tailscale-ssh", "cloudflare-ssh"], sendWith: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) });
  assert.equal((await f.run()).state, "uncertain");
  assert.equal(f.sends.length, 1);
  f = fake({ up: ["cloudflare-ssh", "tailscale-ssh"], sendWith: { code: 255, stdout: "", stderr: "" } });
  assert.deepEqual(await f.run(), { state: "uncertain", route: "cloudflare-ssh" });
  assert.equal(f.sends.length, 1);
});

test("a normal non-zero exit is completed and is not sent again", async () => {
  const f = fake({ up: ["cloudflare-ssh", "tailscale-ssh"], sendWith: { code: 1, stdout: "", stderr: "bad" } });
  assert.deepEqual(await f.run(), { state: "completed", route: "cloudflare-ssh", code: 1, stdout: "", stderr: "bad" });
  assert.equal(f.sends.length, 1);
});

test("ESTOP refuses on each route, and when the check throws", async () => {
  for (const up of [["cloudflare-ssh"], ["tailscale-ssh"], ["paperclip-queue"]]) {
    const f = fake({ up, estop: true });
    assert.deepEqual(await f.run(), { state: "refused", reason: "estop" });
    assert.deepEqual([f.probes, f.sends], [[], []]);
  }
  const f = fake({ up: ["cloudflare-ssh", "tailscale-ssh"], estopThrows: true });
  assert.deepEqual(await f.run(), { state: "refused", reason: "estop" });
  assert.deepEqual(f.sends, []);
  // ESTOP set after the first route fails is still caught before the next one.
  const g = fake({ up: ["tailscale-ssh"] });
  let n = 0;
  g.estop = () => ++n > 1;
  assert.deepEqual(await runOnce({ routes: ROUTES, probe: g.probe, send: g.send, estop: g.estop }), { state: "refused", reason: "estop" });
  assert.deepEqual(g.sends, []);
});

test("ssh args are safe and each route gets its own ControlPath", () => {
  const a = sshArgs({ alias: "pc-cf", controlPath: "/run/pc/cf.sock" });
  const b = sshArgs({ alias: "pc-ts", controlPath: "/run/pc/ts.sock" });
  assert.ok(a.includes("BatchMode=yes"));
  assert.ok(a.some((x) => /^ConnectTimeout=\d+$/.test(x)));
  assert.ok(a.includes("ControlPath=/run/pc/cf.sock") && b.includes("ControlPath=/run/pc/ts.sock"));
  assert.notDeepEqual(a, b);
  assert.throws(() => sshArgs({ alias: "-oProxyCommand=x", controlPath: "/run/x" }), /invalid ssh alias/);
  assert.throws(() => sshArgs({ alias: "pc", controlPath: "" }), /invalid control path/);
  assert.ok(!a.join(" ").includes(ID));
});

test("tokenEnv loads the two variables", () => {
  const env = tokenEnv(() => `# note\n${ID}=abc\n${SECRET}=${FAKE_SECRET}\n`, "/protected/file");
  assert.deepEqual(env, { [ID]: "abc", [SECRET]: FAKE_SECRET });
});

test("a missing, empty or malformed token file throws without any value in the message", () => {
  const cases = [
    () => { throw new Error(`ENOENT ${FAKE_SECRET}`); },
    () => `${ID}=abc\n`,
    () => `${ID}=\n${SECRET}=${FAKE_SECRET}\n`,
    () => `${ID}=abc\n${SECRET}=\n`,
    () => `${ID}=abc\n${SECRET} ${FAKE_SECRET}\n`,
    () => `${ID}=abc\n${SECRET}=two words ${FAKE_SECRET}\n`,
    () => 42,
  ];
  for (const read of cases) {
    assert.throws(() => tokenEnv(read, "/protected/file"), (e) => {
      assert.ok(!e.message.includes(FAKE_SECRET) && !e.message.includes("abc"), e.message);
      return true;
    });
  }
});

test("a missing token fails the Cloudflare route closed, and the command goes by Tailscale", async () => {
  const f = fake({ up: ["tailscale-ssh", "paperclip-queue"] });
  const probe = async (r) => {
    if (r.dependency === "cloudflare") tokenEnv(() => { throw new Error("gone"); }, "/protected/file");
    return f.probe(r);
  };
  const out = await runOnce({ routes: orderRoutes(ROUTES, {}), probe, send: f.send, estop: f.estop });
  assert.deepEqual(out, { state: "completed", route: "tailscale-ssh", code: 0, stdout: "ok", stderr: "" });
  assert.deepEqual(f.sends, ["tailscale-ssh"]);
  assert.deepEqual(f.probes, ["tailscale-ssh"]);
});

test("no secret text appears in a refusal or an uncertain result", async () => {
  const f = fake({ up: ["cloudflare-ssh"], sendWith: new Error(`leak ${FAKE_SECRET}`) });
  assert.ok(!JSON.stringify(await f.run()).includes(FAKE_SECRET));
});

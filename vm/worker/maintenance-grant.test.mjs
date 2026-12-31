import test from "node:test";
import assert from "node:assert/strict";
import { registerMaintenance } from "./maintenance-grant.mjs";
import { render } from "./stage-maintenance-grant.mjs";

const owner = { type: "board", sessionId: "session-1", userId: "josh", source: "session", isInstanceAdmin: true };
const agent = { type: "agent", source: "agent_key", companyId: "company", agentId: "codex",
  keyId: "designated", onBehalfOfUserId: "josh" };
const scope = "JOSA-2309 / PR 627 / ea508881fc54a3603323d8ae05ef825a48038a74";
const env = { PAPERCLIP_DRAIN_OWNER: "josh", PAPERCLIP_DRAIN_COMPANY: "company",
  PAPERCLIP_DRAIN_AGENT: "codex", PAPERCLIP_DRAIN_KEY_ID: "designated" };

function fixture(config = env) {
  let time = 1000, queue = Promise.resolve(), html;
  const f = { starts: [], state: { draining: false, activeRuns: 2 } };
  const res = { set() { return this; }, type() { return this; }, send(s) { html = s; },
    status(code) { assert.equal(code, 204); return this; }, end() {}, json(s) { return s; } };
  const router = { get(path, handler) { f[path.endsWith("/status") ? "read" : "view"] = handler; },
    post(path, ...handlers) { f[path.endsWith("/activate") ? "use" : "decide"] = handlers.at(-1); } };
  f.invalidate = registerMaintenance(router, {
    admin(req) { if (!req.actor.isInstanceAdmin) throw Error("admin"); },
    status: () => f.state, conflict: Error, forbidden: Error,
    transition(fn) { const p = queue.then(fn); queue = p.catch(() => {}); return p; },
    async start(req, ttl, approval) {
      if (f.fail) throw Error("audit unavailable");
      f.starts.push({ ttl, approval });
      return { startedAt: time, expiresAt: time + ttl };
    },
  }, config, () => time);
  f.html = () => html;
  f.form = (actor = owner) => {
    f.view({ actor }, res);
    assert.ok(html.includes(scope));
    assert.match(html, /"Content-Type": "application\/json"/);
    return html.match(/name="nonce" value="([^"]+)"/)[1];
  };
  f.approve = (nonce = f.form(), action = "approve", origin = "https://paperclip.joshsimpson.me", actor = owner) =>
    f.decide({ actor, body: { nonce, action }, get: () => origin }, res);
  f.start = (actor = agent, body = { scope }) => f.use({ actor, body }, res);
  f.status = (actor = agent) => f.read({ actor }, res);
  f.expire = () => { time += 300000; };
  return f;
}

test("missing configuration exposes no routes and changed vendor files are refused", () => {
  assert.equal(fixture({}).view, undefined);
  assert.throws(() => render("different version"), /Unreviewed/);
});
test("viewing never grants, only the configured session can approve, forms are single use", async () => {
  const f = fixture(), nonce = f.form();
  await assert.rejects(f.start());
  for (const override of [{ userId: "other" }, { source: "board_key" }, { isInstanceAdmin: false }]) {
    assert.throws(() => f.form({ ...owner, ...override }));
    await assert.rejects(f.approve(nonce, "approve", undefined, { ...owner, ...override }));
  }
  await assert.rejects(f.approve(nonce, "approve", "https://example.com"));
  await assert.rejects(f.approve(nonce, "approve", undefined, { ...owner, sessionId: "different" }));
  await assert.rejects(f.approve("bad"));
  await f.approve(nonce);
  await assert.rejects(f.approve(nonce));
  assert.equal(f.starts.length, 0);
});
test("approval binds the exact actor, company, key, responsible owner and revision", async () => {
  const f = fixture();
  await f.approve();
  for (const field of Object.keys(agent)) await assert.rejects(f.start({ ...agent, [field]: "other" }));
  await assert.rejects(f.start(agent, { scope: "other" }));
  await assert.rejects(f.start(agent, { scope, ttlMs: 3600000 }));
  const results = await Promise.allSettled([f.start(), f.start()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].ttl, 1800000);
  assert.equal(f.starts[0].approval.owner, "josh");
  assert.equal(f.starts[0].approval.scope, scope);
  assert.equal(f.state.activeRuns, 2);
});
test("expired forms and grants, cancellation and board changes leave no authority", async () => {
  const f = fixture(), nonce = f.form();
  f.expire();
  await assert.rejects(f.approve(nonce));
  for (const cancel of [() => f.expire(), () => f.invalidate(), () => f.approve(f.form(), "cancel")]) {
    await f.approve();
    await cancel();
    await assert.rejects(f.start());
  }
});
test("active and unknown drains or audit failures cannot be retried on the old grant", async () => {
  for (const state of [{ draining: true }, {}, null, { draining: false }]) {
    const f = fixture();
    await f.approve();
    f.state = state;
    f.fail = state?.draining === false;
    await assert.rejects(f.start());
    f.state = { draining: false };
    f.fail = false;
    await assert.rejects(f.start());
    assert.equal(f.starts.length, 0);
  }
});

test("only the designated actor can monitor its own active hold", async () => {
  const f = fixture();
  assert.throws(() => f.status());
  await f.approve();
  await f.start();
  f.state = { draining: true, startedAt: 1000, expiresAt: 1801000, activeRuns: 2 };
  assert.doesNotThrow(() => f.status());
  assert.throws(() => f.status({ ...agent, keyId: "other" }));
  f.state.startedAt++;
  assert.throws(() => f.status());
});

test("the approval button sends same-origin JSON accepted by the board handler", async () => {
  const f = fixture();
  const nonce = f.form();
  const form = {};
  let reload = false;
  const script = f.html().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const send = async (url, options) => {
    assert.equal(url, "/api/instance/maintenance-approval");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    const body = JSON.parse(options.body);
    assert.deepEqual(body, { nonce, action: "approve" });
    await f.approve(body.nonce, body.action);
    return { status: 204 };
  };
  Function("document", "fetch", "location", script)({ querySelector: () => form }, send,
    { reload() { reload = true; } });
  await form.onsubmit({ preventDefault() {}, target: { elements: { nonce: { value: nonce } } },
    submitter: { value: "approve" } });
  assert.equal(reload, true);
  await f.start();
  assert.equal(f.starts.length, 1);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECK_INTERVAL_MS, createPcRouter } from "./pc-route.mjs";

const PLAN = { id: "SYNTHETIC-1", task: "read a fixed synthetic file" };
const notSent = () => Object.assign(new Error("connection refused"), { notSent: true });

// A made-up PC. Work it accepts goes in a durable queue; it runs only when it is not overloaded.
function fakePc() {
  const pc = { overloaded: false, sshUp: true, queueUp: true, loseReply: false, queue: new Map(), closed: new Set(), executions: [] };
  const take = (plan) => { if (!pc.queue.has(plan.id)) pc.queue.set(plan.id, null); };
  pc.work = () => {
    if (pc.overloaded) return;
    for (const [id, result] of pc.queue) if (!result) { pc.executions.push(id); pc.queue.set(id, `result of ${id}`); }
  };
  const state = (id) => !pc.queue.has(id) ? { state: "absent" }
    : pc.queue.get(id) ? { state: "completed", result: pc.queue.get(id) } : { state: pc.overloaded ? "deferred" : "accepted" };
  const make = (name, dependency, up) => ({
    name, dependency, submits: 0,
    async probe() { if (!pc[up]) throw notSent(); },
    async submit(plan) {
      this.submits += 1;
      if (!pc[up]) throw notSent();
      if (pc.closed.has(`${name}/${plan.id}`)) throw new Error("plan closed");
      take(plan);
      if (pc.loseReply) throw new Error("reply lost");
      return state(plan.id);
    },
    async status(id) { if (!pc[up]) throw notSent(); return state(id); },
    async close(id) {
      if (!pc[up]) throw notSent();
      if (pc.queue.has(id)) return false;
      pc.closed.add(`${name}/${id}`);
      return true;
    },
  });
  pc.api = make("local-api", "ssh", "sshUp");
  pc.ssh = make("guarded-ssh", "ssh", "sshUp");
  pc.paperclip = make("paperclip-queue", "paperclip", "queueUp");
  return pc;
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "pc-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pc = fakePc();
  const clock = { at: Date.parse("2026-12-22T00:00:00Z") };
  const alerts = [];
  const open = () => createPcRouter({ dir, routes: [pc.api, pc.ssh, pc.paperclip], alert: (a) => alerts.push(a), now: () => clock.at });
  return { dir, pc, clock, alerts, open, router: open() };
}

test("when the SSH link is down, the plan goes by the independent route and skips the one that shares the link", async (t) => {
  const { pc, router } = setup(t);
  pc.sshUp = false;
  assert.deepEqual(await router.deliver(PLAN), { state: "accepted", route: "paperclip-queue" });
  assert.deepEqual([pc.api.submits, pc.ssh.submits, pc.paperclip.submits], [1, 0, 1]);
});

test("when the Paperclip route is down, the SSH routes still deliver", async (t) => {
  const { pc, router } = setup(t);
  pc.queueUp = false;
  assert.equal((await router.deliver(PLAN)).route, "local-api");
});

test("with every route down nothing is sent, and the plan can still go later", async (t) => {
  const { pc, router } = setup(t);
  pc.sshUp = pc.queueUp = false;
  assert.deepEqual(await router.deliver(PLAN), { state: "no_route" });
  pc.queueUp = true;
  assert.equal((await router.deliver(PLAN)).route, "paperclip-queue");
  assert.equal(pc.queue.size, 1);
});

test("an overloaded PC defers the plan; it runs once after recovery, across a restart, with one result", async (t) => {
  const { pc, router, open } = setup(t);
  pc.overloaded = true;
  assert.deepEqual(await router.deliver(PLAN), { state: "deferred", route: "local-api" });
  pc.work();
  assert.deepEqual(pc.executions, []);
  assert.equal((await open().deliver(PLAN)).state, "deferred");
  pc.overloaded = false;
  pc.work();
  const first = await open().deliver(PLAN);
  assert.deepEqual(first, { state: "completed", route: "local-api", result: "result of SYNTHETIC-1" });
  pc.queue.set(PLAN.id, "a different later answer");
  assert.deepEqual(await open().deliver(PLAN), first);
  assert.deepEqual(pc.executions, [PLAN.id]);
  assert.equal(pc.api.submits, 1);
});

test("a lost reply is checked on the same route and never sent by another", async (t) => {
  const { pc, clock, router, open } = setup(t);
  pc.loseReply = true;
  assert.deepEqual(await router.deliver(PLAN), { state: "uncertain", route: "local-api" });
  pc.sshUp = false;
  clock.at += 60 * 60_000;
  assert.deepEqual(await open().deliver(PLAN), { state: "uncertain", route: "local-api" });
  assert.equal(pc.paperclip.submits, 0);
  pc.sshUp = true;
  pc.work();
  assert.equal((await open().deliver(PLAN)).state, "completed");
  assert.deepEqual(pc.executions, [PLAN.id]);
});

// The first send leaves but hangs on the way, so its caller is still waiting.
function hangFirstSend(pc) {
  const submit = pc.api.submit;
  let arrive;
  const road = new Promise((resolve) => { arrive = resolve; });
  pc.api.submit = async function (plan) { pc.api.submit = submit; await road; return submit.call(this, plan); };
  return arrive;
}

test("a send still on its way is not repeated, however long it takes, when the route cannot refuse a late copy", async (t) => {
  const { pc, clock, router, open } = setup(t);
  delete pc.api.close;
  const arrive = hangFirstSend(pc);
  const first = router.deliver(PLAN);
  clock.at += 60 * 60_000;
  assert.deepEqual(await open().deliver(PLAN), { state: "uncertain", route: "local-api" });
  arrive();
  assert.equal((await first).state, "accepted");
  pc.work();
  assert.deepEqual(pc.executions, [PLAN.id]);
  assert.equal(pc.api.submits + pc.ssh.submits + pc.paperclip.submits, 1);
});

test("once the route refuses late copies the plan may go again, and it still runs once", async (t) => {
  const { pc, router, open } = setup(t);
  const arrive = hangFirstSend(pc);
  const first = router.deliver(PLAN);
  assert.deepEqual(await open().deliver(PLAN), { state: "accepted", route: "guarded-ssh" });
  arrive();
  assert.equal((await first).state, "uncertain");
  pc.work();
  assert.equal((await open().deliver(PLAN)).state, "completed");
  assert.deepEqual(pc.executions, [PLAN.id]);
});

test("a plan that arrives just before the door is shut is not sent again", async (t) => {
  const { pc, router } = setup(t);
  pc.api.submit = async function () { this.submits += 1; throw new Error("reply lost"); };
  await router.deliver(PLAN);
  const close = pc.api.close;
  pc.api.close = async (id) => { pc.queue.set(id, null); return close(id); };
  assert.equal((await router.deliver(PLAN)).state, "uncertain");
  assert.equal((await router.deliver(PLAN)).state, "accepted");
  assert.equal(pc.api.submits, 1);
});

test("an accepted plan the route later cannot find is not sent again", async (t) => {
  const { pc, clock, router } = setup(t);
  await router.deliver(PLAN);
  pc.queue.clear();
  clock.at += 60 * 60_000;
  assert.deepEqual(await router.deliver(PLAN), { state: "accepted", route: "local-api" });
  assert.equal(pc.api.submits + pc.ssh.submits + pc.paperclip.submits, 1);
});

test("twenty callers at once produce one send", async (t) => {
  const { pc, open } = setup(t);
  await Promise.all(Array.from({ length: 20 }, () => open().deliver(PLAN)));
  pc.work();
  assert.equal(pc.api.submits + pc.ssh.submits + pc.paperclip.submits, 1);
  assert.deepEqual(pc.executions, [PLAN.id]);
});

test("the same plan id with different work, a bad id, or a damaged record is refused without sending", async (t) => {
  const { dir, pc, router } = setup(t);
  await router.deliver(PLAN);
  assert.deepEqual(await router.deliver({ ...PLAN, task: "something else" }), { state: "conflict" });
  await assert.rejects(router.deliver({ id: "../escape" }), /invalid plan id/);
  writeFileSync(join(dir, "SYNTHETIC-2.1.json"), "{");
  await assert.rejects(router.deliver({ ...PLAN, id: "SYNTHETIC-2" }));
  assert.equal(pc.api.submits, 1);
});

test("routes are checked every five minutes, with one alert per outage and one on recovery", async (t) => {
  const { pc, clock, alerts, open } = setup(t);
  let probes = 0;
  const probe = pc.paperclip.probe;
  pc.paperclip.probe = async () => { probes += 1; return probe(); };
  const step = async () => { clock.at += CHECK_INTERVAL_MS; return Object.fromEntries((await open().check()).map((r) => [r.route, r.state])); };
  await step();
  await open().check();
  assert.equal(probes, 1);
  pc.queueUp = false;
  assert.equal((await step())["paperclip-queue"], "failing");
  assert.deepEqual(alerts, []);
  assert.equal((await step())["paperclip-queue"], "down");
  await step(); await step();
  assert.deepEqual(alerts, [{ route: "paperclip-queue", down: true }]);
  pc.queueUp = true;
  assert.equal((await step())["paperclip-queue"], "up");
  assert.deepEqual(alerts.at(-1), { route: "paperclip-queue", down: false });
  pc.queueUp = false;
  await step(); await step();
  assert.equal(alerts.length, 3);
});

test("a route marked down is skipped, and an old check reads as unknown", async (t) => {
  const { pc, clock, router } = setup(t);
  pc.sshUp = false;
  await router.check(); clock.at += CHECK_INTERVAL_MS; await router.check();
  assert.equal((await router.deliver(PLAN)).route, "paperclip-queue");
  assert.equal(pc.api.submits, 0);
  clock.at += 3 * CHECK_INTERVAL_MS;
  assert.ok(router.feed().every((r) => r.state === "unknown"));
});

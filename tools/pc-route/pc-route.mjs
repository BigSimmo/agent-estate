// Picks how Hermes Cloud reaches Josh's PC, checks each route, and sends each plan once (JOSA-872, JOSA-960).
// Nothing in production uses this yet: switching to it is a separate decision. See README.md.
//
// A route is { name, dependency, probe(), submit(plan), status(planId) }.
//   dependency  what it relies on. Two routes over the same SSH link share one, and are not a backup for each other.
//   probe       resolves when the route works, rejects when it does not.
//   submit      { state: "accepted" | "deferred" | "completed", result? }. A rejection with notSent === true means the
//               plan certainly did not leave. Any other rejection means nobody knows.
//   status      the same states, or { state: "absent" } when the route does not have the plan now.
//   close       optional. Resolves true only when the route never had the plan and will refuse a copy that arrives late.
//               Without it, a send that got no answer is never repeated: "not there" cannot rule out "still on its way".
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

export const CHECK_INTERVAL_MS = 5 * 60_000;
const FAILURES_BEFORE_DOWN = 2;
const PLAN_ID = /^[A-Za-z0-9-]{1,120}$/;
const HELD = new Set(["accepted", "deferred", "completed"]);

function writeDurably(path, value) {
  const fd = openSync(path, "wx", 0o600);
  try { writeSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
}

export function createPcRouter({ dir, routes, alert = () => {}, now = Date.now }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let serial = 0;
  const temp = () => join(dir, `.tmp-${process.pid}-${now()}-${serial++}`);
  const replace = (name, value) => { const t = temp(); writeDurably(t, value); renameSync(t, join(dir, name)); };
  // Complete before it is visible, and only one caller can win the name.
  const claim = (name, value) => {
    const t = temp();
    writeDurably(t, value);
    try { linkSync(t, join(dir, name)); return true; } catch (e) { if (e.code === "EEXIST") return false; throw e; }
    finally { rmSync(t, { force: true }); }
  };
  // An unreadable record throws: it must never look like "nothing was sent".
  const read = (name) => {
    let text;
    try { text = readFileSync(join(dir, name), "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    return JSON.parse(text);
  };
  const route = (name) => routes.find((r) => r.name === name);
  const health = () => read("health.json") ?? {};

  /** Checks every route that is due. Tells the owner once when a route goes down, and once when it returns. */
  async function check() {
    const saved = health();
    await Promise.all(routes.map(async (r) => {
      const last = saved[r.name] ?? { failures: 0, down: false };
      if (last.checkedAt != null && now() - last.checkedAt < CHECK_INTERVAL_MS) return;
      const ok = await Promise.resolve().then(() => r.probe()).then(() => true, () => false);
      const failures = ok ? 0 : last.failures + 1;
      saved[r.name] = { checkedAt: now(), failures, down: ok ? false : last.down || failures >= FAILURES_BEFORE_DOWN };
      if (saved[r.name].down !== last.down) await alert({ route: r.name, down: saved[r.name].down });
    }));
    replace("health.json", saved);
    return feed();
  }

  /** What to publish. A check older than two intervals says nothing about now. */
  function feed() {
    const saved = health();
    return routes.map(({ name, dependency }) => {
      const h = saved[name];
      const fresh = h && now() - h.checkedAt <= 2 * CHECK_INTERVAL_MS;
      return { route: name, dependency, state: !fresh ? "unknown" : h.down ? "down" : h.failures ? "failing" : "up", checkedAt: h?.checkedAt ?? null };
    });
  }

  function attempts(planId) {
    const count = readdirSync(dir).filter((f) => f.startsWith(`${planId}.`) && /^\d+\.json$/.test(f.slice(planId.length + 1))).length;
    return Array.from({ length: count }, (_, i) => read(`${planId}.${i + 1}.json`));
  }

  function settle(planId, number, attempt, answer) {
    const { state, result } = answer;
    replace(`${planId}.${number}.json`, { ...attempt, state });
    if (state !== "completed") return { state, route: attempt.route };
    // The first recorded result stands, whoever reads it.
    claim(`${planId}.result.json`, { route: attempt.route, result: result ?? null });
    return { state, ...read(`${planId}.result.json`) };
  }

  /** Sends a plan once, or reports on the send already made. Safe to call again with the same plan. */
  async function deliver(plan) {
    if (!PLAN_ID.test(plan?.id ?? "")) throw new Error("invalid plan id");
    const digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    const tried = attempts(plan.id);
    if (tried.some((a) => a.digest !== digest)) return { state: "conflict" };
    const done = read(`${plan.id}.result.json`);
    if (done) return { state: "completed", ...done };

    const last = tried.at(-1);
    if (last && last.state !== "not_sent") {
      let answer;
      try { answer = await route(last.route).status(plan.id); } catch { /* still unknown */ }
      if (HELD.has(answer?.state)) return settle(plan.id, tried.length, last, answer);
      if (HELD.has(last.state)) return { state: last.state, route: last.route };
      // Another send is allowed only once the same route has shut the door on this one, however late it arrives.
      let closed = false;
      if (answer?.state === "absent") {
        try { closed = await route(last.route).close?.(plan.id) === true; } catch { /* still unknown */ }
      }
      if (!closed) return { state: "uncertain", route: last.route };
      tried[tried.length - 1] = { ...last, state: "not_sent", closed: true };
      replace(`${plan.id}.${tried.length}.json`, tried.at(-1));
    }

    const saved = health();
    const failed = new Set();
    let number = tried.length;
    for (const r of routes) {
      // A route that shut the door on this plan would refuse it now too.
      if (saved[r.name]?.down || failed.has(r.dependency) || tried.some((a) => a.route === r.name && a.closed)) continue;
      const attempt = { digest, route: r.name, state: "sending", at: now() };
      number += 1;
      // Another process took this turn: leave the plan to it.
      if (!claim(`${plan.id}.${number}.json`, attempt)) return { state: "uncertain", route: null };
      let answer;
      try { answer = await r.submit(plan); } catch (e) {
        if (e?.notSent !== true) return { state: "uncertain", route: r.name };
        // Another caller may have closed this attempt while it hung: keep that mark.
        replace(`${plan.id}.${number}.json`, { ...attempt, ...read(`${plan.id}.${number}.json`), state: "not_sent" });
        failed.add(r.dependency);
        continue;
      }
      if (!HELD.has(answer?.state)) return { state: "uncertain", route: r.name };
      return settle(plan.id, number, attempt, answer);
    }
    return { state: "no_route" };
  }

  return { check, feed, deliver };
}

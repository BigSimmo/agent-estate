import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPressureCheck, PaperclipPcWorker, runPollSlots } from "./paperclip-pc-worker.mjs";

function fixture() {
  let now = 0, idle = 0, total = 0, free = 4, reads = 0, cores = 4;
  const messages = [];
  const check = createPressureCheck(() => {
    reads++;
    if (free === -1) throw Error("sample unavailable");
    return { cores, total, idle, free: free * 2 ** 30 };
  }, () => now, (message) => messages.push(message));
  check();
  return {
    check, messages, reads: () => reads,
    advance(ms) { now += ms; },
    tick(busy, gib = 4, step = 5000, coreCount = 4) {
      now += step; total += 100; idle += 100 - busy; free = gib; cores = coreCount;
      return check();
    },
  };
}
test("short spikes and one brief recovery do not toggle the limit", () => {
  const f = fixture();
  assert.deepEqual([99,99,30,95,95,95,80,89,84,84].map(v=>f.tick(v)),
    [false,false,false,false,false,true,true,true,true,false]);
});
test("shared reads, memory pressure and recovery after sleep", () => {
  const f = fixture();
  for (let i=0;i<10000;i++) assert.equal(f.check(),false);
  assert.equal(f.reads(),1);
  for (let i=0;i<3;i++) f.tick(15,0.5);
  assert.equal(f.check(),true);
  assert.equal(f.tick(15,1.1),true);
  assert.equal(f.tick(15,4,65000),true);
  assert.match(f.messages[0], /stale sample/);
  assert.equal(f.tick(15),true); // Verified pressure still requires two cool samples.
  assert.equal(f.tick(15),false);
});
test("repeated read failures defer extra claims for one bounded interval", () => {
  const f = fixture();
  assert.equal(f.tick(0,-1),true);
  assert.equal(f.tick(0,-1),true);
  assert.equal(f.tick(0,-1),true);
  f.advance(4999);
  assert.equal(f.check.limited(),true);
  f.advance(1);
  assert.equal(f.check.limited(),false);
  assert.equal(f.check(),false);
  assert.equal(f.tick(0,-1),false);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0], /read failed/);
  assert.equal(f.tick(0),false); // First good read is a baseline only.
  assert.equal(f.tick(0),false);
  assert.equal(f.tick(0,-1),true); // A new failure gets its own interval.
});
test("valid deltas end a sampling limit after a core change or bad CPU delta", () => {
  const f = fixture();
  assert.equal(f.tick(25,4,5000,8),true);
  assert.match(f.messages[0], /core count changed/);
  assert.equal(f.tick(25,4,5000,8),false);
  assert.equal(f.tick(-1,4,5000,8),true);
  assert.match(f.messages[1], /invalid CPU delta/);
  assert.equal(f.tick(25,4,5000,8),false);
});
test("invalid metrics defer extra claims until a baseline and valid delta arrive", () => {
  const f = fixture();
  assert.equal(f.tick(25,NaN),true);
  assert.match(f.messages[0], /invalid metrics/);
  assert.equal(f.tick(25),true);
  assert.equal(f.tick(25),false);
});
test("extra slots skip claims, primary still polls, emergency stop still takes priority", async t => {
  const dir = mkdtempSync(join(tmpdir(),"worker-pressure-"));
  t.after(()=>rmdirSync(dir));
  let polls = 0, relays = 0;
  const worker = new PaperclipPcWorker({ workerToken:"test", freezeDir:dir,
    uptimeSecondsFn:()=>1, queryUserRunner:async()=>({stdout:""}), logFn:()=>{},
    fetchFn:async()=>{polls++;return {status:204};} });
  worker.relayEstopToCloud=async()=>{relays++;};
  for (let i=0;i<1000;i++) assert.equal((await worker.pollOnce({deferClaim:true})).status,"waiting_for_capacity");
  assert.equal(polls,0);
  assert.equal((await worker.pollOnce()).status,"waiting_for_pc");
  worker.uptimeSecondsFn=()=>3600;
  assert.equal((await worker.pollOnce()).status,"idle");
  assert.equal(polls,1);
  const file=join(dir,"ESTOP");
  writeFileSync(file,"test");
  try {
    assert.equal((await worker.pollOnce({deferClaim:true})).status,"frozen");
    assert.equal(relays,1);
    assert.equal(polls,1);
  } finally { unlinkSync(file); }
});

test("several slots with long leases defer extra claims while overload holds", async () => {
  const slots = 3;
  const leaseMs = 70_000;
  const horizon = 220_000;
  let now = 0, total = 0, idle = 0, reads = 0, seq = 0, active = 0, maxActiveAfterLimit = 0;
  const pending = [];
  const sleep = (ms) => new Promise((resolve) => {
    pending.push({ at: now + ms, seq: seq++, resolve });
    pending.sort((a, b) => a.at - b.at || a.seq - b.seq);
  });
  const check = createPressureCheck(() => {
    reads++;
    total += 100;
    return { cores: 4, total, idle, free: 0.4 * 2 ** 30 };
  }, () => now);
  const calls = [];
  let running = true;
  const worker = {
    logFn() {},
    async pollOnce({ deferClaim = false } = {}) {
      calls.push({ at: now, deferClaim });
      if (deferClaim) return { status: "waiting_for_capacity" };
      active++;
      if (now >= 15_000) maxActiveAfterLimit = Math.max(maxActiveAfterLimit, active);
      try { await sleep(leaseMs); } finally { active--; }
      return { status: "completed" };
    },
  };
  const done = runPollSlots(worker, { slots, underPressure: check, sleep, running: () => running });
  const pump = async (until) => {
    for (let steps = 0; !until(); steps++) {
      if (!pending.length || steps > 100_000) throw new Error(`scheduler stalled at ${now} with ${pending.length} timers`);
      const next = pending.shift();
      now = next.at;
      next.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await pump(() => now >= horizon);
  assert.equal(check.limited(), true);
  assert.ok(reads >= 20, `expected samples during the leases, got ${reads}`);
  const claims = calls.filter((call) => !call.deferClaim);
  assert.equal(claims.filter((call) => call.at < 15_000).length, slots);
  assert.ok(claims.filter((call) => call.at >= leaseMs).length >= 2);
  assert.equal(maxActiveAfterLimit, 1);
  assert.ok(calls.some((call) => call.deferClaim && call.at >= leaseMs));
  running = false;
  await pump(() => pending.length === 0);
  await done;
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPressureCheck, localWorkerSlots, pollOnceWithPressure, PaperclipPcWorker, runPollSlots } from "./paperclip-pc-worker.mjs";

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
function recover(f) {
  assert.deepEqual([f.tick(20), f.tick(20), f.tick(20)], [true, true, false]);
}

test("default four slots, range 1 to 8", () => {
  for (const raw of ["", "bad", "0"]) assert.equal(localWorkerSlots(raw), 4);
  for (const raw of ["1", "-1", "1.5"]) assert.equal(localWorkerSlots(raw), 1);
  assert.equal(localWorkerSlots("3"), 3);
  assert.equal(localWorkerSlots("30"), 8);
});
test("cold start, hot CPU and hysteresis require three distinct cool samples", () => {
  const f = fixture();
  assert.equal(f.check.limited(), true);
  recover(f);
  assert.equal(f.tick(90), true);
  assert.equal(f.tick(20), true);
  assert.equal(f.tick(80), true);
  recover(f);
  assert.equal(f.tick(80, 3), false); // neither hot nor cool: retain admitted state
});
test("shared reads, immediate memory pressure and recovery after sleep", () => {
  const f = fixture();
  for (let i=0;i<10000;i++) assert.equal(f.check(),true);
  assert.equal(f.reads(),1);
  recover(f);
  assert.equal(f.tick(15,1.04),true); // 27 Dec measured pressure, despite cool CPU
  assert.equal(f.tick(15,1.99),true);
  assert.equal(f.tick(15),true);
  for (let i=0;i<1000;i++) assert.equal(f.check(),true);
  assert.equal(f.tick(15),true);
  assert.equal(f.tick(15),false);
  f.advance(60_001);
  assert.equal(f.check.limited(),true); // not even a fresh sampler call required
  assert.equal(f.tick(15),true);
  assert.match(f.messages.at(-1), /stale sample/);
  recover(f);
});
test("clock going backwards closes the gate until fresh recovery", () => {
  const f = fixture();
  recover(f);
  f.advance(-1000);
  assert.equal(f.check.limited(),true);
  assert.equal(f.tick(20,4,-1000),true);
  assert.match(f.messages[0], /stale sample/);
  recover(f);
});
test("pressure hold logs once on close, about every 10 minutes while closed, once on open", () => {
  const f = fixture();
  recover(f);
  assert.equal(f.messages.length,0); // an idle start is not a pressure hold
  for (let i=0;i<120;i++) f.tick(95);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0], /under pressure \(CPU 95% busy\)/);
  f.tick(20,1.5);
  assert.equal(f.messages.length,2);
  assert.match(f.messages[1], /under pressure \(memory 1\.5 GiB free\)/);
  recover(f);
  for (let i=0;i<10;i++) f.tick(20);
  assert.equal(f.messages.length,3);
  assert.match(f.messages[2], /pressure cleared/);
});
test("a hold that never reached the hot limit and a lasting read failure are logged too", () => {
  const f = fixture();
  f.tick(80,1.8);
  assert.match(f.messages[0], /CPU 80% busy, memory 1\.8 GiB free/);
  for (let i=0;i<121;i++) f.tick(0,-1);
  assert.equal(f.messages.length,3);
  assert.match(f.messages[2], /read failed/);
});
test("read failure never reopens admission on elapsed wall time", () => {
  const f = fixture();
  recover(f);
  assert.equal(f.tick(0,-1),true);
  f.advance(50_000);
  assert.equal(f.check.limited(),true);
  assert.equal(f.check(),true); // repeated failed read, no duplicate log
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0], /read failed/);
  assert.equal(f.tick(0),true); // First good read is a baseline only.
  recover(f);
});
test("core change or bad CPU delta reset recovery", () => {
  const f = fixture();
  recover(f);
  assert.equal(f.tick(25,4,5000,8),true);
  assert.match(f.messages[0], /core count changed/);
  for(let i=0;i<2;i++) assert.equal(f.tick(25,4,5000,8),true);
  assert.equal(f.tick(25,4,5000,8),false);
  assert.equal(f.tick(-1,4,5000,8),true);
  assert.match(f.messages.at(-1), /invalid CPU delta/);
  for(let i=0;i<2;i++) assert.equal(f.tick(25,4,5000,8),true);
  assert.equal(f.tick(25,4,5000,8),false);
});
test("invalid metrics require baseline and three valid deltas", () => {
  const f = fixture();
  recover(f);
  assert.equal(f.tick(25,NaN),true);
  assert.match(f.messages[0], /invalid metrics/);
  assert.equal(f.tick(25),true);
  recover(f);
});
test("one-shot path waits for fresh recovery and never bypasses freeze", async () => {
  let now = 0, total = 0, idle = 0, calls = 0, frozen = false, free = 4;
  function setup() {
    return createPressureCheck(() => ({ cores:4,total,idle,free:free*2**30 }), () => now);
  }
  const worker = {
    async pollOnce({ deferClaim = false, canClaim = () => true }) {
      if (frozen) return { status:"frozen" };
      if (deferClaim || !canClaim()) return { status:"waiting_for_capacity" };
      calls++;
      return { status:"idle" };
    },
  };
  const sleep = async () => { now+=5000; total+=100; idle+=90; };
  assert.equal((await pollOnceWithPressure(worker,{underPressure:setup(),sleep})).status,"idle");
  assert.equal(calls,1);
  free=1;
  assert.equal((await pollOnceWithPressure(worker,{underPressure:setup(),sleep})).status,"waiting_for_capacity");
  assert.equal(calls,1);
  frozen=true;
  assert.equal((await pollOnceWithPressure(worker,{underPressure:setup(),sleep})).status,"frozen");
  assert.equal(calls,1);
});
test("one-shot path survives early timers and still ends on a busy machine", async () => {
  // Each case is how much earlier than asked each wait returns.
  const run = async (early, busy = 5) => {
    let now = 0, total = 0, idle = 0, sleeps = 0;
    const underPressure = createPressureCheck(() => ({ cores:4,total,idle,free:8*2**30 }), () => now);
    const worker = { async pollOnce({ deferClaim = false }) { return { status: deferClaim ? "waiting_for_capacity" : "idle" }; } };
    const sleep = async (ms) => { now += early(ms, sleeps++); total += 100; idle += 100 - busy; };
    return { status:(await pollOnceWithPressure(worker,{underPressure,sleep})).status, now, sleeps };
  };
  assert.equal((await run(ms=>ms-0.1)).status,"idle"); // a 5000 ms timer returns at 4999.9 ms
  assert.equal((await run((ms,i)=>i===1?4999.9:ms)).status,"idle"); // the spare attempt covers one lost sample
  const hot = await run(ms=>ms,99);
  assert.equal(hot.status,"waiting_for_capacity");
  assert.equal(hot.sleeps,4);
  assert.ok(hot.now<25_000);
});
test("a slot gives up its claim when pressure starts during the standby check", async () => {
  let hot = false, running = true, claims = 0;
  const underPressure = Object.assign(() => hot, { limited: () => hot });
  const worker = { logFn() {}, async pollOnce({ deferClaim = false, canClaim = () => true }) {
    assert.equal(deferClaim,false);
    hot = true; // the wait before the claim outlasted the spare capacity
    running = false;
    if (canClaim()) claims++;
    return { status:"idle" };
  } };
  await runPollSlots(worker,{slots:1,underPressure,running:()=>running,sleep:()=>new Promise(resolve=>setImmediate(resolve))});
  assert.equal(claims,0);
});
test("all deferred slots skip claims and emergency stop still takes priority", async t => {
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
  assert.equal((await worker.pollOnce({canClaim:()=>false})).status,"waiting_for_capacity");
  assert.equal(polls,0);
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

test("all slots defer new claims on overload, retain active leases, recover after fresh cool samples", async () => {
  const slots = 3, leaseMs = 70_000, horizon = 220_000;
  let now = 0, total = 0, idle = 0, reads = 0, seq = 0, active = 0, finished = 0;
  const pending = [];
  const sleep = (ms) => new Promise((resolve) => {
    pending.push({ at: now + ms, seq: seq++, resolve });
    pending.sort((a,b)=>a.at-b.at||a.seq-b.seq);
  });
  const check = createPressureCheck(() => {
    reads++; total+=100; idle+=90;
    const free = now >= 30_000 && now < 150_000 ? 0.4 : 5;
    return {cores:4,total,idle,free:free*2**30};
  },()=>now);
  const calls=[];
  let running=true;
  const worker={
    logFn(){},
    async pollOnce({deferClaim=false}={}) {
      calls.push({at:now,deferClaim});
      if(deferClaim) return {status:"waiting_for_capacity"};
      active++;
      await sleep(leaseMs);
      active--; finished++;
      return {status:"completed"};
    }
  };
  const done=runPollSlots(worker,{slots,underPressure:check,sleep,running:()=>running});
  const pump=async until=>{
    for(let steps=0;!until();steps++){
      if(!pending.length || steps>100_000) throw new Error(`scheduler stalled at ${now}`);
      const next=pending.shift();
      now=next.at;
      next.resolve();
      await new Promise(resolve=>setImmediate(resolve));
    }
  };
  await pump(()=>now>=35_000);
  assert.equal(check.limited(),true);
  assert.equal(active,3); // accepted work stays alive
  await pump(()=>now>=horizon);
  assert.ok(reads>=20);
  assert.ok(finished>=3);
  const claims=calls.filter(c=>!c.deferClaim);
  assert.equal(claims.filter(c=>c.at<30_000).length,slots);
  assert.equal(claims.filter(c=>c.at>=30_000&&c.at<160_000).length,0);
  assert.ok(claims.some(c=>c.at>=160_000));
  assert.ok(calls.some(c=>c.deferClaim&&c.at>=leaseMs&&c.at<150_000));
  running=false;
  await pump(()=>pending.length===0);
  await done;
});

test("under lasting pressure the first slot takes one job every 15 minutes, the others none", async () => {
  let now = 0, running = true, seq = 0;
  const claims = [], pending = [];
  const worker = { logFn() {}, async pollOnce({ deferClaim = false, canClaim = () => true }) {
    if (deferClaim || !canClaim()) return { status: "waiting_for_capacity" };
    claims.push(Math.round(now / 60_000));
    return { status: "completed", leaseId: `l${claims.length}` };
  } };
  const sleep = (ms) => new Promise((resolve) => { pending.push({ at: now + ms, seq: seq++, resolve }); });
  const done = runPollSlots(worker, { slots: 3, underPressure: Object.assign(() => true, { limited: () => true }), running: () => running, sleep, clock: () => now });
  const step = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    pending.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const next = pending.shift();
    if (next) { now = Math.max(now, next.at); next.resolve(); }
  };
  while (now < 50 * 60_000) await step();
  running = false;
  while (pending.length) await step();
  await done;
  assert.deepEqual(claims, [15, 30, 45]);
});

test("pressure does not add or suppress existing explicitly configured cloud-only lane", async () => {
  let running = true;
  const calls = [];
  const pressure = Object.assign(() => true, {limited: () => true});
  const worker = {
    logFn() {},
    async pollOnce({deferClaim = false, lane = null} = {}) {
      calls.push({deferClaim, lane});
      if (calls.some(c=>c.lane==="pc") && calls.some(c=>c.lane==="cloud")) running=false;
      return {status: deferClaim ? "waiting_for_capacity" : "idle"};
    },
  };
  await runPollSlots(worker, {slots:1,cloudSlots:1,underPressure:pressure,running:()=>running,
    sleep:async()=>new Promise(resolve=>setImmediate(resolve))});
  assert.ok(calls.some(c=>c.lane==="pc"&&c.deferClaim));
  assert.ok(calls.some(c=>c.lane==="cloud"&&!c.deferClaim));
});

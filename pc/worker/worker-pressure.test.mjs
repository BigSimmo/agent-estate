import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPressureCheck, PaperclipPcWorker } from "./paperclip-pc-worker.mjs";

function fixture() {
  let now = 0, idle = 0, total = 0, free = 4, reads = 0;
  const check = createPressureCheck(() => {
    reads++;
    if (free === -1) throw Error("sample unavailable");
    return { cores: 4, total, idle, free: free * 2 ** 30 };
  }, () => now);
  check();
  return { check, reads: () => reads, tick(busy, gib = 4, step = 5000) {
    now += step; total += 100; idle += 100 - busy; free = gib;
    return check();
  }};
}
test("short spikes and one brief recovery do not toggle the limit", () => {
  const f = fixture();
  assert.deepEqual([99,99,30,95,95,95,80,89,84,84].map(v=>f.tick(v)),
    [false,false,false,false,false,true,true,true,true,false]);
});
test("shared reads, memory pressure, missing metrics and sleep", () => {
  const f = fixture();
  for (let i=0;i<10000;i++) assert.equal(f.check(),false);
  assert.equal(f.reads(),1);
  for (let i=0;i<3;i++) f.tick(15,0.5);
  assert.equal(f.check(),true);
  assert.equal(f.tick(15,1.1),true);
  assert.equal(f.tick(15,4,65000),false);
  assert.equal(f.tick(0,-1),false);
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

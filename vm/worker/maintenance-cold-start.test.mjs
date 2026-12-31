/** Offline only. Parent holds a synthetic deadline across disposable server processes.
 * No sockets, live identities, server startup, worker actions or production file writes.
 * Usage: node --test vm/worker/maintenance-cold-start.test.mjs with PAPERCLIP_REHEARSAL_INPUT set. */
import { fork } from 'node:child_process';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';

if (process.argv[2] === 'fixture') {
  const file = join(process.env.PAPERCLIP_REHEARSAL_INPUT,'task-admission.js');
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),
    'e72cd7ff0de0cb77a8f4299d637eabe1d1f68c138abece507ac97dbc72d9fd70');
  // Stub only the delivery notification dependency. Keep the installed module intact.
  registerHooks({resolve(name,ctx,next) {
    if (name === './delivery-work-notifications.js') return {shortCircuit:true,
      url:'data:text/javascript,export const DELIVERY_QUEUES = {taskDrainExpiry:"expiry"}'};
    return next(name,ctx);
  }});
  const native = await import(pathToFileURL(file));
  assert.equal(native.readTaskDrain(new Date()),null);
  const send = result => process.send(result,()=>process.disconnect());
  const timer = setTimeout(()=>process.exit(4),5000);
  const abort=()=>process.exit(4);
  process.once('disconnect',abort);
  process.once('message', receipt=>{
    clearTimeout(timer);
    process.off('disconnect',abort);
    if(receipt === 'baseline') return send({held:!!native.readTaskDrain(new Date())});
    const {start,end}=receipt;
    const now = Date.now();
    if (!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>now||
        end<=now||end-start>3600000) return send({refused:true});
    native.applyTaskDrain({startedAt:new Date(start),expiresAt:new Date(end)});
    const held = native.readTaskDrain(new Date());
    if (!held || held.expiresAt.getTime()!==end) return send({refused:true});
    const expires = native.readTaskDrain(new Date(end))===null;
    send({held:true,start:held.startedAt.getTime(),end:held.expiresAt.getTime(),expires});
  });
  process.send('waiting');
} else if (!process.env.PAPERCLIP_REHEARSAL_INPUT) {
  test.skip('cold starts require PAPERCLIP_REHEARSAL_INPUT', () => {});
} else {
  async function boot(receipt) {
    const child=fork(fileURLToPath(import.meta.url),['fixture'],{
      env:{PAPERCLIP_REHEARSAL_INPUT:process.env.PAPERCLIP_REHEARSAL_INPUT},
      execArgv:[],timeout:30000});
    const closed=once(child,'exit');
    const next=()=>Promise.race([once(child,'message').then(([msg])=>msg),
      closed.then(([code])=>{throw Error('Fixture stopped early: '+code)})]);
    try {
      assert.equal(await next(),'waiting');
      if(receipt===null) { child.disconnect(); assert.equal((await closed)[0],4); return; }
      const result=next();
      child.send(receipt);
      const value=await result;
      assert.equal((await closed)[0],0);
      return value;
    } finally {if(child.connected) child.disconnect();}
  }
  test('control: cold server starts open',async()=>assert.deepEqual(await boot('baseline'),{held:false}));
  test('external parent preserves the original deadline over two cold starts',async()=>{
    const start=Date.now(), end=start+3600000;
    for(let i=0;i<2;i++)
      assert.deepEqual(await boot({start,end}),{held:true,start,end,expires:true});
  });
  test('missing supervisor before startup aborts the child',async()=>await boot(null));
  test('invalid, expired, future or overlong deadline refuses startup',async()=>{
    const start=Date.now();
    for(const receipt of [{},{start,end:start},{start:start+600000,end:start+900000},{start,end:start+3600001}])
      assert.deepEqual(await boot(receipt),{refused:true});
  });
}

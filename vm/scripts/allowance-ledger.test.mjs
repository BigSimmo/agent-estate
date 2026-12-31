import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmedHold, patchLedger } from './allowance-ledger.mjs';

const run = { status:'failed', agentId:'a', runId:'r', adapterType:'process', errorCode:'adapter_failed', failureCause:'exit_code_69' };
const detail = { id:'r', agentId:'a', status:'failed', errorCode:'adapter_failed', exitCode:69, resultJson:{stderr:'[remote-run] availability_hold\n'} };
test('require both the specific linked run and a terminal launcher marker', () => {
  assert.equal(confirmedHold(run,detail),true);
  for(const change of [{id:'other'},{agentId:'other'},{status:'cancelled'},{errorCode:'other'},{exitCode:1},
    {resultJson:null},{resultJson:{stderr:'[remote-run] availability_hold\nreal error'}}])
    assert.equal(confirmedHold(run,{...detail,...change}),false);
  for(const change of [{adapterType:'other'},{status:'succeeded'},{failureCause:'exit_code_1'}])
    assert.equal(confirmedHold({...run,...change},detail),false);
  assert.equal(confirmedHold(run,null),false);
});
test('refuse an unknown UI build',()=>assert.throws(()=>patchLedger('other'),/Unsupported/));

test('the ledger requests only candidate details and retains genuine failures', async () => {
  const {useAllowanceLabels}=await import('./allowance-ledger.mjs');
  let state,done;
  const settled = new Promise(resolve=>{done=resolve});
  const react={useState:()=>[new Set(),s=>{state=s;if(s.size)done()}],useEffect:effect=>effect()};
  const requested=[];
  useAllowanceLabels(react,[{...run,runId:'no',status:'running'},{...run,runId:'denied'},run],async (path,options)=>{
    requested.push(path);
    assert.equal(options.credentials,'same-origin');
    assert.equal(options.redirect,'error');
    return {ok:!path.endsWith('denied'),json:async()=>detail};
  });
  await settled;
  assert.deepEqual([...state],['r']);
  assert.deepEqual(requested,['/api/heartbeat-runs/denied','/api/heartbeat-runs/r']);
});

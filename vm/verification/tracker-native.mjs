// Run only with the reviewed upstream source. Exercise its actual decision and locked reread.
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const source=readFileSync(process.argv[2],'utf8');
function extract(name) {
  const start=source.indexOf(`  async function ${name}(`);
  const end=source.indexOf('\n  }',start);
  assert.ok(start>=0 && end>start);
  return stripTypeScriptTypes(source.slice(start,end+4));
}
const verdict={kind:'violation',reason:'blocked_with_live_run',runId:'r'};
const issue={id:'x',status:'blocked',statusVersion:3,kvLabels:{}};
const legacy={...issue,description:'Tracking only, no automatic dispatch, retry or closure.'};
const held={...issue,kvLabels:{'tracking-only':'true'}};
for(const status of ['running','queued']) {
  for(const [initial,current,expected] of [[issue,issue,status==='running'?'in_progress':'todo'],[held,held,null],[legacy,legacy,null],[issue,held,null],[issue,legacy,null]]) {
    const writes=[];
    const tx={select:()=>tx,from:()=>tx,where:()=>tx,for:async lock=>{assert.equal(lock,'update');return [current];}};
    const act=vm.runInNewContext(`${extract('act')}\n${extract('liftBlockBehindLiveRun')}\nact`,{
      isReattachPhaseActive:()=>false, db:{transaction:f=>f(tx)}, issueColumns:{},issues:{},and:()=>{},eq:()=>{},
      loadFacts:async()=>new Map([['x',{activeRuns:[{id:'r',status}]}]]),evaluateAssignedWork:()=>verdict,
      issueService:()=>({update:async(id,data)=>writes.push(data.status)}),logActivity:async()=>{},
      ASSIGNED_WORK_CONTINUATION_SOURCE:'test',continuationActivityMessage:()=>'',
    });
    await act(initial,{},verdict,new Date());
    assert.deepEqual(writes,expected?[expected]:[]);
  }
}
console.log('PASS: native recovery decisions, queued/running, held, legacy and late holds; mocked persistence');

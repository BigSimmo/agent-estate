import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const corePath = join(dirname(fileURLToPath(import.meta.url)), 'management-core.ts');
const loaded = existsSync(corePath) ? await import(pathToFileURL(corePath).href) : null;
if (!loaded) {
  test('management core runs beside this file after management.patch is applied', {
    skip: 'apply management.patch so management-core.ts sits beside this test',
  }, () => {});
} else {
const { health, resetFailedSession, dotSummary } = loaded;

const p = { grant: { companyId:'co', scopes:['paperclip:read','paperclip:configure'] }, company:{ issuePrefix:'TEST' } };
const a = { companyId:'co', agentId:'abc', requestId:'req',taskKey:'one' };
const origin = 'https://board.example';
const agent = { companyId:'co', id:'abc', status:'idle', lifecycleState:'ready', permissions:{canCreateAgents:false}, adapterConfig:{secret:'omitted'} };
const b = {companyId:'co', agentId:'abc', providerKind:'openai_dot', connected:true, status:'ready', subscriptionVerified:true, subscriptionExpired:false, hasPendingChallenge:false, readyAt:'2026-12-15T13:00:00Z'};
const dot = extra => dotSummary({ enabled:true, binding:{...b,...extra} });

test('only verified ready binding passes, not proof of work', () => {
  assert.equal(dot({}).ready,true);
  for (const patch of [{status:'connected'}, {subscriptionExpired:true}, {subscriptionVerified:false}, {connected:false}, {readyAt:null}, {readyAt:'invalid'}, {hasPendingChallenge:true}]) assert.equal(dot(patch).ready,false);
  assert.equal(dot({subscriptionExpired:true}).next,'verify_event_subscription');
  assert.equal(dot({hasPendingChallenge:true}).next,'await_existing_test');
  assert.equal(dot({status:'pairing'}).next,'finish_existing_pairing');
  assert.equal(dotSummary({enabled:true,binding:null}).next,'operator_pair');
  assert.equal(dotSummary({enabled:true}).next,'inspect_binding');
});

test('safe projections and fixed URLs',async()=>{
  const calls=[];
  const result=await health(p,{...a,provider:'dot'}, async(_,m,path)=>{
    calls.push([m,path]);
    return calls.length===1 ? agent : {enabled:true,binding:{...b,pairingCode:'omitted',dotUrl:'omitted'}};
  },origin);
  assert.deepEqual(calls,[['GET','/agents/abc'],['GET','/companies/co/agents/abc/dot-binding']]);
  assert.equal(result.operator.permissions,origin+'/TEST/agents/abc/permissions');
  assert.equal(result.connection.ready,true);
  assert.equal(result.reportedPermissions.canAssignTasks,null);
  assert.equal(result.reportedPermissions.canCreateAgents,false);
  assert.ok(!JSON.stringify(result).includes('omitted'));
});
test('Grok uses separate wake signals and never unpauses',async()=>{
  const out=await health(p,{...a,provider:'grok'},async(_,method,path)=>{
    assert.equal(method,'GET');
    return path.endsWith('/grok-binding') ? {binding:{...b,providerKind:'grok_bot',wakeVerified:false},recoveryNeeded:true} : {...agent,status:'paused'};
  },origin);
  assert.equal(out.status,'paused');
  assert.equal(out.connection.recoveryNeeded,true);
  assert.equal(out.connection.wakeVerified,false);
});
test('wrong company, agent or provider rejected',async()=>{
  await assert.rejects(health(p,{...a,companyId:'other'},async()=>agent,origin),/scope/);
  for(const bad of [{companyId:'other'},{id:'other'}]) await assert.rejects(health(p,a,async()=>({...agent,...bad}),origin),/mismatch/);
  await assert.rejects(health(p,{...a,provider:'grok'},async(_,m,path)=>path.endsWith('binding')?{binding:b}:agent,origin),/mismatch/);
});
test('transient read retries once, auth errors never retry',async()=>{
  for(const code of [401,403,404,429,503,504]){
    let n=0;
    await assert.rejects(health(p,a,async()=>{n++;throw {status:code}},origin));
    assert.equal(n,code===503||code===504?2:1);
  }
  let n=0;
  assert.equal((await health(p,a,async()=>{if(!n++)throw {status:502};return agent},origin)).status,'idle');
  assert.equal(n,2);
});
test('no configuration consent or missing request identity',async()=>{
  await assert.rejects(resetFailedSession({...p,grant:{...p.grant,scopes:['paperclip:read']}},a,async()=>agent),/consent/);
  await assert.rejects(resetFailedSession(p,{...a,requestId:null},async()=>agent),/consent/);
});
test('only a failed session with completed setup can be reset',async()=>{
  for(const status of ['running','idle','paused','terminated','pending_approval','unknown']){
    const v=await resetFailedSession(p,a,async(_,m)=>{assert.equal(m,'GET');return {...agent,status}});
    assert.equal(v.requested,false);
  }
  const calls=[];
  const v=await resetFailedSession(p,a,async(_,m,path,body)=>{calls.push(path);if(m==='POST')assert.deepEqual(body,{taskKey:'one',requestId:'req'});return m==='GET'?{...agent,status:'error'}:agent});
  assert.deepEqual(calls,['/agents/abc','/agents/abc/runtime-state/reset-session']);
  assert.deepEqual(v,{requested:true,jobDispatched:false,requiresReadback:true,requestId:'req'});
});
test('a lost reset is confirmed by the next health read and is not sent again', async () => {
  const receipt = { requestId: 'req', taskKey: 'one' };
  const seen = await health(p, { ...a, requestId: 'req' }, async () => ({ ...agent, resetReceipts: [receipt] }), origin);
  assert.deepEqual(seen.resetReceipt, { requestId: 'req', landed: true, taskKey: 'one' });
  const missing = await health(p, { ...a, requestId: 'other' }, async () => agent, origin);
  assert.deepEqual(missing.resetReceipt, { requestId: 'other', landed: false, taskKey: null });
  const { requestId: _requestId, ...withoutRequest } = a;
  assert.equal((await health(p, withoutRequest, async () => agent, origin)).resetReceipt, undefined);
  let writes = 0;
  const again = await resetFailedSession(p, a, async (_p, method) => {
    if (method === 'POST') writes += 1;
    return { ...agent, status: 'error', resetReceipts: [receipt] };
  });
  assert.equal(writes, 0);
  assert.deepEqual(again, { requested: false, alreadyLanded: true, requestId: 'req', jobDispatched: false });
});
test('uncertain write never replayed',async()=>{
  let writes=0;
  await assert.rejects(resetFailedSession(p,a,async(_,m)=>{if(m==='GET')return {...agent,status:'error'};writes++;throw {status:503}}));
  assert.equal(writes,1);
});
test('no global reset and no set-up transition',async()=>{
  for(const taskKey of [null,'','  ','a'.repeat(257)]){
    await assert.rejects(resetFailedSession(p,{...a,taskKey},async()=>({...agent,status:'error'})),/single task/);
  }
  const v=await resetFailedSession(p,a,async(_,m)=>{
    assert.equal(m,'GET');return {...agent,status:'error',lifecycleState:'preparing'};
  });
  assert.equal(v.requested,false);
});
}

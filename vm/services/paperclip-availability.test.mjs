import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launchOutOfUsage, refusalComment, refusedOutput, launchBlocked, adapterRefusal, trialAgents, snapshot, refreshAvailability, availabilityBlocked } from './paperclip-availability.mjs';

const nowMs = Date.parse('2026-12-30T07:00:00Z');
const iso = offset => new Date(nowMs + offset).toISOString();
const agents = ['codex','hermes-local','claude-cli'].map(name => ({id:name,name,status:'idle'}));
const groups = {codex:'account-a','hermes-local':'account-a'};
const failed = {agentId:'codex', status:'failed', finishedAt:iso(-60000), errorCode:'provider_quota', retryNotBefore:iso(60000)};
const run = (runs, extra={}) => snapshot({agents, groups, nowMs, runs, ...extra});
const first = result => result.agents[0].availability;

test('typed refusal propagates only to configured siblings, persists, and cannot be cleared by overlapping work', () => {
  const prior = run([failed]);
  assert.deepEqual(prior.agents.map(a => a.availability.blocked),[true,true,false]);
  const success = {agentId:'hermes-local', status:'succeeded', startedAt:iso(-90000), finishedAt:iso(-5000)};
  assert.deepEqual(first(run([success,failed], {prior})),first(prior));
  assert.equal(first(run([{...success,startedAt:iso(-20000)}],{prior})).blocked,true);
  const later = {...success,startedAt:iso(61000),finishedAt:iso(62000)};
  for (const usageJson of [undefined, {inputTokens:0,outputTokens:0}])
    assert.equal(first(run([{...later,usageJson}],{prior,nowMs:nowMs+63000})).blocked,true);
  assert.equal(first(run([{...later,usageJson:{outputTokens:1}}],{prior,nowMs:nowMs+63000})).blocked,false);
  assert.equal(first(run([{...failed,status:'cancelled'}],{prior})).blocked,true);
});

test('ignores task text, accepts short delays, backs off undated refusals and does not log provider content', () => {
  const sample = {...failed,errorCode:null,retryNotBefore:null,stdoutExcerpt:'Out of credits'};
  assert.equal(first(run([sample])).blocked,false);
  const rate = run([{...sample,error:'Usage limit reached. Retry in 2 minutes'}]);
  assert.equal(first(rate).reason,'rate_limited');
  assert.equal(first(rate).nextCheck,nowMs+60000);
  const prior = run([{...sample,error:'Insufficient credits, sensitive fixture'}]);
  assert.equal(JSON.stringify(prior).includes('sensitive fixture'),false);
  assert.equal(first(prior).reason,'no_credit');
  assert.equal(first(prior).nextCheck,nowMs+59*60000);
  assert.equal(first(run([{...sample,errorCode:'insufficient_quota',finishedAt:iso(0)}],{prior})).nextCheck,nowMs+120*60000);
});

test('a test run with no readable answer uses its turn, and its own late success still counts', () => {
  const refused = {...failed,errorCode:'insufficient_quota',retryNotBefore:null};
  const prior = run([refused]);
  const key = Object.keys(prior.pools)[0];
  const due = first(prior).nextCheck;
  const probes = {[key]:{claimedAt:due,until:due+15*60000,agentId:'codex',runId:'trial',issueId:'job'}};
  const later = (time,runs=[],before=prior) => first(snapshot({agents,groups,runs,prior:before,probes,nowMs:time}));
  assert.equal(later(due+5*60000).nextCheck,due);
  const waited = snapshot({agents,groups,runs:[],prior,probes,nowMs:due+20*60000});
  assert.equal(first(waited).nextCheck,due+120*60000);
  assert.equal(later(due+50*60000,[],waited).nextCheck,due+120*60000);
  const success = {id:'trial',agentId:'codex',issueId:'job',status:'succeeded',invocationSource:'assignment',
    startedAt:new Date(due).toISOString(),finishedAt:new Date(due+25*60000).toISOString(),usageJson:{inputTokens:5}};
  assert.equal(later(due+50*60000,[success],waited).blocked,false);
});

test('only a refusal that is the whole output counts as no work done', () => {
  const grok = 'Error: Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}';
  assert.equal(refusedOutput(grok),true);
  assert.equal(refusalComment('[grokbot] Run exited 1:\n'+grok),true);
  assert.equal(refusalComment('[codex] Run exited 1:\nerror: Your AI credits balance is too low to continue.'),true);
  for (const text of ['', 'Edited two files.\n'+grok, 'The log says: out of credits', undefined]) assert.equal(refusedOutput(text),false);
  assert.equal(refusalComment('[codex] Completed run:\nOut of credits'),false);
});

test('stale or invalid remaining readings cannot clear a hold, fresh low allowance is usable', () => {
  const prior = run([failed]);
  const withSample = (age,remainingPercent) => first(run([],{ prior,readings:{codex:{at:iso(age),remainingPercent}} }));
  assert.equal(withSample(-400000,60).blocked,true);
  assert.equal(withSample(-1000,null).blocked,true);
  assert.equal(withSample(-1000,0).blocked,true);
  assert.equal(withSample(-1000,8).reason,'low');
  assert.equal(withSample(-1000,60).blocked,false);
});

test('only one due claim per shared pool, including after file reload and with multiple pollers', t => {
  const dir = mkdtempSync(join(tmpdir(),'routing-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const path = join(dir,'snapshot');
  process.env.PAPERCLIP_AVAILABILITY_FILE = path;
  process.env.PAPERCLIP_AVAILABILITY = 'report';
  writeFileSync(path+'.groups',JSON.stringify(groups));
  refreshAvailability({agents,runs:[failed],nowMs});
  assert.equal(availabilityBlocked(agents[0],nowMs),false);
  process.env.PAPERCLIP_AVAILABILITY = 'on';
  assert.equal(availabilityBlocked(agents[0],nowMs),true);
  const due = nowMs + 60000;
  const seats = agents.map((a,i) => ({...a,status:'error',availability:{blocked:true,pool:i<2?'account-a':null}}));
  assert.equal(trialAgents(seats,[],due).length,1);
  assert.equal(trialAgents(seats,[],due,[{agentId:'codex',status:'queued'}]).length,0);
  assert.equal(availabilityBlocked(agents[0],due),false);
  assert.equal(availabilityBlocked(agents[0],due,{claim:true,runId:'trial',issueId:'job'}),false);
  refreshAvailability({agents,runs:[],nowMs:due});
  assert.equal(availabilityBlocked(agents[1],due,{claim:true}),true);
  assert.equal(availabilityBlocked(agents[2],due),false);
  assert.equal(availabilityBlocked(agents[2],due+46*60000),true);
  assert.equal(availabilityBlocked(agents[1],due+16*60000,{claim:true}),true);
  const receipt = {agentId:'codex',id:'trial',issueId:'job',status:'succeeded',invocationSource:'assignment',
    startedAt:iso(30000),finishedAt:iso(62000),usageJson:{accountingReceiptReady:true,accountingReceiptId:'receipt'}};
  const check = run => refreshAvailability({agents,runs:[run],nowMs:due+3000})[0].availability.blocked;
  assert.equal(check({...receipt,invocationSource:'timer'}),true);
  assert.equal(check({...receipt,id:'other'}),true);
  assert.equal(check({...receipt,issueId:'other'}),true);
  assert.equal(check({...receipt,usageJson:{}}),true);
  // A second seat can try after the cooldown while the first job is still running.
  const later = due + 16*60000;
  assert.equal(availabilityBlocked(agents[1],later,{claim:true,runId:'second',issueId:'other'}),false);
  const settle = delta => refreshAvailability({agents,runs:[{...receipt,finishedAt:new Date(later+1000).toISOString(),...delta}],
    nowMs:later+2000})[0].availability.blocked;
  assert.equal(settle({issueId:'other'}),true);
  assert.equal(settle({agentId:'hermes-local'}),true);
  assert.equal(settle({}),false);
  const balanceFile = join(dir,'balance.json');
  writeFileSync(path+'.groups',JSON.stringify({codex:'chatgpt-credits'}));
  const balance = credits => {
    writeFileSync(balanceFile,JSON.stringify({credits,at:iso(credits)}));
    return refreshAvailability({agents,runs:[],nowMs:due,balanceFile})[0].availability;
  };
  assert.equal(balance(0).blocked,true);
  assert.equal(balance(20).blocked,false);
  const aged = minutes => {
    writeFileSync(path,'{}');
    writeFileSync(balanceFile,JSON.stringify({credits:5,at:new Date(due-minutes*60000).toISOString()}));
    return refreshAvailability({agents,runs:[],nowMs:due,balanceFile})[0].availability.remainingCredits;
  };
  assert.deepEqual([aged(10),aged(16)],[5,undefined]);
  writeFileSync(path,'{');
  assert.equal(availabilityBlocked(agents[2],due),true);
});

test('adapter-only credit refusal requires the exact agent, issue, run and exit header', () => {
  const agent = {id:'ag',name:'antigravity'};
  const r = {agentId:'ag',id:'run',issueId:'task',errorCode:'adapter_failed',status:'failed',exitCode:3,finishedAt:iso(-1000)};
  const c = {issueId:'task',authorType:'agent',authorAgentId:'ag',createdByRunId:'run',
    body:'[antigravity] Run exited 3:\nerror: Your AI credits balance is too low to continue.\nAGY_ERROR: diagnostic'};
  const event = adapterRefusal(r,agent,[c]);
  const prefix = '[HERMES_ROUTE cid=corr_123 hops=1 visited=hermes-cloud,antigravity mode=dispatch]\n';
  assert.deepEqual(adapterRefusal(r,agent,[{...c,body:prefix+c.body}]),event);
  assert.equal(adapterRefusal(r,agent,[{...c,body:prefix+prefix+c.body}]),null);
  assert.equal(adapterRefusal(r,agent,[{...c,body:'[HERMES_ROUTE bad]\n'+c.body}]),null);
  assert.equal(snapshot({agents:[agent],runs:[event],nowMs}).agents[0].availability.reason,'no_credit');
  for (const delta of [{authorType:'user'},{deletedAt:iso(0)},{authorAgentId:'other'},{issueId:'other'},
    {createdByRunId:'other'},{body:'quoted '+c.body},{body:c.body.replace('3:', '4:')}])
    assert.equal(adapterRefusal(r,agent,[{...c,...delta}]),null);
});

test('a Grok empty balance spread over several lines blocks only Grok, and look-alikes do not', () => {
  const agent = {id:'gk',name:'grokbot'};
  const r = {agentId:'gk',id:'run',issueId:'task',errorCode:'adapter_failed',status:'failed',exitCode:1,finishedAt:iso(-1000)};
  const json = '{\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}';
  const event = text => adapterRefusal(r,agent,[{issueId:'task',authorType:'agent',authorAgentId:'gk',createdByRunId:'run',
    body:'[grokbot] Run exited 1:\n'+text}]);
  const good = event('Error: Internal error: '+json);
  const result = snapshot({agents:[agent,...agents],runs:[good],nowMs}).agents;
  assert.equal(result[0].availability.reason,'no_credit');
  assert.deepEqual(result.map(a => a.availability.blocked),[true,false,false,false]);
  assert.ok(event(('Error: Internal error: '+json).replaceAll('\n','\r\n')));
  for (const text of [
    'Working on it\nError: Internal error: '+json,
    'Error: Internal error: '+json+'\nthen carried on',
    'Error: Internal error: '+json.replace('"http_status": 402','"http_status": 500'),
    'Error: Internal error: '+json.replace('"http_status": 402','"http_status": "402"'),
    'Error: Internal error: '+json.replace('API error (status 402 Payment Required)','The page quoted 402 Payment Required'),
    'Error: Internal error: '+json.slice(0,-1),
    'Error: Internal error: {\n  "message": null,\n  "http_status": 402\n}',
  ]) assert.equal(event(text),null,text);
});

test('launcher blocks before dispatch, serializes trials, and recovers only from a matching receipt', async t => {
  const root=mkdtempSync(join(tmpdir(),'launcher-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'source');
  for(const [k,v] of Object.entries({PAPERCLIP_AVAILABILITY:'on',PAPERCLIP_AVAILABILITY_FILE:path})){
    const old=process.env[k];
    t.after(()=>{if(old==null)delete process.env[k];else process.env[k]=old});
    process.env[k]=v;
  }
  let assignment = {id:'probe',agentId:'codex',issueId:'job',status:'running',invocationSource:'automation'};
  const check=(id,time=nowMs,extra={})=>launchBlocked({PAPERCLIP_AGENT_ID:id,PAPERCLIP_TASK_ID:'job',
    PAPERCLIP_RUN_ID:'probe',...extra},async()=>assignment,time,root);
  assert.equal(await check('codex'),false);
  writeFileSync(join(root,'prepare'),'');
  mkdirSync(join(root,'view'));
  mkdirSync(join(root,'trials'));
  writeFileSync(path+'.groups',JSON.stringify(groups));
  const publish=(runs,at)=>refreshAvailability({agents,runs,nowMs:at,root});
  publish([failed],nowMs);
  assert.equal(await check('codex'),false);
  writeFileSync(join(root,'enabled'),'');
  const view=join(root,'view','status.json');
  assert.doesNotMatch(readFileSync(view,'utf8'),/retryNotBefore|provider_quota|remainingCredits/);
  assert.equal(await check('codex'),true);
  assert.equal(await check('hermes-local'),true);
  assert.equal(await check('claude-cli'),false);
  assert.equal(await check('unknown'),true);
  assert.equal(await check('claude-cli',nowMs+46*60000),true);
  assert.deepEqual([['codex',0],['claude-cli',0],['unknown',0],['codex',46]].map(([id,m]) =>
    launchOutOfUsage({PAPERCLIP_AGENT_ID:id},nowMs+m*60000,root)),[true,false,false,false]);
  const due=nowMs+60000;
  assert.equal(await check('codex',due,{PAPERCLIP_RUN_ID:''}),true);
  const original=assignment;
  for(const delta of [{id:'different'},{issueId:null},{invocationSource:'timer'},{agentId:'other'},{status:'failed'}]) {
    assignment={...original,...delta};
    assert.equal(await check('codex',due,{PAPERCLIP_TASK_ID:''}),true);
  }
  assignment=original;
  const claims=join(root,'trials','reservations.json');
  writeFileSync(claims,JSON.stringify({'shared:account-a':{previous:'invalid'}}));
  assert.equal(publish([failed],nowMs)[0].availability.blocked,true);
  assert.equal(await check('codex',due),true);
  writeFileSync(claims,'{}');
  assert.equal(await check('codex',due,{PAPERCLIP_TASK_ID:''}),false);
  assignment={...original,agentId:'hermes-local'};
  assert.equal(await check('hermes-local',due),true);
  const result={agentId:'codex',id:'probe',issueId:'job',invocationSource:'assignment',status:'succeeded',
    startedAt:iso(30000),finishedAt:iso(62000),usageJson:{accountingReceiptReady:true,accountingReceiptId:'receipt'}};
  publish([{...result,id:'other'}],due+3000);
  assert.equal(await check('hermes-local',due+3000),true);
  for (const delta of [{issueId:null},{contextSnapshot:{issueId:'conflict'}},{invocationSource:'timer'},{agentId:'hermes-local'}]) {
    publish([{...result,...delta}],due+3500);
    assert.equal(await check('hermes-local',due+3500),true);
  }
  publish([{...result,issueId:null,contextSnapshot:{issueId:'job'}}],due+4000);
  assert.equal(await check('hermes-local',due+4000),false);
  writeFileSync(view,'{');
  assert.equal(await check('codex'),true);
  mkdirSync(view+'.'+process.pid+'.tmp');
  assert.equal(publish([],due+5000)[0].availability.blocked,false);
  assert.equal(JSON.parse(readFileSync(path)).checkedAt,due+5000);
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file,...args) => {
    if (file === root+'/prepare' || file === root+'/enabled') throw Object.assign(new Error('denied'),{code:'EACCES'});
    return stat(file,...args);
  });
  refreshAvailability({agents,runs:[],nowMs:due+6000,root});
  assert.equal(JSON.parse(readFileSync(path)).checkedAt,due+6000);
  assert.equal(await launchBlocked({},async()=>null,due+6000,root),true);
});

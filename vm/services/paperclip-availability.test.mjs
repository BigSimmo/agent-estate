import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { adapterRefusal, trialAgents, snapshot, refreshAvailability, availabilityBlocked } from './paperclip-availability.mjs';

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
  assert.equal(first(prior).nextCheck,nowMs+14*60000);
  assert.equal(first(run([{...sample,errorCode:'insufficient_quota',finishedAt:iso(0)}],{prior})).nextCheck,nowMs+30*60000);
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

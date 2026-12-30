import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';

async function fixture(t, options = {}) {
  let now = 10000;
  const agent = {id: randomUUID(), name:'codex', status:'running'};
  const issues = new Map(), runs = new Map();
  const listed = [], wakeups = [], writes = [];
  async function listen(server) {
    server.listen(0, '127.0.0.1'); await once(server,'listening');
    t.after(() => server.close()); return server.address().port;
  }
  const api = await listen(http.createServer(async (req,res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.pathname.split('/').pop();
    if (req.method !== 'GET') writes.push(url.pathname);
    let body = null;
    if (req.method !== 'GET') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      try { body = JSON.parse(Buffer.concat(chunks).toString() || 'null'); } catch { body = null; }
    }
    // Model the board: a checkout moves the issue to in_progress owned by the lease.
    let row;
    if (key === 'checkout') {
      const issue = issues.get(url.pathname.split('/').at(-2));
      if (issue && body?.leaseId) {
        Object.assign(issue, { status: 'in_progress', checkedOutBy: body.leaseId,
          checkoutRunId: body.leaseId, assigneeAgentId: body.agentId ?? issue.assigneeAgentId });
      }
      row = { issue };
    } else if (key === 'agents') row = [agent];
    else if (key === 'issues') row = listed.filter(i => url.searchParams.get('status')?.split(',').includes(i.status));
    else if (key === 'agent-wakeup-requests') row = wakeups;
    else if (key === 'force-release' || key === 'release') row = {};
    else if (url.pathname.startsWith('/api/projects/')) {
      const owner = [...issues.values()].find((i) => i.projectId === key);
      row = owner ? { id: key, primaryWorkspace: owner.project?.primaryWorkspace ?? {}, workspaces: [] } : null;
    }
    else row = issues.get(key) || runs.get(key);
    // A scoped company inventory must prove it is complete, not truncated.
    if (key === 'issues' && url.pathname.startsWith('/api/companies/')) {
      res.setHeader('X-Paperclip-Has-More', 'false');
    }
    res.writeHead(row ? 200 : 404); res.end(JSON.stringify(row || {}));
  }));
  const synthetic = randomUUID(), companyId = randomUUID();
  const stateDir = mkdtempSync(join(tmpdir(), 'paperclip-delivery-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const port = await listen(createLeaseSidecarServer({
    stateFile: join(stateDir, 'state.json'),
    paperclipHost:'127.0.0.1', paperclipPort:api, workerToken:synthetic,
    companyId, automationKey:synthetic, workerTokenDisabled:false,
    workerTokenExpiresAt:'', estopFile:new URL(`./absent-estop-${randomUUID()}`,import.meta.url).pathname,
    workerKeys:{match:()=>({ok:false, reason:'unknown_key'})},
    verifyRunToken:async()=>({agentId:agent.id}), nowFn:()=>now,
    remoteRunsOnly:true, maxQueueMs:1000, ttlMs:2000, ...options,
  }));
  async function request(path, body) {
    const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
      method: body ? 'POST' : 'GET', body:JSON.stringify(body),
      headers:{authorization:`Bearer ${synthetic}`, 'content-type':'application/json'},
    });
    return {code:res.status, ...await res.json()};
  }
  async function queue(projectId=randomUUID(), timeoutMs=4000, env={}, id=randomUUID()) {
    const runId = randomUUID();
    const issue = {id,companyId,projectId,status:'in_progress',executionRunId:runId,assigneeAgentId:agent.id};
    issues.set(id,issue); runs.set(runId,{id:runId,agentId:agent.id,issueId:id,status:'running'});
    const reg = await request('remote-runs',{runId,timeoutMs,env:{PAPERCLIP_TASK_ID:id,...env}});
    assert.equal(reg.code,202); return issue;
  }
  const poll = async()=>{ const r=await request('worker-leases/poll'); assert.equal(r.code,200,r.error);return r.lease; };
  return {queue,request,poll,agent,issues,runs,listed,wakeups,writes,advance:ms=>{now+=ms;}};
}

const trackerMarkers = [
  {kvLabels:{'tracking-only':'true'}},
  {description:'Tracking only, no automatic dispatch, retry or closure.'},
];

test('held and legacy trackers never get a remote lease',async t=>{
  const f=await fixture(t);
  for (const marker of trackerMarkers) Object.assign(await f.queue(),marker);
  assert.equal((await f.poll())?.kind ?? null,null);
});

test('legacy checkout rechecks trackers, including wakeups absent from the issue list',async t=>{
  const f=await fixture(t,{remoteRunsOnly:false});
  const [held,legacy,work] = [
    {...trackerMarkers[0]}, {...trackerMarkers[1]}, {},
  ].map(fields=>({id:randomUUID(),status:'todo',assigneeAgentId:f.agent.id,...fields}));
  for (const i of [held,legacy,work]) f.issues.set(i.id,i);
  f.listed.push(held,work);
  f.wakeups.push({id:randomUUID(),issueId:legacy.id,agentId:f.agent.id,status:'queued'});
  assert.equal((await f.poll())?.issueId,work.id);
  assert.deepEqual(f.writes,[`/api/issues/${work.id}/checkout`]);
});

test('legacy status completion defers even when ownership appears current or has changed',async t=>{
  const f=await fixture(t,{remoteRunsOnly:false});
  const id=randomUUID(), runId=randomUUID();
  const issue={id,status:'todo',assigneeAgentId:f.agent.id,runId};
  f.issues.set(id,issue);
  f.listed.push(issue);
  const lease=await f.poll();
  assert.equal(lease.runId,runId);
  Object.assign(issue,{status:'in_progress',checkoutRunId:runId});
  const complete=()=>f.request(`worker-leases/${lease.leaseId}/complete`,{status:'done'});
  const expected={code:409,error:'reconciliation_required',reason:'legacy_completion_requires_atomic_ownership',issueId:id,leaseId:lease.leaseId};
  assert.deepEqual(await complete(),expected);
  Object.assign(issue,{assigneeAgentId:randomUUID(),checkoutRunId:randomUUID()});
  assert.deepEqual(await complete(),expected);
  assert.deepEqual(f.writes,[`/api/issues/${id}/checkout`]);
  assert.deepEqual((await f.request('worker-leases/status')).activeLeases.map(l=>l.leaseId),[lease.leaseId]);
});

test('legacy statusless completion and unverified release keep ownership',async t=>{
  const f=await fixture(t,{remoteRunsOnly:false});
  const id=randomUUID(), issue={id,status:'todo',assigneeAgentId:f.agent.id};
  f.issues.set(id,issue);
  f.listed.push(issue);
  const lease=await f.poll();
  assert.equal(lease.issueId,id);
  issue.status='in_progress';
  assert.equal((await f.request(`worker-leases/${lease.leaseId}/complete`,{})).code,400);
  assert.equal((await f.request(`worker-leases/${lease.leaseId}/release`,{})).code,502);
  assert.deepEqual((await f.request('worker-leases/status')).activeLeases.map(l=>l.leaseId),[lease.leaseId]);
  assert.deepEqual(f.writes,[`/api/issues/${id}/checkout`]);
});

const reviewWake = 'execution_review_requested';
async function queueReview(f, env) {
  const issue = await f.queue(undefined,undefined,env);
  const run = f.runs.get(issue.executionRunId);
  run.contextSnapshot = {issueId:issue.id, wakeReason:reviewWake};
  issue.status = 'in_review';
  issue.executionState = {
    status:'pending', currentStageType:'review', currentParticipant:{type:'agent',agentId:f.agent.id},
    returnAssignee:{type:'agent',agentId:randomUUID()},
  };
  return {issue,run};
}

test('a board-verified review wake leases the exact reviewer/run with the board wake reason',async t=>{
  const f=await fixture(t);
  const {issue,run}=await queueReview(f,{PAPERCLIP_WAKE_REASON:'issue_assigned'});
  const lease=await f.poll();
  assert.deepEqual(lease && [lease.issueId,lease.agentId,lease.runId,lease.status,lease.runEnv.PAPERCLIP_WAKE_REASON],
    [issue.id,f.agent.id,run.id,'in_review',reviewWake]);
});

test('stale review wakes and self-claimed legacy reviews do not run',async t=>{
  const f=await fixture(t,{remoteRunsOnly:false});
  for (const invalidate of [
    (i,r)=>{r.contextSnapshot.wakeReason='issue_assigned';},
    (i,r)=>{r.status='succeeded';},
    i=>{i.executionRunId=randomUUID();},
    i=>{i.checkoutRunId=randomUUID();},
    i=>{i.checkoutRunId=i.executionRunId;i.executionRunId=null;},
    i=>{i.executionState.currentParticipant.agentId=randomUUID();},
    i=>{i.executionState.currentParticipant.type='user';},
    i=>{i.executionState.returnAssignee.agentId=f.agent.id;},
    i=>{i.executionState.currentStageType='approval';},
    i=>{i.executionState.status='changes_requested';},
    i=>{i.assigneeUserId=randomUUID();},
    i=>{i.companyId=randomUUID();},
  ]) {
    const {issue,run}=await queueReview(f,{PAPERCLIP_WAKE_REASON:reviewWake});
    invalidate(issue,run);
    f.listed.push(issue);
    f.wakeups.push({id:randomUUID(),issueId:issue.id,agentId:f.agent.id,status:'queued'});
  }
  assert.equal((await f.poll())?.kind ?? null,null);
  assert.deepEqual(f.writes,[]);
});

test('admin force-release fences only an exact local lease and never forwards to the board',async t=>{
  const f=await fixture(t);
  const issue=await f.queue();
  const old=await f.poll();
  const release=body=>f.request('admin/force-release',body);
  assert.equal((await release({issueId:issue.id})).code,400);
  assert.equal((await release({leaseId:old.leaseId,issueId:randomUUID()})).code,409);
  assert.equal((await release({leaseId:old.leaseId,runId:randomUUID()})).code,409);
  const replacement=await f.queue(issue.projectId,undefined,undefined,issue.id);
  // The board already points to the replacement, even though the old local lease remains.
  assert.equal((await release({leaseId:old.leaseId,issueId:issue.id,runId:old.runId})).revokedLeaseId,old.leaseId);
  assert.equal((await f.request(`worker-leases/${old.leaseId}/heartbeat`,{})).code,409);

  const current=await f.poll();
  assert.equal(current.runId,replacement.executionRunId);
  assert.equal((await release({leaseId:old.leaseId,issueId:issue.id})).code,404);
  assert.equal((await release({issueId:issue.id})).code,400);
  assert.deepEqual((await f.request('worker-leases/status')).activeLeases.map(l=>l.leaseId),[current.leaseId]);
  assert.deepEqual(f.writes,[]);
});

test('boot reconciliation skips trackers and does not treat checkedOutBy as an exact attempt',async t=>{
  const f=await fixture(t,{remoteRunsOnly:false});
  const rows = [{},...trackerMarkers].map(marker=>({
    id:randomUUID(),status:'in_progress',assigneeAgentId:f.agent.id,checkedOutBy:randomUUID(),...marker,
  }));
  f.listed.push(...rows);
  const [work]=rows;
  assert.deepEqual((await f.request('worker-leases/status')).activeLeases.map(l=>l.issueId),[work.id]);
  assert.equal((await f.request('admin/force-release',{leaseId:work.checkedOutBy,issueId:work.id})).code,409);
  const completion=await f.request(`worker-leases/${work.checkedOutBy}/complete`,{status:'done'});
  assert.equal(completion.code,409);
  assert.equal(completion.error,'reconciliation_required');
  assert.deepEqual(f.writes,[]);
});

test('a stale queued run is not executable even without a status poll',async t=>{
  const f=await fixture(t); const i=await f.queue(); f.advance(1001);
  assert.equal(Boolean(await f.poll()),false);
  assert.equal((await f.request(`remote-runs/${i.executionRunId}`)).status,'failed');
});
test('same project repo serialises, independent work fits capacity, release restores capacity',async t=>{
  const f=await fixture(t); const i=await f.queue(); i.project={primaryWorkspace:{repoUrl:'https://example.invalid/r.git'}};
  const a=await f.poll(); assert.equal(a.issueId,i.id);
  const j=await f.queue(i.projectId); j.project={primaryWorkspace:{repoUrl:'https://example.invalid/r'}};
  const k=await f.queue(); assert.equal((await f.poll()).issueId,k.id);
  assert.equal(await f.poll(),null);
  assert.equal((await f.request(`worker-leases/${a.leaseId}/complete`,{exitCode:0,status:'done'})).code,200);
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.poll()).issueId,j.id);
});
test('a project with no repo or folder runs two jobs at once; a third waits',async t=>{
  const f=await fixture(t,{maxPcGlobalWip:5}); const i=await f.queue();
  const j=await f.queue(i.projectId), k=await f.queue(i.projectId);
  assert.equal((await f.poll()).issueId,i.id); assert.equal((await f.poll()).issueId,j.id);
  assert.equal(await f.poll(),null); void k;
});
test('old attempt, wrong owner and paused seat do not get a lease',async t=>{
  const f=await fixture(t); const i=await f.queue(); i.executionRunId=randomUUID();
  const j=await f.queue(); j.assigneeAgentId=randomUUID(); assert.equal(Boolean(await f.poll()),false);
  f.agent.status='paused'; await f.queue(); assert.equal(Boolean(await f.poll()),false);
});
test('queue waiting does not eat the execution budget; heartbeat cannot extend past it',async t=>{
  const f=await fixture(t); await f.queue(undefined,500); f.advance(900); const lease=await f.poll();
  assert.equal(lease.expiresAt-lease.claimedAt,500); f.advance(400);
  const h=await f.request(`worker-leases/${lease.leaseId}/heartbeat`,{});
  assert.equal(h.lease.expiresAt,lease.expiresAt); f.advance(101);
  assert.equal((await f.request(`worker-leases/${lease.leaseId}/complete`,{exitCode:0})).code,409);
});
test('late results without intervening polling cannot succeed',async t=>{
  const f=await fixture(t); await f.queue(); const l=await f.poll(); f.advance(2001);
  // TTL expiry alone no longer discards a proven success; the hard deadline still does.
  assert.equal((await f.request(`worker-leases/${l.leaseId}/complete`,{exitCode:0})).code,200);
  const g=await fixture(t); await g.queue(undefined,500); const late=await g.poll(); g.advance(501);
  assert.equal((await g.request(`worker-leases/${late.leaseId}/complete`,{exitCode:0})).code,409);
});

test('reassigned during a running lease: late completion is rejected',async t=>{
  const f=await fixture(t); const i=await f.queue(); const lease=await f.poll();
  i.executionRunId=randomUUID();
  assert.equal((await f.request(`worker-leases/${lease.leaseId}/complete`,{exitCode:0})).code,409);
});
test('global capacity is respected under simultaneous polls',async t=>{
  const f=await fixture(t,{maxPcGlobalWip:1}); await f.queue(); await f.queue();
  const claims=await Promise.all([f.poll(),f.poll()]);
  assert.equal(claims.filter(Boolean).length,1);
});
test('shared repository across two projects is mutually exclusive',async t=>{
  const f=await fixture(t);const a=await f.queue(), b=await f.queue();
  a.project={primaryWorkspace:{repoUrl:'https://example.invalid/shared.git'}};
  b.project={primaryWorkspace:{repoUrl:'https://example.invalid/shared'}};
  assert.equal((await f.poll()).issueId,a.id);assert.equal(await f.poll(),null);
});

test('lost sidecar state is not a licence to repeat work',async t=>{
  const {spawn}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  let registrations=0;
  const server=http.createServer((req,res)=>{
    if(req.method==='POST') registrations++;
    res.writeHead(req.method==='POST'?202:404);res.end(JSON.stringify({ok:req.method==='POST'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const shim=spawn(process.execPath,[fileURLToPath(new URL('./paperclip-remote-run.mjs',import.meta.url))],{
    env:{PAPERCLIP_REMOTE_RUN_SIDECAR:`http://127.0.0.1:${server.address().port}`,
      PAPERCLIP_REMOTE_RUN_POLL_MS:'1',PAPERCLIP_RUN_ID:randomUUID(),PAPERCLIP_API_KEY:randomUUID()},
    stdio:'ignore',timeout:3000,
  });
  const [code]=await once(shim,'exit');assert.equal(code,4);assert.equal(registrations,1);
});

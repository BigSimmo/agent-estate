import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';

async function fixture(t, options = {}) {
  let now = 10000;
  const agent = {id: randomUUID(), name:'codex', status:'running'};
  const issues = new Map(), runs = new Map();
  async function listen(server) {
    server.listen(0, '127.0.0.1'); await once(server,'listening');
    t.after(() => server.close()); return server.address().port;
  }
  const api = await listen(http.createServer((req,res) => {
    const key = req.url.split('/').pop();
    const row = key === 'agents' ? [agent] : issues.get(key) || runs.get(key);
    res.writeHead(row ? 200 : 404); res.end(JSON.stringify(row || {}));
  }));
  const synthetic = randomUUID();
  const port = await listen(createLeaseSidecarServer({
    paperclipHost:'127.0.0.1', paperclipPort:api, workerToken:synthetic,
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
  async function queue(projectId=randomUUID(), timeoutMs=4000) {
    const runId = randomUUID(), id = randomUUID();
    const issue = {id,projectId,status:'in_progress',executionRunId:runId,assigneeAgentId:agent.id};
    issues.set(id,issue); runs.set(runId,{id:runId,agentId:agent.id,issueId:id,status:'running'});
    const reg = await request('remote-runs',{runId,timeoutMs,env:{PAPERCLIP_TASK_ID:id}});
    assert.equal(reg.code,202); return issue;
  }
  const poll = async()=>{ const r=await request('worker-leases/poll'); assert.equal(r.code,200,r.error);return r.lease; };
  return {queue,request,poll,agent,advance:ms=>{now+=ms;}};
}

test('a stale queued run is not executable even without a status poll',async t=>{
  const f=await fixture(t); const i=await f.queue(); f.advance(1001);
  assert.equal(Boolean(await f.poll()),false);
  assert.equal((await f.request(`remote-runs/${i.executionRunId}`)).status,'failed');
});
test('same project serialises, independent work fits capacity, release restores capacity',async t=>{
  const f=await fixture(t); const i=await f.queue(); const a=await f.poll(); assert.equal(a.issueId,i.id);
  const j=await f.queue(i.projectId); const k=await f.queue(); assert.equal((await f.poll()).issueId,k.id);
  assert.equal(await f.poll(),null);
  assert.equal((await f.request(`worker-leases/${a.leaseId}/complete`,{exitCode:0})).code,200);
  assert.equal((await f.poll()).issueId,j.id);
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
  assert.equal((await f.request(`worker-leases/${l.leaseId}/complete`,{exitCode:0})).code,409);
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
    res.writeHead(req.method==='POST'?202:404);res.end('{}');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const shim=spawn(process.execPath,[fileURLToPath(new URL('./paperclip-remote-run.mjs',import.meta.url))],{
    env:{PAPERCLIP_REMOTE_RUN_SIDECAR:`http://127.0.0.1:${server.address().port}`,
      PAPERCLIP_REMOTE_RUN_POLL_MS:'1',PAPERCLIP_RUN_ID:randomUUID(),PAPERCLIP_API_KEY:randomUUID()},
    stdio:'ignore',timeout:3000,
  });
  const [code]=await once(shim,'exit');assert.equal(code,4);assert.equal(registrations,1);
});

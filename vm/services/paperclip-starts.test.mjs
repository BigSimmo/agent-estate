import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openStarts, routes} from './paperclip-starts.mjs';
const path = () => join(mkdtempSync(join(tmpdir(),'josa-starts-')), 'queue.db');
const unclaimed = {assigneeUserId:null,executionRunId:null,checkoutRunId:null,executionLockedAt:null};
function sample(route='desktop') {
  return {eventId:randomUUID(),runId:randomUUID(),issueId:null,agentId:randomUUID(),projectId:randomUUID(),
    startedAt:new Date().toISOString(), route};
}
test('all ingress routes: stable identities, no arbitrary text, no silent conflicting duplicates',()=>{
  const q=openStarts(path());
  for (const route of ['telegram','desktop','cli','schedule','worker','subagent']) {
    const s=sample(route); q.record(s); q.record(s);
    assert.throws(()=>q.record({...s,agentId:randomUUID()}));
    assert.throws(()=>q.record({...s,eventId:randomUUID()}));
    assert.throws(()=>q.record({...s,body:'synthetic'}));
    assert.throws(()=>q.record({...s,route:'chat text'}));
  }
  assert.equal(q.rows().length,routes.length);q.close();
});
test('outage survives restart; one tracking-only issue; exact readback before receipt',async()=>{
  const db=path(), e=sample(); let q=openStarts(db);q.record(e);
  assert.equal(await q.deliver(e.eventId,async()=>{throw Error('offline')},company),'pending');q.close();
  q=openStarts(db); let posts=0, issue;
  const api=async(method,url,data)=>{
    if(url.endsWith('/agents/me')) return {id:e.agentId,companyId:company};
    if(method==='POST'){
      assert.equal(data.kvLabels?.['tracking-only'],'true');
      assert.equal(data.status,'backlog'); assert.equal(data.kvLabels['start-event'],e.eventId); assert.equal('clientRequestId' in data,false);
      issue={...data,...unclaimed,companyId:company,id:randomUUID()};posts++;return issue;
    }
    return issue;
  };
  assert.equal(await q.deliver(e.eventId,api,company),'verified');
  assert.equal(await q.deliver(e.eventId,api,company),'verified');assert.equal(posts,1);
  assert.equal(q.rows()[0].issueId,issue.id);q.close();
});
const company=randomUUID();
test('lost POST response survives restart and is reconciled by exact ID without a second POST',async()=>{
  const db=path(), e=sample();let q=openStarts(db),issue,posts=0;
  const api=async(method,url,data)=>{
    if(url.endsWith('/agents/me'))return {id:e.agentId,companyId:company};
    if(method==='POST'){posts++;issue={...data,...unclaimed,id:randomUUID(),companyId:company};throw Error('reply lost');}
    return issue;
  };
  q.record(e);assert.equal(await q.deliver(e.eventId,api,company),'uncertain');q.close();q=openStarts(db);
  assert.equal(await q.deliver(e.eventId,api,company),'uncertain');
  const original=issue; issue={...issue,projectId:randomUUID()};
  assert.equal(await q.deliver(e.eventId,api,company,issue.id),'uncertain');
  issue={...original,kvLabels:{}};
  assert.equal(await q.deliver(e.eventId,api,company,issue.id),'uncertain');
  issue=original;assert.equal(await q.deliver(e.eventId,api,company,issue.id),'verified');assert.equal(posts,1);q.close();
});
test('linked start never creates a second issue; verify assignment and attempt, keep mismatches visible',async()=>{
  const e={...sample('worker'),issueId:randomUUID()}, q=openStarts(path());q.record(e);
  const current={id:e.issueId,assigneeAgentId:e.agentId,companyId:company,projectId:e.projectId,executionRunId:randomUUID()};
  let writes=0;const api=async(method,url)=>{if(method!=='GET') writes++;return url.endsWith('agents/me')?{id:e.agentId,companyId:company}:current};
  assert.notEqual(await q.deliver(e.eventId,api,company),'verified');
  current.executionRunId=e.runId;assert.equal(await q.deliver(e.eventId,api,company),'verified');assert.equal(writes,0);q.close();
});

test('concurrent flush from two processes cannot duplicate a POST',async()=>{
  const file=path(), q=openStarts(file), q2=openStarts(file), e=sample();q.record(e);let posts=0, issue;
  const api=async(method,url,data)=>{
    if(url.endsWith('/agents/me'))return {id:e.agentId,companyId:company};
    if(method==='POST'){posts++;issue={...data,...unclaimed,id:randomUUID(),companyId:company};}
    return issue;
  };
  await Promise.all([q.deliver(e.eventId,api,company),q2.deliver(e.eventId,api,company)]);
  assert.equal(posts,1);assert.equal(q2.rows()[0].delivery,'verified');q.close();q2.close();
});
test('CLI accepts metadata on stdin but fails closed on text and never echoes it',async()=>{
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const entry=fileURLToPath(new URL('./paperclip-starts.mjs',import.meta.url));
  const file=path(), e=sample('cli');
  const cli=(verb,payload)=>spawnSync(process.execPath,[entry,verb,file],{input:JSON.stringify(payload),encoding:'utf8'});
  const result=cli('record',e);assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).eventId,e.eventId);
  const bad=cli('record',{...e,note:'never-copy-me'});assert.notEqual(bad.status,0);
  assert.doesNotMatch(bad.stderr+bad.stdout,/never-copy-me/);
  const rows=JSON.parse(cli('export').stdout);assert.equal(rows.length,1);assert.equal(rows[0].runId,e.runId);
});

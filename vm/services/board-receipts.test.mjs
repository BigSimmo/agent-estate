import {test} from 'node:test'
import assert from 'node:assert/strict'
import {reconcile} from './board-receipts.mjs'
import {randomUUID as id} from 'node:crypto'

const companyId=id(), boardId=id(), taskId=id(), agentId=id(), entryId='PC-CHECK-20261216-01'
const document={issueId:boardId,key:'agent-updates',latestRevisionNumber:3,body:'- '+entryId+' | Internal test'}
const task={id:taskId,companyId,assigneeAgentId:agentId,status:'done'}
const comment={id:id(),issueId:taskId,authorAgentId:agentId,body:entryId+' revision 3 CANARY'}
const input={companyId,boardId,tests:[{taskId,agentId,entryId}],document,snapshots:[{task,comments:[comment]}]}
const run=(comments, changes={})=>reconcile({...input,snapshots:[{task:{...task,...changes},comments}]})[0]

test('a missing event only yields review evidence, with no text copied',()=>{
  const result=reconcile(input)
  assert.equal(result[0].status,'review_candidate')
  assert.ok(!JSON.stringify(result).includes('CANARY'))
  assert.equal(run([]).status,'missing_receipt')
  assert.equal(run([],{status:'in_progress'}).status,'pending')
  assert.equal(reconcile({...input,snapshots:[]})[0].status,'snapshot_unavailable')
})
test('scope, author and source validation',()=>{
  assert.equal(run([comment],{companyId:id()}).status,'scope_changed')
  assert.equal(run([comment],{assigneeAgentId:id()}).status,'scope_changed')
  for(const changes of [{authorAgentId:id()},{deletedAt:'now'}])
    assert.equal(run([{...comment,...changes}]).status,'missing_receipt')
  for(const changes of [{issueId:id()},{companyId:id()},{authorUserId:id()}])
    assert.equal(run([{...comment,...changes}]).status,'invalid_evidence')
  for(const changes of [{issueId:id()},{key:'wrong'},{body:''},{body:document.body+'\n'+document.body}])
    assert.throws(()=>reconcile({...input,document:{...document,...changes}}))
})
test('failure text, mismatches and edits never constitute success',()=>{
  assert.equal(run([comment],{status:'blocked'}).status,'blocked')
  assert.equal(run([comment],{status:'cancelled'}).status,'cancelled')
  for (const body of [entryId+' revision 30',entryId+'0 revision 3',entryId+' revision 2'])
    assert.equal(run([{...comment,body}]).status,'review_unmatched')
  assert.equal(run([comment,{...comment,body:'changed'}]).status,'conflicting_evidence')
})
test('out of order replay, duplicate delivery and new failure',()=>{
  const other={...comment,id:id(),body:'context'}
  const confirmed={[taskId]:run([comment,other]).fingerprint}
  const comments=Array.from({length:2000},(_,i)=>i%2?other:comment)
  const check=task=>reconcile({...input,confirmed,snapshots:[{task,comments}]})[0]
  assert.equal(check(task).changed,false)
  assert.equal(check({...task,status:'blocked'}).changed,true)
})

const timed=(nowMs,comments=[],status='in_progress',confirmed={},options={})=>reconcile({
  ...input,nowMs,confirmed,tests:[{...input.tests[0],receiptDueMs:100,...options}],
  snapshots:[{task:{...task,status,updatedAt:new Date(nowMs).toISOString()},comments}]
})[0]

test('one deadline alert even with task edits, retry chatter and duplicate reads',()=>{
  assert.equal(timed(99).status,'pending')
  const first=timed(100)
  assert.equal(first.status,'stalled')
  const confirmed={[taskId]:first.fingerprint}
  for(let i=1;i<=2000;i++){
    const c={...comment,id:id(),body:'retry '+i}
    assert.equal(timed(100+i,[c],'in_progress',confirmed).changed,false)
  }
  const receipt=timed(2200,[comment],'in_progress',confirmed)
  assert.equal(receipt.status,'review_candidate')
  assert.ok(receipt.changed)
  assert.equal(timed(2201,[comment],'done',{[taskId]:receipt.fingerprint}).changed,false)
})

test('deadline never overrides failures, scope or terminal status',()=>{
  for(const status of ['blocked','cancelled']) assert.equal(timed(200,[comment],status).status,status)
  assert.equal(timed(120,[],'done').status,'missing_receipt')
  assert.equal(timed(120,[{...comment,issueId:id()}]).status,'invalid_evidence')
  assert.equal(timed(120,[{...comment,authorAgentId:id()}]).status,'stalled')
  assert.equal(timed(120,[{...comment,body:'progress'}],'done').status,'review_unmatched')
})

test('only an explicitly pinned older revision can match after board changes',()=>{
  const older={...comment,body:entryId+' revision 2'}
  assert.equal(timed(120,[older]).status,'stalled')
  assert.equal(timed(120,[older],'in_progress',{},{expectedRevision:2}).status,'review_candidate')
  for(const value of [null,0,-1,1.5,'10',Infinity]){
    assert.throws(()=>timed(120,[],'todo',{},{receiptDueMs:value}))
    assert.throws(()=>timed(120,[],'todo',{},{expectedRevision:value}))
  }
  assert.throws(()=>timed(120,[],'todo',{},{expectedRevision:4}))
  assert.throws(()=>reconcile({...input,nowMs:NaN}))
})

test('a new dispatch rejects old, missing, malformed and future receipt times',()=>{
  const event=ms=>({...comment,createdAt:new Date(ms).toISOString()})
  const check=(comments,now=99,options={})=>timed(now,comments,'in_progress',{},{startedAtMs:50,...options})
  assert.equal(check([event(49)]).status,'stale_evidence')
  for(const c of [comment,event(110),{...comment,createdAt:'now'},{...comment,createdAt:'2026-02-30T00:00:00.000Z'}]){
    assert.equal(check([c]).status,'unverified_time')
    assert.equal(check([c],100).status,'stalled')
  }
  assert.equal(check([event(49)],101).status,'stalled')
  assert.equal(check([event(50)]).status,'review_candidate')
  assert.equal(check([event(51)],101,{minimumRevision:4}).status,'board_regressed')
  assert.notEqual(check([]).fingerprint,check([],99,{startedAtMs:51}).fingerprint)
  assert.throws(()=>check([],99,{startedAtMs:100}))
  assert.throws(()=>check([],99,{minimumRevision:0}))
})

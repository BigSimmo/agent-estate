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

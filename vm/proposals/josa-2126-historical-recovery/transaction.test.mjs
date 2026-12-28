// Synthetic database. The server callbacks for permissions and event delivery are doubles.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {candidate} from './candidate.mjs';
import {checkReceipt} from './historical.mjs';

test('record only, with transaction rollback and duplicate protection',
 {skip:!process.env.PAPERCLIP_FIXTURE_PG},async t=>{
 const req=createRequire(resolve(process.env.PAPERCLIP_FIXTURE_PG,'package.json'));
 const {PGlite}=req('@electric-sql/pglite'), {drizzle}=req('drizzle-orm/pglite');
 const {pgTable,text,jsonb,timestamp,integer}=req('drizzle-orm/pg-core');
 const pg=new PGlite(),db=drizzle(pg);
 t.after(()=>pg.close());
 const names={
   issueRows:'assigneeAgentId status statusVersion updatedAt executionRunId',
   heartbeatRuns:'agentId issueId nativeIssueId status runtimeMode contextSnapshot errorCode finishedAt retryOfRunId controllerLeaseExpiresAt',
   issueRecoveryActions:'sourceIssueId status cause fingerprint evidence ownerType kind',
   agentWakeupRequests:'status payload',environmentLeases:'heartbeatRunId releasedAt',
   nativeRunFinalizations:'runId leaseOwner failureDetail', audit:'action'
 };
 const tables={};
 for(const [name,extra] of Object.entries(names)){
   const cols={},ddl=[];
   for(const k of ('id companyId '+extra).split(' ')){
     const [fn,type]=['payload','evidence','contextSnapshot','failureDetail'].includes(k)?[jsonb,'jsonb']:
       k.endsWith('At')?[timestamp,'timestamp']:k==='statusVersion'?[integer,'integer']:[text,'text'];
     cols[k]=fn(k); ddl.push('"'+k+'" '+type+(k==='id'?' primary key':''));
   }
   tables[name]=pgTable(name,cols);
   await pg.exec('create table "'+name+'" ('+ddl.join(',')+')');
 }
 const companyId=randomUUID(), id=randomUUID(), originalAgentId=randomUUID(), currentAgentId=randomUUID();
 const runId=randomUUID(),actionId=randomUUID(),predecessorRunId=randomUUID(),userId=randomUUID();
 const issue={id,companyId,assigneeAgentId:currentAgentId,status:'todo',updatedAt:new Date('2026-12-27T00:00Z'),statusVersion:10};
 const run={id:runId,companyId,agentId:originalAgentId,issueId:id,status:'failed',errorCode:'adapter_failed',
   runtimeMode:'legacy',finishedAt:new Date('2026-12-20T00:00Z'),contextSnapshot:{issueId:id},retryOfRunId:predecessorRunId};
 const action={id:actionId,companyId,sourceIssueId:id,status:'resolved',cause:'legacy_execution_requires_reconciliation',
   fingerprint:'legacy-execution:'+runId,ownerType:'board',kind:'active_run_watchdog',evidence:{runId,
   automaticRecovery:{policy:'preserve_without_replay_v1',runId,replay:'blocked',actionOutcome:'unknown'}}};
 for(const [k,row] of Object.entries({issueRows:issue,heartbeatRuns:run,issueRecoveryActions:action}))await db.insert(tables[k]).values(row);
 const files=candidate(process.env.PAPERCLIP_FIXTURE_DIST),svc=files['services/execution-recovery-resolution.js'];
 const code=svc.slice(svc.indexOf('export async function markExecutionReconciliation'),svc.indexOf('export async function deliverReconciledExecutions'))+
  svc.slice(svc.indexOf('async function verifyStop('));
 let handler,schema,failAudit=true,allowed=true;
 const env={...tables,...req('drizzle-orm'),z:req('zod').z,checkReceipt,
   router:{post:(_url,s,fn)=>{schema=s;handler=fn}}, validate:s=>s,
   svc:{getById:()=>issue},getAccessibleResource:(_req,_res,i)=>i,assertIssueReadAllowed:()=>true,
   assertLowTrustControlPlaneDenied:()=>false,assertBoard:r=>assert.equal(r.actor.type,'board'),
   getActorInfo:()=>({actorType:'user',actorId:userId}),access:{decide:()=>({allowed})},
   forbidden:()=>Error('permission'),conflict:m=>Error(m),recoveryActionsSvc:{getActiveForIssue:()=>null},
   requireRecoveryActionAuthority:()=>{},requireRecoverySourceMutationAuthority:()=>{},issueRecoveryActionReadModel:x=>x,
   hasRequiredWorkspaceRecovery:()=>false,hasWorkspaceRestoreFailure:()=>false,
   notifyDeliveryWork:()=>assert.fail('unexpected delivery notification'),DELIVERY_QUEUES:{},db,logActivity:async(tx,a)=>{
    await tx.insert(tables.audit).values({id:randomUUID(),companyId,action:a.action});
    if(failAudit)throw Error('audit unavailable');
   }};
 runInNewContext(code.replaceAll('export async function','async function')+'\n'+readFileSync(new URL('route.js.inc',import.meta.url),'utf8'),env);
 const body={releaseHistoricalHold:true,actionId,runId,predecessorRunId,originalAgentId,currentAgentId,expectedUpdatedAt:issue.updatedAt.toISOString(),
   statusVersion:10,providerStopped:true,actionOutcome:'not_performed',outcomeEvidence:'Failed on weekly quota before task execution.'};
 const send=(type='board')=>handler({actor:{type,userId},params:{id},body:schema.parse(body)}, {json:()=>{}});
 const rows=k=>db.select().from(tables[k]);
 await assert.rejects(send('agent'));allowed=false;await assert.rejects(send(),/permission/);allowed=true;
 await db.update(tables.heartbeatRuns).set({controllerLeaseExpiresAt:new Date('2099-01-01')});
 await assert.rejects(send(),/no longer matches/);
 await db.update(tables.heartbeatRuns).set({controllerLeaseExpiresAt:null});
 await db.insert(tables.environmentLeases).values({id:randomUUID(),companyId,heartbeatRunId:runId});
 await assert.rejects(send(),/environment/);
 await db.delete(tables.environmentLeases);
 await assert.rejects(send(),/audit unavailable/);
 assert.deepEqual((await rows('issueRecoveryActions'))[0].evidence,action.evidence);
 assert.equal((await rows('audit')).length,0);
 failAudit=false;
 await send();
 await assert.rejects(send(),/no longer matches/);
 const receipt=(await rows('issueRecoveryActions'))[0].evidence;
 assert.equal(receipt.executionReconciliation.actorId,userId);
 assert.equal(receipt.continuationDelivery,'not_requested');
 assert.equal(receipt.automaticRecovery,undefined);
 assert.deepEqual(receipt.priorAutomaticRecovery,action.evidence.automaticRecovery);
 assert.equal((await rows('audit')).length,1);
 assert.equal((await rows('agentWakeupRequests')).length,0);
 assert.deepEqual(await rows('issueRows'),[{...issue,executionRunId:null}]);
 assert.deepEqual(await rows('heartbeatRuns'),[{...run,nativeIssueId:null,controllerLeaseExpiresAt:null}]);
});

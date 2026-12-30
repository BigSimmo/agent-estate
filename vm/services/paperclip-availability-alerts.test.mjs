import assert from 'node:assert/strict';
import test from 'node:test';
import { availabilityAlerts, deliverAllowanceNotices, publishAllowanceStatus, cardHeader, cardTitle } from './paperclip-availability-alerts.mjs';

const nowMs = Date.parse('2026-12-30T10:00:00Z');
const until = Date.parse('2026-12-31T01:30:00Z');

function observe(state, reason, blocked, overrides = {}) {
  const newEscalations = [];
  const agent = { id: 'claude', name: 'Claude', availability: reason && { reason, blocked, until, ...overrides } };
  availabilityAlerts({ state, agents: [agent], nowMs, newEscalations });
  return newEscalations;
}

test('a continuous outage and its confirmed recovery each queue one notice', () => {
  let state = {};
  assert.deepEqual(observe(state, 'plan_limit', true), [{
    identifier: 'agent Claude',
    title: 'Plan limit reached. Expected reset 31 Dec, 09:30 AWST',
    reason: 'plan_limit',
    firstAt: nowMs,
  }]);
  state = JSON.parse(JSON.stringify(state));
  assert.deepEqual(observe(state, 'plan_limit', true, { until: until + 3600000 }), []);
  assert.deepEqual(observe(state, 'rate_limited', true), []);

  for (const reason of [undefined, 'unknown', 'paused', 'offline', 'error']) {
    assert.deepEqual(observe(state, reason, false), []);
  }
  availabilityAlerts({ state, agents: [], nowMs, newEscalations: [] });
  assert.deepEqual(observe(state, 'low', true), []);
  assert.deepEqual(observe(state, 'low', false).map((notice) => notice.reason), ['availability_recovered']);
  assert.deepEqual(observe(state, 'available', false), []);

  assert.equal(observe(state, 'no_credit', true, { until: null })[0].title, 'Out of credits');
  assert.equal(observe(state, 'available', false)[0].title, 'Available again');
});

test('only a confirmed quota, credit or rate outage queues a notice', () => {
  const state = {};
  for (const reason of ['unknown', 'paused', 'offline', 'error', 'low', 'other']) {
    assert.deepEqual(observe(state, reason, true), []);
  }
  assert.deepEqual(observe(state, 'no_credit', false), []);
  assert.deepEqual(observe(state, 'available', false), []);
  assert.deepEqual(observe(state, 'rate_limited', true, { until: nowMs - 1, detail: 'private evidence' }), [{
    identifier: 'agent Claude',
    title: 'Provider rate limit reached',
    reason: 'rate_limited',
    firstAt: nowMs,
  }]);
});

test('outage and recovery survive a failed send and restart independent of the general digest', async () => {
  const state = {pendingAllowanceNotices:['out','back'],pendingNotify:Array(20).fill('other')};
  const sends=[];
  let saved;
  await deliverAllowanceNotices(state, async value => {
    sends.push(value); return {sent:value==='out'};
  }, a=>a[0], ()=>{saved=structuredClone(state)},()=>true);
  assert.deepEqual(sends,['out','back']);
  assert.deepEqual(saved.pendingAllowanceNotices,['back']);
  assert.equal(saved.pendingNotify.length,20);
  await deliverAllowanceNotices(saved,async ()=>({sent:true}),a=>a[0],()=>{},()=>true);
  assert.deepEqual(saved.pendingAllowanceNotices,[]);
});

test('stop at quiet hours even during a backlog of notices', async () => {
  const state={pendingAllowanceNotices:['out','back']};
  let quiet=false;
  await deliverAllowanceNotices(state, async () => {quiet=true;return {sent:true}},a=>a[0],()=>{},()=>!quiet);
  assert.deepEqual(state.pendingAllowanceNotices,['back']);
});

test('publish only a changed status comment without overwriting concurrent human edits', async () => {
  const id='12345678-1234-1234-1234-123456789abc';
  const card={id,title:cardTitle,status:'backlog',description:cardHeader};
  const comments=[];
  const call=async (method,path,data)=>{
    if(method==='GET')return {statusCode:200,json:{...card}};
    assert.equal(method,'POST');
    assert.equal(path,'/api/issues/'+id+'/comments');
    assert.deepEqual(Object.keys(data),['body']);
    card.description+=' concurrent note';
    comments.push({...data,id:String(comments.length),createdAt:new Date(nowMs+comments.length).toISOString()});
    return {statusCode:201,json:comments.at(-1)};
  };
  const publish=(blocked=true,stop=false)=>publishAllowanceStatus(call,id,
    [{name:'test',blocked,reason:blocked?'no_credit':'available',until}],async ()=>comments,()=>stop);
  assert.equal(await publish(true,true),'held');
  assert.equal(await publish(),'updated');
  assert.match(comments[0].body,/- test - Out of credits - expected reset/);
  assert.equal(card.description,cardHeader+' concurrent note');
  assert.equal(await publish(),'held');
  card.description=cardHeader;
  assert.equal(await publish(),'current');
  assert.equal(await publish(false),'updated');
  assert.match(comments[1].body,/Available/);
  card.assigneeAgentId='person';
  assert.equal(await publish(),'held');
  assert.equal(comments.length,2);
});

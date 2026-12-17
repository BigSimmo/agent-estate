// Disposable in-memory PostgreSQL only; no connection string, no production client.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
const db = new PGlite();
const sql = text => db.exec(text);
const state = async () => (await db.query('select status,status_version,execution_run_id from issues where id=1')).rows[0];
const update = set => sql(`update issues set ${set}, status_version=status_version+1 where id=1`);
const denied = async set => {
  const before = await state();
  await assert.rejects(update(set),e=>e.code==='23514' && e.message.includes('tracking-only'));
  assert.deepEqual(await state(),before);
};
try {
  await sql(`create table issues(id int primary key, description text, kv_labels jsonb not null default '{}', status text not null, status_version bigint not null, execution_run_id uuid, checkout_run_id uuid, execution_locked_at timestamptz, assignee_agent_id uuid, assignee_user_id text);
    insert into issues(id,description,status,status_version) values(1,'Rollout. Tracking only, no automatic dispatch, retry or closure.','blocked',3);
    create role paperclip_tracker_releaser; grant select,update on issues to paperclip_tracker_releaser;`);
  const correction = "status='todo'", close = "status='done'";
  await update(correction); await update("status='blocked'"); await update(close);
  assert.equal((await state()).status,'done'); assert.equal((await state()).status_version,6);
  console.log('Control: unguarded correction → blocked → done v6 reproduced');
  if (!process.argv.includes('--control')) await sql(readFileSync(new URL('../proposals/tracker-hold.sql',import.meta.url),'utf8'));
  await update("status='blocked'");
  await denied(correction); await denied("status='in_progress'"); await denied(close);
  await denied("description='',kv_labels='{}',status='done'");
  await denied('execution_run_id=gen_random_uuid()'); await denied('checkout_run_id=gen_random_uuid()');
  await denied("status='cancelled'");
  await denied('assignee_agent_id=gen_random_uuid()');
  await denied('execution_locked_at=now()');
  await sql(`insert into issues(id,status,status_version,kv_labels) values(3,'backlog',0,'{"tracking-only":"true"}')`);
  await assert.rejects(sql("update issues set status='done' where id=3"), e=>e.code==='23514');
  await assert.rejects(sql("insert into issues(id,status,status_version,kv_labels) values(4,'todo',0,'{\"tracking-only\":\"true\"}')"),e=>e.code==='23514');
  await update("description='New checkpoint'");
  await denied("kv_labels='{}'"); await denied(close);
  await sql(`insert into issues(id,status,status_version,execution_run_id) values(2,'in_progress',4,gen_random_uuid());
    update issues set status='done', execution_run_id=null where id=2`);
  assert.equal((await db.query("select count(*)::int n from issues where id=2 and status='done' and execution_run_id is null")).rows[0].n,1);
  await sql('set role paperclip_tracker_releaser');
  await denied("kv_labels='{}',status='done'");
  await update("kv_labels='{}',status='backlog'");
  await sql('reset role');
  assert.equal((await state()).status,'backlog');
  console.log('PASS: hold, correction, late completion, lock, label retention, ordinary close/release and separate unhold');
} finally { await db.close(); }

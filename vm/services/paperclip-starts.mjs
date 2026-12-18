// Delivery only, not task state. One private directory per company. Node >=22.13.
import { DatabaseSync } from 'node:sqlite';
import { openSync, closeSync, existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
export const routes = Object.freeze(['telegram','desktop','cli','schedule','worker','subagent']);
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
function encode(event) {
  const { eventId, runId, issueId, agentId, projectId, startedAt, route } = event;
  const fields = { eventId, runId, issueId, agentId, projectId, startedAt, route };
  if (Object.keys(event).some(k => !Object.hasOwn(fields,k)) || !routes.includes(route) ||
      ![eventId,runId,agentId,projectId].every(uuid) || !(issueId === null || uuid(issueId)) ||
      typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)) ||
      new Date(startedAt).toISOString() !== startedAt) throw Error('invalid start metadata');
  return JSON.stringify(fields);
}
export function openStarts(file) {
  if (!isAbsolute(file)) throw Error('absolute queue path required');
  closeSync(openSync(file,'a',0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS starts (
      id TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', linked TEXT);`);
  const get = id => db.prepare('SELECT * FROM starts WHERE id=?').get(id);
  const reserve = db.prepare("UPDATE starts SET state='uncertain' WHERE id=? AND state='pending'");
  const confirm = db.prepare("UPDATE starts SET state='verified', linked=? WHERE id=? AND state!='verified'");
  return {
    firstObservedAt(id) {
      const row = get(id);
      return row ? JSON.parse(row.payload).startedAt : null;
    },
    record(event) {
      const payload = encode(event);
      db.prepare('INSERT INTO starts(id,run,payload) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
        .run(event.eventId, event.runId, payload);
      if (get(event.eventId)?.payload !== payload) throw Error('conflicting start identity');
    },
    rows() {
      return db.prepare('SELECT * FROM starts ORDER BY rowid').all().map(row => {
        const start = JSON.parse(row.payload);
        return {...start, issueId:row.linked ?? start.issueId, delivery:row.state};
      });
    },
    // The caller supplies its bounded non-retrying JSON client. A candidate is
    // a readback-only hint and requires an existing durable reservation.
    async deliver(id, api, companyId, candidate=null) {
      const row = get(id);
      if (!row) throw Error('unknown start');
      if (row.state === 'verified' || !uuid(companyId)) return row.state;
      if (candidate !== null && (row.state !== 'uncertain' || !uuid(candidate) ||
          (row.linked !== null && row.linked !== candidate))) return row.state;
      const e = JSON.parse(row.payload);
      const title = `Activity receipt: ${e.route} ${e.eventId}`;
      try {
        const actor = await api('GET','/agents/me');
        if (actor?.id !== e.agentId || actor.companyId !== companyId) return row.state;
        let target = e.issueId;
        if (!target && row.state === 'pending') {
          // Persist intent before the sole dispatch; after a crash use readback only.
          if (!reserve.run(id).changes) return get(id).state;
          const created = await api('POST',`/companies/${companyId}/issues`,{
            projectId:e.projectId, assigneeAgentId:e.agentId, status:'backlog', title,
            kvLabels:{'tracking-only':'true','start-event':id},
          });
          target = created?.id;
          if (uuid(target)) db.prepare("UPDATE starts SET linked=? WHERE id=? AND state='uncertain'").run(target,id);
        } else if (!target) target = row.linked ?? candidate;
        if (!uuid(target)) return get(id).state;
        const issue = await api('GET',`/issues/${target}`);
        const attempts = [issue?.executionRunId,issue?.checkoutRunId].filter(Boolean);
        const exact = e.issueId ? attempts.length > 0 && attempts.every(v => v === e.runId)
          : issue?.title === title && issue?.status === 'backlog' &&
            issue.kvLabels?.['tracking-only'] === 'true' && issue.assigneeUserId === null &&
            issue.executionRunId === null && issue.checkoutRunId === null && issue.executionLockedAt === null &&
            issue.kvLabels['start-event'] === id;
        if (exact && issue?.id === target && issue.companyId === companyId && issue.projectId === e.projectId &&
            issue.assigneeAgentId === e.agentId) confirm.run(target,id);
      } catch { /* Preserve pending or uncertain; never log responses or replay an unknown write. */ }
      return get(id).state;
    },
    close:()=>db.close(),
  };
}

// Offline launcher interface. Missing/corrupt feeds must never look like zero starts.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, file] = process.argv;
  let queue;
  try {
    if (command === 'record' || command === 'observe') {
      const event = JSON.parse(readFileSync(0,'utf8'));
      encode(event);
      queue = openStarts(file);
      if (command === 'observe') {
        // Repeated hook for the same turn: retain the first observed time only.
        const first = queue.firstObservedAt(event.eventId);
        if (first) event.startedAt = first;
      }
      queue.record(event);
      console.log(JSON.stringify({eventId:event.eventId,recorded:true}));
    } else if (command === 'export' && existsSync(file)) {
      const db = new DatabaseSync(file,{readOnly:true});
      try {
        const rows = db.prepare('SELECT payload,linked,state FROM starts ORDER BY rowid').all();
        console.log(JSON.stringify(rows.map(row => {
          const event = JSON.parse(encode(JSON.parse(row.payload)));
          if (row.linked && !uuid(row.linked)) throw Error('bad link');
          return {...event,issueId:row.linked ?? event.issueId,delivery:row.state};
        })));
      } finally { db.close(); }
    } else throw Error('missing feed');
  } catch {
    console.error('Cannot read or record start metadata; coverage unknown');
    process.exitCode = 1;
  } finally { queue?.close(); }
}

import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LIMIT = 3;

// Refusals are definitive pre-submit results. The caller serializes recording
// with the existing dispatch reservation; an uncertain send stays reserved.
export function dispatchGuardRetry(issue, reviewWake, root = join(homedir(), '.paperclip', 'dispatch-guard-retries')) {
  if (!issue?.companyId || !issue?.id) throw new Error('Missing dispatch retry identity');
  const role = reviewWake ? 'review' : 'execution';
  const key = createHash('sha256').update(JSON.stringify([issue.companyId, issue.id, role])).digest('hex');
  const dir = join(root, key);
  const read = name => {
    try { readFileSync(join(dir, name)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const mark = name => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let fd;
    try { fd = openSync(join(dir, name), 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') return; throw error; }
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (process.platform !== 'win32') {
      for (const path of [dir, root]) {
        const parent = openSync(path, 'r');
        try { fsyncSync(parent); } finally { closeSync(parent); }
      }
    }
  };
  const count = () => [1, 2, 3].filter(n => read(`refusal-${n}`)).length;
  return {
    capped: () => count() >= LIMIT,
    recordRefusal() {
      const n = count();
      if (n < LIMIT) mark(`refusal-${n + 1}`);
      return n + 1 >= LIMIT;
    },
    async escalate(fetch) {
      if (count() < LIMIT || read('raised')) return true;
      const res = await fetch(`/companies/${encodeURIComponent(issue.companyId)}/issues`, {
        method: 'POST', includeRunId: true,
        body: {
          parentId: issue.id, projectId: issue.projectId ?? null, status: 'backlog',
          title: `Dispatch guard retry cap (${role}): ${issue.identifier || issue.id}`,
          description: 'The PC dispatch guard refused three attempts. Automatic dispatch stopped. Review the source issue locally before attempting a manual recovery. No rejected content is attached.',
          idempotencyKey: `dispatch-guard-cap:${key}`,
        },
      });
      if (!res?.ok || typeof res.body?.id !== 'string' || !res.body.id) return false;
      mark('raised');
      return true;
    },
  };
}

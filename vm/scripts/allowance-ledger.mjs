import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Presentation only. No status, recovery, retry or billing mutations.
export function confirmedHold(run, detail) {
  if (run.status !== 'failed' || run.adapterType !== 'process' || run.errorCode !== 'adapter_failed' ||
      run.failureCause !== 'exit_code_69' || !run.runId || !run.agentId ||
      detail?.id !== run.runId || detail.agentId !== run.agentId || detail.status !== 'failed' ||
      detail.exitCode !== 69 || detail.errorCode !== 'adapter_failed') return false;
  const lines = detail.resultJson?.stderr;
  return typeof lines === 'string' && lines.trimEnd().split(/\r?\n/).at(-1) === '[remote-run] availability_hold';
}

// Embedded in the installed task ledger. Load the original run only for
// ambiguous process exit 69. Leave the existing label on any uncertainty.
export function useAllowanceLabels(React, runs, request = fetch) {
  const candidates = JSON.stringify(runs.filter(r => r.status === 'failed' &&
    r.adapterType === 'process' && r.errorCode === 'adapter_failed' &&
    r.failureCause === 'exit_code_69' && /^[a-z0-9-]{1,128}$/i.test(r.runId))
    .map(({runId,agentId}) => [runId,agentId]));
  const [holds, setHolds] = React.useState(() => new Set());
  React.useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const latest = new Set();
    setHolds(new Set());
    (async () => {
      for (const [runId,agentId] of JSON.parse(candidates)) {
        if (signal.aborted) return;
        const run = {runId,agentId,status:'failed',adapterType:'process',errorCode:'adapter_failed',failureCause:'exit_code_69'};
        try {
          const response = await request('/api/heartbeat-runs/' + encodeURIComponent(runId), {
            credentials:'same-origin', redirect:'error', cache:'no-store',
            signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])
          });
          if (!response.ok || !confirmedHold(run, await response.json()) || signal.aborted) continue;
          latest.add(runId);
          setHolds(new Set(latest));
        } catch { /* Keep the original status. */ }
      }
    })();
    return () => controller.abort();
  }, [candidates]);
  return holds;
}

export function patchLedger(source) {
  const before = 'f22e61844a5559733fac5fb3dc33b49fa9ced17ec29ac3fe643a36078de423aa';
  if (createHash('sha256').update(source).digest('hex') !== before) throw Error('Unsupported Paperclip asset revision');
  const replace = (anchor, value) => {
    if (source.split(anchor).length !== 2) throw Error('Unexpected ledger layout');
    source = source.replace(anchor, () => value);
  };
  const hook = 'const k=v[0]??null,w=(0,u.useMemo)(()=>v.find(E=>Zh(E)';
  replace('function Ude({runs:e,', confirmedHold.toString()+'\n'+useAllowanceLabels.toString()+'\nfunction Ude({runs:e,');
  replace(hook, 'const allowanceLabels=useAllowanceLabels(u,v);'+hook);
  replace('children:k?Rde(k,o):', 'children:k?allowanceLabels.has(k.runId)?"Held for agent allowance":Rde(k,o):');
  replace('children:yv(U.status)', 'children:allowanceLabels.has(U.runId)?"Held":yv(U.status)');
  replace('Mde(U,C)', 'allowanceLabels.has(U.runId)?"Agent allowance unavailable":Mde(U,C)');
  return source;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(patchLedger(readFileSync(process.argv[2], 'utf8')));

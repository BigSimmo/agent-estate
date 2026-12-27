#!/usr/bin/env node
// Zero-PowerShell runner for PcHealthMetrics scheduled task.
// Invoked directly by run-hidden.vbs via node.exe (avoids PowerShell 5.1 CLR/conhost startup hangs under high CPU).
// Reads CredMan token once in memory (never printed, never logged, never written to disk), runs pc-health-metrics.mjs
// and pc-estate-checkins.mjs in-process, and writes last-run.txt / last-estate-run.txt.
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main as metricsMain } from './pc-health-metrics.mjs';
import { main as estateMain, readToken } from './pc-estate-checkins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OVERALL_DEADLINE_MS = 240_000; // 4 min — finishes cleanly before Task Scheduler PT5M (5 min)

export function formatLocalIso(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function scrub(text, token) {
  const s = String(text ?? '').trim();
  return token ? s.split(token).join('[redacted]') : s;
}

export async function runAll(argv, {
  env = process.env,
  baseDir = HERE,
  fetchImpl = fetch,
  writeFile = writeFileSync,
  tokenReader = readToken,
  runMetrics = metricsMain,
  runEstate = estateMain,
  now = () => new Date(),
  out = (s) => console.log(s),
  err = (s) => console.error(s),
  deps = {},
} = {}) {
  const send = argv.includes('--send');
  const skipEstate = argv.includes('--skip-estate');
  const logMetrics = join(baseDir, 'last-run.txt');
  const logEstate = join(baseDir, 'last-estate-run.txt');

  let token = '';
  if (send) {
    token = await tokenReader(env, deps);
    if (!token) {
      const line = `${formatLocalIso(now())} exit 4 hub key missing in Credential Manager / env`;
      try { writeFile(logMetrics, `${line}\n`, 'utf8'); } catch {}
      err(line);
      return 4;
    }
  }

  const mArgs = send ? ['--send'] : ['--dry-run'];
  const mLines = [];
  const mErrs = [];
  const mCode = await runMetrics(mArgs, {
    env: send ? { ...env, EDGE_HUB_TOKEN: token } : env,
    fetchImpl,
    deps,
    out: (s) => mLines.push(String(s)),
    err: (s) => mErrs.push(String(s)),
  });
  const mSummary = scrub([...mLines, ...mErrs].join('\n'), token);
  try {
    writeFile(logMetrics, `${formatLocalIso(now())} exit ${mCode} ${send ? scrub(mErrs.join(' '), token) : 'dry run'}\n`, 'utf8');
  } catch {}
  if (mSummary) (mCode === 0 ? out : err)(mSummary);

  let code = mCode;
  if (!skipEstate) {
    const eLines = [];
    const eErrs = [];
    const eCode = await runEstate(mArgs, {
      env,
      fetchImpl,
      deps,
      tokenReader: async () => token,
      out: (s) => eLines.push(String(s)),
      err: (s) => eErrs.push(String(s)),
    });
    const eSummary = scrub([...eLines, ...eErrs].join('\n'), token);
    try {
      writeFile(logEstate, `${formatLocalIso(now())} exit ${eCode} ${send ? scrub(eErrs.join(' '), token) : 'dry run'}\n`, 'utf8');
    } catch {}
    if (eSummary) (eCode === 0 ? out : err)(eSummary);
    if (code === 0 && eCode !== 0) code = eCode;
  }

  token = '';
  return code;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const timer = setTimeout(() => {
    console.error(`pc-health-metrics-runner: overall deadline (${OVERALL_DEADLINE_MS}ms) reached`);
    process.exit(124);
  }, OVERALL_DEADLINE_MS);
  timer.unref?.();
  runAll(process.argv.slice(2)).then((code) => {
    clearTimeout(timer);
    process.exitCode = code;
  }).catch((e) => {
    clearTimeout(timer);
    console.error(`pc-health-metrics-runner: fatal (${e?.name ?? 'error'})`);
    process.exitCode = 4;
  });
}

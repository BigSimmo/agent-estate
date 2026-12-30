#!/usr/bin/env node
// Enable pg_stat_statements only when Postgres already loads it.
// shared_preload_libraries needs a restart, and this tool never restarts Postgres.
// Dry-run is the default. Never prints secrets.
//
//   node paperclip-pg-stat-statements.mjs
//   node paperclip-pg-stat-statements.mjs --apply
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const RESTART_WINDOW = 'Outside 20:30-03:30 AWST, and only when no Paperclip job is running.';

export function preloadHasStatStatements(setting) {
  return String(setting ?? '').split(',').map((part) => part.trim()).includes('pg_stat_statements');
}

export function planStatStatements({ preload, installed }) {
  if (installed) return { action: 'already_enabled', restartRequired: false };
  if (preloadHasStatStatements(preload)) return { action: 'create_extension', restartRequired: false };
  return {
    action: 'restart_required',
    restartRequired: true,
    schedule: RESTART_WINDOW,
    note: 'Add pg_stat_statements to shared_preload_libraries, then restart Postgres in that window. This tool will not restart it.',
  };
}

function psql(sql, env = process.env) {
  const bin = env.PAPERCLIP_PSQL || 'psql';
  const result = spawnSync(bin, ['-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
    encoding: 'utf8', timeout: 30_000, env,
  });
  if (result.status !== 0) throw new Error(String(result.stderr || 'psql_failed').replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-db-url>').slice(0, 300));
  return result.stdout.trim();
}

export function runStatStatements({ apply = false, query = psql } = {}) {
  const preload = query('SHOW shared_preload_libraries');
  const installed = query("SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements'") === '1';
  const plan = planStatStatements({ preload, installed });
  const report = { ok: plan.action !== 'restart_required', apply, preloadHasLibrary: preloadHasStatStatements(preload), ...plan };
  if (apply && plan.action === 'create_extension') {
    query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    report.created = true;
    report.ok = true;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = runStatStatements({ apply: process.argv.includes('--apply') });
    console.log(JSON.stringify(report));
    if (report.restartRequired) process.exitCode = 2;
  } catch (error) {
    console.error(String(error?.message || error).slice(0, 300));
    process.exitCode = 1;
  }
}

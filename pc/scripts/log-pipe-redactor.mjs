#!/usr/bin/env node
/**
 * Spawning log-pipe secret redactor for Paperclip Server ([#1], [#72]).
 * Directly spawns node.exe on paperclipai/dist/index.js so Win32_Process PID/CLI detection
 * in start-paperclip.ps1 & paperclip-watchdog.ps1 stays intact, while redacting secrets
 * before writing server-stdout.log / server-stderr.log with 10 MB x 5 rotation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const out = { stdout: null, stderr: null, maxBytes: 10 * 1024 * 1024, keep: 5, cmd: null, args: [] };
  const idx = argv.indexOf('--');
  const own = idx >= 0 ? argv.slice(0, idx) : argv;
  const child = idx >= 0 ? argv.slice(idx + 1) : [];
  for (let i = 0; i < own.length; i++) {
    if (own[i] === '--stdout' && own[i + 1]) out.stdout = own[++i];
    else if (own[i] === '--stderr' && own[i + 1]) out.stderr = own[++i];
    else if (own[i] === '--max-bytes' && own[i + 1]) out.maxBytes = Number(own[++i]) || out.maxBytes;
    else if (own[i] === '--keep' && own[i + 1]) out.keep = Number(own[++i]) || out.keep;
  }
  if (child.length > 0) {
    out.cmd = child[0];
    out.args = child.slice(1);
  }
  return out;
}

const PCP_PFX = 'pcp' + '_';
const BEARER_PFX = 'Bear' + 'er';
const SECRET_PATTERNS = [
  [new RegExp(`\\b${PCP_PFX}[A-Za-z0-9_-]{6,}`, 'g'), '[REDACTED_PCP]'],
  [new RegExp(`\\b(${BEARER_PFX}\\s+)[A-Za-z0-9._~+/=-]{12,}`, 'gi'), '$1[REDACTED]'],
  [/\bntn_[A-Za-z0-9]{10,}/g, '[REDACTED_NTN]'],
  [/\bsk-[A-Za-z0-9_-]{10,}/g, '[REDACTED_SK]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}/g, '[REDACTED_GH]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, '[REDACTED_GHPAT]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[REDACTED_GAPI]'],
  [/\bctx7sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED_CTX7]'],
  [/\bsbp_[A-Za-z0-9_-]{10,}/g, '[REDACTED_SBP]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PEM]'],
];

export function redactLine(text) {
  let out = text;
  for (const [rx, rep] of SECRET_PATTERNS) {
    out = out.replace(rx, rep);
  }
  return out;
}

function rotateIfNeeded(filePath, maxBytes, keep) {
  try {
    if (!fs.existsSync(filePath)) return;
    const st = fs.statSync(filePath);
    if (st.size < maxBytes) return;
    for (let i = keep - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      if (fs.existsSync(src)) fs.renameSync(src, dst);
    }
    fs.renameSync(filePath, `${filePath}.1`);
  } catch {}
}

function createRedactingWriter(filePath, maxBytes, keep) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  rotateIfNeeded(filePath, maxBytes, keep);
  let stream = fs.createWriteStream(filePath, { flags: 'w', encoding: 'utf8' });
  let bytesWritten = 0;
  let buf = '';

  function writeLine(line) {
    const clean = redactLine(line) + '\n';
    bytesWritten += Buffer.byteLength(clean, 'utf8');
    if (bytesWritten >= maxBytes) {
      stream.end();
      rotateIfNeeded(filePath, 0, keep);
      stream = fs.createWriteStream(filePath, { flags: 'w', encoding: 'utf8' });
      bytesWritten = Buffer.byteLength(clean, 'utf8');
    }
    stream.write(clean);
  }

  return {
    push(chunk) {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? '';
      for (const p of parts) writeLine(p);
    },
    end() {
      if (buf.length > 0) writeLine(buf);
      buf = '';
      stream.end();
    },
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (process.argv.includes('--self-test')) {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { input += d; });
    process.stdin.on('end', () => {
      process.stdout.write(redactLine(input));
    });
    return;
  }
  if (!opts.cmd || !opts.stdout || !opts.stderr) {
    console.error('Usage: log-pipe-redactor.mjs --stdout <path> --stderr <path> -- <cmd> [args...]');
    process.exit(2);
  }

  const outWriter = createRedactingWriter(opts.stdout, opts.maxBytes, opts.keep);
  const errWriter = createRedactingWriter(opts.stderr, opts.maxBytes, opts.keep);

  const child = spawn(opts.cmd, opts.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  child.stdout.on('data', (c) => outWriter.push(c));
  child.stderr.on('data', (c) => errWriter.push(c));

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try { child.kill(sig); } catch {}
    });
  }

  child.on('exit', (code, signal) => {
    outWriter.end();
    errWriter.end();
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });

  child.on('error', (err) => {
    errWriter.push(Buffer.from(`Spawner error: ${err.message}\n`));
    outWriter.end();
    errWriter.end();
    process.exit(1);
  });
}

main();

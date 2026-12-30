#!/usr/bin/env bash
# capture-live-config.sh — Capture Paperclip VM systemd units, redacted env templates, and redacted cloudflared config.
# Dry-run is the default and writes nothing. Pass --apply to write captured files under --out.
# Never prints secret values to stdout or stderr.
set -Eeuo pipefail

usage() {
  cat >&2 <<'USAGE'
usage (dry run is the default and writes nothing):
  vm/scripts/capture-live-config.sh [--root <dir>] [--out <dir>] [--dry-run|--apply]

Options:
  --root <dir>   Source filesystem root (default: /)
  --out <dir>    Destination directory for captured files (default: ./captured-live-config)
  --dry-run      Show what would be captured without writing anything (default; wins if paired with --apply)
  --apply        Write captured units and redacted templates to --out
USAGE
  exit 2
}

die() { echo "STOP: $*" >&2; exit 1; }

ROOT="/"
OUT="./captured-live-config"
APPLY=0
DRY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || usage; ROOT=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || usage; OUT=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

MODE="dry"
if [ "$APPLY" = 1 ] && [ "$DRY" = 0 ]; then
  MODE="apply"
fi

[ -d "$ROOT" ] || die "source root does not exist: $ROOT"
command -v node >/dev/null 2>&1 || die "node is required for safe redaction"

# Delegate discovery and redaction to Node 24 so quoting, multiline env values, and YAML secrets cannot leak.
node --input-type=module - "$ROOT" "$OUT" "$MODE" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';

const [rawRoot, rawOut, mode] = process.argv.slice(2);
const root = path.resolve(rawRoot);
const out = path.resolve(rawOut);
const apply = mode === 'apply';

const SECRET_NAME_RE =
  /(TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|URL|DSN|WEBHOOK|CLIENT_ID|COOKIE|PRIVATE|CERT|BEARER|SIGNATURE|SALT|PEPPER)/i;
const SAFE_NUMERIC_RE = /^[0-9]+$/;
const SAFE_MODE_RE = /^(true|false|on|off|yes|no|report|apply|dry-run|auto|release|pause|disabled)$/i;
const SAFE_HOST_RE = /^(127\.0\.0\.1|localhost|::1)$/;
const SAFE_LOCAL_PATH_RE = /^\/(?:var\/lib|opt|etc|run)\/paperclip[A-Za-z0-9._/-]*$/;

const CLOUDFLARED_SECRET_KEY_RE =
  /^(?:tunnel-token|token|secret|password|client-secret|clientsecret|service-token|credentials-secret|credentials-contents|tunnel-credentials|account-tag|private-key|audtag|api-key)$/i;
const JWT_LIKE_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g;
const JWT_TEST_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/;
const LONG_TOKEN_RE = /^[A-Za-z0-9+/=_-]{41,}$/;
const SAFE_TUNNEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function isMatchingUnit(name) {
  return (
    name === 'cloudflared.service' ||
    (name.startsWith('paperclip') && (name.endsWith('.service') || name.endsWith('.timer')))
  );
}

function isMatchingDropinDir(name) {
  return (
    name === 'cloudflared.service.d' ||
    (name.startsWith('paperclip') && (name.endsWith('.service.d') || name.endsWith('.timer.d')))
  );
}

function isRegularFileNoFollow(filePath) {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirNoFollow(dirPath) {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function redactSystemdEnvBody(body) {
  let redacted = 0;
  let i = 0;
  let out = '';

  const redactNonSecretValue = (val) => {
    let safe = val.replace(/(--token(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, (_, prefix) => {
      redacted += 1;
      return `${prefix}<REDACTED>`;
    });
    safe = safe.replace(/(\bTUNNEL_TOKEN=)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, (_, prefix) => {
      redacted += 1;
      return `${prefix}<REDACTED>`;
    });
    safe = safe.replace(JWT_LIKE_RE, () => {
      redacted += 1;
      return '<REDACTED>';
    });
    return safe;
  };

  let lastWasSecret = false;
  let pendingWs = '';

  while (i < body.length) {
    if (/\s/.test(body[i])) {
      pendingWs = lastWasSecret ? ' ' : pendingWs + body[i];
      i += 1;
      continue;
    }
    if (body[i] === '\\' && body.slice(i + 1).trim() === '') {
      out += pendingWs + body.slice(i);
      pendingWs = '';
      break;
    }

    let j = i;
    let leadingQuote = '';
    let firstQuoteClose = -1;
    if (body[j] === '"' || body[j] === "'") {
      leadingQuote = body[j];
      j += 1;
      while (j < body.length) {
        if (body[j] === '\\' && j + 1 < body.length) {
          j += 2;
          continue;
        }
        if (body[j] === leadingQuote) {
          firstQuoteClose = j;
          j += 1;
          break;
        }
        j += 1;
      }
    }
    while (j < body.length && !/\s/.test(body[j])) {
      if (body[j] === '"' || body[j] === "'") {
        const q = body[j];
        j += 1;
        while (j < body.length) {
          if (body[j] === '\\' && j + 1 < body.length) {
            j += 2;
            continue;
          }
          j += 1;
          if (body[j - 1] === q) break;
        }
        continue;
      }
      if (body[j] === '\\' && j + 1 < body.length) {
        j += 2;
        continue;
      }
      j += 1;
    }

    const rawTok = body.slice(i, j);
    const closedAtEnd = leadingQuote !== '' && firstQuoteClose === j - 1;
    const inner = leadingQuote
      ? (closedAtEnd ? body.slice(i + 1, j - 1) : body.slice(i + 1, j))
      : rawTok;
    const eq = inner.indexOf('=');
    if (eq > 0) {
      const name = inner.slice(0, eq).trim();
      const val = inner.slice(eq + 1);
      if (SECRET_NAME_RE.test(name)) {
        lastWasSecret = true;
        if (val !== '') {
          redacted += 1;
        }
        out += pendingWs;
        pendingWs = '';
        if (leadingQuote) {
          out += firstQuoteClose !== -1 ? `${leadingQuote}${name}=${leadingQuote}` : `${leadingQuote}${name}=`;
        } else {
          out += `${name}=`;
        }
        i = j;
        continue;
      }
      lastWasSecret = false;
      out += pendingWs + redactNonSecretValue(rawTok);
      pendingWs = '';
      i = j;
      continue;
    }

    if (lastWasSecret) {
      redacted += 1;
      pendingWs = pendingWs ? ' ' : '';
      i = j;
      continue;
    }
    out += pendingWs + redactNonSecretValue(rawTok);
    pendingWs = '';
    i = j;
  }

  return { body: out, redacted };
}

function redactSystemdContent(text) {
  let redacted = 0;
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const outLines = [];

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx];
    const envMatch = line.match(/^(\s*Environment\s*=)(.*)$/);
    if (envMatch) {
      let logicalBody = envMatch[2];
      while (/\\\s*$/.test(logicalBody)) {
        logicalBody = logicalBody.replace(/[ \t]*\\\s*$/, '');
        idx += 1;
        while (idx < rawLines.length) {
          const trimmed = rawLines[idx].trim();
          if (!trimmed.startsWith('#') && !trimmed.startsWith(';')) break;
          idx += 1;
        }
        if (idx >= rawLines.length) break;
        logicalBody += ' ' + rawLines[idx].trimStart();
      }
      const res = redactSystemdEnvBody(logicalBody);
      redacted += res.redacted;
      outLines.push(`${envMatch[1]}${res.body}`);
      continue;
    }

    let outLine = line;
    // Strip --token <value> or --token=<value> (common in cloudflared.service).
    outLine = outLine.replace(/(--token(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, (_, prefix) => {
      redacted += 1;
      return `${prefix}<REDACTED>`;
    });
    // Strip inline TUNNEL_TOKEN=<value>.
    outLine = outLine.replace(/(\bTUNNEL_TOKEN=)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, (_, prefix) => {
      redacted += 1;
      return `${prefix}<REDACTED>`;
    });
    // Strip JWT-like tokens anywhere on the line.
    outLine = outLine.replace(JWT_LIKE_RE, () => {
      redacted += 1;
      return '<REDACTED>';
    });
    outLines.push(outLine);
  }
  return { content: outLines.join('\n'), redacted };
}

function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function redactEnvContent(text) {
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const outLines = ['# Captured and redacted by capture-live-config.sh (secret and non-safe values cleared).'];
  let kept = 0;
  let redacted = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const name = match[1];
    let rawVal = match[2];

    // Consume multiline quoted values completely so trailing lines cannot leak.
    const first = rawVal.trimStart()[0];
    if (first === '"' || first === "'") {
      const startIdx = rawVal.indexOf(first);
      let rest = rawVal.slice(startIdx + 1);
      let searchFrom = 0;
      let closed = false;
      while (!closed) {
        const endIdx = rest.indexOf(first, searchFrom);
        if (endIdx >= 0) {
          if (first === '"' && endIdx > 0 && rest[endIdx - 1] === '\\') {
            searchFrom = endIdx + 1;
            continue;
          }
          closed = true;
          rawVal = first + rest.slice(0, endIdx) + first;
          break;
        }
        i += 1;
        if (i >= rawLines.length) break;
        searchFrom = rest.length + 1;
        rest += '\n' + rawLines[i];
      }
    }

    const val = unquoteEnvValue(rawVal);
    if (val === '') {
      outLines.push(`${name}=`);
      continue;
    }
    if (SECRET_NAME_RE.test(name)) {
      outLines.push(`${name}=`);
      redacted += 1;
      continue;
    }
    if (
      !val.includes('\n') &&
      (SAFE_NUMERIC_RE.test(val) || SAFE_MODE_RE.test(val) || SAFE_HOST_RE.test(val) || SAFE_LOCAL_PATH_RE.test(val))
    ) {
      outLines.push(`${name}=${val}`);
      kept += 1;
      continue;
    }
    outLines.push(`${name}=`);
    redacted += 1;
  }

  return { content: `${outLines.join('\n')}\n`, kept, redacted };
}

function redactCloudflaredContent(text) {
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const outLines = ['# Captured and redacted by capture-live-config.sh (credentials-file path only; tokens stripped).'];
  let redacted = 0;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Preserve credentials-file path only (never inline JSON or tokens).
    const credMatch = line.match(/^(\s*credentials-file\s*:\s*)(.+)$/i);
    if (credMatch) {
      const cleanPath = credMatch[2].replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
      if (/^\/[A-Za-z0-9._/-]+\.json$/.test(cleanPath)) {
        outLines.push(`${credMatch[1]}${cleanPath}`);
      } else {
        outLines.push(`${credMatch[1]}<REDACTED_PATH>`);
        redacted += 1;
      }
      continue;
    }

    // Strip any secret YAML key values.
    const kvMatch = line.match(/^(\s*(?:-\s*)?)([A-Za-z0-9_-]+)(\s*:\s*)(.*)$/);
    if (kvMatch) {
      const [, lead, key, sep, rawVal] = kvMatch;
      const val = rawVal.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
      if (CLOUDFLARED_SECRET_KEY_RE.test(key)) {
        if (val) redacted += 1;
        outLines.push(`${lead}${key}${sep}<REDACTED>`);
        continue;
      }
      if (key.toLowerCase() === 'tunnel') {
        if (val && (LONG_TOKEN_RE.test(val) || JWT_TEST_RE.test(val) || !SAFE_TUNNEL_ID_RE.test(val))) {
          redacted += 1;
          outLines.push(`${lead}${key}${sep}<REDACTED>`);
        } else {
          outLines.push(`${lead}${key}${sep}${val}`);
        }
        continue;
      }
    }

    let safeLine = line.replace(/(--token(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, (_, prefix) => {
      redacted += 1;
      return `${prefix}<REDACTED>`;
    });
    safeLine = safeLine.replace(JWT_LIKE_RE, () => {
      redacted += 1;
      return '<REDACTED>';
    });
    outLines.push(safeLine);
  }

  return { content: `${outLines.join('\n')}\n`, redacted };
}

const plan = [];

// 1. Systemd units and drop-ins under /etc/systemd/system.
const systemdDir = path.join(root, 'etc', 'systemd', 'system');
if (isDirNoFollow(systemdDir)) {
  for (const name of fs.readdirSync(systemdDir).sort()) {
    const full = path.join(systemdDir, name);
    if (isMatchingUnit(name) && isRegularFileNoFollow(full)) {
      const res = redactSystemdContent(fs.readFileSync(full, 'utf8'));
      plan.push({
        kind: 'systemd',
        srcRel: path.posix.join('etc/systemd/system', name),
        destRel: path.posix.join('systemd', name),
        content: res.content,
        redacted: res.redacted,
      });
    } else if (isMatchingDropinDir(name) && isDirNoFollow(full)) {
      for (const conf of fs.readdirSync(full).sort()) {
        if (!conf.endsWith('.conf')) continue;
        const confPath = path.join(full, conf);
        if (!isRegularFileNoFollow(confPath)) continue;
        const res = redactSystemdContent(fs.readFileSync(confPath, 'utf8'));
        plan.push({
          kind: 'systemd',
          srcRel: path.posix.join('etc/systemd/system', name, conf),
          destRel: path.posix.join('systemd', name, conf),
          content: res.content,
          redacted: res.redacted,
        });
      }
    }
  }
}

// 2. Env files under /etc/paperclip/*.env -> env/*.env.example (redacted).
const envDir = path.join(root, 'etc', 'paperclip');
if (isDirNoFollow(envDir)) {
  for (const name of fs.readdirSync(envDir).sort()) {
    if (!name.endsWith('.env')) continue;
    const full = path.join(envDir, name);
    if (!isRegularFileNoFollow(full)) continue;
    const res = redactEnvContent(fs.readFileSync(full, 'utf8'));
    plan.push({
      kind: 'env',
      srcRel: path.posix.join('etc/paperclip', name),
      destRel: path.posix.join('env', `${name}.example`),
      content: res.content,
      kept: res.kept,
      redacted: res.redacted,
    });
  }
}

// 3. Cloudflared config under /etc/cloudflared/config.{yml,yaml} -> cloudflared/config.<ext>.example.
const cfDir = path.join(root, 'etc', 'cloudflared');
if (isDirNoFollow(cfDir)) {
  for (const name of ['config.yml', 'config.yaml']) {
    const full = path.join(cfDir, name);
    if (!isRegularFileNoFollow(full)) continue;
    const res = redactCloudflaredContent(fs.readFileSync(full, 'utf8'));
    plan.push({
      kind: 'cloudflared',
      srcRel: path.posix.join('etc/cloudflared', name),
      destRel: path.posix.join('cloudflared', `${name}.example`),
      content: res.content,
      redacted: res.redacted,
    });
  }
}

if (apply) {
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const item of plan) {
    const dest = path.join(out, ...item.destRel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, item.content, { encoding: 'utf8', mode: 0o644 });
  }
}

let totalRedacted = 0;
const counts = { systemd: 0, env: 0, cloudflared: 0 };
for (const item of plan) {
  counts[item.kind] += 1;
  totalRedacted += item.redacted;
  const suffix = item.kind === 'env'
    ? ` (kept=${item.kept}, redacted=${item.redacted})`
    : ` (redacted=${item.redacted})`;
  console.log(`${apply ? 'CAPTURED' : 'WOULD CAPTURE'} ${item.srcRel} -> ${item.destRel}${suffix}`);
}
console.log(
  `SUMMARY mode=${apply ? 'apply' : 'dry-run'} systemd=${counts.systemd} env=${counts.env} cloudflared=${counts.cloudflared} total_redacted=${totalRedacted}`,
);
if (!apply) {
  console.log('DRY RUN: nothing was written. Re-run with --apply to capture.');
}
EOF

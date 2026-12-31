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

const REDACTED = '<REDACTED>';
const SECRET_NAME_RE =
  /TOKEN|KEY|SECRET|PASS|PWD|AUTH|CREDENTIAL|URL|DSN|WEBHOOK|CLIENT[_-]ID|COOKIE|PRIVATE|CERT|BEARER|SIGNATURE|SALT|PEPPER|(?:^|[_-])(?:PAT|PIN|OTP|PSK)(?:$|[_-])/i;
const SAFE_NUMERIC_RE = /^[0-9]+$/;
const SAFE_MODE_RE = /^(true|false|on|off|yes|no|ok|report|apply|dry-run|auto|release|pause|disabled|debug|info|warn|error)$/i;
const SAFE_HOST_RE = /^(127\.0\.0\.1|localhost|::1)$/;
const SAFE_LOCAL_PATH_RE = /^\/(?:var\/lib|opt|etc|run)\/paperclip[A-Za-z0-9._/-]*$/;
const SAFE_LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?$/;
const SAFE_EXEC_PATH_RE = /^[@:+!|-]*\/(?:usr|bin|sbin|opt|etc|var|run|home|root|srv|tmp)\/[A-Za-z0-9._/@%+-]+$/;

// Systemd settings that hold names, paths, times, limits or switches. Anything not listed is removed.
const SAFE_EXEC_DIRECTIVE_RE = /^Exec(?:Condition|Start|StartPre|StartPost|Reload|Stop|StopPost)$/;
const SAFE_DIRECTIVE_RE = new RegExp(
  `^(?:${[
    'Description|After|Before|Wants|Requires|Requisite|BindsTo|PartOf|Upholds|Conflicts|OnFailure|OnSuccess|RequiresMountsFor',
    'WantedBy|RequiredBy|Also|Alias|Unit|StartLimit\\w+|Condition(?:Path|File|Directory)\\w*|Assert(?:Path|File|Directory)\\w*',
    'Type|User|Group|SupplementaryGroups|DynamicUser|WorkingDirectory|EnvironmentFile|UMask|PIDFile|RemainAfterExit',
    'Restart|Restart\\w+|SuccessExitStatus|Timeout\\w+|WatchdogSec|Kill\\w+|OOM\\w+|Memory\\w+|CPU\\w+|IO\\w+|Tasks\\w+|Limit\\w+|Nice',
    'On[A-Z]\\w+Sec|OnCalendar|AccuracySec|RandomizedDelaySec|Persistent|WakeSystem',
    'NoNewPrivileges|Protect\\w+|Private\\w+|Restrict\\w+|LockPersonality|CapabilityBoundingSet|AmbientCapabilities|SystemCall\\w+',
    'ReadWritePaths|ReadOnlyPaths|InaccessiblePaths|(?:State|Runtime|Cache|Logs|Configuration)Directory\\w*',
    'StandardInput|StandardOutput|StandardError|SyslogIdentifier|Listen\\w+|Socket(?:User|Group|Mode)|FileDescriptorName|Service|RemoveOnStop|Accept',
  ].join('|')})$`,
);
const SAFE_DIRECTIVE_VALUE_RE = /^[A-Za-z0-9 ._@%:+,~*()|!/>-]*$/;

const JWT_TEST_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/;
const SECRET_PREFIX_RE = /(?:^|[^A-Za-z0-9])(?:gh[a-z]_|github_pat_|glpat-|sk-|xox[a-z]-|AKIA|AIza)/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i;
const TUNNEL_ID_RE = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/; // the tunnel's public name, not its secret
const SAFE_SWITCH_RE = /^(?:true|false)$/;
const SAFE_DURATION_RE = /^\d{1,5}(?:ms|s|m|h)?$/;

// The only cloudflared keys whose values are kept, each with the values it may hold. SECTION keys hold no value.
const SECTION = { test: () => false };
const CLOUDFLARED_SAFE_KEYS = {
  tunnel: /^(?=.{1,40}$)[A-Za-z0-9][A-Za-z0-9._-]*$/,
  'credentials-file': /^\/[A-Za-z0-9._/-]+\.json$/,
  ingress: SECTION,
  originRequest: SECTION,
  'warp-routing': SECTION,
  hostname: /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/,
  service: /^(?:http_status:\d{3}|hello_world|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?)$/,
  enabled: SAFE_SWITCH_RE,
  'no-autoupdate': SAFE_SWITCH_RE,
  noTLSVerify: SAFE_SWITCH_RE,
  http2Origin: SAFE_SWITCH_RE,
  disableChunkedEncoding: SAFE_SWITCH_RE,
  protocol: /^(?:auto|http2|quic)$/,
  loglevel: /^(?:debug|info|warn|error|fatal)$/,
  metrics: /^(?:127\.0\.0\.1|localhost):\d{1,5}$/,
  retries: SAFE_DURATION_RE,
  'grace-period': SAFE_DURATION_RE,
  connectTimeout: SAFE_DURATION_RE,
  tlsTimeout: SAFE_DURATION_RE,
  tcpKeepAlive: SAFE_DURATION_RE,
  keepAliveTimeout: SAFE_DURATION_RE,
  keepAliveConnections: SAFE_DURATION_RE,
};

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

/** True for text that looks like a credential even where a path or plain word is expected. */
function looksSecret(text) {
  return (
    JWT_TEST_RE.test(text) ||
    SECRET_PREFIX_RE.test(text) ||
    UUID_RE.test(text) ||
    text.split(/[\s/:@.,%-]+/).some((part) => part.length >= 20 && /[0-9]/.test(part) && /[A-Za-z]/.test(part))
  );
}

/** Allowlist shared by env files and systemd Environment= values. */
function isSafeEnvValue(val) {
  return (
    SAFE_NUMERIC_RE.test(val) ||
    SAFE_MODE_RE.test(val) ||
    SAFE_HOST_RE.test(val) ||
    (SAFE_LOCAL_PATH_RE.test(val) && !looksSecret(val))
  );
}

/** False for the tail of a wrapped secret, such as `c2VjcmV0==`, that only looks like NAME=value. */
function isEnvAssignment(name, val) {
  return /^[A-Z_][A-Z0-9_]*$/.test(name) && !/^=+$/.test(val) && !looksSecret(name.replaceAll('_', '-'));
}

/** Split like systemd does. Quoted text stays in one word, and an unclosed quote runs to the end. */
function splitWords(text) {
  return text.match(/(?:\\[^]|"(?:\\[^]|[^"\\])*(?:"|$)|'(?:\\[^]|[^'\\])*(?:'|$)|[^\s"'\\]|\\$)+/g) ?? [];
}

/** Return [quote, inner] for a word that is wholly quoted (or was opened and never closed), else ['', word]. */
function unquoteWord(word) {
  const quote = word[0];
  if (quote !== '"' && quote !== "'") return ['', word];
  const inner = word.length > 1 && word.endsWith(quote) ? word.slice(1, -1) : word.slice(1);
  return [quote, inner];
}

function redactEnvironmentValue(body) {
  let redacted = 0;
  const kept = [];
  for (const word of splitWords(body)) {
    const [quote, inner] = unquoteWord(word);
    const match = inner.match(/^([A-Za-z_][A-Za-z0-9_]*)=([^]*)$/);
    if (!match || !isEnvAssignment(match[1], match[2])) {
      redacted += 1; // perhaps the tail of a secret
      continue;
    }
    const [, name, val] = match;
    let shown = val;
    if (SECRET_NAME_RE.test(name)) shown = '';
    else if (val !== '' && !isSafeEnvValue(val)) shown = REDACTED;
    if (shown !== val) redacted += 1;
    kept.push(`${quote}${name}=${shown}${quote}`);
  }
  return { value: kept.join(' '), redacted };
}

function isSafeExecWord(word) {
  return (
    !looksSecret(word) &&
    (/^(?:-[A-Za-z]|--[a-z][a-z0-9-]*|\d{1,5}|\$MAINPID|tunnel|run|\/)$/.test(word) ||
      SAFE_MODE_RE.test(word) ||
      SAFE_HOST_RE.test(word) ||
      SAFE_LOOPBACK_URL_RE.test(word) ||
      SAFE_EXEC_PATH_RE.test(word))
  );
}

/** Keep programs, paths, flags and small numbers. Anything else in a command line is redacted. */
function redactExecValue(body) {
  let redacted = 0;
  let afterSecretName = false;
  const hide = () => {
    redacted += 1;
    return REDACTED;
  };
  const words = splitWords(body).map((word) => {
    const [quote, inner] = unquoteWord(word);
    const isSecretValue = afterSecretName && !/^--[a-z]/.test(inner);
    // Covers `--api-key X`, `-token X` and `Authorization: Bearer X`.
    afterSecretName = SECRET_NAME_RE.test(inner) && !/[=/]/.test(inner);
    if (isSecretValue) return hide();
    const assign = inner.match(/^(--[a-z][a-z0-9-]*|[A-Z_][A-Z0-9_]*)=([^]*)$/);
    if (assign && (assign[1].startsWith('--') || isEnvAssignment(assign[1], assign[2]))) {
      const [, name, val] = assign;
      const safe = val === '' || (!SECRET_NAME_RE.test(name) && isSafeExecWord(val));
      return `${quote}${name}=${safe ? val : hide()}${quote}`;
    }
    return isSafeExecWord(inner) ? word : hide();
  });
  return { value: words.join(' '), redacted };
}

function redactSystemdContent(text) {
  let redacted = 0;
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const outLines = ['# Captured and redacted by capture-live-config.sh (comments dropped; only known-safe settings and values kept).'];
  const isComment = (line) => /^\s*[#;]/.test(line);

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    if (isComment(rawLines[idx])) continue;
    // Join continued lines first, for every directive, so a value on the next line is judged with its name.
    let line = rawLines[idx];
    while (/\\\s*$/.test(line)) {
      line = line.replace(/\s*\\\s*$/, '');
      do idx += 1; while (idx < rawLines.length && isComment(rawLines[idx]));
      if (idx >= rawLines.length) break;
      line += ` ${rawLines[idx].trimStart()}`;
    }
    line = line.trim();
    if (!line || /^\[(?:Unit|Service|Timer|Socket|Install)\]$/.test(line)) {
      outLines.push(line);
      continue;
    }
    const match = line.match(/^([A-Za-z]+)\s*=\s*(.*)$/);
    const [, name, val] = match ?? [];
    let res;
    if (name === 'Environment') {
      res = redactEnvironmentValue(val);
    } else if (match && SAFE_EXEC_DIRECTIVE_RE.test(name)) {
      res = redactExecValue(val);
    } else if (match && SAFE_DIRECTIVE_RE.test(name)) {
      const safe = SAFE_DIRECTIVE_VALUE_RE.test(val) && !looksSecret(val) && !(name === 'Description' && SECRET_NAME_RE.test(val));
      res = safe ? { value: val, redacted: 0 } : { value: REDACTED, redacted: 1 };
    } else {
      redacted += 1;
      outLines.push(`# line ${lineNo} removed: setting not on the safe list`);
      continue;
    }
    redacted += res.redacted;
    outLines.push(`${name}=${res.value}`);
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
    if (!isEnvAssignment(name, rawVal)) continue;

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
    if (isSafeEnvValue(val)) {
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
  const outLines = ['# Captured and redacted by capture-live-config.sh (only known-safe keys and values kept).'];
  let redacted = 0;

  for (const [idx, line] of rawLines.entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Quoted keys, flow maps, block text and any key without a rule never match, so they are removed.
    const match = line.match(/^(\s*(?:-\s+)?)([A-Za-z][A-Za-z0-9-]*)\s*:(?:\s+(.*))?$/);
    const rule = match && Object.hasOwn(CLOUDFLARED_SAFE_KEYS, match[2]) ? CLOUDFLARED_SAFE_KEYS[match[2]] : null;
    if (!rule) {
      redacted += 1;
      outLines.push(`# line ${idx + 1} removed: not on the safe list`);
      continue;
    }
    const [, lead, key] = match;
    const val = (match[3] ?? '').replace(/(?:^|\s+)#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    if (val === '') {
      outLines.push(`${lead}${key}:`);
    } else if (rule.test(val) && !looksSecret(val.replace(TUNNEL_ID_RE, ''))) {
      outLines.push(`${lead}${key}: ${val}`);
    } else {
      redacted += 1;
      outLines.push(`${lead}${key}: ${REDACTED}`);
    }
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

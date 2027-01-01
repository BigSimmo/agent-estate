#!/usr/bin/env node
// Weekly Cloudflare settings export on the PC (JOSA-1295). Runs registry/cloudflare-export.mjs with a read-only token
// read at run time from 1Password. The token lives only in this process and the exporter's environment: it is never
// written to disk, logged, or put on a command line.
// Usage: node run-weekly.mjs [--no-prune]
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const ROOT = path.join(HOME, "Backups", "cloudflare-export");
const LOG = path.join(HOME, "Backups", "cloudflare-export-logs", "weekly.log");
const LAUNCHER = path.join(HOME, "ai-rules-vault", "agentvault", "launch-agentvault.mjs");
const NOTIFY = path.join(HOME, "AppData", "Local", "hermes", "pc-control", "notify-josh.ps1");
const REF = "op://Agent API Keys/Cloudflare - export read-only/credential";
const KEEP = 8;
export const CORE = ["access", "accounts", "dns", "pages", "r2", "workers", "zones"].map((n) => `${n}.json`);
const STAMP = /^\d{8}-\d{4}$/;

export const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};

// Dated export folders beyond the newest `keep`. Real directories directly under root only; links and other names are ignored.
export function pruneList(root, keep = KEEP) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("keep must be a positive integer");
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && STAMP.test(e.name))
    .map((e) => e.name).sort().reverse().slice(keep);
}

export function prune(root, keep = KEEP) {
  const base = fs.realpathSync(root);
  const gone = pruneList(base, keep);
  for (const name of gone) {
    const full = path.join(base, name);
    if (path.dirname(fs.realpathSync(full)) !== base) throw new Error("refusing to prune outside the export folder");
    fs.rmSync(full, { recursive: true });
  }
  return gone;
}

export function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

// A list can come back empty, and a download blank, without any request failing. Such a run must not count as good:
// it would prune an older complete export.
export function checkExport(dir, secrets) {
  const data = {};
  for (const f of CORE) {
    data[f] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (!Array.isArray(data[f])) throw new Error(`${f} is not a list`);
    if (!data[f].length && f !== "pages.json") throw new Error(`${f} is empty`);
  }
  const files = walk(dir);
  for (const f of files) {
    const buf = fs.readFileSync(f);
    if (secrets.some((s) => s && buf.includes(s))) throw new Error("a credential was found in the export output");
  }
  const hasText = (f) => fs.statSync(f).size > 0;
  const code = files.map((f) => ({ f, parts: path.relative(path.join(dir, "workers"), f).split(path.sep) })).filter((x) => x.parts[0] !== "..");
  for (const { name, assetsOnly } of data["workers.json"]) {
    if (assetsOnly === true) continue; // the exporter saw that it has no program
    const found = code.some(({ f, parts }) => (parts.length === 2 ? parts[1] === `${name}.js` : parts[1] === name) && hasText(f));
    if (!found) throw new Error(`no program code was saved for Worker ${name}`);
  }
  const schema = files.some((f) => path.relative(dir, f).startsWith(`d1${path.sep}`) && /CREATE\s/i.test(fs.readFileSync(f, "utf8")));
  if (!schema) throw new Error("no D1 table structure was saved");
  return files.length;
}

export const redact = (text, secrets) =>
  secrets.filter(Boolean).reduce((t, s) => t.split(s).join("<redacted>"), String(text));

// The Credential Manager helper times out when the PC is flat out, so retry before giving up.
export async function retry(fn, { tries = 4, waitMs = 60000 } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries) throw e; }
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function readToken() {
  const { resolveEnv } = await import(pathToFileURL(LAUNCHER).href); // service account from Credential Manager
  let why = "no entry found"; // resolveEnv's warnings never carry the value
  const { env } = resolveEnv({ warn: (m) => { why = m; } });
  if (!env.OP_SERVICE_ACCOUNT_TOKEN) throw new Error(`1Password service account is not available: ${why}`);
  let token = "";
  try {
    token = execFileSync("op", ["read", "--no-newline", REF], {
      env: { ...env, OP_LOAD_DESKTOP_APP_SETTINGS: "false" },
      encoding: "utf8", timeout: 60000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch { /* never forward op output */ }
  if (!token) throw new Error("could not read the Cloudflare export key from 1Password");
  return { token, serviceAccount: env.OP_SERVICE_ACCOUNT_TOKEN };
}

async function main() {
  const secrets = [];
  const log = (m) => {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${redact(m, secrets)}\n`);
  };
  let partial;
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    const name = stamp();
    const final = path.join(ROOT, name);
    if (fs.existsSync(final)) throw new Error(`${name} already exists`);
    const { token, serviceAccount } = await retry(readToken);
    secrets.push(token, serviceAccount);
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: token };
    delete env.OP_SERVICE_ACCOUNT_TOKEN;
    let n = 0;
    // One slow Cloudflare reply fails the whole exporter, so give it three tries, each in its own folder.
    await retry(() => {
      partial = path.join(ROOT, `${name}.partial${++n}`);
      const r = spawnSync(
        process.execPath,
        [path.join(HERE, "cloudflare-export.mjs"), "--out-dir", partial, "--worker-source", "--d1-schema"],
        { env, encoding: "utf8", timeout: 420000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      if (r.status !== 0) {
        const why = `exporter exit ${r.status ?? r.signal}: ${redact(r.stderr, secrets).trim().slice(0, 500)}`;
        log(`TRY ${n} ${why}`);
        throw new Error(why);
      }
    }, { tries: 3, waitMs: 30000 });
    const count = checkExport(partial, secrets);
    fs.renameSync(partial, final);
    log(`OK ${name} files=${count}`);
    // Loaded here, not at the top: a fault or a missing file must not turn a good backup into a failed one.
    try { log(await (await import("./compare-exports.mjs")).reportDifferences(ROOT, name)); } catch (e) { log(`COMPARE FAILED ${e.message}`); }
    const gone = process.argv.includes("--no-prune") ? [] : prune(ROOT);
    if (gone.length) log(`PRUNED ${gone.join(",")}`);
    console.log(`OK ${name} files=${count} pruned=${gone.length}`);
  } catch (e) {
    const msg = redact(e.message, secrets);
    log(`FAIL ${msg}${partial && fs.existsSync(partial) ? ` (left ${path.basename(partial)})` : ""}`);
    console.error(`FAIL ${msg}`);
    if (fs.existsSync(NOTIFY)) {
      spawnSync("powershell", ["-NoProfile", "-File", NOTIFY,
        "AMBER: Weekly Cloudflare settings backup failed. Where: Backups\\cloudflare-export-logs\\weekly.log. What to do: ask an agent to check the log; earlier backups are kept."],
      { timeout: 60000, windowsHide: true });
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

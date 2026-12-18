import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const marker = "// JOSA-413: Claude PC quota refusal";
const anchor = "    if ((proc.exitCode ?? 0) !== 0) {\n";
const imports = `import { parseProviderQuotaClockReset } from "../../services/provider-quota-reset.js";
import { PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../../services/system-recovery-state.js";
`;
const legacyHandler = String.raw`    // JOSA-413: Claude PC quota refusal
    if (agent.name === "claude-cli" &&
        args[0] === "/opt/paperclip/services/paperclip-remote-run.mjs" &&
        proc.exitCode === 75 && !proc.signal) {
        const marker = /^\[claude-cli cooldown\] (unknown|\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*\([A-Za-z0-9_+/.-]{1,64}\))?)$/i
            .exec(String(proc.stdout ?? "").trimEnd().split("\n").at(-1));
        if (marker) {
            const now = new Date();
            const reset = parseProviderQuotaClockReset("resets " + marker[1], now);
            const retryNotBefore = (reset ?? new Date(now.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS)).toISOString();
            return {
                exitCode: proc.exitCode,
                signal: proc.signal,
                timedOut: false,
                errorCode: "provider_quota",
                errorFamily: "provider_quota",
                errorMessage: "Claude CLI usage limit reached; resets at " + retryNotBefore,
                retryNotBefore,
                executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
            };
        }
    }
`;

// Older installations are upgraded only when the complete known handler matches.
const datedHandler = legacyHandler.replace("(unknown|", String.raw`(unknown|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z|`).replace(
  'const reset = parseProviderQuotaClockReset("resets " + marker[1], now);',
  `const dated = marker[1].endsWith("Z");
            const reset = dated ? new Date(marker[1]) : parseProviderQuotaClockReset("resets " + marker[1], now);
            if (dated && (!Number.isFinite(reset.getTime()) || reset.toISOString() !== marker[1] ||
                reset <= now || reset.getTime() - now.getTime() > 8 * 86400_000)) {
                return { exitCode: proc.exitCode, signal: proc.signal, errorMessage: "Invalid or elapsed Claude quota deadline" };
            }`,
);

// Require a real 12- or 24-hour clock even for markers sent by an older PC.
// Keep both previous handlers recognisable for exact, idempotent upgrades.
const handler = datedHandler.replace(
  String.raw`\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*`,
  String.raw`(?:(?:0?[1-9]|1[0-2])(?::[0-5]\d)?[ \t]*(?:am|pm)|(?:[01]?\d|2[0-3])(?::[0-5]\d)?)(?:[ \t]*`,
);

export function patchProcessAdapter(source) {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const normalized = source.replaceAll("\r\n", "\n");
  if (normalized.includes(marker)) {
    if (normalized.startsWith(imports) && normalized.split(marker).length === 2 &&
        normalized.split(anchor).length === 2) {
      if (normalized.includes(handler + anchor)) return source;
      for (const previous of [datedHandler, legacyHandler]) {
        if (normalized.includes(previous + anchor)) {
          return normalized.replace(previous + anchor, handler + anchor).replaceAll("\n", newline);
        }
      }
    }
    throw new Error("Claude quota patch is incomplete");
  }
  if (normalized.split(anchor).length !== 2 || !normalized.includes("Process exited with code")) {
    throw new Error("Unsupported Paperclip process adapter source");
  }
  return (imports + normalized.replace(anchor, handler + anchor)).replaceAll("\n", newline);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode, filename] = process.argv.slice(2);
  if (!["--check", "--apply"].includes(mode) || !filename || process.argv.length !== 4) {
    throw new Error("Usage: node patch-claude-process-quota.mjs --check|--apply <server/dist/adapters/process/execute.js>");
  }
  const original = readFileSync(filename, "utf8");
  const patched = patchProcessAdapter(original);
  if (mode === "--apply" && patched !== original) {
    const temporary = `${filename}.${process.pid}.tmp`;
    writeFileSync(temporary, patched, { flag: "wx", mode: statSync(filename).mode });
    renameSync(temporary, filename);
  }
  const installed = mode === "--apply" || patched === original;
  console.log(installed ? "Claude quota patch installed" : "Claude quota patch absent");
  process.exitCode = installed ? 0 : 1;
}

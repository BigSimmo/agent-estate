#!/usr/bin/env node
/**
 * Ensures @paperclipai/adapter-claude-local dist/server/acp.js classifies
 * provider quota exhaustion (e.g. Claude 5h/weekly usage limits) via
 * isClaudeProviderQuotaError with parity to dist/server/test.js:407-423,
 * instead of returning claude_acp_login_probe_unavailable.
 * Supports --check, --self-test, --apply (default), --target, and --runtime-dir.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  parsePatchCliArgs,
  resolveRuntimeDir,
  runNodeSyntaxCheck,
} from "./patch-common.mjs";

const MARKER = "PAPERCLIP_CLAUDE_ACP_QUOTA_ERROR_PATCH_V1";
const acpTarget = (runtimeDir = resolveRuntimeDir()) =>
  path.join(runtimeDir, "node_modules", "@paperclipai", "adapter-claude-local", "dist", "server", "acp.js");

const TARGET_BLOCK_RE =
  /if\s*\(\(probe\.exitCode\s*\?\?\s*1\)\s*!==\s*0\)\s*\{[\s\S]*?return\s*\[\s*buildAcpLoginProbeUnavailableCheck\(\s*"The Claude login probe did not complete\."\s*,\s*targetIsSandbox\s*\)\s*\]\s*;\s*\}/;

const PATCHED_BLOCK = `if ((probe.exitCode ?? 1) !== 0) {
        /* ${MARKER} */
        if (isClaudeProviderQuotaError({
            parsed: parsedStream.resultJson,
            stdout: probe.stdout,
            stderr: probe.stderr,
        })) {
            logSandboxProbeDiagnostic("Claude ACP login probe hit usage limit", "usage_limited", {
                exitCode: probe.exitCode ?? null,
            });
            return [{
                code: "claude_hello_probe_usage_limited",
                level: "warn",
                message: "Claude hello probe hit the subscription usage limit.",
                hint: "Authentication works; the account's usage window is exhausted. Wait for the limit to reset and re-run Test.",
            }];
        }
        // Keep the raw stderr and stdout out of the Test-result check and the
        // server log. Log only the fixed context, the allowlisted classification,
        // and the safe exit code.
        logSandboxProbeDiagnostic("Claude ACP login probe did not complete", "nonzero_exit", {
            exitCode: probe.exitCode ?? null,
        });
        return [buildAcpLoginProbeUnavailableCheck("The Claude login probe did not complete.", targetIsSandbox)];
    }`;

const { mode, target } = parsePatchCliArgs(process.argv.slice(2), acpTarget);

if (!fs.existsSync(target)) {
  console.log(JSON.stringify({ ok: false, status: "missing", target }));
  process.exit(1);
}

const src = fs.readFileSync(target, "utf8");

if (mode === "check") {
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", target }));
    process.exit(1);
  }
  if (src.includes(MARKER)) {
    console.log(JSON.stringify({ ok: true, status: "patched", target }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: false, status: "unpatched", target }));
  process.exit(1);
}

if (mode === "self-test") {
  const syntax = runNodeSyntaxCheck(target);
  const hasMarker = src.includes(MARKER);
  let quotaClassifierOk = false;
  let acpImportsOk = false;
  try {
    const parsePath = path.join(path.dirname(target), "parse.js");
    const { isClaudeProviderQuotaError } = await import(pathToFileURL(parsePath).href);
    const acpMod = await import(pathToFileURL(target).href);
    acpImportsOk = typeof acpMod.buildClaudeAcpConfig === "function";
    const hit = isClaudeProviderQuotaError({
      parsed: null,
      stdout: "",
      stderr: "You've hit your limit · resets 5pm (UTC)",
    });
    const miss = isClaudeProviderQuotaError({
      parsed: null,
      stdout: "",
      stderr: "random unexpected spawn failure",
    });
    quotaClassifierOk = Boolean(hit) && !miss;
  } catch {
    quotaClassifierOk = false;
  }
  const ok = syntax.ok && hasMarker && acpImportsOk && quotaClassifierOk;
  console.log(JSON.stringify({
    ok,
    status: "self-test",
    target,
    checks: { syntaxOk: syntax.ok, hasMarker, acpImportsOk, quotaClassifierOk },
  }));
  process.exit(ok ? 0 : 1);
}

if (src.includes(MARKER) && runNodeSyntaxCheck(target).ok) {
  console.log(JSON.stringify({ ok: true, status: "patched", target }));
  process.exit(0);
}

if (!TARGET_BLOCK_RE.test(src)) {
  console.log(JSON.stringify({ ok: false, status: "pattern_not_found", target }));
  process.exit(2);
}

const next = src.replace(TARGET_BLOCK_RE, PATCHED_BLOCK);
fs.writeFileSync(target, next, "utf8");
const syntax = runNodeSyntaxCheck(target);
if (!syntax.ok) {
  fs.writeFileSync(target, src, "utf8");
  console.log(JSON.stringify({ ok: false, status: "syntax-error-restored", target }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, status: "applied", target }));

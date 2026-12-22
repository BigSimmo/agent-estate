// Which Codex sandbox an unattended run gets (JOSA-1592).
// Precedence: explicit --sandbox flag (run-codex.mjs) > PAPERCLIP_CODEX_UNSAFE_BYPASS=1 > PAPERCLIP_CODEX_SANDBOX > danger-full-access.
// PAPERCLIP_CODEX_SANDBOX=auto gives read-only to inspection runs and workspace-write to the rest.
export const INSPECTION_WORK_MODES = Object.freeze(["ask", "planning"]);

export function isInspectionRun({ reviewWake = false, workMode = "" } = {}) {
  return Boolean(reviewWake) || INSPECTION_WORK_MODES.includes(String(workMode || ""));
}

export function resolveCodexSandbox({ env = process.env, inspection = false } = {}) {
  if (env.PAPERCLIP_CODEX_UNSAFE_BYPASS === "1") {
    return { label: "unsafe-bypass", sandboxed: false, flags: ["--dangerously-bypass-approvals-and-sandbox"] };
  }
  const asked = env.PAPERCLIP_CODEX_SANDBOX?.trim() || "danger-full-access";
  const mode = asked === "auto" ? (inspection ? "read-only" : "workspace-write") : asked;
  return {
    label: mode,
    sandboxed: mode === "read-only" || mode === "workspace-write",
    flags: ["-c", 'approval_policy="never"', "--sandbox", mode],
  };
}

// Codex API lane (josh, 20 Dec 2026 00:07 AWST: "Run Codex Paperclip jobs on API credits, US$200 cap.").
// RETIRED 20 Dec 2026 ~18:56 AWST (josh: "Just use my codex subscription"): the lanes are OFF. Neither
// PAPERCLIP_CODEX_HOME nor PAPERCLIP_HERMES_API_LANE is set, so no guard check runs and Paperclip uses the
// ChatGPT/Codex subscription. The code stays as the undo path; the spend guard only applies if someone sets
// the env vars again (see pc/scripts/codex-api-spend-guard/README.md).
// When PAPERCLIP_CODEX_HOME is set, Paperclip codex runs use that CODEX_HOME (logged in with the
// org API key) instead of the desktop ChatGPT login in ~/.codex. Every run first reads the spend-guard
// state file written by codex-api-spend-guard; the lane fails closed if the guard is paused, missing,
// unreadable or stale. Unset PAPERCLIP_CODEX_HOME to return to the normal plan.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SPEND_STATE = path.join(os.homedir(), ".paperclip", "codex-api-spend.json");
export const MAX_STATE_AGE_MS = 3 * 60 * 60 * 1000;

export function resolveCodexApiLane({
  env = process.env,
  nowMs = Date.now(),
  readFile = (p) => readFileSync(p, "utf8"),
} = {}) {
  const home = String(env.PAPERCLIP_CODEX_HOME || "").trim();
  if (!home) return { active: false, allowed: true, envPatch: {} };
  const statePath = String(env.PAPERCLIP_CODEX_SPEND_STATE || "").trim() || DEFAULT_SPEND_STATE;
  let state;
  try {
    state = JSON.parse(readFile(statePath));
  } catch {
    return { active: true, allowed: false, reason: "spend_guard_state_unreadable", envPatch: {} };
  }
  const checkedMs = Date.parse(String(state?.checkedAt || ""));
  if (!Number.isFinite(checkedMs) || nowMs - checkedMs > MAX_STATE_AGE_MS) {
    return { active: true, allowed: false, reason: "spend_guard_state_stale", envPatch: {} };
  }
  const spend = Number(state?.spendUsd);
  const cap = Number(state?.capUsd);
  if (!Number.isFinite(spend) || !Number.isFinite(cap) || cap <= 0) {
    return { active: true, allowed: false, reason: "spend_guard_state_invalid", envPatch: {} };
  }
  if (state?.paused === true || spend >= cap) {
    return { active: true, allowed: false, reason: "spend_cap_reached", spendUsd: spend, capUsd: cap, envPatch: {} };
  }
  return { active: true, allowed: true, spendUsd: spend, capUsd: cap, envPatch: { CODEX_HOME: home } };
}

// Hermes Cloud API lane (josh 20 Dec 2026 00:32 AWST: "use hermes on API credits"; US$200 cap).
// When PAPERCLIP_HERMES_API_LANE=1, every Paperclip hermes-cloud dispatch first checks the same
// spend-guard state and is blocked (fail closed) when paused, at the cap, missing, stale or invalid.
export function checkHermesApiSpendGuard({
  env = process.env,
  nowMs = Date.now(),
  readFile = (p) => readFileSync(p, "utf8"),
} = {}) {
  if (String(env.PAPERCLIP_HERMES_API_LANE || "").trim() !== "1") return { active: false, allowed: true };
  const probe = resolveCodexApiLane({
    env: { PAPERCLIP_CODEX_HOME: "hermes-api-lane", PAPERCLIP_CODEX_SPEND_STATE: env.PAPERCLIP_CODEX_SPEND_STATE },
    nowMs,
    readFile,
  });
  return probe.allowed
    ? { active: true, allowed: true, spendUsd: probe.spendUsd, capUsd: probe.capUsd }
    : { active: true, allowed: false, reason: probe.reason };
}

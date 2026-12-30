// F201 model switchboard loader: one file (model-switchboard.json) says which model does which job.
// Precedence (callers keep it): explicit CLI --model flag > existing env override > switchboard file > built-in default.
// Fail-safe: any read/parse/validation problem falls back to BUILT_IN_MODELS with one warning; never throws.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BUILT_IN_MODELS = Object.freeze({
  claude: Object.freeze({ default: "sonnet", light: "haiku", subagent: "haiku" }),
  codex: Object.freeze({ default: "gpt-6.2-sol", light: "gpt-6-luna" }),
  grok: Object.freeze({ default: "grok-4.7-build-fast" }),
});

const ROLES = ["default", "light", "subagent"];

export function defaultSwitchboardPath() {
  return join(dirname(fileURLToPath(import.meta.url)), "model-switchboard.json");
}

// Returns a clean { adapter: { role: model } } map, or throws on invalid shape.
export function validateSwitchboard(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("top level must be an object");
  const adapters = data.adapters;
  if (!adapters || typeof adapters !== "object" || Array.isArray(adapters)) throw new Error('"adapters" must be an object');
  const out = {};
  for (const [name, roles] of Object.entries(adapters)) {
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new Error(`adapter "${name}" must be an object`);
    out[name] = {};
    for (const [role, model] of Object.entries(roles)) {
      if (!ROLES.includes(role)) throw new Error(`adapter "${name}" has unknown role "${role}"`);
      if (typeof model !== "string" || !model.trim()) throw new Error(`adapter "${name}" role "${role}" must be a non-empty string`);
      out[name][role] = model.trim();
    }
  }
  return out;
}

const warnedFiles = new Set();

export function loadSwitchboard({ env = process.env, warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  const file = env.PAPERCLIP_MODEL_SWITCHBOARD?.trim() || defaultSwitchboardPath();
  try {
    return validateSwitchboard(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    if (warnedFiles.has(file)) return null; // one warning per file per process
    warnedFiles.add(file);
    warn(`[model-switchboard] using built-in defaults (${file}): ${err?.message || err}`);
    return null;
  }
}

// Switchboard file value for (adapter, role), else built-in default, else "" (adapter does not pass a model).
export function switchboardModel(adapter, role = "default", opts = {}) {
  const board = opts.board !== undefined ? opts.board : loadSwitchboard(opts);
  return board?.[adapter]?.[role] || BUILT_IN_MODELS[adapter]?.[role] || "";
}

// Routing hook: routine triage uses the light model when the cost ledger says that tier finishes as well.
// Missing ledger or any read error keeps the default role. Never throws.
export function switchboardModelForTask(adapter, { title, kind, ledgerSummary } = {}, opts = {}) {
  const triage = kind === "triage" || /\b(triage|review|status|hygiene|digest|brief)\b/i.test(String(title ?? ""));
  let role = "default";
  if (triage && Array.isArray(ledgerSummary)) {
    const light = ledgerSummary.find((r) => r.kind === "triage" && r.tier === "light");
    const base = ledgerSummary.find((r) => r.kind === "triage" && r.tier === "default");
    if (light && light.runs >= 5 && (!base || light.doneRate + 0.05 >= (base.doneRate ?? 0))) role = "light";
  }
  return switchboardModel(adapter, role, opts);
}

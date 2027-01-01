// The Codex Supermemory plugin names a memory space after the run folder, so a job folder with no Git remote
// (JOSA-1234) makes a new space every time. Those jobs share the existing agents space instead.
// Only the space name changes: what may be saved is still decided by the plugin's own privacy policy.
import { spawnSync } from "node:child_process";
import path from "node:path";

export const AGENT_SPACE = "codex_continuity";
const JOB_FOLDER = /^josa[-_ ]?\d+(?:$|[^a-z0-9])/i;
// These keep their own memory, so their jobs are never sent to the shared space.
const ISOLATED = /psych|clinic|ward|bed[\s_-]*chart|caring|communication|health|patient|personal|private/i;

function remoteOf(cwd) {
  const r = spawnSync("git", ["-C", cwd, "remote"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (r.error || r.signal) return "unknown"; // can't tell: leave the plugin's own choice alone
  return r.status === 0 ? r.stdout.trim() : "";
}

/** Extra environment for a Codex run: {} unless this is an unlinked job folder. */
export function codexMemorySpaceEnv({ cwd, projectName = "", env = process.env, remote = remoteOf }) {
  if (env.SUPERMEMORY_REPO_TAG || !cwd) return {};
  const folder = path.win32.basename(cwd);
  if (!JOB_FOLDER.test(folder) || ISOLATED.test(`${folder} ${projectName} ${env.PAPERCLIP_PROJECT_NAME || ""}`) || remote(cwd)) return {};
  return { SUPERMEMORY_REPO_TAG: AGENT_SPACE };
}

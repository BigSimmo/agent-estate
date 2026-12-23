// Git and GitHub for a sandboxed Codex job (JOSA-1592).
//
// The Codex sandbox keeps .git read-only and the network off, so a sandboxed job cannot commit, push or use GitHub.
// Codex starts MCP servers outside its sandbox, so codex-github-mcp.mjs offers the few operations below instead.
// They use the git and gh sign-ins this Windows account already has. No key is read, copied or passed to the job.
//
// Everything in a job's checkout can be written by the job, so nothing in it is trusted here:
//  - the Git folder comes from this module's own record, never from the checkout's .git file;
//  - git and gh are run by absolute path, never found in the checkout;
//  - repository hooks run inside the Codex sandbox, and a failing, removed or locally changed hook stops the commit or push;
//  - staged content passes the secret and patient filter, and high-risk paths (workflows, hooks, guard files) are refused;
//  - comments and pull request text cannot carry review, approval or risk markers, and go only to the job's own pull request;
//  - no operation here writes files into the checkout after it is created.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const OWNER = "BigSimmo";
export const DEFAULT_ROOT = "D:\\Worktrees\\codex-jobs";
export const BRANCH_PREFIX = "codex/";
const HOOKS = ["pre-commit", "commit-msg", "pre-push"];
const MAX_REPOS = 4;
const MAX_OUTPUT = 60_000;
const REPO_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "submodule.recurse=false"];
const READ_AREAS = "pulls|issues|commits|compare|contents|branches|git|actions/runs|actions/jobs|check-runs|check-suites|statuses|releases|tags|labels";
const READ_RE = new RegExp(`^repos/${OWNER}/[A-Za-z0-9._-]+(?:/(?:${READ_AREAS})(?:/[A-Za-z0-9._~%@:+,/-]*)?)?(?:\\?[A-Za-z0-9._~%@:+,=&/-]*)?$`, "i");
// Lines the review gates read as verdicts or approvals (see tools/guard-review). A job may not write any of them,
// anywhere in a comment, title or description, because everything it posts goes out under the trusted login.
const MARKERS = [
  /^[\s>*_`#+-]*REVIEW(?:ER)?\s*:/im, /\bREVIEW(?:ER)?\s*:\s*(?:APPROVE|CHANGES|REQUEST|REJECT)/i,
  /\bOWNER[\s_-]*OVERRIDE\b/i, /\bJOSH[\s_-]*WORDS\b/i, /\bMUST[\s_-]*FIX[\s_-]*CLOSED\b/i, /\bSELF[\s_-]*REVIEW\b/i,
  /\bAUTHOR[\s_-]*AGENT\s*:/i, /^[\s>*_`#+-]*RISK\s*:/im, /\bREQUEST[\s_-]*CHANGES\b/i,
];
// Always refused in a commit, whatever the repository's own list says. The repository's guard-review list is added to it.
const BASE_RISK = { prefixes: [".github/workflows/", ".githooks/", ".husky/"], basenames: ["agents.md", "claude.md", "gemini.md", "codeowners"] };
const RISK_CONFIGS = ["tools/guard-review/guard-review.config.json", "scripts/guard-review/guard-review.config.json"];
const ACCEPT = { json: "application/vnd.github+json", diff: "application/vnd.github.diff", raw: "application/vnd.github.raw+json" };

export class Refused extends Error {}

/**
 * Text as a reader (or the review gate, which drops \r) sees it: width tricks folded, tabs and other spaces made plain
 * spaces, line and paragraph separators made newlines, and every other control or format character (\r, NUL,
 * zero-width) removed, so "REV\rIEW:" or a NUL-interleaved token reads as one word.
 */
export function plainText(text) {
  return String(text ?? "").normalize("NFKC")
    .replace(/[\u2028\u2029\u0085]/g, "\n").replace(/[\t\v\f\p{Zs}]/gu, " ").replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "");
}

/** The review or approval marker a text carries, after plainText, or "". */
export function reviewMarker(text) {
  const plain = plainText(text);
  return MARKERS.find((re) => re.test(plain))?.source || "";
}

const tokensOf = (low) => low.replace(/_/g, "-").split(/[/.-]+/).filter(Boolean);
const hasPhrase = (tokens, phrase) => {
  const want = tokensOf(phrase.toLowerCase());
  return want.length > 0 && tokens.some((_, i) => want.every((w, j) => tokens[i + j] === w));
};
/** Paths a job may not commit: the built-in list plus a guard-review config (same whole-token matching as guard-review). */
export function riskyPaths(files, config = {}) {
  const list = (key) => [...(BASE_RISK[key] || []), ...(Array.isArray(config[key]) ? config[key] : [])].map((v) => String(v).toLowerCase());
  const prefixes = [...list("prefixes"), ...list("topPrefixes")];
  const exact = new Set([...list("paths"), ...list("topPaths")]);
  const basenames = new Set(list("basenames"));
  const words = [...list("words"), ...list("topWords"), ...list("topCodeWords")];
  const segments = new Set(list("topSegments"));
  return files.filter((file) => {
    const low = String(file).toLowerCase();
    const base = low.split("/").pop();
    const tokens = tokensOf(low);
    return exact.has(low) || basenames.has(base) || prefixes.some((p) => low.startsWith(p))
      || words.some((w) => hasPhrase(tokens, w)) || tokens.some((t) => segments.has(t))
      || (config.phiBasenameWord === true && /(^|[^a-z])phi([^a-z]|$)/.test(base));
  });
}

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** First match on PATH, absolute entries only, skipping anything under `avoid`. */
export function findProgram(name, { env = process.env, avoid = [], windows = process.platform === "win32" } = {}) {
  for (const dir of String(env.PATH || env.Path || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir) || avoid.some((root) => inside(path.resolve(dir), path.resolve(root)))) continue;
    const full = path.join(dir, windows ? `${name}.exe` : name);
    if (existsSync(full)) return full;
  }
  return "";
}

export function repoFromUrl(url) {
  const m = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(String(url || "").trim());
  return m && m[1].toLowerCase() === OWNER.toLowerCase() && REPO_RE.test(m[2].toLowerCase()) ? m[2].toLowerCase() : "";
}

/** The project's own repository first, then the BigSimmo repositories the task text names. */
export function jobRepos({ projectUrl = "", text = "" } = {}) {
  const named = [...String(text).matchAll(/\bBigSimmo\/([A-Za-z0-9._-]+)/gi)]
    .map((m) => m[1].toLowerCase().replace(/(?:\.git)?[.]*$/, ""))
    .filter((r) => REPO_RE.test(r));
  return [...new Set([repoFromUrl(projectUrl), ...named].filter(Boolean))].slice(0, MAX_REPOS);
}

export function jobKey(value) {
  const key = String(value || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  if (!key) throw new Refused("The job has no usable identifier.");
  return key;
}

function cleanEnv(env = process.env) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)));
  return { ...out, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GH_PROMPT_DISABLED: "1" };
}

export function run(program, args, { cwd, env = {}, input, timeout = 300_000, ok = [0] } = {}) {
  const res = spawnSync(program, args, {
    cwd, env: { ...cleanEnv(), ...env }, input, timeout, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw new Refused(`${path.basename(program)} did not finish: ${res.error.message}`);
  if (!ok.includes(res.status)) {
    throw new Refused(`${path.basename(program)} ${args.find((a) => /^[a-z]/.test(a) && !a.includes("=")) || ""} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim().slice(0, 4000)}`);
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

const cacheDir = (root, repo) => path.join(root, "repos", `${repo}.git`);

function fetchAll(git, dir) {
  const args = [...GIT_SAFE, "--git-dir", dir, "fetch", "--prune", "--no-recurse-submodules", "origin"];
  try {
    run(git, args);
  } catch {
    run(git, args); // Two jobs fetching at once can collide on a ref lock.
  }
  const head = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(run(git, ["--git-dir", dir, "ls-remote", "--symref", "origin", "HEAD"]).stdout);
  if (!head) throw new Refused("GitHub did not report a default branch.");
  return head[1];
}

/**
 * Where Git would look for hooks in `from` (the project folder, or the store for other repositories), local and
 * global settings included. A folder inside the project becomes relative, so the job's own copy is the one checked.
 */
function hookFolders({ git, from, project = "" }) {
  const shown = run(git, [...from, "rev-parse", "--git-path", "hooks"]).stdout.trim();
  const full = path.resolve(project || path.sep, shown);
  let dir = full;
  if (project) {
    const top = path.resolve(run(git, [...from, "rev-parse", "--show-toplevel"]).stdout.trim());
    const rel = path.relative(top, existsSync(full) ? realpathSync(full) : full).replace(/\\/g, "/");
    if (inside(path.resolve(top, rel), top) && rel.split("/")[0] !== ".git") dir = rel;
  }
  const set = { dir, needed: HOOKS.filter((name) => existsSync(path.join(full, name))) };
  return set.dir === ".githooks" ? [set] : [set, { dir: ".githooks", needed: [] }];
}

/**
 * Create or reopen this job's own checkout of `repo` on branch codex/<key>.
 * Checkouts are never removed here: a later run of the same task carries on in the same one.
 */
export function openJobRepo({ root, key, repo, git, project = "", remoteBase = `https://github.com/${OWNER}/` }) {
  if (!REPO_RE.test(repo)) throw new Refused("Unknown repository name.");
  const cache = cacheDir(root, repo);
  const url = `${remoteBase}${repo}.git`;
  if (!existsSync(cache)) {
    mkdirSync(path.dirname(cache), { recursive: true });
    const temp = `${cache}.${process.pid}.new`;
    try {
      run(git, ["init", "--quiet", "--bare", temp]);
      run(git, ["--git-dir", temp, "remote", "add", "origin", url]);
      fetchAll(git, temp);
      if (!existsSync(cache)) renameSync(temp, cache);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const defaultBranch = fetchAll(git, cache);
  const branch = `${BRANCH_PREFIX}${key}`;
  const dir = path.join(root, "jobs", key, repo);
  // No hooks while the helper itself checks out files: a relative core.hooksPath in global settings would otherwise
  // run the checkout's own post-checkout hook outside the sandbox.
  const base = [...GIT_SAFE, "-c", `core.hooksPath=${path.join(cache, "no-hooks")}`, "--git-dir", cache];
  if (!existsSync(dir)) {
    mkdirSync(path.dirname(dir), { recursive: true });
    const has = (ref) => run(git, [...base, "show-ref", "--verify", "--quiet", ref], { ok: [0, 1] }).status === 0;
    const from = has(`refs/remotes/origin/${branch}`) ? `refs/remotes/origin/${branch}` : `refs/remotes/origin/${defaultBranch}`;
    run(git, [...base, "worktree", "prune"]);
    run(git, [...base, "worktree", "add", "--quiet", "--no-track", ...(has(`refs/heads/${branch}`) ? [dir, branch] : ["-b", branch, dir, from])]);
  }
  const gitDir = findWorktreeGitDir({ git, cache, dir, branch });
  const hooks = hookFolders({ git, project, from: project ? ["-C", project] : ["--git-dir", cache] });
  return { repo, dir: realpathSync(dir), cache, gitDir, branch, defaultBranch, url, hooks };
}

// The store's own record says which Git folder belongs to the checkout. The checkout's .git file is not consulted.
function findWorktreeGitDir({ git, cache, dir, branch }) {
  const store = path.join(cache, "worktrees");
  const want = path.join(realpathSync(dir), ".git");
  const gitDir = (existsSync(store) ? readdirSync(store) : []).map((name) => path.join(store, name)).find((at) => {
    const file = path.join(at, "gitdir");
    if (!existsSync(file)) return false;
    const recorded = path.resolve(at, readFileSync(file, "utf8").trim());
    return existsSync(path.dirname(recorded)) && path.relative(path.join(realpathSync(path.dirname(recorded)), ".git"), want) === "";
  });
  if (!gitDir) throw new Refused("The job folder is not a checkout this helper made.");
  if (run(git, ["--git-dir", gitDir, "symbolic-ref", "--quiet", "HEAD"], { ok: [0, 1] }).stdout.trim() !== `refs/heads/${branch}`) {
    throw new Refused("The job folder is on an unexpected branch.");
  }
  return gitDir;
}

/** The operations themselves. `job` is the object the wrapper passes: see codexGithubJob in this file. */
export function createGithubJob(job, { frozen, sensitive }) {
  const repos = new Map(job.repos.map((r) => [r.repo, r]));
  const pick = (name) => {
    const repo = repos.get(String(name || "").toLowerCase().replace(/^bigsimmo\//, "")) || (!name && repos.size === 1 ? job.repos[0] : null);
    if (!repo) throw new Refused(`This job can only change: ${[...repos.keys()].join(", ") || "no repository"}.`);
    return repo;
  };
  const gitIn = (r, args, opts = {}) => run(job.git, [...GIT_SAFE, "-c", `core.hooksPath=${path.join(r.gitDir, "no-hooks")}`, ...args], {
    ...opts, cwd: r.dir, env: { GIT_DIR: r.gitDir, GIT_WORK_TREE: r.dir, ...opts.env },
  });
  const gh = (args, body) => run(job.gh, ["api", ...args, ...(body ? ["--input", "-"] : [])], {
    cwd: job.root, input: body ? JSON.stringify(body) : undefined,
  }).stdout;
  const noMarkers = (...texts) => {
    for (const text of texts) {
      if (reviewMarker(text)) throw new Refused("Text refused: a job cannot post review, approval, override or risk lines. Reword it without them.");
    }
  };
  // The repository's own guard-review list, from its default branch on GitHub, never from the checkout.
  const riskConfig = (r) => {
    for (const file of RISK_CONFIGS) {
      const got = gitIn(r, ["cat-file", "blob", `refs/remotes/origin/${r.defaultBranch}:${file}`], { ok: [0, 128] });
      if (got.status !== 0) continue;
      try { return JSON.parse(got.stdout); } catch { throw new Refused(`The repository's ${file} could not be read, so nothing is committed.`); }
    }
    return {};
  };
  const checkStaged = (r) => {
    const names = gitIn(r, ["diff", "--cached", "--name-only", "--no-renames", "-z"]).stdout.split("\0").filter(Boolean);
    const risky = riskyPaths(names, riskConfig(r));
    if (risky.length) throw new Refused(`A job cannot commit high-risk files (workflows, hooks, guard, patient-filter or secret files): ${risky.join(", ")}`);
    const patch = gitIn(r, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--text", "--no-renames", "--no-color", "-U0"]).stdout;
    const added = [];
    let inHunk = false;
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@")) inHunk = true;
      else if (inHunk && line.startsWith("+")) added.push(line.slice(1));
    }
    for (const text of [names.join("\n"), added.join("\n"), plainText(names.join("\n")), plainText(added.join("\n"))]) {
      const check = sensitive(text);
      if (check?.blocked !== false) throw new Refused(`A staged change is blocked by the secret and patient filter (${check?.reason || "unknown"}).`);
    }
  };
  const ownPull = (r, n) => {
    const pull = JSON.parse(gh(["--method", "GET", `${api(r)}/pulls/${number(n)}`]));
    if (pull.head?.ref !== r.branch || pull.head?.repo?.full_name?.toLowerCase() !== `${OWNER}/${r.repo}`.toLowerCase()) {
      throw new Refused("That pull request is not from this job's branch.");
    }
    return pull;
  };
  const beforeWrite = (...texts) => {
    const stop = frozen();
    if (stop?.frozen !== false) throw new Refused(`Emergency stop is on or could not be checked (${stop?.reason || "unknown"}).`);
    for (const text of texts) {
      const check = sensitive(text);
      if (check?.blocked !== false) throw new Refused(`Text blocked by the secret and patient filter (${check?.reason || "unknown"}).`);
    }
  };
  const worker = () => {
    if (job.mode !== "workspace-write") throw new Refused("This is an inspection job. It cannot change a repository.");
  };
  const onOwnBranch = (r) => {
    const head = gitIn(r, ["symbolic-ref", "--quiet", "HEAD"], { ok: [0, 1] }).stdout.trim();
    if (head !== `refs/heads/${r.branch}` || !r.branch.startsWith(BRANCH_PREFIX) || r.branch === r.defaultBranch) {
      throw new Refused("The checkout is not on this job's own branch.");
    }
    if (gitIn(r, ["config", "--get-all", "remote.origin.url"]).stdout.trim() !== r.url) throw new Refused("The repository address has changed.");
  };

  function hook(r, name, args = [], stdin = "") {
    for (const { dir, needed } of r.hooks) {
      const file = path.resolve(r.dir, dir, name);
      const present = existsSync(file);
      const spec = `refs/remotes/origin/${r.defaultBranch}:${dir}/${name}`;
      const shipped = !path.isAbsolute(dir) && gitIn(r, ["cat-file", "-e", spec], { ok: [0, 1, 128] }).status === 0;
      if (!present && (shipped || needed.includes(name))) throw new Refused(`The repository's ${name} check is missing from the checkout.`);
      if (!present) continue;
      // A hook inside the checkout can be rewritten by the job, so it must be the default branch's copy, byte for byte.
      if (!path.isAbsolute(dir) && !sameAsDefault(r, file, spec, shipped)) {
        throw new Refused(`The repository's ${name} check differs from ${r.defaultBranch}. Restore it; a job cannot change its checks.`);
      }
      runHook(r, dir, name, args, stdin); // Git reports a hook it would skip (not executable) as an error here.
    }
  }

  function sameAsDefault(r, file, spec, shipped) {
    if (!shipped) return false;
    const stat = lstatSync(file);
    if (!stat.isFile()) return false;
    const lf = (b) => b.toString("latin1").replace(/\r\n/g, "\n");
    const want = spawnSync(job.git, [...GIT_SAFE, "--git-dir", r.gitDir, "cat-file", "blob", spec], { env: cleanEnv(), windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (want.status !== 0 || lf(want.stdout) !== lf(readFileSync(file))) return false;
    if (process.platform === "win32") return true;
    const mode = /^(\d{6}) /.exec(gitIn(r, ["ls-tree", `refs/remotes/origin/${r.defaultBranch}`, "--", spec.slice(spec.indexOf(":") + 1)]).stdout)?.[1];
    return mode === (stat.mode & 0o111 ? "100755" : "100644");
  }

  function runHook(r, hooks, name, args, stdin) {
    const input = path.join(r.gitDir, "hook-input");
    writeFileSync(input, stdin);
    try {
      run(process.execPath, [job.codexJs, "sandbox", "-c", 'sandbox_mode="workspace-write"', "--",
        job.git, "-c", `core.hooksPath=${hooks}`, "hook", "run", `--to-stdin=${input}`, name, "--", ...args],
      { cwd: r.dir, timeout: 540_000 });
    } catch (error) {
      throw new Refused(`The repository's ${name} check did not pass. ${error.message}`);
    }
  }

  function safePath(r, file) {
    const rel = String(file || "").replace(/\\/g, "/");
    if (!rel || path.isAbsolute(rel) || /^[a-z]:/i.test(rel) || /[\0*?\[]/.test(rel) || rel.startsWith(":")) throw new Refused(`Name each file exactly: ${rel || "(empty)"}`);
    const parts = rel.split("/");
    if (parts.some((p) => !p || p === "." || p === ".." || /^\.git$/i.test(p.replace(/[. ]+$/, "")))) throw new Refused(`Path not allowed: ${rel}`);
    let at = r.dir;
    for (const part of parts.slice(0, -1)) {
      at = path.join(at, part);
      if (!existsSync(at)) break; // Deleted folder: git records the deletion.
      if (path.relative(realpathSync(at), at) !== "") throw new Refused(`Path goes through a link: ${rel}`);
      if (existsSync(path.join(at, ".git"))) throw new Refused(`Path is inside another repository: ${rel}`);
    }
    const full = path.join(r.dir, rel);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Refused(`Path is a link: ${rel}`);
    if (stat && !stat.isFile()) throw new Refused(`Name files, not folders: ${rel}`);
    // A Windows junction or other reparse point can pass the checks above; the resolved path must be the named one.
    if (stat && path.relative(realpathSync(full), full) !== "") throw new Refused(`Path goes through a link: ${rel}`);
    return rel;
  }

  const api = (r) => `repos/${OWNER}/${r.repo}`;
  const number = (n) => {
    if (!Number.isInteger(n) || n < 1) throw new Refused("A pull request or issue number is needed.");
    return n;
  };
  const brief = (json) => {
    const v = JSON.parse(json);
    return JSON.stringify({ number: v.number, url: v.html_url, state: v.state, draft: v.draft, head: v.head?.sha });
  };

  return {
    fetch({ repo } = {}) {
      const r = pick(repo);
      r.defaultBranch = fetchAll(job.git, r.cache);
      return `Fetched ${r.repo}. Default branch: ${r.defaultBranch}. Your branch: ${r.branch}.`;
    },
    commit({ repo, message, files } = {}) {
      worker();
      const r = pick(repo);
      const text = String(message || "").trim();
      if (!text) throw new Refused("A commit message is needed.");
      if (!Array.isArray(files) || !files.length) throw new Refused("Name the files to commit.");
      beforeWrite(text);
      onOwnBranch(r);
      const names = files.map((f) => safePath(r, f));
      gitIn(r, ["reset", "--quiet", "--mixed"]);
      const messageFile = path.join(r.gitDir, "commit-message");
      try {
        gitIn(r, ["--literal-pathspecs", "add", "-A", "--", ...names]);
        if (gitIn(r, ["diff", "--cached", "--quiet", "--no-ext-diff"], { ok: [0, 1] }).status === 0) throw new Refused("Those files have no changes to commit.");
        checkStaged(r);
        writeFileSync(messageFile, `${text}\n`);
        hook(r, "pre-commit");
        hook(r, "commit-msg", [messageFile]);
        beforeWrite();
        gitIn(r, ["commit", "--quiet", "--cleanup=whitespace", "-F", messageFile]);
      } catch (error) {
        gitIn(r, ["reset", "--quiet", "--mixed"]);
        throw error;
      }
      return `Committed ${gitIn(r, ["rev-parse", "HEAD"]).stdout.trim()} on ${r.branch}.`;
    },
    push({ repo } = {}) {
      worker();
      const r = pick(repo);
      beforeWrite();
      onOwnBranch(r);
      const sha = gitIn(r, ["rev-parse", "HEAD"]).stdout.trim();
      if (gitIn(r, ["merge-base", "--is-ancestor", sha, `refs/remotes/origin/${r.defaultBranch}`], { ok: [0, 1] }).status === 0) {
        throw new Refused("There is no new commit to push.");
      }
      const ref = `refs/heads/${r.branch}`;
      const remote = gitIn(r, ["ls-remote", "origin", ref]).stdout.split(/\s/)[0] || "0".repeat(sha.length);
      if (remote === sha) return `Already pushed: ${r.branch} at ${sha}.`;
      hook(r, "pre-push", ["origin", r.url], `${ref} ${sha} ${ref} ${remote}\n`);
      beforeWrite();
      gitIn(r, ["push", "--no-follow-tags", "--recurse-submodules=no", "origin", `${sha}:${ref}`]);
      return `Pushed ${r.branch} at ${sha}.`;
    },
    open_pull_request({ repo, title, body, draft = false } = {}) {
      worker();
      const r = pick(repo);
      noMarkers(title, body);
      beforeWrite(title, body);
      onOwnBranch(r);
      return brief(gh(["--method", "POST", `${api(r)}/pulls`], {
        title: String(title || ""), body: String(body || ""), head: r.branch, base: r.defaultBranch, draft: draft === true,
      }));
    },
    update_pull_request({ repo, number: n, title, body } = {}) {
      worker();
      const r = pick(repo);
      noMarkers(title, body);
      beforeWrite(title, body);
      const at = `${api(r)}/pulls/${number(n)}`;
      ownPull(r, n);
      return brief(gh(["--method", "PATCH", at], {
        ...(title === undefined ? {} : { title: String(title) }), ...(body === undefined ? {} : { body: String(body) }),
      }));
    },
    comment({ repo, number: n, body } = {}) {
      const r = pick(repo);
      if (!String(body || "").trim()) throw new Refused("The comment is empty.");
      noMarkers(body);
      beforeWrite(body);
      ownPull(r, n); // Only this job's own pull request: never a review or note on someone else's work.
      const made = JSON.parse(gh(["--method", "POST", `${api(r)}/issues/${number(n)}/comments`], { body: String(body) }));
      return `Commented: ${made.html_url}`;
    },
    github_read({ path: at, format = "json" } = {}) {
      const target = String(at || "").replace(/^\//, "");
      let plain;
      try { plain = decodeURIComponent(target); } catch { plain = ".."; }
      if (!READ_RE.test(target) || plain.split(/[/?&=]/).includes("..") || !Object.hasOwn(ACCEPT, format)) {
        throw new Refused(`Only reads under repos/${OWNER}/<repository>/ are available.`);
      }
      const named = /^repos\/[^/]+\/([^/?]+)/i.exec(target)[1].toLowerCase();
      if (!repos.has(named)) throw new Refused(`This job can only read: ${[...repos.keys()].join(", ") || "no repository"}.`);
      const out = gh(["--method", "GET", "-H", `Accept: ${ACCEPT[format]}`, target]);
      return out.length > MAX_OUTPUT ? `${out.slice(0, MAX_OUTPUT)}\n[cut at ${MAX_OUTPUT} of ${out.length} characters; ask for a smaller page]` : out;
    },
  };
}

/** Prepare the job's checkouts and the Codex arguments that attach the helper. Used by run-codex.mjs. */
export function codexGithubJob({
  key, mode, projectCwd, text, codexJs, helper, root = process.env.PAPERCLIP_CODEX_JOBS_ROOT?.trim() || DEFAULT_ROOT, nodeExe = process.execPath, remoteBase, git, gh,
}) {
  const avoid = [root, projectCwd].filter(Boolean);
  git ||= findProgram("git", { avoid });
  gh ||= findProgram("gh", { avoid });
  if (!git || !gh) throw new Refused("git or gh is not installed for this account.");
  const projectUrl = projectCwd && existsSync(projectCwd)
    ? run(git, ["-C", projectCwd, "config", "--get", "remote.origin.url"], { ok: [0, 1, 128] }).stdout : "";
  const wanted = jobRepos({ projectUrl, text });
  const repos = [], skipped = [];
  mkdirSync(root, { recursive: true });
  for (const repo of wanted) {
    try {
      repos.push(openJobRepo({ root, key: jobKey(key), repo, git, remoteBase, project: repoFromUrl(projectUrl) === repo ? projectCwd : "" }));
    } catch (error) {
      if (repoFromUrl(projectUrl) === repo) throw error;
      skipped.push(repo);
    }
  }
  const config = Buffer.from(JSON.stringify({ root, mode, git, gh, codexJs, repos })).toString("base64url");
  const slash = (p) => p.replace(/\\/g, "/");
  const args = [
    "-c", `mcp_servers.github_job.command=${JSON.stringify(slash(nodeExe))}`,
    "-c", `mcp_servers.github_job.args=${JSON.stringify([slash(helper), config])}`,
    "-c", 'mcp_servers.github_job.default_tools_approval_mode="approve"',
    "-c", "mcp_servers.github_job.required=true",
    "-c", 'mcp_servers.github_job.env_vars=["HERMES_FREEZE_DIR","PAPERCLIP_ESTOP_FILE"]',
    "-c", "mcp_servers.github_job.startup_timeout_sec=60",
    "-c", "mcp_servers.github_job.tool_timeout_sec=1200",
    ...(mode === "workspace-write" ? repos.slice(1).flatMap((r) => ["--add-dir", r.dir]) : []),
  ];
  const notes = [
    "[Sandboxed job] Commands you run cannot write to .git or use the network. For Git and GitHub, use the github_job tools: fetch, commit, push, open_pull_request, update_pull_request, comment and github_read. git status, diff, log and show still work as commands.",
    ...repos.map((r) => `Your own checkout of ${OWNER}/${r.repo} is ${r.dir}, on branch ${r.branch}. Pull requests go to ${r.defaultBranch}.`),
    ...(skipped.length ? [`Not available to this job: ${skipped.join(", ")}.`] : []),
    ...(mode === "read-only" ? ["This is an inspection job: you can read and comment, not change files."] : []),
    "If the task needs anything the sandbox blocks, say so in your result instead of working around it.",
  ].join("\n");
  return { args, cwd: repos[0]?.dir || projectCwd, notes, repos, skipped };
}

#!/usr/bin/env python3
"""F168: one browser profile per agent (no shared sign-ins between agents).

Pure policy helpers, stdlib only. This module never reads, writes or prints
passwords, cookies or tokens. Sign-ins still arrive only through the existing
agentvault route (find_login -> run -> bu-session fill-login, or the Browser Use
Cloud `_1password` plugin); nothing here loosens any agentvault refusal.

Two kinds of per-agent profile:
  * cloud profile NAME  `josh-agent-<agent-id>` (Browser Use Cloud keeps the cookies).
  * local profile DIRECTORY under BU_AGENT_PROFILE_ROOT (for the PC agent browser rung).

Compatibility switch (default ON): BU_AGENT_PROFILE_COMPAT_SHARED
  "1" (default)  no agent id -> old behaviour (shared `josh-shared`). A valid agent id
                 still gets its own profile.
  "0"            no agent id -> refuse. Flip to "0" once every agent launcher passes
                 BU_AGENT_ID (or --agent-id); see agent-browser-profiles.md.
"""
import os
import pathlib
import re
import sys

AGENT_ID_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?")
CLOUD_PROFILE_PREFIX = "josh-agent-"
SHARED_PROFILE_NAME = "josh-shared"
ENV_AGENT_ID = "BU_AGENT_ID"
ENV_COMPAT = "BU_AGENT_PROFILE_COMPAT_SHARED"
ENV_ROOT = "BU_AGENT_PROFILE_ROOT"
# ids that would collide with shared / throwaway profiles
RESERVED_IDS = frozenset({"shared", "josh-shared", "ephemeral-clean", "default", "chrome", "edge", "user"})
# path fragments of a person's own browser profile; a configured root may never sit under them
_USER_BROWSER_MARKERS = (
    "google/chrome", "microsoft/edge", "chromium", "bravesoftware", "opera software", "mozilla/firefox",
    "user data",
)


class AgentProfileError(ValueError):
    """Refusal: unsafe or missing agent id, or unsafe profile root."""


def validate_agent_id(agent_id):
    if not isinstance(agent_id, str):
        raise AgentProfileError("agent id must be a string")
    aid = agent_id.strip()
    if not AGENT_ID_RE.fullmatch(aid):
        raise AgentProfileError("agent id must be 1-40 chars of a-z, 0-9 and '-', starting and ending alphanumeric")
    if "--" in aid or aid in RESERVED_IDS:
        raise AgentProfileError("agent id is reserved or malformed")
    return aid


def compat_shared_enabled(env=None):
    env = os.environ if env is None else env
    return (env.get(ENV_COMPAT, "1").strip().lower() not in ("0", "false", "no", "off"))


def cloud_profile_name(agent_id):
    return CLOUD_PROFILE_PREFIX + validate_agent_id(agent_id)


def resolve_agent_id(explicit=None, env=None):
    """Explicit --agent-id wins, then BU_AGENT_ID. Returns validated id or None if unset."""
    env = os.environ if env is None else env
    raw = explicit if explicit not in (None, "") else env.get(ENV_AGENT_ID)
    if raw in (None, "") or not str(raw).strip():
        return None
    return validate_agent_id(str(raw))


def cloud_profile_decision(explicit=None, env=None):
    """-> ("agent", <profile name>, <agent id>) or ("shared", "josh-shared", None). Raises AgentProfileError to refuse."""
    env = os.environ if env is None else env
    aid = resolve_agent_id(explicit, env)
    if aid:
        return ("agent", CLOUD_PROFILE_PREFIX + aid, aid)
    if compat_shared_enabled(env):
        return ("shared", SHARED_PROFILE_NAME, None)
    raise AgentProfileError(
        f"no agent id: set {ENV_AGENT_ID} (or --agent-id). Shared-profile compatibility is off ({ENV_COMPAT}=0).")


def default_root(env=None):
    env = os.environ if env is None else env
    configured = env.get(ENV_ROOT)
    if configured:
        return pathlib.Path(configured)
    return pathlib.Path.home() / ".config" / "browser-harness" / "agent-profiles"


def _check_root(root):
    root = pathlib.Path(root)
    if not root.is_absolute():
        raise AgentProfileError("profile root must be an absolute path")
    low = root.resolve().as_posix().lower()
    if any(m in low for m in _USER_BROWSER_MARKERS):
        raise AgentProfileError("profile root must not be inside a person's own browser profile")
    return root.resolve()


def local_profile_dir(agent_id, root=None, env=None, create=False):
    """Absolute per-agent directory under the root. Never shared, never the user's own browser profile."""
    aid = validate_agent_id(agent_id)
    base = _check_root(root if root is not None else default_root(env))
    raw_root = pathlib.Path(root if root is not None else default_root(env))
    unresolved = base / aid
    if os.path.islink(raw_root) or os.path.islink(unresolved):  # alias such as agent-a -> agent-b
        raise AgentProfileError("profile directory must not be a symlink")
    target = unresolved.resolve()
    if target != base / aid:  # symlink or traversal escape
        raise AgentProfileError("profile directory escapes the configured root")
    if create:
        base.mkdir(parents=True, exist_ok=True)
        target.mkdir(mode=0o700, exist_ok=True)
        if os.path.islink(target) or target.resolve() != base / aid:
            raise AgentProfileError("profile directory escapes the configured root")
    return target


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) == 2 and argv[0] in ("cloud-name", "local-dir"):
        try:
            print(cloud_profile_name(argv[1]) if argv[0] == "cloud-name" else local_profile_dir(argv[1], create=True))
        except AgentProfileError as e:
            sys.exit(f"Refusing: {e}")
        return 0
    sys.exit("usage: bu_agent_profiles.py cloud-name|local-dir <agent-id>")


if __name__ == "__main__":
    main()

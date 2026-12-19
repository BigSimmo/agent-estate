"""Compare observed agent versions with registry expectations (B7, F20)."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
from pathlib import Path

import build


@contextmanager
def _registry_root(root):
    previous = build.REGISTRY
    build.REGISTRY = Path(root)
    try:
        yield
    finally:
        build.REGISTRY = previous


def load_registry_at(root=None):
    """load_registry() for another root; defaults to the real registry."""
    if root is None:
        return build.load_registry()
    with _registry_root(root):
        return build.load_registry()


def check(registry, observed, hub=None, checked_at=None):
    """Return {checkedAt, ok, drift, unknown}. Only agents in the loaded registry count."""
    hub = hub if hub is not None else build.hub_checks(registry)
    active = {agent["id"] for agent in registry["agents"]}
    result = {
        "checkedAt": checked_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "ok": [], "drift": [], "unknown": [],
    }
    for expectation in hub["agents"]:
        agent_id = expectation["id"]
        if agent_id not in active:
            continue
        expected = expectation["expectedVersion"]
        if agent_id not in observed:
            result["unknown"].append(agent_id)
        elif observed[agent_id] == expected:
            result["ok"].append(agent_id)
        else:
            result["drift"].append({"id": agent_id, "expected": expected, "observed": observed[agent_id]})
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observed", type=Path, required=True, help='JSON {"<agent id>": "<version>"}')
    args = parser.parse_args(argv)
    try:
        observed = build.read_json(args.observed)
        if not isinstance(observed, dict):
            raise ValueError("observed versions must be a JSON object")
        print(json.dumps(check(build.load_registry(), observed), indent=2))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f"drift: {exc}\n")


if __name__ == "__main__":
    main()

"""B7 gate: prove the load, expiry radar and version-drift detectors work."""
from datetime import date
from pathlib import Path
import sys

import build
import drift

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "gate"


def radar(registry, as_of):
    """Bucket dated hub-check expiries: overdue, within14 (0-14 days), within30 (15-30 days)."""
    buckets = {"overdue": [], "within14": [], "within30": []}
    for entry in build.hub_checks(registry)["expiries"]:
        remaining = (date.fromisoformat(entry["expiresOn"]) - as_of).days
        if remaining < 0:
            buckets["overdue"].append(entry["id"])
        elif remaining <= 14:
            buckets["within14"].append(entry["id"])
        elif remaining <= 30:
            buckets["within30"].append(entry["id"])
    return buckets


def main(root=None, as_of=None):
    root = Path(root) if root is not None else FIXTURES
    parts = []
    try:
        registry = drift.load_registry_at(root)
        expected = build.read_json(root / "expected.json")
        observed = build.read_json(root / "observed.json")
        when = as_of or date.fromisoformat(expected["asOf"])
        parts.append(("load", True, f"{sum(len(v) for v in registry.values())} items"))
        found = radar(registry, when)
        radar_ok = all(found[key] == expected[key] for key in found)
        parts.append(("radar", radar_ok, f"found {found}, expected overdue/14/30 as fixtures declare"))
        result = drift.check(registry, observed)
        flagged = [item["id"] for item in result["drift"]]
        drift_ok = flagged == expected["drift"] and result["unknown"] == expected["unknown"]
        parts.append(("drift", drift_ok, f"drift {flagged}, unknown {result['unknown']}"))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parts.append(("load", False, str(exc)))
    for name, passed, detail in parts:
        print(f"{'PASS' if passed else 'FAIL'} {name}: {detail}")
    return 0 if parts and all(passed for _, passed, _ in parts) else 1


if __name__ == "__main__":
    sys.exit(main())

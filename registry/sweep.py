"""Weekly misplaced-items sweep. Report only: reads the registry, never edits, moves or deletes."""
import argparse
import json
from datetime import date
from pathlib import Path

import build

CATEGORIES = build.KINDS
EXTRA_FOLDERS = ("retired-agents", "retired-connections", "views", "fixtures", "incidents", "data-map", "docs")
OWNED = ("connections", "credentials", "renewals")  # categories whose records carry an owner
EXPIRING = ("connections", "renewals")
TOP_LEVEL_FILES = {"README.md", "rules.json"}  # *.py at top level are generator files


def load_category(root, kind):
    records = []
    folder = root / kind
    for path in sorted(folder.glob("*.json")) if folder.is_dir() else []:
        try:
            item = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(item, dict):
            records.append({"id": path.stem, **item})
    return records


def stray_files(root):
    stray = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or "__pycache__" in path.parts:
            continue
        rel = path.relative_to(root)
        top = rel.parts[0]
        if len(rel.parts) == 1:
            ok = path.suffix == ".py" or path.name in TOP_LEVEL_FILES
        elif top in EXTRA_FOLDERS:
            ok = True
        elif top in CATEGORIES:
            ok = len(rel.parts) == 2 and path.suffix == ".json"
        else:
            ok = False
        if not ok:
            stray.append(rel.as_posix())
    return sorted(stray)


def sweep(root=None, as_of=None):
    root = Path(root) if root else build.REGISTRY
    registry = {kind: load_category(root, kind) for kind in CATEGORIES}
    unknown, missing, names = [], [], {}
    for kind, items in registry.items():
        for item in items:
            ident = f"{kind}:{item['id']}"
            owner = item.get("owner")
            if kind in OWNED and (not isinstance(owner, str) or not owner.strip() or owner.strip().lower() == "unknown"):
                unknown.append(ident)
            if kind in EXPIRING and item.get("expiresOn") is None:
                missing.append(ident)
            name = item.get("name")
            if isinstance(name, str) and name.strip():
                names.setdefault(name.strip().casefold(), []).append(ident)
    return {
        "generatedAt": (as_of or build.perth_today()).isoformat(),
        "counts": {kind: len(items) for kind, items in registry.items()},
        "unknownOwner": sorted(unknown),
        "duplicateNames": sorted(sorted(ids) for ids in names.values() if len(ids) > 1),
        "strayFiles": stray_files(root),
        "missingExpiry": sorted(missing),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, help="registry folder (default: this repository's)")
    parser.add_argument("--as-of", type=date.fromisoformat, help="date in Perth (YYYY-MM-DD)")
    args = parser.parse_args()
    print(json.dumps(sweep(args.root, args.as_of), indent=2))


if __name__ == "__main__":
    main()

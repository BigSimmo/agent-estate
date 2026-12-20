"""One source of truth (plan F87): find a changeable fact stated in a non-owner doc with a different value.

Report only. Reads facts.json (id, regexes, owning file), reads the owner's value, then scans markdown
files for the same fact. Findings:
  conflict          a non-owner file states a different value
  unpointed         same value, but the file never names the owner file
  owner-unresolved  the owner file is missing or does not state the fact (config or doc is stale)
Exit code is 0 unless --strict is given and a conflict or owner-unresolved finding exists.
"""
import argparse
import json
import re
import sys
from pathlib import Path

SKIP_DIRS = {".git", "node_modules", "__pycache__"}


def normalise(value):
    v = value.strip().lower().replace("\u2013", "-")
    v = re.sub(r"\s*(?:to|-)\s*", "-", v) if re.search(r"\d:\d\d\s*(?:to|-)\s*\d", v) else v
    return re.sub(r"\s+", " ", v)


def first_value(text, patterns):
    for pattern in patterns:
        match = re.search(pattern, text)
        if match:
            return normalise(match.group(1))
    return None


def all_values(text, patterns):
    found = []
    for pattern in patterns:
        for match in re.finditer(pattern, text):
            found.append((text.count("\n", 0, match.start()) + 1, normalise(match.group(1)), match.group(1).strip()))
    return found


def markdown_files(root):
    for path in sorted(root.rglob("*.md")):
        if SKIP_DIRS.isdisjoint(path.relative_to(root).parts):
            yield path


def points_to_owner(text, owner):
    return owner in text or Path(owner).name in text


def check(root, config):
    root = Path(root)
    findings = []
    files = [(p, p.relative_to(root).as_posix()) for p in markdown_files(root)]
    for fact in config.get("facts", []):
        owner = fact["owner"]
        owner_path = root / owner
        owner_text = owner_path.read_text(encoding="utf-8") if owner_path.is_file() else ""
        expected = first_value(owner_text, fact.get("owner_regexes") or fact["regexes"]) if owner_text else None
        if expected is None:
            findings.append({"fact": fact["id"], "kind": "owner-unresolved", "file": owner, "line": None,
                             "detail": "owner file missing or does not state this fact"})
            continue
        for path, rel in files:
            if rel == owner:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            matches = all_values(text, fact["regexes"])
            if not matches:
                continue
            for line, value, raw in matches:
                if value != expected:
                    findings.append({"fact": fact["id"], "kind": "conflict", "file": rel, "line": line,
                                     "detail": f"states {raw!r}, owner {owner} says {expected!r}"})
            if all(v == expected for _, v, _ in matches) and not points_to_owner(text, owner):
                findings.append({"fact": fact["id"], "kind": "unpointed", "file": rel, "line": matches[0][0],
                                 "detail": f"states {expected!r} without naming {owner}"})
    return findings


def summarise(findings):
    counts = {}
    for f in findings:
        counts[f["kind"]] = counts.get(f["kind"], 0) + 1
    return counts


def main(argv=None):
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=str(here.parent), help="repository root to scan")
    parser.add_argument("--config", default=str(here / "facts.json"))
    parser.add_argument("--strict", action="store_true", help="exit 1 on conflict or owner-unresolved (default: report only)")
    args = parser.parse_args(argv)
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))
    findings = check(args.root, config)
    print(json.dumps({"mode": "report-only" if not args.strict else "strict", "facts": len(config.get("facts", [])),
                      "counts": summarise(findings), "findings": findings}, indent=2))
    bad = any(f["kind"] in ("conflict", "owner-unresolved") for f in findings)
    return 1 if args.strict and bad else 0


if __name__ == "__main__":
    sys.exit(main())

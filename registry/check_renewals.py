"""Scan active registry entries for overdue, due-today, and upcoming renewOn dates (F11)."""
import argparse
import json
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

CATEGORIES = ("connections", "credentials", "renewals")


def perth_today():
    return datetime.now(timezone(timedelta(hours=8))).date()


def resolve_registry_root(root):
    if root is None:
        return Path(__file__).resolve().parent
    path = Path(root)
    has_direct = any((path / c).is_dir() for c in CATEGORIES)
    if not has_direct and (path / "registry").is_dir():
        return path / "registry"
    return path


def parse_iso_date(value):
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def check_renewals(root=None, as_of=None, warn_days=14):
    if warn_days < 0:
        raise ValueError("warn_days must be >= 0")
    registry_root = resolve_registry_root(root)
    today = as_of or perth_today()

    counts = {
        "totalScanned": 0,
        "withRenewOn": 0,
        "overdue": 0,
        "due_today": 0,
        "due_soon": 0,
        "ok": 0,
        "no_renew_on": 0,
        "skipped_retired": 0,
        "invalid_renew_on": 0,
        "read_errors": 0,
    }
    by_category = {
        cat: {
            "total": 0,
            "withRenewOn": 0,
            "overdue": 0,
            "due_today": 0,
            "due_soon": 0,
            "ok": 0,
            "no_renew_on": 0,
            "skipped_retired": 0,
            "invalid_renew_on": 0,
        }
        for cat in CATEGORIES
    }
    overdue = []
    due_today = []
    due_soon = []
    invalid_renew_on = []
    read_errors = []

    for category in CATEGORIES:
        folder = registry_root / category
        if not folder.is_dir():
            continue
        for path in sorted(folder.glob("*.json")):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                counts["read_errors"] += 1
                read_errors.append({"category": category, "id": path.stem, "error": type(exc).__name__})
                continue
            if not isinstance(data, dict):
                counts["read_errors"] += 1
                read_errors.append({"category": category, "id": path.stem, "error": "NotAnObject"})
                continue

            if data.get("retired"):
                counts["skipped_retired"] += 1
                by_category[category]["skipped_retired"] += 1
                continue

            counts["totalScanned"] += 1
            by_category[category]["total"] += 1

            raw_renew = data.get("renewOn")
            if raw_renew is None or (isinstance(raw_renew, str) and not raw_renew.strip()):
                counts["no_renew_on"] += 1
                by_category[category]["no_renew_on"] += 1
                continue

            renew_date = parse_iso_date(raw_renew)
            if renew_date is None:
                counts["invalid_renew_on"] += 1
                by_category[category]["invalid_renew_on"] += 1
                invalid_renew_on.append({"category": category, "id": path.stem, "renewOn": str(raw_renew)[:40]})
                continue

            counts["withRenewOn"] += 1
            by_category[category]["withRenewOn"] += 1

            days_until = (renew_date - today).days
            if days_until < 0:
                status = "overdue"
            elif days_until == 0:
                status = "due_today"
            elif days_until <= warn_days:
                status = "due_soon"
            else:
                status = "ok"

            counts[status] += 1
            by_category[category][status] += 1

            if status != "ok":
                entry = {
                    "category": category,
                    "id": path.stem,
                    "owner": str(data.get("owner") or "unknown"),
                    "renewOn": renew_date.isoformat(),
                    "daysUntil": days_until,
                    "status": status,
                }
                if status == "overdue":
                    overdue.append(entry)
                elif status == "due_today":
                    due_today.append(entry)
                else:
                    due_soon.append(entry)

    overdue.sort(key=lambda e: (e["renewOn"], e["category"], e["id"]))
    due_today.sort(key=lambda e: (e["category"], e["id"]))
    due_soon.sort(key=lambda e: (e["renewOn"], e["category"], e["id"]))

    return {
        "asOf": today.isoformat(),
        "warnDays": warn_days,
        "counts": counts,
        "byCategory": by_category,
        "overdue": overdue,
        "dueToday": due_today,
        "dueSoon": due_soon,
        "invalidRenewOn": invalid_renew_on,
        "readErrors": read_errors,
    }


def render_markdown(report):
    counts = report["counts"]
    lines = [
        f"## Registry `renewOn` status (as of {report['asOf']})",
        "",
        f"- Overdue: **{counts['overdue']}**",
        f"- Due today: **{counts['due_today']}**",
        f"- Due within {report['warnDays']} days: **{counts['due_soon']}**",
        f"- OK (later): **{counts['ok']}**",
        f"- Without `renewOn`: **{counts['no_renew_on']}**",
        f"- Retired skipped: **{counts['skipped_retired']}**",
    ]
    if counts["invalid_renew_on"]:
        lines.append(f"- Invalid `renewOn`: **{counts['invalid_renew_on']}**")
    if counts["read_errors"]:
        lines.append(f"- Read errors: **{counts['read_errors']}**")

    lines.extend([
        "",
        "| Category | Total | With `renewOn` | Overdue | Due today | Due soon | OK | No `renewOn` |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ])
    for cat in CATEGORIES:
        c = report["byCategory"][cat]
        lines.append(
            f"| {cat} | {c['total']} | {c['withRenewOn']} | {c['overdue']} | "
            f"{c['due_today']} | {c['due_soon']} | {c['ok']} | {c['no_renew_on']} |"
        )

    # List non-credential overdue/due-today entries individually; keep credentials aggregate-only in public markdown.
    public_overdue = [e for e in report["overdue"] if e["category"] != "credentials"]
    if public_overdue:
        lines.extend([
            "",
            "### Overdue connections and renewals",
            "",
            "| Category | ID | Owner | `renewOn` | Days overdue |",
            "| --- | --- | --- | --- | ---: |",
        ])
        for item in public_overdue:
            lines.append(
                f"| {item['category']} | `{item['id']}` | {item['owner']} | {item['renewOn']} | {-item['daysUntil']} |"
            )

    cred_overdue = [e for e in report["overdue"] if e["category"] == "credentials"]
    if cred_overdue:
        owners = Counter(e["owner"] for e in cred_overdue)
        breakdown = ", ".join(f"{owner}: {n}" for owner, n in sorted(owners.items()))
        lines.extend([
            "",
            f"### Overdue credentials (aggregate count only: {len(cred_overdue)})",
            "",
            f"By owner: {breakdown}",
        ])

    public_due_today = [e for e in report["dueToday"] if e["category"] != "credentials"]
    if public_due_today:
        lines.extend([
            "",
            "### Due today (connections and renewals)",
            "",
            "| Category | ID | Owner | `renewOn` |",
            "| --- | --- | --- | --- |",
        ])
        for item in public_due_today:
            lines.append(f"| {item['category']} | `{item['id']}` | {item['owner']} | {item['renewOn']} |")

    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, help="registry folder or repository root (default: this script's folder)")
    parser.add_argument("--as-of", type=date.fromisoformat, help="reference date YYYY-MM-DD (default: today in Perth)")
    parser.add_argument("--warn-days", type=int, default=14, help="due-soon window in days (default: 14)")
    parser.add_argument("--format", choices=("json", "markdown"), default="json", help="output format")
    parser.add_argument("--fail-on-overdue", action="store_true", help="exit 1 if any entry is overdue")
    args = parser.parse_args(argv)
    try:
        report = check_renewals(root=args.root, as_of=args.as_of, warn_days=args.warn_days)
    except ValueError as exc:
        parser.exit(2, f"check_renewals: {exc}\n")

    if args.format == "markdown":
        sys.stdout.write(render_markdown(report))
    else:
        sys.stdout.write(json.dumps(report, indent=2) + "\n")

    if args.fail_on_overdue and report["counts"]["overdue"] > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

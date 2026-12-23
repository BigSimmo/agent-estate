"""Trend warnings for disk, cost, expiry and score metrics (JOSA-1108, F98). Read-only; standard library only.

"Crosses" means the least-squares line reaches the threshold while moving toward it:
a rising line crosses an upper threshold, a falling line crosses a lower one (expiry
"remaining days" falls to its threshold). If the latest value is already at or beyond the
threshold on the side the line is heading, daysAway is 0. A flat line, fewer than three
points, or no variance in time give None.
"""
import argparse
from datetime import date, datetime, timedelta, timezone
import json
import math
import sys

KINDS = ("disk", "cost", "expiry", "score")


def _day(value):
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def project(series, threshold, horizonDays=14, asOf=None):
    """Return {crossesOn, daysAway, slope} (slope per day) or None."""
    if len(series) < 3:
        return None
    days = [_day(point["t"]) for point in series]
    origin = min(days)
    xs = [(d - origin).days for d in days]
    ys = [float(point["v"]) for point in series]
    n = len(xs)
    mean_x, mean_y = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mean_x) ** 2 for x in xs)
    if sxx == 0:
        return None
    slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / sxx
    if slope == 0:
        return None
    latest = max(range(n), key=lambda i: xs[i])
    as_of = _day(asOf) if asOf is not None else days[latest]
    if slope > 0:
        already = ys[latest] >= threshold
    else:
        already = ys[latest] <= threshold
    if already:
        days_away = 0
    else:
        intercept = mean_y - slope * mean_x
        crossing_x = (threshold - intercept) / slope
        days_away = max(0, math.ceil(crossing_x - (as_of - origin).days - 1e-9))
    if days_away > horizonDays:
        return None
    return {"crossesOn": (as_of + timedelta(days=days_away)).isoformat(), "daysAway": days_away, "slope": slope}


def build_warnings(metrics, horizon_days=14, as_of=None):
    for metric in metrics:
        if metric.get("kind") not in KINDS:
            raise ValueError(f"unknown kind {metric.get('kind')!r} for {metric.get('id')!r}; expected one of {KINDS}")
    warnings = []
    for metric in metrics:
        result = project(metric["series"], metric["threshold"], horizon_days, as_of)
        if result:
            warnings.append({"id": metric["id"], "kind": metric["kind"],
                             "crossesOn": result["crossesOn"], "daysAway": result["daysAway"]})
    return warnings


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("file", help='JSON file {"metrics": [{id, kind, threshold, series}]}')
    parser.add_argument("--as-of", help="ISO date; default is each series' last point")
    parser.add_argument("--horizon-days", type=int, default=14)
    args = parser.parse_args(argv)
    with open(args.file, encoding="utf-8") as handle:
        metrics = json.load(handle)["metrics"]
    try:
        warnings = build_warnings(metrics, args.horizon_days, args.as_of)
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    print(json.dumps({"generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                      "warnings": warnings}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

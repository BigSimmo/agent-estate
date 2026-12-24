#!/usr/bin/env python3
"""Read the month-to-date spend from a daily Paperclip spend-meter document.

Alert only: nothing here blocks or stops anything, and nothing touches the network.
Standard library only, so this one file can be copied to another server.

    python3 spend_reading.py [document.md]     (reads stdin without a file)

`evaluate(document, now)` returns a dict:
    status   "ok", "warning" (75% of the cap or more), "over" (at the cap or more) or "unavailable"
    reason   "within_cap", "warning_threshold", "cap_reached", or why it is unavailable:
             "missing_line", "bad_json", "bad_reading", "wrong_month", "stale", "future",
             "incomplete", "no_amount"
    detail   one sentence for a person
    aud, cap_aud, complete   what was read, or None
    source   "comment", "visible" (older documents without the comment) or None

A partial total is a lower bound: at 75% or more it still reports "warning" or "over"
(with complete False). Below that it is "unavailable" / "incomplete", never "ok".
"""
import json
import math
import re
import sys
from datetime import datetime, timedelta, timezone

PERTH = timezone(timedelta(hours=8))
MAX_AGE = timedelta(hours=36)
CLOCK_SKEW = timedelta(minutes=5)

_PREFIX = "<!-- spend-reading"
_LINE = re.compile(r"<!-- spend-reading (.*) -->")
_SUMMARY = re.compile(
    r"(Month to date|Partial month-to-date total) \*\*AUD (-?\d+\.\d{2})\*\*\. "
    r"Month-end forecast for measured spend \*\*AUD -?\d+\.\d{2} / AUD (\d+\.\d{2})\*\*\.")
_READ_AT = re.compile(r"Read at (\S+Z)\.")


def _result(status, reason, detail, reading=None, source=None):
    reading = reading or {}
    return {"status": status, "reason": reason, "detail": detail, "aud": reading.get("aud"),
            "cap_aud": reading.get("cap_aud"), "complete": reading.get("complete"), "source": source}


def _unavailable(reason, detail, reading=None, source=None):
    return _result("unavailable", reason, detail, reading, source)


def _number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def _time(text):
    if not isinstance(text, str):
        return None
    try:
        value = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    except ValueError:
        return None
    return value if value.tzinfo else None


def _reject_constant(name):
    raise ValueError(name)


def _from_comment(line):
    match = _LINE.fullmatch(line)
    if not match:
        return None, _unavailable("bad_json", "The spend-reading line is cut off or misshapen.")
    try:
        data = json.loads(match.group(1), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return None, _unavailable("bad_json", "The spend-reading line is not valid JSON.")
    if not isinstance(data, dict) or type(data.get("v")) is not int or data["v"] != 1:
        return None, _unavailable("bad_reading", "The spend-reading line is not a version 1 object.")
    aud, cap, month = data.get("aud"), data.get("cap_aud"), data.get("month")
    if not ("aud" in data and (aud is None or _number(aud))):
        return None, _unavailable("bad_reading", "aud must be a number or null.")
    if not (_number(cap) and cap > 0):
        return None, _unavailable("bad_reading", "cap_aud must be a number above zero.")
    if not isinstance(month, str) or type(data.get("complete")) is not bool:
        return None, _unavailable("bad_reading", "month or complete is missing or the wrong type.")
    as_of = _time(data.get("as_of"))
    if not as_of:
        return None, _unavailable("bad_reading", "as_of must be an ISO time with a time zone.")
    return {"aud": aud, "cap_aud": cap, "complete": data["complete"], "month": month, "as_of": as_of}, None


def _from_visible(lines):
    summaries = [m for m in map(_SUMMARY.fullmatch, lines) if m]
    times = [t for t in (_time(m.group(1)) for m in map(_READ_AT.fullmatch, lines) if m) if t]
    if len(summaries) != 1 or len(times) != 1:
        return None
    prefix, aud, cap = summaries[0].groups()
    aud, cap = float(aud), float(cap)
    if not (math.isfinite(aud) and math.isfinite(cap) and cap > 0):
        return None
    return {"aud": aud, "cap_aud": cap, "complete": prefix == "Month to date",
            "month": times[0].astimezone(PERTH).strftime("%Y-%m"), "as_of": times[0]}


def evaluate(document, now):
    """Pure: the document text and a time-zone-aware `now` in, the result dict out."""
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise ValueError("now must be a datetime with a time zone")
    if not isinstance(document, str):
        return _unavailable("missing_line", "No document text.")
    lines = [line.rstrip("\r") for line in document.split("\n")]
    comments = [line for line in lines if line.startswith(_PREFIX)]
    if len(comments) > 1:
        return _unavailable("bad_reading", "More than one spend-reading line.")
    if comments:
        source = "comment"
        reading, problem = _from_comment(comments[0])
        if problem:
            return problem
    else:
        source = "visible"
        reading = _from_visible(lines)
        if not reading:
            return _unavailable("missing_line", "No spend-reading line and no single clear visible figure.")

    def no(reason, detail):
        return _unavailable(reason, detail, reading, source)

    month = now.astimezone(PERTH).strftime("%Y-%m")
    if reading["month"] != month:
        return no("wrong_month", f"The reading is for {reading['month'][:20]!r}, not {month}.")
    age = now - reading["as_of"]
    if age < -CLOCK_SKEW:
        return no("future", "The reading is dated in the future.")
    if age > MAX_AGE:
        return no("stale", "The reading is more than 36 hours old.")
    aud, cap, complete = reading["aud"], reading["cap_aud"], reading["complete"]
    if aud is None:
        return no("no_amount", "No verified spend amount is available.")
    text = f"{'' if complete else 'At least '}AUD {aud:.2f} of AUD {cap:.2f} this month."
    if aud >= cap:
        return _result("over", "cap_reached", text, reading, source)
    # Compare in cents so that exactly 75% is not lost to floating point.
    if round(aud * 100, 6) * 4 >= round(cap * 100, 6) * 3:
        return _result("warning", "warning_threshold", text, reading, source)
    if not complete:
        return no("incomplete", f"Some services were not read, so AUD {aud:.2f} is only a partial total.")
    return _result("ok", "within_cap", text, reading, source)


def main(argv):
    """Print the result as JSON. Always exits 0 once it has a result: the status is the signal."""
    try:
        if argv:
            with open(argv[0], encoding="utf-8") as handle:
                document = handle.read()
        else:
            document = sys.stdin.buffer.read().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        document = None
    print(json.dumps(evaluate(document, datetime.now(timezone.utc))))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

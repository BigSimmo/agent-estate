"""Weekly connector sign-in tests: turn one harmless read per connector into the document the checker reads.

  python registry/signin_tests.py list
  python registry/signin_tests.py build --results FILE (--previous FILE | --first-run) [--output FILE]
  python registry/signin_tests.py verify FILE

`list` prints every connector in registry/connections/ that names a `testCall`. RESULTS is {"<id>": "worked" | "failed" |
"could not test"}: "failed" only when the service refused the sign-in; a timeout, a sleeping PC or a connector this
session does not hold is "could not test". A connector left out is "could not test", never healthy. PREVIOUS is the last
document, from which each connector's history is carried; use --first-run only when there has never been one. A refused
connector stays "failed" until it is seen working, even if a later run could not test it. For a re-run after a repair, supply
every result again.
The output is the private JOSA-770 document `connector-signin-tests`, read by vm/services/paperclip-connector-signins.mjs.
Results only: never put addresses, account names or anything a connector returned in RESULTS.
"""
import argparse
import datetime
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import census  # noqa: E402

RESULTS = {"worked", "failed", "could not test"}


def connectors(root=census.ROOT):
    """{id: testCall} for every connection that names a harmless test call."""
    items = {file.stem: json.loads(file.read_text(encoding="utf-8")) for file in sorted((root / "connections").glob("*.json"))}
    return {name: item["testCall"] for name, item in items.items() if item.get("testCall")}


def payload(results, previous, known, now):
    if not isinstance(results, dict) or results.keys() - set(known):
        raise ValueError("results must name only connectors that `list` prints")
    if any(value not in RESULTS for value in results.values()):
        raise ValueError(f"each result must be one of {sorted(RESULTS)}")
    if not any(value != "could not test" for value in results.values()):
        raise ValueError("nothing was tested: leave the last document in place so the checker sees a missed run")
    read_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    last = {row["id"]: row for row in previous["connectors"]} if previous else {}
    rows = []
    for name in sorted(known):
        result = results.get(name, "could not test")
        before = last.get(name, {})
        if result == "could not test" and before.get("result") == "failed":
            result = "failed"
        rows.append({
            "id": name, "result": result,
            "lastWorkedAt": read_at if result == "worked" else before.get("lastWorkedAt"),
            "untestedSince": (before.get("untestedSince") or read_at) if result == "could not test" else None,
        })
    return {"version": 1, "readAt": read_at, "connectors": rows}


def render(data):
    body = json.dumps({"digest": census.digest(data), "payload": data}, ensure_ascii=False, indent=1)
    return ("# Connector sign-in tests\n\nWritten weekly by a Claude scheduled task. Do not edit: a changed copy is refused.\n\n"
            f"```json\n{body}\n```\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    build = commands.add_parser("build")
    build.add_argument("--results", required=True)
    history = build.add_mutually_exclusive_group(required=True)
    history.add_argument("--previous")
    history.add_argument("--first-run", action="store_true")
    build.add_argument("--output")
    commands.add_parser("verify").add_argument("file")
    options = parser.parse_args(argv)
    if options.command == "list":
        for name, call in connectors().items():
            print(f"{name}\t{call}")
        return
    if options.command == "verify":
        data = census.read(Path(options.file).read_text(encoding="utf-8"))
        print(f"ok: {len(data['connectors'])} connectors, tested {data['readAt']}")
        return
    results = json.loads(Path(options.results).read_text(encoding="utf-8"))
    previous = census.read(Path(options.previous).read_text(encoding="utf-8")) if options.previous else None
    text = render(payload(results, previous, connectors(), datetime.datetime.now(census.UTC)))
    if options.output:
        Path(options.output).write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()

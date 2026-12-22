#!/usr/bin/env python3
"""Put supermemory_guard.py in front of an installed Hermes Supermemory plugin, check it, or take it out again.

  apply.py check  --plugin <dir> --guard <dir>
  apply.py apply  --plugin <dir> --guard <dir> --backup <new dir>
  apply.py remove --plugin <dir>

<guard dir> holds supermemory_guard.py, patient_filter.py and sensitive-patterns.json. Keep it outside the plugin
folder. Only `__init__.py` in the plugin folder changes: a marked block is added at its end. `remove` takes out that
block and turns off the switch in the guard folder (autosave.json), so a later install starts with saving off. No Hermes
config is changed and nothing is restarted.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

START = "# >>> agent-estate memory guard >>>"
END = "# <<< agent-estate memory guard <<<"
GUARD_FILES = ("supermemory_guard.py", "patient_filter.py", "sensitive-patterns.json")


def block(guard: Path) -> str:
    # A guard that cannot load stops the whole plugin from loading, so nothing can be sent without it.
    return f"""

{START}
def _install_memory_guard():
    import importlib.util as _util
    folder = {str(guard)!r}
    spec = _util.spec_from_file_location("supermemory_guard", folder + "/supermemory_guard.py")
    module = _util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.install(globals(), folder + "/patient_filter.py")


_install_memory_guard()
{END}
"""


def strip(text: str) -> str:
    if START not in text:
        return text
    if text.count(START) != 1 or text.count(END) != 1 or text.index(END) < text.index(START):
        raise SystemExit("The guard block is damaged; restore __init__.py from the backup.")
    before, rest = text.split(START, 1)
    return before.rstrip("\n") + "\n" + rest.split(END, 1)[1].lstrip("\n")


def switch_off(text: str) -> None:
    """Turn off autosave.json in the guard folder that the installed block names. Does nothing if it was never on."""
    found = re.search(r"^    folder = (.+)$", text[text.index(START):], re.M)
    switch = Path(ast.literal_eval(found.group(1))) / "autosave.json" if found else None
    if switch and switch.is_file():
        write(switch, json.dumps({"autoCapture": False}) + "\n")


def write(path: Path, text: str) -> None:
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".guard-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            stream.write(text)
        shutil.copymode(path, temp)
        os.replace(temp, path)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def read(path: Path) -> str:
    with path.open(encoding="utf-8", newline="") as stream:
        return stream.read()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("check", "apply", "remove"))
    parser.add_argument("--plugin", type=Path, required=True)
    parser.add_argument("--guard", type=Path)
    parser.add_argument("--backup", type=Path)
    args = parser.parse_args(argv)
    target = args.plugin / "__init__.py"
    text = read(target)
    if args.mode == "remove":
        if START not in text:
            print("not installed")
            return 0
        plain = strip(text)
        switch_off(text)
        write(target, plain)
        print("removed")
        return 0
    if args.guard is None or not args.guard.is_absolute():
        parser.error("--guard must be an absolute path")
    missing = [name for name in GUARD_FILES if not (args.guard / name).is_file()]
    if missing:
        raise SystemExit(f"Guard folder is missing: {', '.join(missing)}")
    wanted = strip(text).rstrip("\n") + block(args.guard)
    if args.mode == "check":
        installed = text == wanted
        print("installed" if installed else "NOT INSTALLED OR CHANGED")
        return 0 if installed else 1
    if args.backup is None:
        parser.error("apply needs --backup")
    ast.parse(wanted)
    args.backup.mkdir(parents=True)  # refuses an existing folder, so an earlier backup is never overwritten
    shutil.copy2(target, args.backup / "__init__.py")
    write(target, wanted)
    print("applied")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

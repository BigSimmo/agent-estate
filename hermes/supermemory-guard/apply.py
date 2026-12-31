#!/usr/bin/env python3
"""Put supermemory_guard.py in front of an installed Hermes Supermemory plugin, check it, or take it out again.

  apply.py check  --plugin <dir> --guard <dir> --home <hermes home>
  apply.py apply  --plugin <dir> --guard <dir> --home <hermes home> --backup <new dir>
  apply.py remove --plugin <dir> [--guard <dir>]
  apply.py remove --plugin <dir> --allow-unfiltered --home <hermes home>

<guard dir> holds supermemory_guard.py, patient_filter.py and sensitive-patterns.json. Keep it outside the plugin
folder. `apply` sets base_url to a dead address in the plugin's config files under <hermes home> (supermemory.json and
supermemory/config.json, whichever exist), then adds a marked block at the end of the plugin's `__init__.py`. The guard
in that block is the only thing that swaps in the real address. `remove` takes out the block, turns off the switch in
the guard folder (autosave.json; if an update already dropped the block, only --guard says where) and LEAVES the address dead, so nothing at all is sent. With --allow-unfiltered it
also takes the dead address out: the full undo. Nothing is restarted.
"""

from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

START = "# >>> agent-estate memory guard >>>"
END = "# <<< agent-estate memory guard <<<"
GUARD_FILES = ("supermemory_guard.py", "filter_switches.py", "patient_filter.py", "sensitive-patterns.json")
DEAD_URL = "http://127.0.0.1:9"  # the same value as in supermemory_guard.py
# The plugin's config files under the Hermes home, in the order it merges them (the later one wins), with backup names.
CONFIGS = (("supermemory.json", "supermemory.json"), ("supermemory/config.json", "supermemory-config.json"))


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


def switch_off(text: str, guard: Path | None) -> None:
    """Turn off autosave.json in `guard`, or in the folder that the installed block names. Nothing if it was never on."""
    found = re.search(r"^    folder = (.+)$", text[text.index(START):], re.M) if START in text else None
    folder = guard or (Path(ast.literal_eval(found.group(1))) if found else None)
    switch = folder / "autosave.json" if folder else None
    if switch and switch.is_file():
        write(switch, json.dumps({"autoCapture": False}) + "\n")


def configs(home: Path) -> list[tuple[Path, str, dict]]:
    """(path, backup name, contents) of each config file that exists. Refuses any it cannot safely rewrite."""
    found = []
    for name, backup in CONFIGS:
        path = home / name
        if not path.is_file():
            continue
        try:
            values = json.loads(read(path).removeprefix("\ufeff"))  # the plugin reads past a byte-order mark too
        except ValueError:
            values = None
        if not isinstance(values, dict):
            raise SystemExit(f"{path} is not a JSON object; nothing was changed.")
        found.append((path, backup, values))
    return found


def address_is_dead(found: list[tuple[Path, str, dict]]) -> bool:
    address = None
    for _, _, values in found:
        if values.get("base_url") is not None:
            address = values["base_url"]
    return address == DEAD_URL


def write_config(path: Path, values: dict) -> None:
    write(path, json.dumps(values, indent=2, ensure_ascii=False) + "\n")


def write(path: Path, text: str) -> None:
    path = Path(os.path.realpath(path))  # a linked file stays linked
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".guard-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            stream.write(text)
        shutil.copymode(path, temp)
        if hasattr(os, "chown"):  # if Hermes cannot read its config, the dead address is not there for it
            owner = path.stat()
            os.chown(temp, owner.st_uid, owner.st_gid)
        os.replace(temp, path)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def read(path: Path) -> str:
    with path.open(encoding="utf-8", newline="") as stream:
        return stream.read()


def guard_filter_status(guard: Path) -> tuple[bool, str]:
    try:
        spec = importlib.util.spec_from_file_location("apply_check_supermemory_guard", guard / "supermemory_guard.py")
        if spec is None or spec.loader is None:
            return False, "guard module could not be loaded"
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        blocked, reason = module.load_check(guard / "patient_filter.py")
        return (blocked is not None), (reason or "")
    except Exception as exc:
        return False, f"guard self-test could not run ({type(exc).__name__})"


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("check", "apply", "remove"))
    parser.add_argument("--plugin", type=Path, required=True)
    parser.add_argument("--guard", type=Path)
    parser.add_argument("--backup", type=Path)
    parser.add_argument("--home", type=Path)
    parser.add_argument("--allow-unfiltered", action="store_true")
    args = parser.parse_args(argv)
    if args.home is None and (args.mode != "remove" or args.allow_unfiltered):
        parser.error("--home is needed")
    found = [] if args.home is None else configs(args.home)
    target = args.plugin / "__init__.py"
    text = read(target)
    if args.mode == "remove":
        if args.allow_unfiltered and not found:
            raise SystemExit("No Supermemory config file under --home; nothing was changed.")
        if args.home is not None and not args.allow_unfiltered and not address_is_dead(found):
            raise SystemExit("The address under --home is not dead, so removing the guard would send unfiltered. "
                             "Nothing was changed.")
        installed = START in text
        plain = strip(text)
        switch_off(text, args.guard)
        if installed:
            write(target, plain)
        if not args.allow_unfiltered:
            print("removed. The dead address that apply set stays in the config, so nothing at all is sent to "
                  "Supermemory." if installed else "not installed; the config was left as it is" +
                  ("" if args.guard else ". Add --guard <dir> to turn the saving switch off too"))
            return 0
        for path, _, values in found:
            if values.get("base_url") == DEAD_URL:
                del values["base_url"]
                write_config(path, values)
        print("removed, and the dead address taken out: Supermemory calls are now UNFILTERED.")
        return 0
    if args.guard is None or not args.guard.is_absolute():
        parser.error("--guard must be an absolute path")
    missing = [name for name in GUARD_FILES if not (args.guard / name).is_file()]
    if missing:
        raise SystemExit(f"Guard folder is missing: {', '.join(missing)}")
    wanted = strip(text).rstrip("\n") + block(args.guard)
    if args.mode == "check":
        if text != wanted or not address_is_dead(found):
            print("NOT INSTALLED OR CHANGED")
            return 1
        ok, problem = guard_filter_status(args.guard)
        if not ok:
            print(f"NOT INSTALLED: {problem}")
            return 1
        print("installed")
        return 0
    if args.backup is None:
        parser.error("apply needs --backup")
    ast.parse(wanted)
    if not found:
        raise SystemExit("No Supermemory config file under --home; nothing was changed.")
    for path, _, values in found:
        if values.get("base_url") not in (None, "", DEAD_URL):
            raise SystemExit(f"{path} already sets another base_url; nothing was changed.")
    args.backup.mkdir(parents=True)  # refuses an existing folder, so an earlier backup is never overwritten
    shutil.copy2(target, args.backup / "__init__.py")
    for path, backup, _ in found:
        shutil.copy2(path, args.backup / backup)
    # Address first, block second. The file that wins the merge goes first, so the first write already stops sending.
    for path, _, values in reversed(found):
        write_config(path, {**values, "base_url": DEAD_URL})
    write(target, wanted)
    print("applied")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

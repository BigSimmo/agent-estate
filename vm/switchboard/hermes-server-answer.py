"""hermes-answer.py on the always-on server: the same code and checks, with this server's own copy of Hermes and own login.

usage: hermes-server-answer.py <folder with app and packages> [grok]. LOCALAPPDATA names the folder that holds
hermes/auth.json, or hermes-grok/auth.json for Grok.
"""

import importlib.util
import os
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("hermes_answer", Path(__file__).with_name("hermes-answer.py"))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)


def main(argv, stdin, stdout):
    root, *which = argv
    if which not in ([], ["grok"]):
        return 1
    root = Path(root).resolve()
    os.environ["HERMES_HOME"] = str((Path(os.environ["LOCALAPPDATA"]) / "hermes").resolve())
    return base.main(which, stdin, stdout, answer=lambda prompt, grok=False: base.installed_answer(prompt, root, grok))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin, sys.stdout))

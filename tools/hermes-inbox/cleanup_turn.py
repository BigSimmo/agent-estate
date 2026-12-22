"""Give the legacy inbox cleanup a fair turn at the lock it shares with the inbox poll (JOSA-1573).

The poll holds worker.lock for up to 270 of every 300 seconds. The cleanup tried the lock once every ten minutes, so
whether it ever ran depended on when the two schedules happened to line up. It now waits long enough to reach the gap
between two polls. A task that holds the lock for longer is still left alone, and the lock itself is unchanged.
"""

import argparse
import hashlib
from pathlib import Path

from generate import replace_once

SOURCE_SHA256 = "a2e0e9bcbe0df98b360b48376ebfc31e18fb5e34c9dfb282bff719175640f4e7"

TAKE_TURN = '''
# The poll shares this lock and holds it for up to 270 s of every 300 s. Waiting this long always spans the gap
# between two polls, and ends well before the next cleanup turn.
LOCK_WAIT_SEC = 285
LOCK_RETRY_SEC = 5


def take_turn(lock, wait):
    import fcntl
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            if time.monotonic() >= deadline:
                return False
            time.sleep(LOCK_RETRY_SEC)


'''


def patch(source):
    source = replace_once(source, "\ndef main():\n", TAKE_TURN.lstrip("\n") + "def main():\n")
    source = replace_once(source, "    import fcntl\n    lock_path", "    lock_path")
    return replace_once(
        source,
        """        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if ran_ok_recently():""",
        """        if not take_turn(lock, 0 if a.dry_run else LOCK_WAIT_SEC):
            if ran_ok_recently():""",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="copy of the installed inbox_unwedge.py")
    parser.add_argument("output", type=Path, help="new candidate file")
    args = parser.parse_args()
    try:
        blob = args.source.read_bytes()
        if hashlib.sha256(blob).hexdigest() != SOURCE_SHA256:
            raise ValueError("inbox_unwedge.py does not match the reviewed source hash")
        with args.output.open("xb") as out:
            out.write(patch(blob.decode("utf-8")).encode("utf-8"))
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()

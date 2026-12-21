"""Generate review candidates from exact installed Hermes inbox sources."""

import argparse
import hashlib
from pathlib import Path

HASHES = {
    "inbox_unwedge.py": "5c8b220397658a33c870119a6b1134b7a948a4db3926b5a2c5f48e6fb13f4906",
    "pc_inbox.sh": "1619ba944958db3e5de2b3931f044d06f6e98a2ded79f3cfa1d731cd512544ff",
}

JSON_FRAME = "ConvertTo-Json -Compress -InputObject @{ inbox_taken_v1=@($r | Where-Object { $null -ne $_ }) }"

PC_HELPERS = '''
def pc(script, timeout=75):
    out = subprocess.run(
        ['timeout', '-k', '1', str(timeout), '/opt/data/bin/pc', script],
        capture_output=True, text=True, check=True,
        env=dict(os.environ, PC_IDEMPOTENT='0'),
    )
    return out.stdout


def listing(output):
    frame = json.loads(output)
    if not isinstance(frame, dict) or set(frame) != {'inbox_taken_v1'}:
        raise ValueError('missing taken listing frame')
    rows = frame['inbox_taken_v1']
    if not isinstance(rows, list) or any(
        not isinstance(row, dict) or set(row) != {'name', 'age'}
        or not isinstance(row['name'], str) or type(row['age']) is not int
        for row in rows
    ):
        raise ValueError('invalid taken listing rows')
    return rows


def v3_claims():
    # Hold worker.lock while inspecting ownership and until the legacy move finishes.
    # V3 can own a taken request after its worker process has exited.
    root = ROOT.parent / 'state/preflight-safety/inbox-claim.json'
    tracked = set()
    paths = [root, *sorted((ROOT / 'results').glob('.claim-*.json'))]
    for path in paths:
        try:
            record = json.loads(path.read_text())
        except FileNotFoundError:
            if path == root:
                continue
            raise
        phase = record['phase']
        if path != root and phase != 'delivery-failed':
            continue
        name = record['name']
        if not NAME.fullmatch(name) or '..' in name:
            raise ValueError('invalid V3 claim filename')
        tracked.add(name.casefold())
    return tracked

'''

def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError("expected exactly one source anchor")
    return text.replace(old, new, 1)


def replace_between(text, first, last, new):
    start = text.index(first)
    end = text.index(last, start + len(first))
    return replace_once(text, text[start:end], new.lstrip("\n"))


def unwedge(source):
    source = replace_once(source, "json, re, subprocess", "json, os, re, subprocess")
    source = replace_once(
        source,
        "ConvertTo-Json -Compress -InputObject @($r | Where-Object { $null -ne $_ })",
        JSON_FRAME,
    )
    source = replace_between(source, "def pc(", "def receipt_status(", PC_HELPERS)
    source = replace_once(source, "    import fcntl, os", "    import fcntl")
    source = replace_once(source, "ROOT / 'inbox-unwedge.lock'", "ROOT / 'worker.lock'")
    source = replace_once(
        source,
        "        return run_locked(a)",
        """        try:
            tracked = v3_claims()
        except (OSError, ValueError, KeyError, TypeError):
            print('inbox_unwedge: V3 ownership unavailable; deferred', file=sys.stderr)
            return 1
        return run_locked(a, tracked)""",
    )
    source = replace_once(source, "def run_locked(a):", "def run_locked(a, tracked):")
    source = replace_once(source, "rows = json.loads(pc(LIST) or '[]')", "rows = listing(pc(LIST))")
    source = replace_once(source, "        if age < ttl:", "        if name.casefold() in tracked or age < ttl:")
    return source


V3_RECOVERY = '''
def resume_existing_claim(j, seconds):
    phase = j['phase']
    if phase in ('intent', 'claimed', 'capacity'):
        timed_out = phase != 'capacity'
        if timed_out and time.time() - safety.JOURNAL.stat().st_mtime < 600:
            return
        op(j, 'return', seconds(PC_COMMAND_TIMEOUT))
        finish(j)
        if timed_out:
            print(f"PC inbox: returned {j['name']} to new after a 10-minute pre-execution claim timeout.",
                  flush=True)
    elif phase in ('delivery', 'delivery-failed'):
        detached('--v3-resume-delivery')
    else:
        raise ValueError('prior launch outcome unknown; preserve for review')


'''


ARCHIVE_RECONCILE = '''
def reconcile_archived_delivery(name):
    if not safety.valid_filename(name) or safety.read_intent(safety.STATE_ROOT) is not None:
        raise ValueError('exact delivery and idle journal required')
    matches = []
    for archive in (D / 'results').glob('.claim-*.json'):
        record = json.loads(archive.read_text())
        if record['phase'] == 'delivery-failed' and record['name'] == name:
            matches.append((archive, record))
    if len(matches) != 1:
        raise ValueError('unique failed delivery archive required')
    archive, record = matches[0]
    op_id = record['op']
    if (not safety.OP.fullmatch(op_id) or archive.name != f'.claim-{op_id}.json'
            or not safety.HEX.fullmatch(record['sha'])):
        raise ValueError('invalid archived operation')
    delivery(record, retire_only=True)


'''


def patch_delivery(source):
    source = replace_once(
        source, "def delivery(j):",
        ARCHIVE_RECONCILE.lstrip("\n") + "def delivery(j, *, retire_only=False):",
    )
    source = replace_once(
        source,
        """    while j['tries'] < 5:
        admit_copy()
        save(j, tries=j['tries'] + 1)""",
        """    while retire_only or j['tries'] < 5:
        admit_copy()
        if not retire_only:
            save(j, tries=j['tries'] + 1)""",
    )
    source = replace_once(
        source, "            if 'report_name' not in j:",
        """            if 'report_name' not in j and retire_only:
                raise ValueError('no persisted archived report destination')
            if 'report_name' not in j:""",
    )
    source = replace_once(source, "                if not receipt_src.exists():",
                          "                if not retire_only and not receipt_src.exists():")
    source = replace_once(source, "                if digest(receipt_src) != receipt_sha:",
                          "                if not retire_only and digest(receipt_src) != receipt_sha:")
    start = "            for p, dest, h in files:\n"
    stop = "            a, b = f'{base}/taken/{n}'"
    first, last = source.index(start), source.index(stop)
    checks = source[first:last].replace(
        "else{{'MISSING'}}\")", "else{{'MISSING'}}\", stage='receipt-status')"
    ).replace("+ expect)", "+ expect, stage='receipt-publish')")
    source = replace_once(source, source[first:last],
                          "            if not retire_only:\n" + "".join("    " + line for line in checks.splitlines(keepends=True)))
    source = replace_once(
        source,
        '''                       "if((Test-Path -LiteralPath $a) -or !(Test-Path -LiteralPath $b) -or (Get-InboxSha256 $b) -cne $h){'CONFLICT'; return}; 'OK'")''',
        '''                       "if((Test-Path -LiteralPath $a) -or !(Test-Path -LiteralPath $b) -or (Get-InboxSha256 $b) -cne $h){'CONFLICT'; return}; 'OK'",
                       stage='request-retire')''',
    )
    source = replace_once(
        source,
        """        except Transport as e:
            if e.args == (75,):
                raise
            if j['tries'] < 5:""",
        """        except Transport as e:
            if retire_only or e.args == (75,):
                raise
            save(j, last_delivery_stage=e.stage, last_delivery_exit=e.args[0])
            if j['tries'] < 5:""",
    )
    source = replace_once(
        source,
        """        finish(j)
        return
    save(j, phase='delivery-failed')""",
        """        if retire_only:
            print(f"PC inbox: reconciled {n}; receipt, report and retained request hashes verified.",
                  flush=True)
        else:
            finish(j)
        return
    save(j, phase='delivery-failed')""",
    )
    source = replace_once(
        source,
        """    if action == 'poll':
        poll_window()
        return""",
        """    if action == 'poll':
        poll_window()
        return
    if action == 'reconcile-delivered':
        reconcile_archived_delivery(sys.argv[3])
        return""",
    )
    return replace_once(
        source,
        """  --v3-execute|--v3-resume-delivery) control "${1#--v3-}"; exit $? ;;""",
        """  --v3-execute|--v3-resume-delivery) control "${1#--v3-}"; exit $? ;;
  --v3-reconcile-delivered)
    [[ $# -eq 2 ]] || exit 65
    exec 9>>"$D/worker.lock"
    flock -n 9 || exit 75
    control reconcile-delivered "$2"; exit $? ;;""",
    )


def worker(source):
    source = replace_once(source, "def poll_window():", V3_RECOVERY.lstrip("\n") + "def poll_window():")
    source = replace_once(
        source,
        """            if j['phase'] in ('intent', 'claimed', 'capacity'):
                op(j, 'return', seconds(PC_COMMAND_TIMEOUT))
                finish(j)
            elif j['phase'] in ('delivery', 'delivery-failed'):
                detached('--v3-resume-delivery')
            else:
                raise ValueError('prior launch outcome unknown; preserve for review')""",
        "            resume_existing_claim(j, seconds)",
    )
    return alert(patch_delivery(source))


def alert(source):
    return replace_once(
        source,
        """        send_alert('AMBER: Inbox report delivery failed after five attempts: ' + j['name'][:-3], ALERTS_DEST, None)
    except (OSError, ValueError, RuntimeError, ImportError, subprocess.TimeoutExpired):
        print('PC inbox AMBER send not verified; not retried.', file=sys.stderr)""",
        """        verified = send_alert(
            'AMBER: Inbox report delivery failed after five attempts: ' + j['name'][:-3],
            ALERTS_DEST, None,
        )
    except (OSError, ValueError, RuntimeError, ImportError, subprocess.TimeoutExpired):
        verified = False
    if not verified:
        print('PC inbox AMBER send not verified; not retried.', file=sys.stderr)""",
    )


def candidates(sources):
    output = {}
    for name, patch in (("inbox_unwedge.py", unwedge), ("pc_inbox.sh", worker)):
        blob = (sources / name).read_bytes()
        if hashlib.sha256(blob).hexdigest() != HASHES[name]:
            raise ValueError(f"{name} does not match the reviewed source hash")
        output[name] = patch(blob.decode("utf-8")).encode("utf-8")
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, help="directory with the original script snapshots")
    parser.add_argument("output", type=Path, help="new local candidate directory")
    args = parser.parse_args()
    try:
        output = candidates(args.sources)
        args.output.mkdir()
        for name, data in output.items():
            (args.output / name).write_bytes(data)
    except (OSError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()

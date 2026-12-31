"""Runs a patched notify-josh.ps1 in a sandbox with a stand-in sender. Usage: test_notify.py notify-josh.ps1"""
import json, os, pathlib, re, subprocess, sys, tempfile
src = open(sys.argv[1], encoding='utf-8-sig').read()
def variant(result):
    i = src.index('function Send-TelegramDirectLocal('); j = src.index('\n}', i) + 2
    return src[:i] + 'function Send-TelegramDirectLocal([string]$m) { Add-Content $env:FAKE_LOG $m; return $%s }' % result + src[j:]
def run(result, note, alerts=None, hour='12', extra=()):
    d = pathlib.Path(tempfile.mkdtemp(prefix='nj-test-')); al = alerts(d) if alerts else d / 'alerts'
    (d / 'n.ps1').write_text(variant(result), encoding='utf-8-sig')
    env = dict(os.environ, HERMES_ALERTS_DIR=str(al), FAKE_LOG=str(d / 'sent.txt'))
    env.pop('PSModulePath', None)
    r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(d / 'n.ps1'), '-Json', '-CalmStatePath', str(d / 'calm'),
        '-MorningQueuePath', str(d / 'q.jsonl'), '-PerthHourOverride', hour, *extra, note], env=env, capture_output=True, text=True, timeout=120)
    sent = (d / 'sent.txt').read_text(encoding='utf-8', errors='replace').count('[PC]') if (d / 'sent.txt').exists() else 0
    count = lambda s: len(list((al / s).glob('*.txt'))) if al.is_dir() and (al / s).is_dir() else 0
    return dict(rc=r.returncode, sent=sent, new=count('new'), filed=count('failed-local-sent'), queue=(d / 'q.jsonl').exists(), json=(json.loads(r.stdout).get('direct_bypass') if r.stdout.strip() else None), err=r.stderr[:200])
def blocked(d):
    p = d / 'blocked'; p.write_text('x'); return p
cases = [
 ('red sent',        run('true',  'RED made-up test'),                    dict(rc=0, sent=1, new=0, filed=1, json=True)),
 ('amber sent',      run('true',  'AMBER made-up test'),                  dict(rc=0, sent=1, new=0, filed=1, json=True)),
 ('info sent',       run('true',  'INFO made-up test'),                   dict(rc=0, sent=1, new=0, filed=1, json=True)),
 ('send fails',      run('false', 'RED made-up test'),                    dict(rc=0, sent=1, new=1, filed=0, json=False)),
 ('disk refuses',    run('true',  'RED made-up test', blocked),           dict(rc=0, sent=1, json=True)),
 ('both fail',       run('false', 'RED made-up test', blocked),           dict(rc=1, sent=1)),
 ('night amber',     run('true',  'AMBER made-up test', hour='23'),       dict(rc=0, sent=0, new=0, queue=True)),
 ('night red',       run('true',  'RED made-up test', hour='23'),         dict(rc=0, sent=1, filed=1)),
]
bad = 0
for name, got, want in cases:
    ok = all(got[k] == v for k, v in want.items()); bad += not ok
    print('ok  ' if ok else 'FAIL', name, '' if ok else got)
sys.exit(bool(bad))

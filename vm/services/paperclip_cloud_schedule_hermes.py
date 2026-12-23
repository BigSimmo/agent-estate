# Lists Hermes Cloud's cron jobs. Sent over SSH to `python3 -I -` and run there, so it uses the standard library
# only. Read-only. It prints one JSON line of allow-listed fields: prompts, scripts, delivery targets, origins and
# error text never leave that machine, and a name Hermes made from a prompt or script is dropped here.
import json
import os
import sys
from datetime import datetime

HOME = '/opt/data'


def text(value):
    return value if isinstance(value, str) else ''


def millis(value):
    try:
        stamp = datetime.fromisoformat(text(value).replace('Z', '+00:00'))
        return int(stamp.astimezone().timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        return None


def made_from(name, source):
    """True when `name` is the start of `source`: Hermes names an unnamed job from its first 50 characters."""
    source = ' '.join(source.split()).lower()
    name = ' '.join(name.split()).lower()
    return bool(name and source) and (source == name or (len(name) >= 20 and source.startswith(name)))


def safe_name(job):
    name = text(job.get('name')).strip()
    skills = job.get('skills') if isinstance(job.get('skills'), list) else []
    sources = [job.get('prompt'), job.get('script'), job.get('skill'), *skills]
    for source in map(text, sources):
        if name == source.strip()[:50].strip() or made_from(name, source):
            return None
    return name or None


def schedule_of(schedule):
    """Built from the structured fields only; `display` can hold free text."""
    kind = schedule.get('kind')
    if kind == 'cron':
        return text(schedule.get('expr')) or 'cron'
    if kind == 'interval' and type(schedule.get('minutes')) is int:
        return 'every %dm' % schedule['minutes']
    return 'once' if kind == 'once' else 'unknown'


def row(job):
    schedule = job.get('schedule') if isinstance(job.get('schedule'), dict) else {}
    repeat = job.get('repeat') if isinstance(job.get('repeat'), dict) else {}
    state = text(job.get('state'))
    return {
        'id': text(job.get('id')),
        'name': safe_name(job),
        'schedule': schedule_of(schedule),
        # The scheduler fires only an enabled job with no pause marker.
        'enabled': bool(job.get('enabled', True)) and state != 'paused' and not job.get('paused_at'),
        'oneShot': schedule.get('kind') == 'once' or repeat.get('times') == 1,
        'lastRunMs': millis(job.get('last_run_at')),
        'nextRunMs': millis(job.get('next_run_at')),
        'lastStatus': text(job.get('last_status'))[:20],
        'broken': state == 'error',
        'running': False,
    }


def read_file(path):
    """(records, understood) for one jobs.json. Raises FileNotFoundError when there is none."""
    with open(path, encoding='utf-8-sig') as handle:
        data = json.loads(handle.read(), strict=False)
    jobs = data.get('jobs') if isinstance(data, dict) else data
    if isinstance(jobs, dict):
        jobs = [{**v, 'id': v.get('id') or k} if isinstance(v, dict) else v for k, v in jobs.items()]
    if not isinstance(jobs, list):
        raise ValueError('no job list')
    records = [job for job in jobs if isinstance(job, dict) and text(job.get('id'))]
    return records, len(records) == len(jobs)


def collect(home=HOME):
    """Every profile's jobs. Any store that exists but cannot be read makes the list partial."""
    jobs, found, problem = [], 0, None
    stores = [home]
    try:
        stores += [os.path.join(home, 'profiles', name) for name in sorted(os.listdir(os.path.join(home, 'profiles')))
                   if os.path.isdir(os.path.join(home, 'profiles', name))]
    except FileNotFoundError:
        pass
    except OSError:
        problem = 'some job files unreadable'
    for store in stores:
        try:
            records, understood = read_file(os.path.join(store, 'cron', 'jobs.json'))
            found += 1
            if not understood:
                problem = problem or 'some entries not understood'
            for record in records:
                try:
                    jobs.append(row(record))
                except Exception:
                    problem = problem or 'some entries not understood'
        except FileNotFoundError:
            continue
        except Exception:
            problem = 'some job files unreadable'
    if not found:
        problem = problem or 'no job files found'
    return {'jobs': jobs, 'problem': problem}


if __name__ == '__main__':
    print(json.dumps(collect(*sys.argv[1:2])))

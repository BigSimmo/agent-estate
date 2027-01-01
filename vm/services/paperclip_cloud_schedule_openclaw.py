# Lists OpenClaw Cloud's cron jobs through the gateway client the cloud worker already uses (its own token and
# paired device; this never pairs or creates a key). Read-only: the one method called is cron.list. It prints one
# JSON line of allow-listed fields: payloads, descriptions, delivery targets and error text are never printed.
import json
import os
import sys
import time

PAGE = 100
MAX_PAGES = 50


def text(value):
    return value if isinstance(value, str) else ''


def number(value):
    return value if type(value) in (int, float) and 0 < value < 1e14 else None


def safe_name(job):
    """None for a name the gateway made from the job's own message."""
    name = text(job.get('name')).strip()
    payload = job.get('payload') if isinstance(job.get('payload'), dict) else {}
    short = ' '.join(name.rstrip('.\u2026').split()).lower()
    for source in (payload.get('message'), payload.get('text'), payload.get('command')):
        source = ' '.join(text(source).split()).lower()
        if short and source and (source == short or (len(short) >= 20 and source.startswith(short))):
            return None
    return name or None


def schedule_of(schedule):
    kind = schedule.get('kind')
    if kind == 'cron':
        return text(schedule.get('expr')) or 'cron'
    every = number(schedule.get('everyMs'))
    if kind == 'every' and every:
        return 'every %dm' % max(1, round(every / 60000))
    return 'once' if kind == 'at' else 'unknown'


def row(job):
    schedule = job.get('schedule') if isinstance(job.get('schedule'), dict) else {}
    state = job.get('state') if isinstance(job.get('state'), dict) else {}
    return {
        'id': text(job.get('id')),
        'name': safe_name(job),
        'schedule': schedule_of(schedule),
        'enabled': job.get('enabled') is not False,
        'oneShot': schedule.get('kind') == 'at' or job.get('deleteAfterRun') is True,
        'lastRunMs': number(state.get('lastRunAtMs')),
        # A gated job skips on purpose when there is nothing to do: its gate's last look shows it is alive.
        'lastLookMs': number(state.get('lastTriggerEvalAtMs')),
        'nextRunMs': number(state.get('nextRunAtMs')),
        'lastStatus': (text(state.get('lastRunStatus')) or text(state.get('lastStatus')))[:20],
        'broken': False,
        'running': bool(state.get('runningAtMs')),
        'runningSinceMs': number(state.get('runningAtMs')),
        'lastDurationMs': number(state.get('lastDurationMs')),
    }


def collect(gateway):
    """All pages of cron.list. Rows already read are kept when a later page fails, and the list is marked partial."""
    jobs, seen, offset, total = [], set(), 0, None

    def done(problem):
        return {'jobs': jobs, 'problem': problem}

    try:
        hello = gateway.connect()
        if not hello.get('ok'):
            return done('not permitted')
        for _ in range(MAX_PAGES):
            reply = gateway.call('cron.list', {'includeDisabled': True, 'limit': PAGE, 'offset': offset},
                                 time.monotonic() + 30)
            result = reply.get('payload') if reply.get('ok') else None
            if not isinstance(result, dict) or not isinstance(result.get('jobs'), list):
                return done('partly read' if jobs else 'listing refused')
            understood = True
            for job in result['jobs']:
                if not isinstance(job, dict) or not text(job.get('id')):
                    understood = False
                elif job['id'] not in seen:
                    seen.add(job['id'])
                    jobs.append(row(job))
            if not understood:
                return done('some entries not understood')
            total = number(result.get('total')) or total
            more = result.get('hasMore') is True or bool(total and len(seen) < total)
            if not more:
                return done(None)
            following = result.get('nextOffset')
            following = following if type(following) is int else offset + len(result['jobs'])
            if following <= offset:
                return done('partly read')
            offset = following
        return done('partly read')
    except Exception:
        return done('partly read' if jobs else 'unreachable')


def main():
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'worker', 'adapters'))
    gateway = None
    try:
        from watchdog_gw import GW
        gateway = GW()
        result = collect(gateway)
    except Exception:
        result = {'jobs': [], 'problem': 'unreachable'}
    finally:
        if gateway:
            gateway.close()
    print(json.dumps(result))


if __name__ == '__main__':
    main()

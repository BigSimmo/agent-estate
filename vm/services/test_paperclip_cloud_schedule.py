import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import paperclip_cloud_schedule_hermes as hermes
import paperclip_cloud_schedule_openclaw as openclaw

# Invented canaries: none may be printed by either reader.
PATH, TOKEN, PROMPT = '/srv/canary-dir/run', '--token=x', 'Summarise the canary inbox and tell me what matters'
SECRET = [PATH, TOKEN, PROMPT[:20], 'SECRETVALUE']


def write(home, relative, data):
    path = os.path.join(home, relative)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(data if isinstance(data, str) else json.dumps(data))


def hermes_job(ident, **extra):
    return {'id': ident, 'name': 'Tidy notes', 'prompt': 'SECRETVALUE ' + PATH + ' ' + TOKEN, 'script': PATH,
            'deliver': 'SECRETVALUE', 'origin': {'chat_id': 'SECRETVALUE'}, 'last_error': 'SECRETVALUE',
            'schedule': {'kind': 'cron', 'expr': '0 9 * * *', 'display': 'SECRETVALUE'}, 'enabled': True,
            'state': 'scheduled', 'last_run_at': '2026-12-18T09:00:00+08:00', 'last_status': 'ok',
            'next_run_at': '2026-12-19T09:00:00+08:00', **extra}


class HermesTest(unittest.TestCase):
    def test_reads_every_profile_without_prompts_or_prompt_made_names(self):
        with tempfile.TemporaryDirectory() as home:
            write(home, 'cron/jobs.json', {'jobs': [
                hermes_job('a'),
                hermes_job('b', prompt=PROMPT, name=PROMPT[:50].strip()),
                hermes_job('c', prompt='', name=PATH),
                hermes_job('d', schedule={'kind': 'once', 'run_at': 'x', 'display': 'SECRETVALUE'}, state='paused')]})
            write(home, 'profiles/second/cron/jobs.json', [hermes_job('e', schedule={'kind': 'interval', 'minutes': 30})])
            os.makedirs(os.path.join(home, 'profiles', 'empty'))
            result = hermes.collect(home)
        self.assertIsNone(result['problem'])
        rows = {row['id']: row for row in result['jobs']}
        self.assertEqual(sorted(rows), ['a', 'b', 'c', 'd', 'e'])
        printed = json.dumps(result)
        for canary in SECRET:
            self.assertNotIn(canary, printed)
        self.assertEqual(rows['a']['name'], 'Tidy notes')
        self.assertIsNone(rows['b']['name'])
        self.assertIsNone(rows['c']['name'])
        self.assertEqual(rows['a']['lastRunMs'], 1797555600000)
        self.assertEqual((rows['d']['schedule'], rows['d']['oneShot'], rows['d']['enabled']), ('once', True, False))
        self.assertEqual(rows['e']['schedule'], 'every 30m')

    def test_a_store_that_cannot_be_read_makes_the_list_partial(self):
        with tempfile.TemporaryDirectory() as home:
            self.assertEqual(hermes.collect(home), {'jobs': [], 'problem': 'no job files found'})
            write(home, 'cron/jobs.json', {'jobs': [hermes_job('a'), 'junk']})
            self.assertEqual(hermes.collect(home)['problem'], 'some entries not understood')
            write(home, 'profiles/bad/cron/jobs.json', 'SECRETVALUE not json')
            result = hermes.collect(home)
        self.assertEqual(result['problem'], 'some job files unreadable')
        self.assertEqual(len(result['jobs']), 1)
        self.assertNotIn('SECRETVALUE', json.dumps(result))


def claw_job(ident, **extra):
    return {'id': ident, 'name': 'Tidy notes', 'description': 'SECRETVALUE', 'enabled': True,
            'schedule': {'kind': 'every', 'everyMs': 3600000}, 'delivery': {'to': 'SECRETVALUE'},
            'payload': {'kind': 'agentTurn', 'message': 'SECRETVALUE ' + PATH},
            'state': {'lastRunAtMs': 1000, 'nextRunAtMs': 2000, 'lastRunStatus': 'ok', 'lastError': 'SECRETVALUE'},
            **extra}


class Gateway:
    def __init__(self, *pages, hello=True):
        self.pages, self.hello, self.calls = list(pages), hello, []

    def connect(self):
        return {'ok': self.hello}

    def call(self, method, params, deadline):
        self.calls.append((method, params))
        page = self.pages.pop(0)
        if isinstance(page, Exception):
            raise page
        return page


def page(jobs, **extra):
    return {'ok': True, 'payload': {'jobs': jobs, **extra}}


class OpenClawTest(unittest.TestCase):
    def test_says_since_when_a_job_has_been_running(self):
        row = openclaw.row(claw_job('a', state={'runningAtMs': 5000, 'lastDurationMs': 900}))
        self.assertEqual((row['running'], row['runningSinceMs'], row['lastDurationMs']), (True, 5000, 900))
        idle = openclaw.row(claw_job('b'))
        self.assertEqual((idle['running'], idle['runningSinceMs']), (False, None))
        gated = openclaw.row(claw_job('c', state={'lastRunAtMs': 1000, 'lastTriggerEvalAtMs': 7000}))
        self.assertEqual((gated['lastRunMs'], gated['lastLookMs']), (1000, 7000))

    def test_reads_all_pages_with_only_cron_list(self):
        gateway = Gateway(page([claw_job('a')], total=2, hasMore=True, nextOffset=1),
                          page([claw_job('b', name=PROMPT[:40] + '…', payload={'message': PROMPT},
                                         schedule={'kind': 'at', 'at': 'SECRETVALUE'})], total=2, hasMore=False))
        result = openclaw.collect(gateway)
        self.assertIsNone(result['problem'])
        self.assertEqual([row['id'] for row in result['jobs']], ['a', 'b'])
        self.assertEqual([call[0] for call in gateway.calls], ['cron.list', 'cron.list'])
        self.assertEqual([call[1]['offset'] for call in gateway.calls], [0, 1])
        self.assertTrue(all(call[1]['includeDisabled'] for call in gateway.calls))
        first, second = result['jobs']
        self.assertEqual((first['name'], first['schedule'], first['lastStatus']), ('Tidy notes', 'every 60m', 'ok'))
        self.assertEqual((second['name'], second['schedule'], second['oneShot']), (None, 'once', True))
        for canary in SECRET:
            self.assertNotIn(canary, json.dumps(result))

    def test_failures_are_named_and_never_look_complete(self):
        more = page([claw_job('a')], hasMore=True)
        cases = [(Gateway(hello=False), 'not permitted', 0),
                 (Gateway({'ok': False, 'error': {'message': 'SECRETVALUE'}}), 'listing refused', 0),
                 (Gateway(TimeoutError('SECRETVALUE')), 'unreachable', 0),
                 (Gateway(more, TimeoutError()), 'partly read', 1),
                 (Gateway(more, {'ok': False}), 'partly read', 1),
                 (Gateway(more, page([], hasMore=True)), 'partly read', 1),
                 (Gateway(page([claw_job('a'), 'junk'])), 'some entries not understood', 1)]
        for gateway, problem, count in cases:
            result = openclaw.collect(gateway)
            self.assertEqual((result['problem'], len(result['jobs'])), (problem, count))
            self.assertNotIn('SECRETVALUE', json.dumps(result))


if __name__ == '__main__':
    unittest.main()

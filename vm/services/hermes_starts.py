"""Hermes pre_llm_call observer. Stages metadata only; never returns prompt context."""
import json
import logging
import os
from pathlib import Path
import subprocess
import uuid
from datetime import datetime, timezone

ROUTES = {k:k for k in ('telegram','desktop','cli','schedule','worker','subagent')}
ROUTES['cron'] = 'schedule'


def observe(*, platform='', session_id='', turn_id='', **_):
    try:
        queue = Path(os.environ['PAPERCLIP_START_QUEUE'])
        if not queue.is_absolute() or not session_id or not turn_id:
            raise ValueError('missing start identity')
        route = ROUTES[platform]
        agent = uuid.UUID(os.environ['PAPERCLIP_START_AGENT'])
        project = uuid.UUID(os.environ['PAPERCLIP_START_PROJECT'])
        run = uuid.uuid5(agent,json.dumps([session_id,turn_id]))
        event = dict(eventId=str(uuid.uuid5(run,'start')),runId=str(run),issueId=None,
                     agentId=str(agent),projectId=str(project),route=route,
                     startedAt=datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z'))
        # Already linked worker runs must use their actual board identity, not a synthetic tracker.
        if os.environ.get('PAPERCLIP_RUN_ID') or os.environ.get('PAPERCLIP_TASK_ID') or os.environ.get('PAPERCLIP_ISSUE_ID'):
            raise ValueError('linked worker requires board observer')
        subprocess.run(['node',str(Path(__file__).with_name('paperclip-starts.mjs')),'observe',str(queue)],
                       input=json.dumps(event).encode(),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                       check=True,timeout=5,env={k:os.environ[k] for k in ('PATH','SystemRoot','WINDIR') if k in os.environ})
    except Exception:
        logging.getLogger(__name__).warning('Paperclip start not recorded; coverage unknown')


def register(ctx):
    ctx.register_hook('pre_llm_call',observe)

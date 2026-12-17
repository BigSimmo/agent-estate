import json, os, sqlite3, sys, tempfile, unittest, uuid
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'services'))
from hermes_starts import register

class Starts(unittest.TestCase):
    def test_real_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = str(Path(tmp)/'starts.db')
            env = dict(PAPERCLIP_START_QUEUE=file, PAPERCLIP_START_AGENT=str(uuid.uuid4()), PAPERCLIP_START_PROJECT=str(uuid.uuid4()))
            with patch.dict(os.environ, env, clear=False):
                hooks = {}
                register(type('Ctx', (), {'register_hook':staticmethod(hooks.__setitem__)})())
                for platform in ['telegram','desktop','cli','cron','worker','subagent']:
                    event = dict(platform=platform,turn_id=uuid.uuid4().hex, session_id='not-stored',user_message='not-stored',conversation_history=['not-stored'])
                    for _ in range(2): self.assertIsNone(hooks['pre_llm_call'](**event))
                with sqlite3.connect(file) as db:
                    rows=db.execute('SELECT payload,state FROM starts').fetchall()
                    self.assertEqual(len(rows),6)
                    self.assertNotIn('not-stored',str(rows))
                    self.assertEqual({json.loads(x)['route'] for x,_ in rows},{'telegram','desktop','cli','schedule','worker','subagent'})
                    self.assertEqual({y for _,y in rows},{'pending'})
if __name__=='__main__': unittest.main()

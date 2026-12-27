"""Synthetic checks. Never request provider browsers or private links."""
import asyncio
import contextlib
import io
from types import SimpleNamespace
from unittest.mock import Mock
from pathlib import Path
import pytest
from aiohttp.test_utils import TestClient, TestServer
import bu_autonomy
import bu_session as bu
import bu_viewer as viewer


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setenv('BU_LEDGER_PATH', str(tmp_path/'events.jsonl'))
    monkeypatch.setenv('BU_TEST_NO_SIDE_EFFECTS','0')
    monkeypatch.setattr(bu_autonomy, '_needs_login_info', Mock(side_effect=AssertionError('Do not inspect during takeover')))
    monkeypatch.setattr(bu,'call',Mock(return_value={'id':'demo','status':'active','liveUrl':'https://example.test/'}))
    monkeypatch.setattr(viewer,'launch',Mock(return_value='https://example.test/view'))
    return SimpleNamespace(id='demo',timeout=0,poll=.01)


def test_private_cards_and_wait(ledger, monkeypatch):
    # Only Windows offers the viewer. Keep the host OS unchanged for pathlib and pytest.
    windows = Mock(wraps=bu.os)
    windows.name = 'nt'
    windows.environ = bu.os.environ
    monkeypatch.setattr(bu, 'os', windows)
    viewer.record('demo','one','human')
    with contextlib.redirect_stdout(io.StringIO()):
        for mode in ('phone','desktop'):
            card=bu.handover('demo',mode=mode)
            assert 'Hand back' in card[mode+'_card'] and 'reply' not in card[mode+'_card'].lower()
            assert card['handback']=='button' and card['wait_command'].endswith('demo')
        assert not bu_autonomy.wait_handover(ledger)['resumed']
        with pytest.raises(SystemExit):
            bu_autonomy.resume(ledger)
        viewer.record('demo','one','expired')
        assert not bu_autonomy.wait_handover(ledger)['resumed']
        viewer.record('demo','two','returned')
        assert bu_autonomy.wait_handover(ledger)['resumed']
        assert not bu._ledger_read()['demo']['handover']
        viewer.launch.return_value=None
        assert bu.handover('demo')['handback']=='reply'
        assert not bu._ledger_read()['demo']['viewer']


def test_replacement_cannot_release_current_session(ledger,monkeypatch):
    viewer.record('demo','old','human')
    ledger.timeout=2
    monkeypatch.setattr(bu_autonomy.time,'sleep',lambda _: viewer.record('demo','new','returned'))
    assert bu_autonomy.wait_handover(ledger)['control']=='replaced'


@pytest.mark.asyncio
async def test_cloud_layout_and_handback(ledger):
    mod=viewer.load_viewer()
    class Dummy(mod.Cdp):
        async def call(self,method,params=None,**kw):
            calls.append((method,params))
            return {}
    cdp=Dummy(None)
    cdp.targets={'a':{'targetId':'a','type':'page','ws_url':'internal-only'}}
    assert 'ws_url' not in cdp.list_targets()[0]
    calls=[]
    stop=asyncio.Event()
    viewer.record('demo','one','human')
    app=mod.build_app({'token':'synthetic','mode':'browser-use'},cdp,stop,
                      on_return=lambda:viewer.record('demo','one','returned'))
    async with TestClient(TestServer(app)) as client:
        assert (await client.post('/handback')).status==403
        r=await client.post('/auth',json={'token':'synthetic'})
        hdr={'Cookie':mod.SESSION_COOKIE+'='+r.cookies[mod.SESSION_COOKIE].value}
        async with client.ws_connect('/ws?layout=phone&width=375&height=677',headers=hdr) as ws:
            await ws.receive_json()
            assert cdp.remote_metrics['width']==375 and cdp.remote_metrics['height']==677
            await ws.send_json({'type':'layout','layout':'phone','width':390,'height':723})
            assert (await ws.receive_json())['layout']=='phone'
            assert cdp.remote_metrics['width']==390 and cdp.remote_metrics['height']==723
            await ws.send_json({'type':'reload'})
            await ws.send_json({'type':'scroll','x':43,'y':100,'dy':5})
        assert not stop.is_set()
        assert not bu_autonomy.wait_handover(ledger)['resumed']
        assert (await client.post('/handback',headers=hdr)).status==200
        assert stop.is_set() and bu_autonomy.wait_handover(ledger)['resumed']
        assert any(m=='Page.reload' for m,_ in calls)
        assert any(m=='Input.dispatchMouseEvent' and p['x']==43 for m,p in calls)
        assert (await client.post('/input',headers=hdr,json={'type':'reload'})).status==410


def test_local_window_cannot_close_new_browser(monkeypatch,tmp_path):
    mod=viewer.load_viewer()
    monkeypatch.setattr(mod,'STATE',tmp_path/'state.json')
    monkeypatch.setattr(mod,'finish',Mock())
    monkeypatch.setattr(mod,'pid_alive',lambda _:True)
    mod.write_state({'mode':'headed-local','session_id':'new','launched_pid':12345})
    assert not mod.local_handback('old')
    mod.finish.assert_not_called()
    assert mod.local_handback('new')
    mod.finish.assert_called_once()



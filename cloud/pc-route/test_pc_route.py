"""Fake-only tests for the pc route choice. No real host, key or ESTOP is touched."""
import os,re,subprocess,tempfile,unittest,socket
SRC=os.environ.get('PC_SRC',os.path.join(os.path.dirname(os.path.abspath(__file__)),'pc'))
SSH='''#!/usr/bin/env python3
import sys,os,socket
a=sys.argv[1:]; D=os.environ['FAKE']; log=lambda t: open(D+'/log','a').write(t+'\\n')
host='cloudflare' if 'pc-cf' in a else 'tailscale'
sock=[x.split('=',1)[1] for x in a if x.startswith('ControlPath=')]
if '-O' in a:
    log('close '+host)
    if sock and os.path.exists(sock[0]): os.unlink(sock[0])
    sys.exit(0)
if '-fN' in a:
    log('open '+host)
    if host in os.environ.get('HANG','').split():
        import time; time.sleep(30)
    n=open(D+'/log').read().count('open ')
    if host in os.environ.get('DOWN','').split() or n<=int(os.environ.get('DOWN_FIRST','0')) or n>int(os.environ.get('DOWN_AFTER','999')):
        sys.stderr.write('made-up login error\\n'); sys.exit(255)
    socket.socket(socket.AF_UNIX).bind(sock[0]); sys.exit(0)
assert 'ProxyCommand=false' in a and 'ControlMaster=no' in a
log('send '+host); print('ran'); sys.exit(int(os.environ.get('RC','0')))
'''
GATE='''import os,sys
D=os.environ['FAKE']; n=len(open(D+'/gate').read()) if os.path.exists(D+'/gate') else 0
open(D+'/gate','a').write('x'); sys.exit(3 if n>=int(os.environ.get('STOP_AFTER','999')) else 0)
'''
class T(unittest.TestCase):
    def go(self,order='cloudflare\ntailscale\n',cmd='do-thing',down=None,limit=None,dead_exit=False,**env):
        tmp=tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR','/tmp'))
        self.addCleanup(tmp.cleanup)
        d=tmp.name
        for p in('bin','pc-ssh','r/run','scripts','cache'): os.makedirs(d+'/'+p)
        ssh_src = SSH.replace(
            "if sock and os.path.exists(sock[0]): os.unlink(sock[0])",
            "pass" if dead_exit else "if sock and os.path.exists(sock[0]): os.unlink(sock[0])",
        )
        with open(d+'/bin/ssh','w') as f: f.write(ssh_src)
        os.chmod(d+'/bin/ssh',0o755)
        with open(d+'/scripts/preflight_safety.py','w') as f: f.write(GATE)
        if down is not None:
            with open(d+'/r/down','w') as f: f.write(down)
        if order is not None:
            with open(d+'/r/order','w') as f: f.write(order)
        M={'cf-route':'r','pc-ssh':'pc-ssh','scripts':'scripts','cache':'cache'}
        with open(SRC) as f: raw_src=f.read()
        s=re.sub(r'/opt/data/(cf-route|pc-ssh|scripts|cache)\b',lambda m:d+'/'+M[m[1]],raw_src).replace('backoff=(2 5 15)','backoff=(0 0 0)')
        assert '/opt/data' not in s.replace(d,''),'real path left in the test copy'
        with open(d+'/pc','w') as f: f.write(s)
        r=subprocess.run((['timeout',limit] if limit else [])+['bash',d+'/pc',cmd],capture_output=True,text=True,timeout=60,env={**os.environ,'PATH':d+'/bin:'+os.environ['PATH'],'FAKE':d,**env})
        if os.path.exists(d+'/log'):
            with open(d+'/log') as f: log=f.read().split('\n')[:-1]
        else:
            log=[]
        self.assertEqual(os.listdir(d+'/r/run'),[],'link left behind')
        self.assertFalse(os.path.exists(d+'/pc-ssh/mux-timeouts.count'),'legacy mux count written')
        self.assertFalse(os.path.exists(d+'/cache/pc-mux-archive'),'legacy mux archive created')
        return r,log
    def sends(self,l): return [x for x in l if x.startswith('send')]
    def test_cloudflare_first(self):
        r,l=self.go(); self.assertEqual((r.returncode,l),(0,['open cloudflare','send cloudflare','close cloudflare']))
    def test_falls_to_tailscale(self):
        r,l=self.go(DOWN='cloudflare'); self.assertEqual((r.returncode,self.sends(l)),(0,['send tailscale']))
    def test_falls_to_cloudflare(self):
        r,l=self.go('tailscale\ncloudflare\n',DOWN='tailscale'); self.assertEqual((r.returncode,self.sends(l)),(0,['send cloudflare']))
    def test_missing_or_bad_order_uses_nothing_unsafe(self):
        r,l=self.go(None); self.assertEqual(self.sends(l),['send tailscale'])
        r,l=self.go('nonsense\n'); self.assertEqual((r.returncode,self.sends(l)),(255,[]))
    def test_both_down_sends_nothing(self):
        r,l=self.go(DOWN='cloudflare tailscale'); self.assertEqual((r.returncode,self.sends(l)),(255,[])); self.assertIn('nothing was sent',r.stderr)
    def test_cut_after_send_never_resends(self):
        r,l=self.go(RC='255'); self.assertEqual((r.returncode,self.sends(l)),(255,['send cloudflare'])); self.assertIn('may already have run',r.stderr)
    def test_caller_time_limit_is_kept_when_a_login_hangs(self):
        import time; s=time.time(); r,l=self.go(limit='3',HANG='cloudflare'); self.assertLess(time.time()-s,12); self.assertEqual((r.returncode,self.sends(l)),(124,[]))
    def test_reads_retry_when_no_route_opens_at_first(self):
        r,l=self.go(cmd='hostname',DOWN_FIRST='2'); self.assertEqual((r.returncode,self.sends(l)),(0,['send cloudflare']))
        r,l=self.go(DOWN_FIRST='2'); self.assertEqual((r.returncode,self.sends(l)),(255,[]))
    def test_never_says_unsent_after_a_send(self):
        r,l=self.go(PC_IDEMPOTENT='1',RC='255',DOWN_AFTER='1'); self.assertEqual((r.returncode,len(self.sends(l))),(255,1)); self.assertNotIn('nothing was sent',r.stderr)
    def test_route_marked_down_goes_last(self):
        r,l=self.go(down='cloudflare\n'); self.assertEqual(l[0],'open tailscale')
        r,l=self.go(down='cloudflare\ntailscale\n'); self.assertEqual(self.sends(l),['send cloudflare'])
    def test_login_error_is_shown(self):
        r,l=self.go(DOWN='cloudflare'); self.assertIn('made-up login error',r.stderr)
    def test_exit_code_passes_through(self):
        r,l=self.go(RC='77'); self.assertEqual((r.returncode,len(self.sends(l))),(77,1))
    def test_only_allowlisted_reads_retry(self):
        r,l=self.go(cmd='hostname',RC='255'); self.assertEqual(len(self.sends(l)),4)
    def test_stop_refuses_at_every_step(self):
        for n in range(0,5):
            r,l=self.go(STOP_AFTER=str(n)); self.assertEqual((r.returncode,self.sends(l)),(3,[]),n)
        r,l=self.go(STOP_AFTER='4',DOWN='cloudflare'); self.assertEqual((r.returncode,self.sends(l)),(3,[]))
    def test_dead_socket_cleaned_when_exit_fails(self):
        r,l=self.go(dead_exit=True); self.assertEqual((r.returncode,l),(0,['open cloudflare','send cloudflare','close cloudflare']))
    def test_shortened_open_timeout_and_no_evict_pc_mux(self):
        with open(SRC) as f: src=f.read()
        self.assertNotIn('evict_pc_mux',src)
        self.assertIn('${PC_ROUTE_OPEN_TIMEOUT:-20}',src)
        self.assertIn('ConnectTimeout=10',src)
if __name__=='__main__': unittest.main(warnings="ignore")

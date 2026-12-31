import os, stat, subprocess, sys, tempfile, textwrap, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
LOGIN = 'sk-ant-oat01-' + ('Ab3_-xyZ9k' * 10)[:95]
CODE = 'a' * 30 + '#' + 'b' * 30

# Stands in for the real program: it hides the code, then draws a made-up login in pieces and skips a letter already on screen.
FAKE = '''#!/usr/bin/python3
import sys, time, tty
tty.setraw(0)
def w(t): sys.stdout.write(t); sys.stdout.flush()
link = 'https://claude.ai/oauth/authorize?made-up'
w('\\x1b]8;id=1;' + link + '\\x07' + link + '\\x1b]8;;\\x07\\r\\n\\x1b[2GPaste\\x1b[8Gcode\\x1b[13Ghere\\x1b[18Gif\\r\\n')
code = sys.stdin.buffer.raw.read(500).decode()
assert sys.stdin.buffer.raw.read(5) == b'\\r'
if code.startswith('r'):
    w('\\x1b[4GOAuth error: no\\r\\nPress\\x1b[8GEnter to\\x1b[17Gretry\\r\\n'); time.sleep(30)
login = %r
w('\\x1b[2G' + login[:40] + 'Q' + login[41:60]); time.sleep(.2)
w('\\r\\x1b[42G' + login[40] + '\\x1b[62G' + login[60:]); time.sleep(.2)
w('\\r\\n\\r\\nStore this token securely.\\r\\n')
''' % LOGIN


class Quiet(unittest.TestCase):
    def run_it(self, typed):
        with tempfile.TemporaryDirectory() as folder:
            program, file = os.path.join(folder, 'claude'), os.path.join(folder, 'login')
            with open(program, 'w') as out:
                out.write(FAKE)
            os.chmod(program, 0o700)
            done = subprocess.run([sys.executable, os.path.join(HERE, 'claude-signin-quiet.py'), file, program],
                                  input=typed, capture_output=True, text=True, timeout=40)
            saved = None
            if os.path.exists(file):
                self.assertEqual(stat.S_IMODE(os.stat(file).st_mode), 0o600)
                with open(file) as made:
                    saved = made.read()
            self.assertEqual(sorted(os.listdir(folder)), sorted(['claude'] + (['login'] if saved else [])))
            self.assertNotIn('sk-ant', done.stdout + done.stderr)
            self.assertNotIn(CODE, done.stdout + done.stderr)
            return done, saved

    def test_saves_the_exact_login_and_never_shows_it(self):
        done, saved = self.run_it('not a code\n' + CODE + '\n')
        self.assertEqual((done.returncode, saved), (0, LOGIN))
        self.assertEqual(done.stdout.split('\n')[:5], ['LINK https://claude.ai/oauth/authorize?made-up', 'CODE', 'AGAIN', 'CHECKING', 'SAVED'])

    def test_a_refused_code_saves_nothing(self):
        done, saved = self.run_it('r' + CODE + '\n')
        self.assertEqual((done.returncode, saved), (1, None))
        self.assertIn('refused', done.stderr)

    def test_a_closed_window_saves_nothing(self):
        done, saved = self.run_it('')
        self.assertEqual((done.returncode, saved), (1, None))


if __name__ == '__main__':
    unittest.main()

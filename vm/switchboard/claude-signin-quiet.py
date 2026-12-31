#!/usr/bin/env python3
"""Signs this server in to the owner's Claude plan with the unmodified program's own "claude setup-token".

The program runs in a private terminal, so its screen, which shows the year-long login, never reaches the owner's window.
The owner sees one link and gives back one short-lived code. The login goes straight from the program into one new file.
Usage: claude-signin-quiet.py FILE PROGRAM
"""
import fcntl, os, pty, re, select, shutil, signal, struct, sys, tempfile, termios, time

LIMIT = 15 * 60
LINK = re.compile(r'\x1b\]8;[^;]*;(https://claude\.(?:ai|com)/[^\s\x07\x1b]+)(?:\x07|\x1b\\)')
CODE = re.compile(r'[\w-]{20,500}#[\w-]{20,500}\Z', re.ASCII)
LOGIN = re.compile(r'(?<![\w-])sk-ant-oat\d\d-[\w-]{95,200}(?![\w-])', re.ASCII)
ESCAPE = re.compile(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([0-?]*)[ -/]*([@-~])|\x1b[ -/]*[0-~]')


def drawn(text):
    """The rows a real terminal would show. The program redraws only the letters that changed, so its raw output can skip some."""
    rows, row, col, at = {}, 0, 0, 0
    while at < len(text):
        escape = ESCAPE.match(text, at)
        if escape:
            at, kind = escape.end(), escape.group(2)
            digits = re.sub(r'\D.*', '', escape.group(1) or '')
            n = int(digits) if digits else 0
            if kind == 'A': row -= n or 1
            elif kind == 'B': row += n or 1
            elif kind == 'C': col += n or 1
            elif kind == 'D': col = max(0, col - (n or 1))
            elif kind == 'G': col = max(0, (n or 1) - 1)
            elif kind == 'K' and n in (0, 2):
                line = rows.get(row, {})
                rows[row] = {} if n == 2 else {c: v for c, v in line.items() if c < col}
            elif kind in ('J', 'H'): rows, row, col = {}, 0, 0
            continue
        letter, at = text[at], at + 1
        if letter == '\r': col = 0
        elif letter == '\n': row += 1
        elif letter == '\b': col = max(0, col - 1)
        elif letter >= ' ':
            rows.setdefault(row, {})[col] = letter
            col += 1
    return '\n'.join(''.join(line.get(c, ' ') for c in range(max(line, default=-1) + 1)) for _, line in sorted(rows.items()))


def say(text):
    print(text, flush=True)


def start(program, home):
    work = os.path.join(home, 'empty')
    os.mkdir(work)
    env = {'HOME': home, 'TMPDIR': home, 'CLAUDE_CONFIG_DIR': os.path.join(home, '.claude'), 'TERM': 'xterm-256color',
           'PATH': '/usr/bin:/bin', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1', 'DISABLE_AUTOUPDATER': '1'}
    pid, screen = pty.fork()
    if pid == 0:
        try:
            # Wide, so neither the link nor the login is ever split over two lines.
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 60, 1000, 0, 0))
            os.chdir(work)
            os.execve(program, ['claude', 'setup-token'], env)
        finally:
            os._exit(127)
    return pid, screen


def sign_in(program, home, owner=0, limit=LIMIT):
    """Returns the login. Nothing the program shows is printed, except its link."""
    pid, screen = start(program, home)
    text, typed, stage, end = '', b'', 'link', time.monotonic() + limit
    ended = False
    try:
        while True:
            left = end - time.monotonic()
            if left <= 0:
                raise SystemExit('Not signed in: timed out')
            ready, _, _ = select.select([] if ended else [screen] + ([owner] if stage == 'code' else []), [], [], 0 if ended else min(left, 1))
            if stage == 'login' and (not ready or ended):
                # Read only once the program has stopped drawing.
                shown = drawn(text)
                login = LOGIN.search(shown)
                if login:
                    return login.group(0)
                if 'Enter to retry' in shown:
                    raise SystemExit('Not signed in: Claude refused that code')
            if ended:
                raise SystemExit('Not signed in: Claude ended early')
            if screen in ready:
                try:
                    part = os.read(screen, 65536)
                except OSError:
                    part = b''
                text = (text + part.decode('utf-8', 'replace'))[-400000:]
                if stage == 'link':
                    link = LINK.search(text)
                    # The box for the code must be there too, or an early answer would be lost.
                    if link and 'Paste code here' in drawn(text):
                        stage = 'code'
                        say('LINK ' + link.group(1))
                        say('CODE')
                ended = not part
            if owner in ready:
                part = os.read(owner, 4096)
                typed += part
                if len(typed) > 8192:
                    raise SystemExit('Not signed in: too much was entered')
                while b'\n' in typed and stage == 'code':
                    line, typed = typed.split(b'\n', 1)
                    code = line.decode('ascii', 'replace').strip()
                    if not CODE.match(code):
                        say('AGAIN')
                        continue
                    stage, end = 'login', min(end, time.monotonic() + 120)
                    os.write(screen, code.encode())
                    time.sleep(0.5)  # The program takes a paste and an Enter that arrive together as one paste.
                    os.write(screen, b'\r')
                    say('CHECKING')
                if not part and stage == 'code':
                    raise SystemExit('Not signed in: nothing was entered')
    finally:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        os.close(screen)
        os.waitpid(pid, 0)


def main():
    if len(sys.argv) != 3:
        raise SystemExit('Not signed in: unexpected arguments')
    os.umask(0o077)
    for name in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(name, lambda *_: sys.exit('Not signed in: stopped'))
    file, program = sys.argv[1:]
    home = tempfile.mkdtemp(prefix='sign-in-', dir=os.path.dirname(file))
    try:
        login = sign_in(program, home)
        with open(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as out:
            out.write(login)
    finally:
        shutil.rmtree(home, ignore_errors=True)
    say('SAVED')


if __name__ == '__main__':
    main()

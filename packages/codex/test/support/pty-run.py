"""Runs one argv on a fresh pseudo-terminal and reports what the terminal saw.

Used by the sign-in step's pipe test (no Node module opens a pseudo-terminal without a
native build). Argv: <json: {"argv": [...], "env": {...}, "send": [[delay, text], ...]}>.
Prints one JSON line: the exit status, everything written to the terminal, and the
terminal's mode (`stty -g`) before and after the run.
"""

import json
import os
import pty
import select
import subprocess
import sys
import time

spec = json.loads(sys.argv[1])
master, slave = pty.openpty()


name = os.ttyname(slave)


def mode():
    # A fresh descriptor each time: the one the child's session held is revoked when the
    # session leader exits (macOS), and `stty` on it then prints nothing.
    fd = os.open(name, os.O_RDWR | os.O_NOCTTY)
    try:
        return subprocess.run(
            ["/bin/stty", "-g"], stdin=fd, capture_output=True, text=True
        ).stdout.strip()
    finally:
        os.close(fd)


before = mode()
child = subprocess.Popen(
    spec["argv"],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=spec["env"],
    start_new_session=True,
    preexec_fn=lambda: __import__("fcntl").ioctl(0, __import__("termios").TIOCSCTTY, 0),
)
seen = b""


def drain(seconds):
    global seen
    end = time.time() + seconds
    while time.time() < end:
        ready, _, _ = select.select([master], [], [], 0.05)
        if ready:
            try:
                seen += os.read(master, 4096)
            except OSError:
                return


for delay, text in spec["send"]:
    drain(delay)
    os.write(master, text.encode())
deadline = time.time() + 10
while child.poll() is None and time.time() < deadline:
    drain(0.1)
drain(0.2)
if child.poll() is None:
    child.kill()
after = mode()
print(json.dumps({"exit": child.wait(), "seen": seen.decode(errors="replace"), "before": before, "after": after}))

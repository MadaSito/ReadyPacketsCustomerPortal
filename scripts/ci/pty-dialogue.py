#!/usr/bin/env python3
"""Run a command on a pseudo-terminal and answer its prompts in order. Test and CI use only.

usage: pty-dialogue.py <timeout-seconds> [<expected text> <answer>]... -- <command> [<argument>...]

Each <expected text> is waited for in the command's terminal output, in the order given, and its <answer>
is then typed followed by Enter. The answer ^D presses Ctrl-D (end of input) instead. Output is copied to
standard output without carriage returns. The exit status is the command's own; 124 means the time ran
out, and 65 means the command succeeded although some expected text never appeared.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def main() -> int:
    args = sys.argv[1:]
    if "--" not in args:
        print(__doc__, file=sys.stderr)
        return 64
    split = args.index("--")
    head, command = args[:split], args[split + 1:]
    if not command or not head or len(head) % 2 != 1:
        print(__doc__, file=sys.stderr)
        return 64
    deadline = time.monotonic() + float(head[0])
    steps = [(head[i].encode(), head[i + 1]) for i in range(1, len(head), 2)]
    keep = max((len(expected) for expected, _ in steps), default=1)

    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 200, 0, 0))

    seen = b""
    done = 0
    timed_out = False
    while True:
        if time.monotonic() > deadline:
            timed_out = True
            os.kill(pid, signal.SIGTERM)
            break
        readable, _, _ = select.select([fd], [], [], 1.0)
        if fd not in readable:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:  # EIO: the command closed its side of the terminal
            data = b""
        if not data:
            break
        sys.stdout.buffer.write(data.replace(b"\r", b""))
        sys.stdout.buffer.flush()
        seen += data
        while done < len(steps):
            expected, answer = steps[done]
            at = seen.find(expected)
            if at < 0:
                break
            seen = seen[at + len(expected):]
            os.write(fd, b"\x04" if answer == "^D" else answer.encode() + b"\n")
            done += 1
        seen = seen[-keep:] if done < len(steps) else b""

    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    if timed_out:
        print(f"\npty-dialogue: timed out waiting for: {steps[done][0].decode() if done < len(steps) else 'the command to end'}",
              file=sys.stderr)
        return 124
    if done < len(steps):
        print(f"\npty-dialogue: the command ended before asking: {steps[done][0].decode()}", file=sys.stderr)
        return code if code > 0 else (128 - code if code < 0 else 65)
    return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(main())

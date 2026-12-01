#!/usr/bin/env python3
"""把一个命令放进伪终端里跑，用来在网页里显示真正的终端。

用法：ptybridge.py <列数> <行数> <命令> [参数...]
  标准输入 → 终端；终端输出 → 标准输出；
  文件描述符 3 上每收到一行 "列数 行数" 就调整终端尺寸。
只用 Python 标准库。
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def write_all(fd, data):
    while data:
        try:
            n = os.write(fd, data)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                select.select([], [fd], [], 1)
                continue
            raise
        data = data[n:]


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    cmd = sys.argv[3:]
    if not cmd:
        sys.exit("缺少要运行的命令")

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            os.write(2, f"无法运行 {cmd[0]}：{e}\n".encode())
            os._exit(127)

    def set_size(c, r):
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        except OSError:
            pass

    set_size(cols, rows)

    def stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)

    ctl = 3
    try:
        os.fstat(ctl)
    except OSError:
        ctl = None

    watch = [master, 0] + ([ctl] if ctl is not None else [])
    ctl_buf = b""
    try:
        while True:
            try:
                ready, _, _ = select.select(watch, [], [])
            except InterruptedError:
                continue
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                if not data:
                    break
                write_all(1, data)
            if 0 in ready:
                data = os.read(0, 65536)
                if not data:
                    break
                write_all(master, data)
            if ctl is not None and ctl in ready:
                data = os.read(ctl, 1024)
                if not data:
                    watch.remove(ctl)
                    ctl = None
                    continue
                ctl_buf += data
                while b"\n" in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b"\n", 1)
                    try:
                        c, r = (int(x) for x in line.split())
                        set_size(max(10, c), max(5, r))
                    except ValueError:
                        pass
    finally:
        try:
            os.kill(pid, signal.SIGHUP)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass


if __name__ == "__main__":
    main()

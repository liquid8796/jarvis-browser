#!/usr/bin/python3
"""One-time root-only Jarvis Browser verifier install. No output, no service changes."""
import os
import re
import secrets
import signal
import stat
import sys

VERIFIER = re.compile(rb"scrypt-v1:[A-Za-z0-9_-]{21}[AQgw]:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\n")
LENGTH = 77
DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)


def read_verified(stream, buf):
    n = stream.readinto(buf)
    if n != LENGTH or not VERIFIER.fullmatch(buf, 0, n):
        raise ValueError("Invalid verifier")


def check_directory(fd, private=False):
    entry = os.fstat(fd)
    if not stat.S_ISDIR(entry.st_mode) or (entry.st_uid, entry.st_gid) != (0, 0):
        raise PermissionError("Invalid directory owner")
    mode = stat.S_IMODE(entry.st_mode)
    if (private and mode != 0o700) or (not private and mode & 0o022):
        raise PermissionError("Unsafe directory mode")


def provision(directory, buf):
    name = ".owner-hash-" + secrets.token_hex(16)
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                 mode=0o600, dir_fd=directory)
    try:
        try:
            os.fchown(fd, 0, 0)
            os.fchmod(fd, 0o600)
            with memoryview(buf) as view:
                offset = 0
                while offset < LENGTH:
                    count = os.write(fd, view[offset:LENGTH])
                    if not count:
                        raise OSError("Incomplete write")
                    offset += count
            os.fsync(fd)
        finally:
            os.close(fd)
        # Same-directory hard link atomically creates the fixed name only when absent.
        # Existing regular file, symlink or directory all yield EEXIST; do not replace.
        os.link(name, "owner.hash", src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    finally:
        os.unlink(name, dir_fd=directory)
    os.fsync(directory)


def timeout(_signal, _frame):
    raise TimeoutError("Verifier input timed out")


def main():
    if os.geteuid() != 0 or len(sys.argv) != 1:
        return 1
    os.umask(0o077)
    data = bytearray(LENGTH + 1)
    try:
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(15)
        read_verified(sys.stdin.buffer, data)
        signal.alarm(0)
        etc = os.open("/etc", DIR_FLAGS)
        try:
            check_directory(etc)
            project = os.open("jarvis-browser", DIR_FLAGS, dir_fd=etc)
            try:
                check_directory(project, private=True)
                provision(project, data)
            finally:
                os.close(project)
        finally:
            os.close(etc)
        return 0
    except (OSError, ValueError):
        return 1
    finally:
        signal.alarm(0)
        data[:] = b"\x00" * len(data)


if __name__ == "__main__":
    sys.exit(main())


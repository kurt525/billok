#!/usr/bin/env python3
"""Удаление только временных объектов из выделенного inbox BillOK."""
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import uuid
from contextlib import contextmanager

ROOT = Path("/var/lib/billok-import")
MAX_BYTES = 4 * 1024 * 1024
MAX_FILES = 80
PART_TTL = 86400
FILE_TTL = 7 * 86400
NAME = re.compile(r"[A-Za-zÀ-ÖØ-öø-ʯЀ-ҁҊ-ԯᲀ-ᲈᴀ-ᴥᴫᵢ-ᵥᵫ-ᵷᵹ-ᶚḀ-ỿₐ-ₜↄⱠ-ⱼⱾ-ⱿꙀ-ꙮꙿ-ꚛꜢ-ꝯꝱ-ꞇꞋ-ꟊꟐ-ꟑꟓꟕ-ꟙꟵ-ꟷꟺ-ꟿꬰ-ꭚꭠ-ꭤꭦ-ꭨﬀ-ﬆ𝼀-𝼞𝼥-𝼪𞁑-𞁪0-9_ ()-][A-Za-zÀ-ÖØ-öø-ʯЀ-ҁҊ-ԯᲀ-ᲈᴀ-ᴥᴫᵢ-ᵥᵫ-ᵷᵹ-ᶚḀ-ỿₐ-ₜↄⱠ-ⱼⱾ-ⱿꙀ-ꙮꙿ-ꚛꜢ-ꝯꝱ-ꞇꞋ-ꟊꟐ-ꟑꟓꟕ-ꟙꟵ-ꟷꟺ-ꟿꬰ-ꭚꭠ-ꭤꭦ-ꭨﬀ-ﬆ𝼀-𝼞𝼥-𝼪𞁑-𞁪0-9_. ()-]*\.gpg(?:\.part)?")
HASH = re.compile(r"[a-f0-9]{64}")
QNAME = re.compile(r"[a-f0-9]{32}--(.+)")

def valid_name(name):
    return (isinstance(name, str) and not name.startswith(" ") and NAME.fullmatch(name) is not None
            and len(os.fsencode(name)) <= 200)
LIBC = ctypes.CDLL(None, use_errno=True)


def move(source_fd, source, dest_fd, dest):
    # Atomic rename, never overwrite a concurrently published file.
    if LIBC.renameat2(source_fd, os.fsencode(source), dest_fd, os.fsencode(dest), 1):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def same(a, b):
    return (a.st_dev, a.st_ino, a.st_size, a.st_mtime_ns) == (
        b.st_dev, b.st_ino, b.st_size, b.st_mtime_ns)


def eligible(info, uid, device, check_mode=True):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_dev == device
            and info.st_nlink == 1
            and (not check_mode or (not info.st_mode & 0o7137 and info.st_mode & 0o400)))


class Inbox:
    def __init__(self, root=ROOT, uid=0):
        self.root, self.uid = Path(root), uid

    @contextmanager
    def locked(self):
        fds = []
        try:
            root = os.open(self.root, os.O_DIRECTORY | os.O_NOFOLLOW)
            fds.append(root)
            rs = os.fstat(root)
            if rs.st_uid != self.uid or stat.S_IMODE(rs.st_mode) != 0o700:
                raise ValueError("INBOX_ROOT")
            for name, mode in (("incoming", 0o2750), ("quarantine", 0o700)):
                fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
                fds.append(fd)
                info = os.fstat(fd)
                if info.st_uid != self.uid or info.st_dev != rs.st_dev or stat.S_IMODE(info.st_mode) != mode:
                    raise ValueError("INBOX_DIRECTORY")
            lock = os.open("cleanup.lock", os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
            fds.append(lock)
            ls = os.fstat(lock)
            if not stat.S_ISREG(ls.st_mode) or ls.st_uid != self.uid or ls.st_dev != rs.st_dev or ls.st_nlink != 1 or stat.S_IMODE(ls.st_mode) != 0o600 or ls.st_size:
                raise ValueError("INBOX_LOCK")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield fds[1], fds[2], rs.st_dev
        finally:
            for fd in reversed(fds):
                os.close(fd)

    def remove(self, incoming, quarantine, device, name, request=None, now=None):
        if not valid_name(name):
            return False
        try:
            flags = os.O_RDONLY if request is not None else os.O_PATH
            fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=incoming)
        except OSError:
            return False
        try:
            before = os.fstat(fd)
            if not eligible(before, self.uid, device, check_mode=request is not None):
                return False
            if request is not None:
                if not name.endswith(".gpg") or not 0 < before.st_size <= MAX_BYTES:
                    return False
                if (before.st_dev, before.st_ino, before.st_size) != (request["dev"], request["ino"], request["size"]):
                    return False
                data = bytearray()
                while len(data) <= MAX_BYTES:
                    chunk = os.read(fd, min(65536, MAX_BYTES + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                if len(data) != before.st_size or hashlib.sha256(data).hexdigest() != request["hash"]:
                    return False
            elif max(before.st_mtime, before.st_ctime) + (PART_TTL if name.endswith(".part") else FILE_TTL) > now:
                return False
            after = os.fstat(fd)
            if not same(before, after) or before.st_ctime_ns != after.st_ctime_ns or not eligible(after, self.uid, device, check_mode=request is not None):
                return False
            qname = uuid.uuid4().hex + "--" + name
            try:
                move(incoming, name, quarantine, qname)
            except FileNotFoundError:
                return False
            moved = os.stat(qname, dir_fd=quarantine, follow_symlinks=False)
            # If a publication raced with rename, never delete the substitute.
            # Restore without overwrite; a collision is retained in quarantine.
            if not same(after, moved) or not eligible(moved, self.uid, device, check_mode=request is not None):
                try:
                    move(quarantine, qname, incoming, name)
                except FileExistsError:
                    pass
                return False
            if request is not None:
                # A writer holding the old FD could have changed the bytes.
                os.lseek(fd, 0, os.SEEK_SET)
                digest = hashlib.sha256()
                count = 0
                while count <= MAX_BYTES:
                    chunk = os.read(fd, min(65536, MAX_BYTES + 1 - count))
                    if not chunk:
                        break
                    count += len(chunk)
                    digest.update(chunk)
                final = os.fstat(fd)
                if count != request["size"] or digest.hexdigest() != request["hash"] or not same(moved, final) or moved.st_ctime_ns != final.st_ctime_ns:
                    try:
                        move(quarantine, qname, incoming, name)
                    except FileExistsError:
                        pass
                    return False
            os.unlink(qname, dir_fd=quarantine)
            return True
        finally:
            os.close(fd)

    def cleanup(self, request):
        with self.locked() as (incoming, quarantine, device):
            return self.remove(incoming, quarantine, device, request["name"], request)

    def sweep(self, now=None):
        now = time.time() if now is None else now
        with self.locked() as (incoming, quarantine, device):
            # Recover a crash between quarantine rename and unlink without
            # assuming that a file in quarantine was approved for deletion.
            for q in sorted(os.listdir(quarantine))[:MAX_FILES]:
                match = QNAME.fullmatch(q)
                if not match or not valid_name(match[1]):
                    continue
                try:
                    info = os.stat(q, dir_fd=quarantine, follow_symlinks=False)
                    if eligible(info, self.uid, device, check_mode=False):
                        move(quarantine, q, incoming, match[1])
                except FileExistsError:
                    # Collision: retain both objects until the quarantined
                    # ordinary file expires. No writer has access except root.
                    if eligible(info, self.uid, device, check_mode=False) and max(info.st_mtime, info.st_ctime) + (
                            PART_TTL if match[1].endswith(".part") else FILE_TTL) <= now:
                        os.unlink(q, dir_fd=quarantine)
                except FileNotFoundError:
                    pass
            return sum(self.remove(incoming, quarantine, device, name, now=now)
                       for name in sorted(os.listdir(incoming))[:MAX_FILES])


def parse_request(data):
    def pairs(items):
        result = {}
        for k, v in items:
            if k in result:
                raise ValueError("DUPLICATE")
            result[k] = v
        return result
    obj = json.loads(data, object_pairs_hook=pairs)
    if not isinstance(obj, dict) or set(obj) != {"name", "hash", "dev", "ino", "size"}:
        raise ValueError("REQUEST")
    if not valid_name(obj["name"]) or not obj["name"].endswith(".gpg"):
        raise ValueError("NAME")
    if not isinstance(obj["hash"], str) or not HASH.fullmatch(obj["hash"]):
        raise ValueError("HASH")
    if any(type(obj[k]) is not int or not 0 <= obj[k] < 2**53 for k in ("dev", "ino", "size")) or not 0 < obj["size"] <= MAX_BYTES:
        raise ValueError("IDENTITY")
    return obj


def main():
    if os.geteuid() != 0:
        raise ValueError("UID")
    # Refuse fallback to persistent disk if mount is missing.
    from upstream_key_storage import verify_mount
    verify_mount(ROOT, Path("/proc/self/mountinfo").read_text(), root="/")
    if sys.argv[1:] == ["sweep"]:
        Inbox().sweep()
        print("BILLOK_INBOX_SWEEP=PASS")
    elif sys.argv[1:] == ["request"]:
        data = sys.stdin.buffer.read(1025)
        if not 0 < len(data) <= 1024:
            raise ValueError("SIZE")
        print("OK" if Inbox().cleanup(parse_request(data)) else "SKIP")
    else:
        raise ValueError("MODE")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        if sys.argv[1:] == ["request"]:
            print("ERROR")
        else:
            print("BILLOK_INBOX_SWEEP=FAIL", file=sys.stderr)
        sys.exit(1)

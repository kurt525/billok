#!/usr/bin/env python3
"""Fail-closed проверка хранилища короткоживущих секретов BillOK.

Не монтирует ФС, не меняет системные настройки и не читает ключи.
Вызывается при запуске служб и перед production-генерацией.
"""
import contextlib
import ctypes
import os
from pathlib import Path
import re
import resource
import stat
import sys

VAULT = Path("/run/billokcryptovault")
GUARD = Path("/opt/billok-crypto/libbillok_nodump.so")
ROLES = ("inspect", "sign", "decrypt")
REQUIRED_OPTIONS = {"rw", "nosuid", "nodev", "noexec", "noswap"}


class StorageError(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise StorageError(reason)


def _unescape(text):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), text)


def verify_mount(path, mountinfo, *, root=None):
    """Require an exact tmpfs mount, not a directory inside disk or /run.

    For a bind mount also check the source root, preventing a role from
    accidentally using another role's keyring.
    """
    matches = []
    for line in mountinfo.splitlines():
        left, sep, right = line.partition(" - ")
        if not sep:
            continue
        a, b = left.split(), right.split()
        if len(a) < 6 or len(b) != 3:
            continue
        if _unescape(a[4]) == str(path):
            matches.append((a, b))
    require(len(matches) == 1, "STORAGE_MOUNT_MISSING_OR_AMBIGUOUS")
    a, b = matches[0]
    require(b[0] == "tmpfs", "STORAGE_NOT_TMPFS")
    options = set(a[5].split(",")) | set(b[2].split(","))
    require(REQUIRED_OPTIONS <= options and "ro" not in options, "STORAGE_MOUNT_OPTIONS")
    if root is not None:
        require(_unescape(a[3]) == root, "STORAGE_MOUNT_ROLE")
    return a[2]


def verify_private_directory(path, uid, mode=0o700):
    path = Path(path)
    require(path.is_absolute() and path.resolve(strict=True) == path, "STORAGE_PATH")
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == uid
            and stat.S_IMODE(info.st_mode) == mode, "STORAGE_DIRECTORY")


def verify_cgroup(cgroup_text, read_swap):
    entries = [line[3:] for line in cgroup_text.splitlines() if line.startswith("0::")]
    require(len(entries) == 1, "STORAGE_CGROUP")
    relative = Path(entries[0])
    require(relative.is_absolute() and ".." not in relative.parts, "STORAGE_CGROUP")
    require(read_swap(relative).strip() == "0", "STORAGE_SWAP_ENABLED")


def verify_core_limits(limits, core_filter, core_pattern, *, protected=False):
    require(limits == (0, 0), "STORAGE_CORE_LIMIT")
    require(re.fullmatch(r"[0-9a-fA-F]+", core_filter.strip()) is not None
            and int(core_filter.strip(), 16) == 0, "STORAGE_CORE_FILTER")
    # RLIMIT_CORE is insufficient for a piped handler. Require an actual
    # non-dumpable process, checked independently of the global handler.
    require(protected or not core_pattern.lstrip().startswith("|"), "STORAGE_CORE_PIPE_UNVERIFIED")


def verify_nodump():
    info = GUARD.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and (info.st_mode & 0o022) == 0, "STORAGE_NODUMP_LIBRARY")
    require(os.environ.get("BILLOK_CRYPTO_PROTECTED") == "1"
            and os.environ.get("LD_PRELOAD") == str(GUARD), "STORAGE_NODUMP_ENV")
    require(ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0, "STORAGE_NODUMP_PROCESS")


def verify_process():
    verify_nodump()
    verify_cgroup(Path("/proc/self/cgroup").read_text(),
                  lambda rel: (Path("/sys/fs/cgroup") / rel.relative_to("/") /
                               "memory.swap.max").read_text())
    verify_core_limits(resource.getrlimit(resource.RLIMIT_CORE),
                       Path("/proc/self/coredump_filter").read_text(),
                       Path("/proc/sys/kernel/core_pattern").read_text(),
                       protected=True)


def verify_worker(role):
    require(role in ROLES, "STORAGE_ROLE")
    home = Path("/var/lib/billok-crypto-" + role) / "gnupg"
    mountinfo = Path("/proc/self/mountinfo").read_text()
    vault_device = verify_mount(VAULT, mountinfo, root="/")
    require(verify_mount(home, mountinfo, root="/" + role) == vault_device, "STORAGE_MOUNT_DEVICE")
    verify_private_directory(home, os.geteuid())
    # GnuPG's temporary public-key inspection and envelope processing must
    # not accidentally write sensitive bytes to the host disk either.
    verify_mount(Path("/tmp"), mountinfo, root="/")
    verify_mount(Path("/var/tmp"), mountinfo, root="/")
    verify_process()


def verify_generator():
    require(os.geteuid() == 0, "STORAGE_GENERATOR_UID")
    verify_mount(VAULT, Path("/proc/self/mountinfo").read_text(), root="/")
    verify_private_directory(VAULT, 0)
    verify_private_directory(VAULT / "staging", 0)
    require((VAULT / "staging").stat().st_dev == VAULT.stat().st_dev, "STORAGE_STAGING_MOUNT")
    verify_mount(Path("/tmp"), Path("/proc/self/mountinfo").read_text(), root="/")
    verify_mount(Path("/var/tmp"), Path("/proc/self/mountinfo").read_text(), root="/")
    verify_process()
    return VAULT / "staging"


@contextlib.contextmanager
def prepare_protected_generation():
    # The low-level prepare_generation remains usable with disposable QA
    # fixtures. The future local production coordinator MUST use this gate.
    from upstream_key_generation import prepare_generation
    staging = verify_generator()
    with prepare_generation(staging) as staged:
        yield staged


def main():
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "worker":
            verify_worker(sys.argv[2])
        elif sys.argv[1:] == ["generator"]:
            verify_generator()
        else:
            raise StorageError("STORAGE_ARGUMENT")
        print("BILLOK_KEY_STORAGE=PASS")
    except StorageError as exc:
        print("BILLOK_KEY_STORAGE=FAIL " + str(exc), file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print("BILLOK_KEY_STORAGE=FAIL STORAGE_UNAVAILABLE", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

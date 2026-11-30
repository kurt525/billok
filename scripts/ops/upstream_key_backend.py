#!/usr/bin/env python3
"""Локальный root-only backend BillOK. Без API, DB credentials и SFTP.

Production запуск допустим только после подтверждения mount/core guard.
В режиме QA тестируются чистые функции и подставной systemd.
"""
import contextlib
import datetime
import fcntl
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time

from upstream_key_rotation import RotationCoordinator, RotationError, FPR
from upstream_key_storage import VAULT, verify_mount, verify_private_directory, verify_generator, prepare_protected_generation

CONTROL = Path("/var/lib/billok-crypto-control")
CONFIG = Path("/etc/billok-crypto")
ROLES = ("sign", "decrypt")


def require(ok, code):
    if not ok:
        raise RotationError(code)


@contextlib.contextmanager
def exclusive_exchange(control):
    # Stable inode; never replace or unlink this file. The application opens
    # it read-only via a directory mount and holds a shared lock through COMMIT.
    fd = os.open(control / "exchange.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o644
                and info.st_size == 0, "ROTATION_EXCHANGE_LOCK")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RotationError("ROTATION_EXCHANGE_BUSY") from None
        yield
    finally:
        os.close(fd)


def _systemctl(*args):
    r = subprocess.run(["/usr/bin/systemctl", *args], stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=40,
                       env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, check=False)
    require(r.returncode == 0, "ROTATION_SYSTEMD")
    return r.stdout.decode("utf-8").strip()


def _unit(role):
    require(role in ROLES, "ROTATION_ROLE")
    return "billok-upstream-crypto@" + role + ".service"


def _safe_tree(path, device):
    # Trusted staging only. Reject nested mounts, symlinks, sockets and
    # hardlinks before copying. Secret paths must never leave the tmpfs.
    info = path.lstat()
    require(info.st_dev == device, "ROTATION_STORAGE_DEVICE")
    if stat.S_ISDIR(info.st_mode):
        for child in path.iterdir():
            _safe_tree(child, device)
    else:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "ROTATION_STORAGE_OBJECT")


def _copy_home(source, target, uid, gid, device):
    _safe_tree(source, device)
    require(not target.exists() and not target.is_symlink(), "ROTATION_TARGET_EXISTS")
    shutil.copytree(source, target)
    for root, dirs, files in os.walk(target, followlinks=False):
        for child in [Path(root), *(Path(root) / x for x in files)]:
            info = child.lstat()
            require(info.st_dev == device, "ROTATION_STORAGE_DEVICE")
            os.chown(child, uid, gid, follow_symlinks=False)
            os.chmod(child, 0o700 if stat.S_ISDIR(info.st_mode) else 0o600, follow_symlinks=False)


def _remove_home(path, device):
    if not path.exists() and not path.is_symlink():
        return
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_dev == device, "ROTATION_REMOVE_PATH")
    # Role processes are already stopped; a private root parent prevents
    # replacement. Reject nested mounts before removal, not symlinks within.
    for root, dirs, _ in os.walk(path, followlinks=False):
        require(Path(root).lstat().st_dev == device, "ROTATION_REMOVE_DEVICE")
        for d in dirs:
            require((Path(root) / d).lstat().st_dev == device, "ROTATION_REMOVE_DEVICE")
    require(shutil.rmtree.avoids_symlink_attacks, "ROTATION_RMTREE")
    shutil.rmtree(path)


def _write_env(role, fingerprint):
    require(role in ROLES and (fingerprint == "" or FPR.fullmatch(fingerprint)), "ROTATION_FINGERPRINT")
    verify_private_directory(CONFIG, 0)
    fd, name = tempfile.mkstemp(prefix=".rotation-", dir=CONFIG)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write("BILLOK_CRYPTO_SERVER_FINGERPRINT=" + fingerprint + "\n")
            stream.flush()
            os.fchmod(stream.fileno(), 0o600)
            os.fsync(stream.fileno())
        os.replace(name, CONFIG / (role + ".env"))
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _read_public(role):
    path = Path("/run/billok-crypto-" + role) / "worker.sock"
    account = pwd.getpwnam("billok-crypto-" + role)
    info = path.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == account.pw_uid
            and info.st_gid == account.pw_gid and stat.S_IMODE(info.st_mode) == 0o660,
            "ROTATION_SOCKET")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(8)
        conn.connect(str(path))
        conn.sendall(b'{"action":"rotationReady"}')
        conn.shutdown(socket.SHUT_WR)
        data = bytearray()
        while True:
            part = conn.recv(4096)
            if not part:
                break
            data.extend(part)
            require(len(data) <= 131072, "ROTATION_SOCKET_SIZE")
    response = json.loads(data)
    require(response.get("type") == "key" and isinstance(response.get("key"), dict), "ROTATION_SOCKET_KEY")
    return response["key"]


def matches_key(key, state):
    try:
        expiry = datetime.datetime.fromisoformat(key["expiresAt"].replace("Z", "+00:00")).timestamp()
        return (key["revoked"] is False and key["fingerprint"] == state["generation"]
                and key["signingFingerprint"] == state["signingFingerprint"]
                and key["encryptionFingerprint"] == state["encryptionFingerprint"]
                and expiry >= state["expiresAt"] and isinstance(key["publicArmor"], str)
                and key["publicArmor"].startswith("-----BEGIN PGP PUBLIC KEY BLOCK-----"))
    except (KeyError, ValueError, TypeError, AttributeError):
        return False


class SystemdBackend:
    def __init__(self):
        require(os.geteuid() == 0, "ROTATION_ROOT")
        verify_mount(VAULT, Path("/proc/self/mountinfo").read_text(), root="/")
        verify_private_directory(VAULT, 0)
        self.device = VAULT.stat().st_dev

    def quiesce_and_remove(self):
        # systemd KillMode=control-group, no GnuPG agent may outlive the role.
        failure = False
        for role in ROLES:
            try:
                _systemctl("stop", _unit(role))
            except Exception:
                failure = True
        for role in ROLES:
            try:
                require(_systemctl("show", "-p", "ActiveState", "--value", _unit(role)) == "inactive",
                        "ROTATION_NOT_STOPPED")
                require(_systemctl("show", "-p", "MainPID", "--value", _unit(role)) == "0",
                        "ROTATION_PROCESS")
                cg = _systemctl("show", "-p", "ControlGroup", "--value", _unit(role))
                if cg:
                    path = Path("/sys/fs/cgroup") / cg.lstrip("/") / "cgroup.events"
                    if path.exists():
                        require("populated 0" in path.read_text().splitlines(), "ROTATION_CGROUP")
                _remove_home(VAULT / role, self.device)
                _write_env(role, "")
            except Exception:
                failure = True
        require(not failure, "ROTATION_CLEANUP_INCOMPLETE")
        # A previous coordinator crash may have left temporary homes;
        # its process cgroup must have been killed by systemd before retry.
        _remove_home(VAULT / "staging", self.device)
        (VAULT / "staging").mkdir(mode=0o700)
        verify_private_directory(VAULT / "staging", 0)

    def invalidate(self):
        # The public blocked gate is already published under the exclusive
        # lease. App rejects all previous generation proofs synchronously;
        # its existing maintenance removes expired rows under DB lock.
        # This process has deliberately NO PostgreSQL credentials.
        return None

    def install(self, staged):
        verify_generator()
        for role, src in (("sign", staged.sign_home), ("decrypt", staged.decrypt_home)):
            user = pwd.getpwnam("billok-crypto-" + role)
            _copy_home(src, VAULT / role, user.pw_uid, user.pw_gid, self.device)
            _write_env(role, staged.primary_fingerprint)
        for role in ROLES:
            require(_systemctl("show", "-p", "KillMode", "--value", _unit(role)) == "control-group",
                    "ROTATION_KILLMODE")
            require(_systemctl("show", "-p", "MemorySwapMax", "--value", _unit(role)) == "0",
                    "ROTATION_WORKER_SWAP")
            _systemctl("start", _unit(role))

    def verify(self, state):
        verify_generator()
        for role in ROLES:
            require(_systemctl("show", "-p", "ActiveState", "--value", _unit(role)) == "active",
                    "ROTATION_WORKER_INACTIVE")
            require(_systemctl("show", "-p", "MemorySwapMax", "--value", _unit(role)) == "0",
                    "ROTATION_WORKER_SWAP")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                keys = [_read_public(role) for role in ROLES]
                return keys[0] == keys[1] and matches_key(keys[0], state)
            except (OSError, ValueError, RotationError):
                time.sleep(0.25)
        return False


def main():
    args = sys.argv[1:]
    require(args in ([], ["force"], ["disable"], ["resume"]), "ROTATION_COMMAND")
    require(os.geteuid() == 0, "ROTATION_ROOT")
    verify_private_directory(CONTROL, 0, mode=0o755)
    # systemd UMask=0022; explicitly fix only creation, never repair an
    # existing unsafe lock. No secrets are placed in the control directory.
    old = os.umask(0o022)
    try:
        with exclusive_exchange(CONTROL):
            backend = SystemdBackend()
            coordinator = RotationCoordinator(CONTROL, VAULT / "staging", backend,
                prepare=lambda parent: prepare_protected_generation())
            # Prepare for expiration slightly ahead of the boundary. The
            # application stops admitting work 60 seconds before it.
            early = False
            if not args:
                try:
                    current = coordinator._read()
                    early = current["status"] == "active" and (
                        current["expiresAt"] - coordinator._now() <= 30
                        or current["expiresBootMs"] - coordinator.boot_clock() <= 30000)
                except (RotationError, OSError):
                    pass
            print("BILLOK_ROTATION=" + coordinator.tick(force=args == ["force"] or early,
                                                       disable=args == ["disable"], resume=args == ["resume"]))
    finally:
        os.umask(old)


if __name__ == "__main__":
    try:
        main()
    except RotationError as exc:
        # Busy is a deferred tick, not an instruction to bypass the lock.
        print("BILLOK_ROTATION=" + str(exc), file=sys.stderr)
        sys.exit(0 if str(exc) == "ROTATION_EXCHANGE_BUSY" and len(sys.argv) == 1 else 1)
    except Exception:
        print("BILLOK_ROTATION=FAILED", file=sys.stderr)
        sys.exit(1)

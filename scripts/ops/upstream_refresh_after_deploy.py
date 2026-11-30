#!/usr/bin/python3
"""Only a scheduling hint after the verified BillOK deployer has succeeded.

No writes to the collector, snapshot, DB or deployment state. The existing
isolated service performs the real GitHub verification and publishes the
snapshot; the application still verifies its complete contents and SHA.
"""
import grp
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess

DOCKER = "/usr/bin/docker"
SYSTEMCTL = "/usr/bin/systemctl"
CONTAINER = "billok-billok-1"
SERVICE = "billok-upstream-review.service"
EXCHANGE = Path("/var/lib/billok-upstream-exchange")
SHA = re.compile(r"[a-f0-9]{40}")
CONTAINER_ID = re.compile(r"[a-f0-9]{64}")
MAX_BYTES = 16 * 1024 * 1024
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root",
       "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}


class RefreshError(RuntimeError):
    pass


def command(argv, timeout):
    return subprocess.run(argv, check=True, capture_output=True, text=True,
                          env=ENV, timeout=timeout).stdout.strip()


def running_build(run=command):
    try:
        ident, health = run([DOCKER, "inspect", "--format",
                             "{{.Id}} {{.State.Health.Status}}", CONTAINER], 20).split()
        if not CONTAINER_ID.fullmatch(ident) or health != "healthy":
            raise RefreshError("RUNNING_BUILD_UNAVAILABLE")
        sha = run([DOCKER, "exec", "--user", "1001:65533", ident,
                   "/bin/cat", "/app/.commit-sha"], 20)
        if not SHA.fullmatch(sha):
            raise RefreshError("RUNNING_BUILD_UNAVAILABLE")
        return ident, sha
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise RefreshError("RUNNING_BUILD_UNAVAILABLE") from exc


def snapshot_sha(directory, uid, gid):
    # The collector controls only its own exchange directory. Never follow
    # symlinks, read special objects or trust names/commands from this file.
    # This is NOT acceptance of the snapshot: the app validates the whole
    # schema, timestamps, hashes, UID, permissions and rollback separately.
    try:
        parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            st = os.fstat(parent)
            if (st.st_uid != uid or st.st_gid != gid
                    or stat.S_IMODE(st.st_mode) != 0o2750):
                return None
            fd = os.open("snapshot.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                         dir_fd=parent)
            with os.fdopen(fd, "rb") as stream:
                before = os.fstat(stream.fileno())
                if (not stat.S_ISREG(before.st_mode) or before.st_uid != uid
                        or before.st_gid != gid or before.st_nlink != 1
                        or stat.S_IMODE(before.st_mode) != 0o640
                        or not 0 < before.st_size <= MAX_BYTES):
                    return None
                raw = stream.read(before.st_size + 1)
                after = os.fstat(stream.fileno())
                if (len(raw) != before.st_size or before.st_size != after.st_size
                        or before.st_mtime_ns != after.st_mtime_ns
                        or before.st_ctime_ns != after.st_ctime_ns):
                    return None
        finally:
            os.close(parent)
        data = json.loads(raw)
        if (not isinstance(data, dict) or type(data.get("schemaVersion")) is not int
                or data["schemaVersion"] != 1
                or data.get("documentType") != "billok-upstream-discovery"
                or not isinstance(data.get("billokSha"), str)
                or not SHA.fullmatch(data["billokSha"])):
            return None
        return data["billokSha"]
    except (OSError, ValueError, RecursionError):
        return None


def refresh(read_build, read_snapshot, start_collector):
    before = read_build()
    if read_snapshot() == before[1]:
        if read_build() != before:
            raise RefreshError("RUNNING_BUILD_CHANGED")
        return "ALREADY_CURRENT"
    try:
        # systemd coalesces a concurrent scheduled start of this same unit.
        # Wait for the oneshot result; a timeout/failure leaves the last
        # published snapshot intact, and the next deploy cycle retries.
        start_collector()
    except (OSError, subprocess.SubprocessError) as exc:
        raise RefreshError("COLLECTOR_FAILED") from exc
    if read_build() != before:
        raise RefreshError("RUNNING_BUILD_CHANGED")
    if read_snapshot() != before[1]:
        # main may have advanced while the previous build was still running.
        # Never relabel a snapshot or bypass the app's exact SHA check.
        raise RefreshError("SNAPSHOT_SHA_MISMATCH")
    return "PASS"


def main():
    if os.geteuid() != 0:
        print("BILLOK_UPSTREAM_REFRESH=FAIL reason=ROOT_REQUIRED", flush=True)
        return 1
    try:
        uid = pwd.getpwnam("billok-upstream-review").pw_uid
        gid = grp.getgrnam("billok-upstream-read").gr_gid
        result = refresh(
            running_build,
            lambda: snapshot_sha(EXCHANGE, uid, gid),
            lambda: command([SYSTEMCTL, "--no-ask-password", "start", SERVICE], 620),
        )
        print("BILLOK_UPSTREAM_REFRESH=" + result, flush=True)
        return 0
    except RefreshError as exc:
        print("BILLOK_UPSTREAM_REFRESH=FAIL reason=" + str(exc), flush=True)
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        print("BILLOK_UPSTREAM_REFRESH=FAIL reason=LOCAL_CHECK_FAILED", flush=True)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

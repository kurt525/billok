#!/usr/bin/env python3
"""Координатор поколений: атомарный публичный статус и fail-closed переход.

Не является systemd-инсталлятором. Конкретный локальный backend отвечает
за остановку служб, хранилище, проверку обоих сокетов и аннулирование
операций приложения. До подключения этих частей обмен не включается.
"""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from typing import Protocol

from upstream_key_generation import LIFETIME_SECONDS, StagedGeneration, prepare_generation

FPR = re.compile(r"[0-9a-f]{40}")
BOOT = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
STATE_MAX = 4096
FIELDS = {"schemaVersion", "bootId", "status", "reason", "generation",
          "signingFingerprint", "encryptionFingerprint", "activatedAt", "expiresAt"}
REASONS = {"initial", "rotating", "disabled", "failed", "invalid_state", "expired", "ready"}


class RotationError(Exception):
    pass


class RotationBackend(Protocol):
    def quiesce_and_remove(self) -> None:
        """Stop both roles, wait for their agents and remove old/staged keys.

        Must be idempotent and reject incomplete cleanup. No fallback.
        """

    def invalidate(self) -> None:
        """Invalidate outstanding generation-bound operations, not history."""

    def install(self, staged: StagedGeneration) -> None:
        """Install both inactive role homes under isolated service identities.

        Start only for a local readiness check while exchange remains blocked.
        """

    def verify(self, state: dict) -> bool:
        """Check both roles, exact fingerprints and expiry against live state."""


def _boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def blocked(boot, reason):
    return {"schemaVersion": 1, "bootId": boot, "status": "blocked", "reason": reason,
            "generation": None, "signingFingerprint": None, "encryptionFingerprint": None,
            "activatedAt": None, "expiresAt": None}


def _validate(value, boot):
    if not isinstance(value, dict) or set(value) != FIELDS:
        raise RotationError("ROTATION_STATE")
    if type(value["schemaVersion"]) is not int or value["schemaVersion"] != 1 or value["bootId"] != boot:
        raise RotationError("ROTATION_STATE")
    if value["status"] == "blocked" and value["reason"] in REASONS - {"ready"}:
        if value != blocked(boot, value["reason"]):
            raise RotationError("ROTATION_STATE")
        return value
    if value["status"] != "active" or value["reason"] != "ready":
        raise RotationError("ROTATION_STATE")
    keys = [value[k] for k in ("generation", "signingFingerprint", "encryptionFingerprint")]
    if not all(isinstance(k, str) and FPR.fullmatch(k) for k in keys) or len(set(keys)) != 3:
        raise RotationError("ROTATION_STATE")
    start, end = value["activatedAt"], value["expiresAt"]
    if type(start) is not int or type(end) is not int or not 0 < start < end <= start + LIFETIME_SECONDS:
        raise RotationError("ROTATION_STATE")
    return value


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise RotationError("ROTATION_STATE")
        result[key] = value
    return result


class RotationCoordinator:
    """Only trusted operator code may construct the coordinator.

    Public control directory: owner-writable, no group/other writes.
    Staging directory: private protected storage supplied by the backend.
    Consumers must read the gate for every operation and enforce expiry and
    generation at confirmation too; this module alone cannot enforce that.
    """

    def __init__(self, control, staging, backend, *, clock=time.time, boot_id=_boot_id,
                 prepare=prepare_generation):
        self.control = Path(control)
        self.staging = Path(staging)
        self.backend = backend
        self.clock = clock
        self.boot = boot_id()
        self.prepare = prepare
        if not BOOT.fullmatch(self.boot):
            raise RotationError("ROTATION_BOOT")
        p = self.control
        if not p.is_absolute() or p.resolve(strict=True) != p:
            raise RotationError("ROTATION_DIRECTORY")
        info = p.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o755:
            raise RotationError("ROTATION_DIRECTORY")

    def _now(self):
        return int(self.clock())

    @contextlib.contextmanager
    def _lock(self):
        fd = os.open(self.control / "rotation.lock",
                     os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            s = os.fstat(fd)
            if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.geteuid()
                    or stat.S_IMODE(s.st_mode) != 0o600):
                raise RotationError("ROTATION_LOCK")
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RotationError("ROTATION_BUSY") from None
            yield
        finally:
            os.close(fd)

    def _read(self):
        try:
            fd = os.open(self.control / "generation.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return blocked(self.boot, "initial")
        try:
            s = os.fstat(fd)
            if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid != os.geteuid()
                    or stat.S_IMODE(s.st_mode) != 0o644 or not 0 < s.st_size <= STATE_MAX):
                raise RotationError("ROTATION_STATE")
            data = os.read(fd, STATE_MAX + 1)
            if len(data) != s.st_size:
                raise RotationError("ROTATION_STATE")
            return _validate(json.loads(data, object_pairs_hook=_unique_pairs), self.boot)
        except (ValueError, TypeError, UnicodeError):
            raise RotationError("ROTATION_STATE") from None
        finally:
            os.close(fd)

    def _write(self, state):
        _validate(state, self.boot)
        fd, name = tempfile.mkstemp(prefix=".generation-", dir=self.control)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write((json.dumps(state, separators=(",", ":"), sort_keys=True) + "\n").encode())
                stream.flush()
                os.fchmod(stream.fileno(), 0o644)
                os.fsync(stream.fileno())
            os.replace(name, self.control / "generation.json")
            directory = os.open(self.control, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def _revoke(self, reason):
        # Publish blocked BEFORE removing either role. Always attempt both
        # cleanup and invalidation even if the other action fails.
        failure = False
        for action in (lambda: self._write(blocked(self.boot, reason)),
                       self.backend.quiesce_and_remove, self.backend.invalidate):
            try:
                action()
            except Exception:
                failure = True
        if failure:
            raise RotationError("ROTATION_REVOKE_FAILED")

    def tick(self, *, force=False, disable=False, resume=False):
        """One scheduler tick. Explicit disable is sticky until resume.

        At the expiry boundary no old generation is eligible. A new
        generation is prepared only after old keys have been quiesced;
        a short interruption is preferable to overlapping active keys.
        """
        if sum(bool(x) for x in (force, disable, resume)) > 1:
            raise RotationError("ROTATION_COMMAND")
        with self._lock():
            if disable:
                self._revoke("disabled")
                return "disabled"
            try:
                current = self._read()
            except (RotationError, OSError):
                self._revoke("invalid_state")
                raise RotationError("ROTATION_STATE") from None
            if current["reason"] == "disabled" and not resume:
                # A crash during disable may leave partial cleanup; retry it.
                self._revoke("disabled")
                return "disabled"
            now = self._now()
            if current["status"] == "active" and not force and not resume:
                if current["activatedAt"] <= now < current["expiresAt"]:
                    try:
                        if self.backend.verify(current):
                            return "unchanged"
                    except Exception:
                        pass
            try:
                self._revoke("rotating")
                with self.prepare(self.staging) as staged:
                    now = self._now()
                    state = {"schemaVersion": 1, "bootId": self.boot,
                             "status": "active", "reason": "ready",
                             "generation": staged.primary_fingerprint,
                             "signingFingerprint": staged.signing_fingerprint,
                             "encryptionFingerprint": staged.encryption_fingerprint,
                             "activatedAt": now,
                             "expiresAt": min(staged.expires_at, now + LIFETIME_SECONDS)}
                    _validate(state, self.boot)
                    if state["generation"] == current["generation"]:
                        raise RotationError("ROTATION_REUSE")
                    self.backend.install(staged)
                    if not self.backend.verify(state):
                        raise RotationError("ROTATION_VERIFY")
                # Staging cleanup must succeed before opening the gate.
                if not state["activatedAt"] <= self._now() < state["expiresAt"]:
                    raise RotationError("ROTATION_EXPIRED")
                self._write(state)
                return "rotated"
            except Exception:
                self._revoke("failed")
                raise RotationError("ROTATION_FAILED") from None

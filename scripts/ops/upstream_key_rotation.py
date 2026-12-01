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
          "signingFingerprint", "encryptionFingerprint", "activatedAt", "expiresAt",
          "activatedBootMs", "expiresBootMs"}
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
            "activatedAt": None, "expiresAt": None, "activatedBootMs": None, "expiresBootMs": None}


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
    mono_start, mono_end = value["activatedBootMs"], value["expiresBootMs"]
    if (type(mono_start) is not int or type(mono_end) is not int or mono_start < 0
            or mono_end - mono_start != (end - start) * 1000):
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
                 prepare=prepare_generation, boot_clock=None):
        self.control = Path(control)
        self.staging = Path(staging)
        self.backend = backend
        self.clock = clock
        self.boot = boot_id()
        self.prepare = prepare
        self.boot_clock = boot_clock or (lambda: time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1000000)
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

    def _valid_time(self, state):
        return (state["activatedAt"] <= self._now() < state["expiresAt"]
                and state["activatedBootMs"] <= self.boot_clock() < state["expiresBootMs"])

    def _disabled(self):
        path = self.control / "disabled"
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return False
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_size != 0):
                raise RotationError("ROTATION_DISABLE_MARKER")
            return True
        finally:
            os.close(fd)

    def _set_disabled(self, value):
        path = self.control / "disabled"
        if value:
            if not self._disabled():
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        elif self._disabled():
            path.unlink()
        directory = os.open(self.control, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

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

    def _read_public(self, filename):
        try:
            fd = os.open(self.control / filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return None
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != 0o644 or not 0 < info.st_size <= STATE_MAX):
                raise RotationError("ROTATION_STATE")
            data = os.read(fd, STATE_MAX + 1)
            after = os.fstat(fd)
            named = (self.control / filename).lstat()
            if (len(data) != info.st_size or info.st_size != after.st_size
                    or info.st_ctime_ns != after.st_ctime_ns or info.st_mtime_ns != after.st_mtime_ns
                    or (named.st_dev, named.st_ino, named.st_ctime_ns) !=
                       (after.st_dev, after.st_ino, after.st_ctime_ns)):
                raise RotationError("ROTATION_STATE")
            value = json.loads(data, object_pairs_hook=_unique_pairs)
            if not isinstance(value, dict):
                raise RotationError("ROTATION_STATE")
            return value
        except (ValueError, TypeError, UnicodeError):
            raise RotationError("ROTATION_STATE") from None
        finally:
            os.close(fd)

    def _read(self):
        value = self._read_public("generation.json")
        if value is None:
            return blocked(self.boot, "initial")
        try:
            return _validate(value, self.boot)
        except (ValueError, TypeError, KeyError):
            raise RotationError("ROTATION_STATE") from None

    def _write_public(self, filename, state):
        fd, name = tempfile.mkstemp(prefix=".generation-", dir=self.control)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write((json.dumps(state, separators=(",", ":"), sort_keys=True) + "\n").encode())
                stream.flush()
                os.fchmod(stream.fileno(), 0o644)
                os.fsync(stream.fileno())
            os.replace(name, self.control / filename)
            directory = os.open(self.control, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def _write(self, state):
        _validate(state, self.boot)
        self._write_public("generation.json", state)

    def _boot_observation(self):
        # Public, independently persisted evidence of a previously verified
        # active generation. Never authorizes access to a key.
        try:
            value = self._read_public("boot-recovery.json")
            if value is None:
                return None
            if (not isinstance(value, dict) or set(value) != {"state", "restored"}
                    or type(value["restored"]) is not bool):
                raise RotationError("ROTATION_BOOT_OBSERVATION")
            state = value["state"]
            if not isinstance(state, dict) or not isinstance(state.get("bootId"), str) or not BOOT.fullmatch(state["bootId"]):
                raise RotationError("ROTATION_BOOT_OBSERVATION")
            _validate(state, state["bootId"])
            if state["status"] != "active":
                raise RotationError("ROTATION_BOOT_OBSERVATION")
            return value
        except (RotationError, OSError, TypeError, KeyError, ValueError):
            return None

    def _observe_verified_boot(self, state):
        # Called only after readiness of both roles was verified, under the
        # rotation lock and after publishing the active generation. Never
        # treat the initial observation on upgrade as evidence of a reboot.
        previous = self._boot_observation()
        if previous is not None and previous["state"]["bootId"] == self.boot:
            return
        try:
            self._write_public("boot-recovery.json", {"state": state, "restored": previous is not None})
        except (OSError, RotationError):
            # The next healthy tick retries metadata publication; failure of
            # this optional notification record cannot disable healthy keys.
            print("BILLOK_BOOT_OBSERVATION=RETRY", flush=True)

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
                try:
                    self._set_disabled(True)
                finally:
                    self._revoke("disabled")
                return "disabled"
            try:
                if self._disabled() and not resume:
                    self._revoke("disabled")
                    return "disabled"
                if resume:
                    self._set_disabled(False)
                current = self._read()
            except (RotationError, OSError):
                self._revoke("invalid_state")
                raise RotationError("ROTATION_STATE") from None
            if current["reason"] == "disabled" and not resume:
                # A crash during disable may leave partial cleanup; retry it.
                self._revoke("disabled")
                return "disabled"
            if current["status"] == "active" and not force and not resume:
                if self._valid_time(current):
                    try:
                        if self.backend.verify(current):
                            self._observe_verified_boot(current)
                            return "unchanged"
                    except Exception:
                        pass
            try:
                self._revoke("rotating")
                with self.prepare(self.staging) as staged:
                    now = self._now()
                    boot_now = self.boot_clock()
                    expires = min(staged.expires_at, now + LIFETIME_SECONDS)
                    state = {"schemaVersion": 1, "bootId": self.boot,
                             "status": "active", "reason": "ready",
                             "generation": staged.primary_fingerprint,
                             "signingFingerprint": staged.signing_fingerprint,
                             "encryptionFingerprint": staged.encryption_fingerprint,
                             "activatedAt": now,
                             "expiresAt": expires, "activatedBootMs": boot_now,
                             "expiresBootMs": boot_now + (expires - now) * 1000}
                    _validate(state, self.boot)
                    if state["generation"] == current["generation"]:
                        raise RotationError("ROTATION_REUSE")
                    self.backend.install(staged)
                    if not self.backend.verify(state):
                        raise RotationError("ROTATION_VERIFY")
                # Staging cleanup must succeed before opening the gate.
                if not self._valid_time(state):
                    raise RotationError("ROTATION_EXPIRED")
                self._write(state)
            except Exception:
                self._revoke("failed")
                raise RotationError("ROTATION_FAILED") from None
            self._observe_verified_boot(state)
            return "rotated"

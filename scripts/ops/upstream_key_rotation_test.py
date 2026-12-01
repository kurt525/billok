#!/usr/bin/env python3
"""QA координатора с управляемым временем, без рабочих служб/ключей."""
import contextlib
import json
import shutil
from pathlib import Path
import tempfile
import unittest

import upstream_key_generation as keys
from upstream_key_generation import LIFETIME_SECONDS, StagedGeneration
from upstream_key_rotation import RotationCoordinator, RotationError

BOOT = "11111111-1111-1111-1111-111111111111"


class Backend:
    def __init__(self, control):
        self.control = control
        self.active = None
        self.events = []
        self.failure = None

    def gate(self):
        return json.loads((self.control / "generation.json").read_text())["status"]

    def quiesce_and_remove(self):
        self.events.append("remove")
        assert self.gate() == "blocked"
        self.active = None
        if self.failure == "remove":
            raise RuntimeError("QA")

    def invalidate(self):
        self.events.append("invalidate")
        assert self.gate() == "blocked"
        if self.failure == "invalidate":
            raise RuntimeError("QA")

    def install(self, staged):
        assert self.gate() == "blocked" and self.active is None
        self.events.append("install")
        self.active = (staged.primary_fingerprint, staged.signing_fingerprint, staged.encryption_fingerprint)
        if self.failure == "install":
            raise RuntimeError("QA")

    def verify(self, state):
        self.events.append("verify")
        return self.failure != "verify" and self.active == (
            state["generation"], state["signingFingerprint"], state["encryptionFingerprint"])


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.control = self.root / "control"
        self.control.mkdir(mode=0o755)
        self.control.chmod(0o755)
        self.stage = self.root / "stage"
        self.stage.mkdir(mode=0o700)
        self.now = 1800000000
        self.mono = 1000000
        self.count = 0
        self.fail_prepare = False
        self.fail_cleanup = False
        self.backend = Backend(self.control)
        self.c = RotationCoordinator(self.control, self.stage, self.backend,
                                     clock=lambda: self.now, boot_id=lambda: BOOT,
                                     prepare=self.prepare, boot_clock=lambda: self.mono)

    @contextlib.contextmanager
    def prepare(self, parent):
        self.assertEqual(self.backend.gate(), "blocked")
        self.assertIsNone(self.backend.active)
        if self.fail_prepare:
            raise RuntimeError("QA")
        self.count += 1
        keys = [format(self.count * 3 + i, "040x") for i in range(3)]
        yield StagedGeneration(parent / "sign", parent / "decrypt", *keys,
                               self.now + LIFETIME_SECONDS, b"QA")
        if self.fail_cleanup:
            raise RuntimeError("QA")

    def state(self):
        return json.loads((self.control / "generation.json").read_text())

    def test_exact_boundary_and_no_overlap(self):
        self.assertEqual(self.c.tick(), "rotated")
        first = self.state()
        self.assertEqual(first["expiresAt"] - first["activatedAt"], LIFETIME_SECONDS)
        self.now += LIFETIME_SECONDS - 1
        self.mono += (LIFETIME_SECONDS - 1) * 1000
        self.assertEqual(self.c.tick(), "unchanged")
        self.now += 1
        self.mono += 1000
        self.assertEqual(self.c.tick(), "rotated")
        self.assertNotEqual(first["generation"], self.state()["generation"])
        self.assertEqual(self.count, 2)

    def test_failed_generation_never_falls_back(self):
        self.c.tick()
        self.now += LIFETIME_SECONDS
        self.fail_prepare = True
        with self.assertRaises(RotationError):
            self.c.tick()
        self.assertEqual(self.state()["reason"], "failed")
        self.assertIsNone(self.backend.active)
        self.fail_prepare = False
        self.assertEqual(self.c.tick(), "rotated")

    def test_partial_install_and_failed_cleanup(self):
        for fault in ("install", "verify"):
            self.backend.failure = fault
            with self.assertRaises(RotationError):
                self.c.tick(force=True)
            self.assertEqual(self.state()["status"], "blocked")
            self.assertIsNone(self.backend.active)
        self.backend.failure = None
        self.fail_cleanup = True
        with self.assertRaises(RotationError):
            self.c.tick()
        self.assertEqual(self.state()["status"], "blocked")
        self.assertIsNone(self.backend.active)

    def test_parallel_lock(self):
        with self.c._lock():
            with self.assertRaisesRegex(RotationError, "ROTATION_BUSY"):
                self.c.tick()
        self.assertEqual(self.c.tick(), "rotated")

    def test_disable_sticky_and_resume(self):
        self.c.tick()
        self.assertEqual(self.c.tick(disable=True), "disabled")
        self.assertEqual(self.c.tick(force=True), "disabled")
        self.assertIsNone(self.backend.active)
        self.assertEqual(self.c.tick(resume=True), "rotated")

    def test_monotonic_expiry_and_persistent_disable(self):
        self.c.tick()
        first = self.state()
        self.mono += LIFETIME_SECONDS * 1000
        self.now += 10  # UTC stepped back during the period.
        self.assertEqual(self.c.tick(), "rotated")
        self.assertNotEqual(first["generation"], self.state()["generation"])
        self.c.tick(disable=True)
        other = RotationCoordinator(self.control, self.stage, self.backend,
                                    clock=lambda: self.now,
                                    boot_id=lambda: "22222222-2222-2222-2222-222222222222",
                                    prepare=self.prepare, boot_clock=lambda: self.mono)
        self.assertEqual(other.tick(), "disabled")
        self.assertIsNone(self.backend.active)

    def test_restart_stale_boot(self):
        self.c.tick()
        other = RotationCoordinator(self.control, self.stage, self.backend,
                                    clock=lambda: self.now,
                                    boot_id=lambda: "22222222-2222-2222-2222-222222222222",
                                    prepare=self.prepare)
        with self.assertRaises(RotationError):
            other.tick()
        self.assertEqual(self.state()["status"], "blocked")
        self.assertIsNone(self.backend.active)
        self.assertEqual(other.tick(), "rotated")

    def test_boot_observation_retries_and_no_duplicate_on_rotation(self):
        self.c.tick()
        record = self.control / "boot-recovery.json"
        baseline = json.loads(record.read_text())
        self.assertFalse(baseline["restored"])
        self.assertEqual(baseline["state"], self.state())
        self.assertEqual(self.c.tick(force=True), "rotated")
        self.assertEqual(json.loads(record.read_text()), baseline)
        self.assertEqual(self.c.tick(), "unchanged")
        self.assertEqual(json.loads(record.read_text()), baseline)

        # A reboot loses both role homes. Even a damaged generation file
        # cannot resurrect the previous key or lose the independent boot evidence.
        self.backend.active = None
        (self.control / "generation.json").write_text("null")
        self.mono = 100
        other = RotationCoordinator(self.control, self.stage, self.backend,
                                    clock=lambda: self.now,
                                    boot_id=lambda: "22222222-2222-2222-2222-222222222222",
                                    prepare=self.prepare, boot_clock=lambda: self.mono)
        with self.assertRaises(RotationError):
            other.tick()
        self.assertEqual(self.state()["reason"], "invalid_state")
        self.backend.failure = "verify"
        with self.assertRaises(RotationError):
            other.tick()
        self.assertEqual(json.loads(record.read_text()), baseline)
        self.assertIsNone(self.backend.active)
        self.backend.failure = None
        self.assertEqual(other.tick(), "rotated")
        recovered = json.loads(record.read_text())
        self.assertTrue(recovered["restored"])
        self.assertEqual(recovered["state"], self.state())
        self.assertEqual(other.tick(), "unchanged")
        self.assertEqual(other.tick(force=True), "rotated")
        self.assertEqual(json.loads(record.read_text()), recovered)
        # Missing state in the same boot still requires a new key, but not a new event.
        (self.control / "generation.json").unlink()
        self.backend.active = None
        self.assertEqual(other.tick(), "rotated")
        self.assertEqual(json.loads(record.read_text()), recovered)

    def test_boot_observation_write_failure_does_not_rotate_healthy_keys(self):
        from unittest.mock import patch
        original = self.c._write_public
        def fail_observation(filename, state):
            if filename == "boot-recovery.json":
                raise OSError("QA")
            return original(filename, state)
        with patch.object(self.c, "_write_public", side_effect=fail_observation):
            self.assertEqual(self.c.tick(), "rotated")
            first = self.state()
            self.assertEqual(self.c.tick(), "unchanged")
            self.assertEqual(self.state(), first)
        self.assertEqual(self.c.tick(), "unchanged")
        self.assertEqual(json.loads((self.control / "boot-recovery.json").read_text())["state"], first)

    def test_corruption_and_clock_rollback(self):
        self.c.tick()
        first = self.state()
        self.now -= 1
        self.assertEqual(self.c.tick(), "rotated")
        self.assertNotEqual(first["generation"], self.state()["generation"])
        (self.control / "generation.json").write_text('{"schemaVersion":1,"schemaVersion":1}')
        with self.assertRaises(RotationError):
            self.c.tick()
        self.assertIsNone(self.backend.active)
        self.assertEqual(self.state()["status"], "blocked")

    def test_remove_failure_attempts_invalidation(self):
        self.c.tick()
        self.backend.failure = "remove"
        with self.assertRaises(RotationError):
            self.c.tick(force=True)
        self.assertEqual(self.state()["status"], "blocked")
        self.assertEqual(self.backend.events[-1], "invalidate")

    def test_mixed_generation_forces_replacement(self):
        self.c.tick()
        first = self.state()
        self.backend.active = ("0" * 40, first["signingFingerprint"], first["encryptionFingerprint"])
        self.assertEqual(self.c.tick(), "rotated")
        self.assertNotEqual(first["generation"], self.state()["generation"])


class RealGenerationTests(unittest.TestCase):
    def test_real_rotation_rejects_old_recipient(self):
        # The backend here uses disposable same-UID directories only.
        # It is not the eventual systemd/DB integration.
        with tempfile.TemporaryDirectory(prefix="billok-rotation-real-") as tmp:
            root = Path(tmp).resolve()
            control, stage, live = (root / n for n in ("control", "stage", "live"))
            for d, mode in ((control, 0o755), (stage, 0o700), (live, 0o700)):
                d.mkdir(mode=mode)
                d.chmod(mode)

            class RealBackend:
                def gate(self):
                    return json.loads((control / "generation.json").read_text())["status"]

                def quiesce_and_remove(self):
                    assert self.gate() == "blocked"
                    for role in ("sign", "decrypt"):
                        keys._erase_home(live / role)

                def invalidate(self):
                    assert self.gate() == "blocked"

                def install(self, staged):
                    assert self.gate() == "blocked"
                    for role, src in (("sign", staged.sign_home), ("decrypt", staged.decrypt_home)):
                        shutil.copytree(src, live / role)

                def verify(self, state):
                    for role, field in (("sign", "signingFingerprint"), ("decrypt", "encryptionFingerprint")):
                        keys._only_secret(live / role, state[field].upper())
                        identity = keys._identity(live / role)
                        assert identity["primary"][0].lower() == state["generation"]
                    return True

            backend = RealBackend()
            c = RotationCoordinator(control, stage, backend)
            try:
                self.assertEqual(c.tick(), "rotated")
                first = json.loads((control / "generation.json").read_text())
                old_bytes = keys._gpg(live / "sign", "--trust-model", "always",
                                      "--recipient", first["encryptionFingerprint"] + "!",
                                      "--output", "-", "--encrypt", data=b"QA old generation")
                self.assertEqual(c.tick(force=True), "rotated")
                second = json.loads((control / "generation.json").read_text())
                self.assertNotEqual(first["generation"], second["generation"])
                with self.assertRaises(keys.GenerationError):
                    keys._gpg(live / "decrypt", "--decrypt", data=old_bytes)
                fresh = keys._gpg(live / "sign", "--trust-model", "always",
                                  "--recipient", second["encryptionFingerprint"] + "!",
                                  "--output", "-", "--encrypt", data=b"QA fresh generation")
                self.assertEqual(keys._gpg(live / "decrypt", "--decrypt", data=fresh),
                                 b"QA fresh generation")
                self.assertEqual(list(stage.iterdir()), [])
            finally:
                c.tick(disable=True)
            self.assertEqual(list(live.iterdir()), [])


if __name__ == "__main__":
    unittest.main()

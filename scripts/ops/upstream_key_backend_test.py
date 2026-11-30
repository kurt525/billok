import fcntl
import os
from pathlib import Path
import tempfile
import unittest

from upstream_key_backend import exclusive_exchange, _copy_home, _remove_home, matches_key, RotationError
from upstream_key_generation import prepare_generation


class Tests(unittest.TestCase):
    def test_exclusive_defers_while_reader_holds_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            control = Path(tmp)
            lock = control / "exchange.lock"
            lock.touch(mode=0o644)
            lock.chmod(0o644)
            with lock.open("rb") as reader:
                fcntl.flock(reader, fcntl.LOCK_SH)
                with self.assertRaisesRegex(RotationError, "ROTATION_EXCHANGE_BUSY"):
                    with exclusive_exchange(control):
                        self.fail("overlap")
            with exclusive_exchange(control):
                self.assertEqual(lock.stat().st_nlink, 1)
            lock.chmod(0o666)
            with self.assertRaises(RotationError):
                with exclusive_exchange(control):
                    self.fail("unsafe lock")

    def test_copy_and_remove_only_local_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, dest = root / "source", root / "dest"
            source.mkdir(mode=0o700)
            (source / "private").mkdir(mode=0o700)
            (source / "private" / "fixture").write_text("QA")
            dev = source.stat().st_dev
            _copy_home(source, dest, os.getuid(), os.getgid(), dev)
            self.assertEqual((dest / "private" / "fixture").stat().st_mode & 0o777, 0o600)
            _remove_home(dest, dev)
            self.assertFalse(dest.exists())
            (source / "link").symlink_to(root)
            with self.assertRaises(RotationError):
                _copy_home(source, dest, os.getuid(), os.getgid(), dev)
            self.assertTrue(source.exists())

    def test_copy_real_prepared_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with prepare_generation(root) as staged:
                dest = root / "copied"
                _copy_home(staged.sign_home, dest, os.getuid(), os.getgid(), root.stat().st_dev)
                _remove_home(dest, root.stat().st_dev)

    def test_all_fingerprints_and_expiration(self):
        state = {"generation":"a"*40, "signingFingerprint":"b"*40, "encryptionFingerprint":"c"*40,
                 "expiresAt": 1800000000}
        key = {"fingerprint":"a"*40, "signingFingerprint":"b"*40, "encryptionFingerprint":"c"*40,
               "revoked":False,"expiresAt":"2028-01-01T00:00:00Z",
               "publicArmor":"-----BEGIN PGP PUBLIC KEY BLOCK-----"}
        self.assertTrue(matches_key(key,state))
        self.assertFalse(matches_key(dict(key, encryptionFingerprint="d"*40),state))
        self.assertFalse(matches_key(dict(key, revoked=True),state))
        self.assertFalse(matches_key(dict(key, expiresAt="2026-01-01T00:00:00Z"),state))


if __name__ == "__main__":
    unittest.main()

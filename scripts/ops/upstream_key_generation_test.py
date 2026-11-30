#!/usr/bin/env python3
"""Disposable real-GnuPG tests; no production keys or configuration."""
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import upstream_key_generation as g


class GenerationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="billok-key-qa-")
        self.addCleanup(self.temp.cleanup)
        self.parent = Path(self.temp.name).resolve()

    def test_real_generation_split_expiry_and_cleanup(self):
        before = int(time.time())
        with g.prepare_generation(self.parent) as staged:
            self.assertFalse((staged.sign_home.parent / "master").exists())
            self.assertEqual(staged.sign_home.stat().st_mode & 0o777, 0o700)
            self.assertEqual(staged.decrypt_home.stat().st_mode & 0o777, 0o700)
            self.assertGreaterEqual(staged.expires_at, before + g.LIFETIME_SECONDS)
            self.assertLessEqual(staged.expires_at, int(time.time()) + g.LIFETIME_SECONDS)
            self.assertEqual(len({staged.primary_fingerprint, staged.signing_fingerprint,
                                  staged.encryption_fingerprint}), 3)
            g._only_secret(staged.sign_home, staged.signing_fingerprint.upper())
            g._only_secret(staged.decrypt_home, staged.encryption_fingerprint.upper())
            with self.assertRaises(g.GenerationError):
                g._only_secret(staged.sign_home, staged.encryption_fingerprint.upper())
            with self.assertRaises(g.GenerationError):
                g._only_secret(staged.decrypt_home, staged.signing_fingerprint.upper())
            g._check_operations(staged.sign_home, staged.decrypt_home,
                                staged.primary_fingerprint.upper(), staged.signing_fingerprint.upper(),
                                staged.encryption_fingerprint.upper())
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_new_generation_is_independent(self):
        with g.prepare_generation(self.parent) as first:
            fpr = first.primary_fingerprint
        with g.prepare_generation(self.parent) as second:
            self.assertNotEqual(fpr, second.primary_fingerprint)
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_failure_removes_staging(self):
        with patch.object(g, "_check_operations", side_effect=g.GenerationError("QA_FAILURE")):
            with self.assertRaises(g.GenerationError):
                with g.prepare_generation(self.parent):
                    self.fail("failed generation was published")
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_caller_exception_removes_staging(self):
        with self.assertRaisesRegex(RuntimeError, "QA"):
            with g.prepare_generation(self.parent):
                raise RuntimeError("QA")
        self.assertEqual(list(self.parent.iterdir()), [])

    def test_reject_unsafe_parent(self):
        self.parent.chmod(0o755)
        with self.assertRaises(g.GenerationError):
            with g.prepare_generation(self.parent):
                self.fail("unsafe parent accepted")
        self.parent.chmod(0o700)
        link = self.parent / "link"
        link.symlink_to(self.parent, target_is_directory=True)
        with self.assertRaises(g.GenerationError):
            with g.prepare_generation(link):
                self.fail("symlink accepted")
        link.unlink()
        self.assertEqual(list(self.parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()

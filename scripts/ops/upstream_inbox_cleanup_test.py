import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import upstream_inbox_cleanup as c


class Tests(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root = Path(t.name)
        self.incoming = self.root / "incoming"
        self.incoming.mkdir()
        self.incoming.chmod(0o2750)
        (self.root / "quarantine").mkdir(mode=0o700)
        (self.root / "cleanup.lock").touch(mode=0o600)
        self.box = c.Inbox(self.root, os.getuid())

    def packet(self, name="test.gpg", data=b"QA"):
        p = self.incoming / name
        p.write_bytes(data)
        p.chmod(0o640)
        s = p.stat()
        return p, {"name": name, "hash": hashlib.sha256(data).hexdigest(),
                   "dev": s.st_dev, "ino": s.st_ino, "size": s.st_size}

    def test_exact_and_retry(self):
        p, r = self.packet()
        self.assertTrue(self.box.cleanup(r))
        self.assertFalse(p.exists())
        self.assertFalse(self.box.cleanup(r))

    def test_wrong_hash_and_replacement(self):
        p, r = self.packet()
        self.assertFalse(self.box.cleanup(dict(r, hash="a"*64)))
        p.unlink()
        p, _ = self.packet(data=b"NEW")
        self.assertFalse(self.box.cleanup(r))
        self.assertEqual(p.read_bytes(), b"NEW")

    def test_race_at_rename(self):
        p, r = self.packet("Анализ (1).json.gpg")
        original = c.move
        def race(src, name, dst, target):
            if name == "Анализ (1).json.gpg":
                p.rename(self.incoming / "saved.gpg")
                self.packet("Анализ (1).json.gpg", data=b"replacement")
            return original(src, name, dst, target)
        with patch.object(c, "move", side_effect=race):
            self.assertFalse(self.box.cleanup(r))
        self.assertEqual(p.read_bytes(), b"replacement")
        self.assertEqual((self.incoming / "saved.gpg").read_bytes(), b"QA")

    def test_links_and_unsafe_names(self):
        p, r = self.packet()
        os.link(p, self.incoming / "hard")
        self.assertFalse(self.box.cleanup(r))
        (self.incoming / "hard").unlink()
        p.unlink()
        p.symlink_to(self.root / "cleanup.lock")
        self.assertFalse(self.box.cleanup(r))
        self.assertFalse(self.box.cleanup(dict(r, name="../cleanup.lock")))

    def test_unicode_names_and_byte_limit(self):
        for name in ("Анализ 01.12.2026 (первый).json.gpg", "Étude-Ї_Ё.gpg",
                     "a"*196 + ".gpg", "я"*98 + ".gpg"):
            self.assertTrue(c.valid_name(name))
            p, request = self.packet(name)
            self.assertTrue(self.box.cleanup(request))
            self.assertFalse(p.exists())
        for name in (".hidden.gpg", " .hidden.gpg", "a.gpg\n", "a\t.gpg",
                     "a\u202e.gpg", "я"*99 + ".gpg", "a"*197 + ".gpg",
                     "a📁.gpg", "x.GPG", "../test.gpg", "a/b.gpg", "a\\b.gpg",
                     "a\x00.gpg", "x\udcff.gpg"):
            self.assertFalse(c.valid_name(name))
        p, _ = self.packet("Анализ.json.gpg.part")
        q = self.root / "quarantine" / ("a"*32 + "--" + p.name)
        p.rename(q)
        self.assertEqual(self.box.sweep(now=q.stat().st_ctime + 10), 0)
        self.assertTrue(p.exists())
        self.assertFalse(q.exists())
        self.assertEqual(self.box.sweep(now=p.stat().st_ctime + c.PART_TTL + 1), 1)
        self.assertFalse(p.exists())

    def test_expiry_and_crash_recovery(self):
        p, r = self.packet()
        part, _ = self.packet("partial.gpg.part")
        q = self.root / "quarantine" / ("a"*32 + "--test.gpg")
        p.rename(q)
        self.assertEqual(self.box.sweep(now=part.stat().st_ctime + 10), 0)
        self.assertTrue(p.exists())
        self.assertFalse(q.exists())
        self.assertEqual(self.box.sweep(now=part.stat().st_ctime + c.PART_TTL + 1), 1)
        self.assertFalse(part.exists())
        self.assertTrue(p.exists())
        self.assertEqual(self.box.sweep(now=p.stat().st_ctime + c.FILE_TTL + 1), 1)
        self.assertFalse(p.exists())

    def test_expired_rejected_file_permissions(self):
        p, r = self.packet()
        p.chmod(0o000)
        self.assertFalse(self.box.cleanup(r))
        self.assertEqual(self.box.sweep(now=p.stat().st_ctime + c.FILE_TTL + 1), 1)
        self.assertFalse(p.exists())

    def test_collision_does_not_overwrite_new_file(self):
        p, _ = self.packet()
        q = self.root / "quarantine" / ("b"*32 + "--test.gpg")
        p.rename(q)
        p, _ = self.packet(data=b"NEW")
        self.assertEqual(self.box.sweep(now=q.stat().st_ctime + 1), 0)
        self.assertEqual(p.read_bytes(), b"NEW")
        self.assertEqual(q.read_bytes(), b"QA")

    def test_parse(self):
        import json
        _, r = self.packet()
        self.assertEqual(c.parse_request(json.dumps(r)), r)
        for obj in [dict(r, name="../test.gpg"), dict(r, size=True), dict(r, extra=1), dict(r, hash="bad")]:
            with self.assertRaises(ValueError):
                c.parse_request(json.dumps(obj))
        with self.assertRaises(ValueError):
            c.parse_request(json.dumps(r).replace('"size":', '"size":1,"size":'))


if __name__ == "__main__":
    unittest.main()

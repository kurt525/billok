#!/usr/bin/env python3
"""Проверки защитных условий без изменения mount, swap и core_pattern."""
import os
from pathlib import Path
import tempfile
import unittest

import upstream_key_storage as s

MOUNT = "52 24 0:42 /sign /var/lib/billok-crypto-sign/gnupg rw,nosuid,nodev,noexec - tmpfs tmpfs rw,size=32768k,noswap\n"
HOME = Path("/var/lib/billok-crypto-sign/gnupg")


class Tests(unittest.TestCase):
    def test_exact_noswap_tmpfs(self):
        self.assertEqual(s.verify_mount(HOME, MOUNT, root="/sign"), "0:42")

    def test_disk_parent_and_wrong_role_rejected(self):
        for text in (MOUNT.replace("tmpfs tmpfs", "ext4 /dev/sda"),
                     MOUNT.replace(str(HOME), str(HOME.parent)),
                     MOUNT.replace("/sign ", "/decrypt "),
                     MOUNT + MOUNT):
            with self.assertRaises(s.StorageError):
                s.verify_mount(HOME, text, root="/sign")

    def test_missing_mount_flags(self):
        for flag in ("noswap", "nosuid", "nodev", "noexec"):
            with self.assertRaises(s.StorageError):
                s.verify_mount(HOME, MOUNT.replace("," + flag, ""), root="/sign")
        with self.assertRaises(s.StorageError):
            s.verify_mount(HOME, MOUNT.replace("rw,nosuid", "ro,nosuid"), root="/sign")

    def test_cgroup_swap(self):
        s.verify_cgroup("0::/system.slice/billok.service\n", lambda _: "0\n")
        for value in ("max", "1024", ""):
            with self.assertRaises(s.StorageError):
                s.verify_cgroup("0::/system.slice/billok.service\n", lambda _: value)
        with self.assertRaises(s.StorageError):
            s.verify_cgroup("0::/../other\n", lambda _: "0")

    def test_core_limits_and_pipe(self):
        s.verify_core_limits((0, 0), "00000000", "core")
        s.verify_core_limits((0, 0), "00000000", "|/usr/share/apport/apport", protected=True)
        for limits, filt, pattern in (((1, 0), "0", "core"), ((0, 0), "33", "core"),
                                      ((0, 0), "0", "|/usr/share/apport/apport")):
            with self.assertRaises(s.StorageError):
                s.verify_core_limits(limits, filt, pattern)

    def test_private_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp).resolve()
            s.verify_private_directory(p, os.geteuid())
            p.chmod(0o755)
            with self.assertRaises(s.StorageError):
                s.verify_private_directory(p, os.geteuid())
            p.chmod(0o700)
            link = p / "link"
            link.symlink_to(p)
            with self.assertRaises(s.StorageError):
                s.verify_private_directory(link, os.geteuid())

    def test_live_disk_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(s.StorageError):
                s.verify_mount(Path(tmp), Path("/proc/self/mountinfo").read_text())


if __name__ == "__main__":
    unittest.main()

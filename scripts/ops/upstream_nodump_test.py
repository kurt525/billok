#!/usr/bin/env python3
"""Real, disposable non-root test for the native dump guard and GnuPG agent."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2] / "ops/upstream-review/billok_nodump.c"


class GuardTest(unittest.TestCase):
    def test_native_guard_in_python_node_and_gpg_agent(self):
        self.assertNotEqual(os.getuid(), 0, "Use a disposable non-root QA identity")
        with tempfile.TemporaryDirectory(prefix="billok-nodump-qa-") as tmp:
            root = Path(tmp)
            lib, home = root / "guard.so", root / "home"
            home.mkdir(mode=0o700)
            subprocess.run(["cc", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
                            str(SOURCE), "-o", str(lib)], check=True, timeout=20)
            env = {"PATH": os.environ["PATH"], "LC_ALL": "C", "HOME": tmp,
                   "LD_PRELOAD": str(lib)}
            def run(args):
                return subprocess.run(args, env=env, stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      check=True, timeout=20).stdout
            try:
                run(["python3", "-c", "import ctypes; assert ctypes.CDLL(None).prctl(3,0,0,0,0)==0"])
                run(["node", "-e", "const f=require('node:fs'); if(f.statSync('/proc/self/mem').uid!==0 || f.statSync('/proc/self/maps').uid!==0) process.exit(1)"])
                run(["gpg", "--no-options", "--homedir", str(home), "--batch", "--pinentry-mode",
                     "loopback", "--passphrase", "", "--quick-generate-key",
                     "BillOK disposable dump protection QA", "ed25519", "cert", "1d"])
                answer = run(["gpg-connect-agent", "--homedir", str(home), "GETINFO pid", "/bye"])
                pid = int(next(line.split()[1] for line in answer.splitlines() if line.startswith(b"D ")))
                self.assertGreater(pid, 1)
                for name in ("mem", "maps", "environ"):
                    self.assertEqual((Path("/proc") / str(pid) / name).stat().st_uid, 0)
                with self.assertRaises(PermissionError):
                    (Path("/proc") / str(pid) / "mem").open("rb")
            finally:
                subprocess.run(["gpgconf", "--homedir", str(home), "--kill", "all"],
                               env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)


if __name__ == "__main__":
    unittest.main()

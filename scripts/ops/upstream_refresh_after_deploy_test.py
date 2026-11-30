#!/usr/bin/env python3
"""Disposable tests: no systemctl, Docker, real GitHub or production paths."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "upstream_refresh", Path(__file__).with_name("upstream_refresh_after_deploy.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

OLD, NEW, LATER = "a" * 40, "b" * 40, "c" * 40
IDENT = "d" * 64


class RefreshTests(unittest.TestCase):
    def setUp(self):
        self.build = Mock(return_value=(IDENT, NEW))
        self.snapshot = Mock(return_value=OLD)
        self.start = Mock()

    def run_refresh(self):
        return r.refresh(self.build, self.snapshot, self.start)

    def test_new_build_refresh_then_repeated_same_build_does_not_collect(self):
        self.start.side_effect = lambda: setattr(self.snapshot, "return_value", NEW)
        self.assertEqual(self.run_refresh(), "PASS")
        self.assertEqual(self.run_refresh(), "ALREADY_CURRENT")
        self.start.assert_called_once_with()

    def test_missing_snapshot_is_refreshed(self):
        self.snapshot.return_value = None
        self.start.side_effect = lambda: setattr(self.snapshot, "return_value", NEW)
        self.assertEqual(self.run_refresh(), "PASS")

    def test_network_failure_preserves_snapshot_and_next_success_retries(self):
        self.start.side_effect = subprocess.CalledProcessError(1, ["systemctl"])
        with self.assertRaisesRegex(r.RefreshError, "COLLECTOR_FAILED"):
            self.run_refresh()
        self.assertEqual(self.snapshot.return_value, OLD)
        self.start.side_effect = lambda: setattr(self.snapshot, "return_value", NEW)
        self.assertEqual(self.run_refresh(), "PASS")
        self.assertEqual(self.start.call_count, 2)

    def test_collector_timeout_is_bounded_and_not_a_success(self):
        self.start.side_effect = subprocess.TimeoutExpired(["systemctl"], 620)
        with self.assertRaisesRegex(r.RefreshError, "COLLECTOR_FAILED"):
            self.run_refresh()
        self.assertEqual(self.snapshot.return_value, OLD)

    def test_parallel_weekly_check_or_advanced_main_cannot_report_success(self):
        # systemd joined a weekly oneshot which published another SHA.
        self.start.side_effect = lambda: setattr(self.snapshot, "return_value", LATER)
        with self.assertRaisesRegex(r.RefreshError, "SNAPSHOT_SHA_MISMATCH"):
            self.run_refresh()
        self.start.assert_called_once_with()
        self.assertEqual(self.snapshot.return_value, LATER)

    def test_container_replaced_or_rolled_back_during_collection(self):
        self.build.side_effect = [(IDENT, NEW), ("e" * 64, OLD)]
        self.start.side_effect = lambda: setattr(self.snapshot, "return_value", NEW)
        with self.assertRaisesRegex(r.RefreshError, "RUNNING_BUILD_CHANGED"):
            self.run_refresh()

    def test_container_replaced_even_when_snapshot_already_current(self):
        self.snapshot.return_value = NEW
        self.build.side_effect = [(IDENT, NEW), ("e" * 64, OLD)]
        with self.assertRaisesRegex(r.RefreshError, "RUNNING_BUILD_CHANGED"):
            self.run_refresh()
        self.start.assert_not_called()

    def test_unknown_running_build_cannot_start_collector(self):
        self.build.side_effect = r.RefreshError("RUNNING_BUILD_UNAVAILABLE")
        with self.assertRaisesRegex(r.RefreshError, "RUNNING_BUILD_UNAVAILABLE"):
            self.run_refresh()
        self.start.assert_not_called()

    def test_fixed_container_commands_and_health_check(self):
        run = Mock(side_effect=[IDENT + " healthy", NEW])
        self.assertEqual(r.running_build(run), (IDENT, NEW))
        self.assertEqual(run.call_args_list[1].args,
                         ([r.DOCKER, "exec", "--user", "1001:65533", IDENT,
                           "/bin/cat", "/app/.commit-sha"], 20))
        run = Mock(return_value=IDENT + " unhealthy")
        with self.assertRaises(r.RefreshError):
            r.running_build(run)
        run.assert_called_once()

    def test_systemd_hook_does_not_replace_deployer_or_weekly_timer(self):
        root = Path(__file__).resolve().parents[2]
        dropin = root / "ops/upstream-review/billok-auto-deploy.service.d/30-upstream-refresh.conf"
        active = [line for line in dropin.read_text().splitlines()
                  if line and not line.startswith("#")]
        self.assertEqual(active, ["[Service]",
            "ExecStartPost=-/usr/bin/python3 -I /var/lib/billok-deploy/upstream_refresh_after_deploy.py"])
        timer = root / "ops/upstream-review/billok-upstream-review.timer"
        self.assertIn("OnCalendar=Sat *-*-* 05:00:00 UTC", timer.read_text())


class SnapshotTests(unittest.TestCase):
    def test_exact_owned_file_and_no_follow_or_write_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "exchange"
            directory.mkdir()
            directory.chmod(0o2750)
            uid, gid = os.getuid(), os.getgid()
            f = directory / "snapshot.json"
            def read():
                return r.snapshot_sha(directory, uid, gid)
            self.assertIsNone(read())
            f.write_text(json.dumps({"schemaVersion": 1,
                "documentType": "billok-upstream-discovery", "billokSha": NEW}))
            f.chmod(0o640)
            self.assertEqual(read(), NEW)
            self.assertIsNone(r.snapshot_sha(directory, uid + 1, gid))
            f.chmod(0o664)
            self.assertIsNone(read())
            f.chmod(0o640)
            link = directory / "hardlink"
            os.link(f, link)
            self.assertIsNone(read())
            link.unlink()
            f.rename(link)
            f.symlink_to(link)
            self.assertIsNone(read())
            f.unlink()
            f.write_text("{bad")
            f.chmod(0o640)
            self.assertIsNone(read())
            f.write_text(json.dumps({"schemaVersion": 1,
                "documentType": "billok-upstream-discovery", "billokSha": "../bad"}))
            self.assertIsNone(read())
            with patch.object(r, "MAX_BYTES", 1):
                self.assertIsNone(read())
            directory.chmod(0o2770)
            self.assertIsNone(read())


if __name__ == "__main__":
    unittest.main()

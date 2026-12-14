#!/usr/bin/env python3
"""Issue #1 8.8: protect shared ci-runner, disks, Node and other projects.

This test never runs a destructive cleanup. Real status runs without sudo.
"""

from pathlib import Path
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "ops/ci-runner/ci-runner-cleanup"
WEEKLY = ROOT / "ops/ci-runner/docker-ci-gc"
CI = ROOT / ".github/workflows/billok-ci.yml"


class SafeRunnerMaintenanceTests(unittest.TestCase):
    def test_bash_syntax_and_non_destructive_status(self):
        for path in (SCRIPT, WEEKLY):
            subprocess.run(["bash", "-n", str(path)], check=True)
        status = subprocess.run(
            ["bash", str(SCRIPT), "status"], text=True, capture_output=True,
            timeout=15, check=True,
        )
        self.assertIn("RESULT=HEALTHY", status.stdout)
        self.assertIn("disk=/srv/ci-storage", status.stdout)
        self.assertIn("node=v22.23.4", status.stdout)
        self.assertIn("runner=active", status.stdout)

    def test_both_filesystems_control_health_and_pressure(self):
        source = SCRIPT.read_text(encoding="utf-8")
        for snippet in (
            'CI_DISK=/srv/ci-storage',
            'mountpoint -q "$CI_DISK"',
            'mountpoint -q "$RUNNER_WORK"',
            'root_pct="$(disk_pct /)"',
            'ci_pct="$(disk_pct "$CI_DISK")"',
            'root_pct >= 90 || ci_pct >= 90',
            'root_pct >= 80 || ci_pct >= 80',
            'before_pct_root < 80 && before_pct_ci < 80',
            'after_pct_root >= 90 || after_pct_ci >= 90',
            'after_pct_root >= 85 || after_pct_ci >= 85',
        ):
            self.assertIn(snippet, source)

    def test_cleanup_protects_other_runners_and_docker_data(self):
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertIn('local d=/opt/actions-runner-billok/_diag f', source)
        self.assertNotIn('/opt/actions-runner*/_diag', source)
        self.assertNotIn('docker builder prune', source)
        self.assertNotIn('docker image prune', source)
        self.assertNotIn('docker container prune', source)
        self.assertNotIn('docker system prune', source)
        self.assertNotIn('docker volume prune', source)
        self.assertIn('PROTECTED unmanaged scratch and legacy volumes', source)
        self.assertNotIn('docker volume rm', source)
        self.assertNotIn('clean_labeled_volumes()', source)
        self.assertIn('billok-qa-resources.py', source)
        self.assertIn('runner_busy', source)
        self.assertIn('flock -n 9', source)

    def test_cleanup_never_removes_pinned_node_or_protected_directories(self):
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertIn('v22.23.4', source)
        self.assertIn('NODE_BIN=/opt/actions-runner-billok/_work/_tool/node/22.23.4/x64/bin/node', source)
        self.assertNotIn('rm -rf', source)
        self.assertNotIn('clean_billok_tmp()', source)
        self.assertNotIn('find /tmp', source)
        self.assertIn('diag_days=7', source)
        self.assertIn('diag_days * 1440', source)
        self.assertIn('! -L "$f"', source)
        self.assertIn("stat -c '%h'", source)
        self.assertIn('(( rc != 1 ))', source)

    def test_weekly_timer_uses_same_scoped_cleanup_not_global_prune(self):
        weekly = WEEKLY.read_text(encoding="utf-8")
        self.assertIn('exec /usr/local/sbin/ci-runner-cleanup daily', weekly)
        for line in weekly.splitlines():
            self.assertFalse(line.lstrip().startswith(("docker ", "/usr/bin/docker ")))

    def test_all_five_ci_jobs_check_runner_disk_health(self):
        ci = CI.read_text(encoding="utf-8")
        self.assertEqual(ci.count('run: bash ops/ci-runner/ci-runner-cleanup status'), 5)
        self.assertIn('run: python3 scripts/test_ci_runner_maintenance.py', ci)
        self.assertEqual(ci.count('runs-on: [self-hosted, Linux, X64, billok]'), 5)


RETENTION_PATH = ROOT / "ops/ci-runner/billok-retention.py"
spec = importlib.util.spec_from_file_location("billok_retention", RETENTION_PATH)
retention = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(retention)


class RegisteredScratchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.task = self.root / "TASK-BILLOK-025"
        self.task.mkdir()
        self.holding = self.task / "sealed"
        self.holding.mkdir(mode=0o700)
        self.scratch = self.holding / "scratch"
        self.scratch.mkdir()
        self.build = self.scratch / "build"
        self.build.mkdir()
        (self.build / "generated.js").write_text("disposable")
        self.uid = os.getuid()

    def record(self, status="accepted"):
        st = self.scratch.stat()
        return {"schema": 1, "task": self.task.name, "status": status, "uid": self.uid,
                "device": st.st_dev, "inode": st.st_ino,
                "evidence": {"issue": 71, "pr": 72, "run": 99, "attempt": 1, "sha": "a" * 40},
                "inventory": retention.inventory(self.scratch, self.uid)}

    def test_inventory_repeatable_and_detects_changes(self):
        a = retention.inventory(self.scratch, self.uid)
        self.assertEqual(a, retention.inventory(self.scratch, self.uid))
        (self.build / "generated.js").write_text("changed")
        self.assertNotEqual(a, retention.inventory(self.scratch, self.uid))

    def test_git_dir_and_unknown_top_level_refused(self):
        for name in (".git", "unknown"):
            f = self.scratch / name
            f.mkdir()
            with self.assertRaises(retention.Refused):
                retention.inventory(self.scratch, self.uid)
            f.rmdir()

    def test_protected_nested_archive_or_secret(self):
        for name in ("database.dump", ".env.local", "archive.tar.zst", "private.key", ".git"):
            f = self.build / name
            f.write_text("protected")
            with self.assertRaises(retention.Refused):
                retention.inventory(self.scratch, self.uid)
            f.unlink()

    def test_symlink_to_outside_refused(self):
        outside = self.root / "unique"
        outside.write_text("keep")
        (self.build / "link").symlink_to(outside)
        with self.assertRaises(retention.Refused):
            retention.inventory(self.scratch, self.uid)
        self.assertEqual(outside.read_text(), "keep")

    def test_internal_symlink_and_hardlink_counted_once(self):
        original = self.build / "generated.js"
        before = retention.inventory(self.scratch, self.uid)
        (self.build / "internal").symlink_to("generated.js")
        os.link(original, self.build / "copy")
        after = retention.inventory(self.scratch, self.uid)
        self.assertEqual(after["entries"], before["entries"] + 2)
        self.assertLessEqual(after["bytes"] - before["bytes"], 8192)

    def test_external_hardlink_refused(self):
        os.link(self.build / "generated.js", self.root / "unique")
        with self.assertRaises(retention.Refused):
            retention.inventory(self.scratch, self.uid)

    def test_special_file_refused(self):
        os.mkfifo(self.build / "pipe")
        with self.assertRaises(retention.Refused):
            retention.inventory(self.scratch, self.uid)

    def test_mountinfo_decodes_bind_mount(self):
        from unittest.mock import mock_open
        data = "1 0 8:1 / /tmp/example rw - ext4 /dev/sda1 rw\n"
        with patch("builtins.open", mock_open(read_data=data)):
            with self.assertRaises(retention.Refused):
                retention.no_mounts(Path("/tmp/example"))

    def test_docker_bind_mount_refused(self):
        import json
        from types import SimpleNamespace
        ident = "a" * 64
        rows = [{"Id": ident, "Mounts": [{"Source": str(self.scratch)}]}]
        with patch.object(retention.subprocess, "run", side_effect=[
                SimpleNamespace(returncode=0, stdout=ident),
                SimpleNamespace(returncode=0, stdout=json.dumps(rows))]):
            with self.assertRaises(retention.Refused):
                retention.no_docker_mounts(self.scratch)
        with patch.object(retention.subprocess, "run",
                          return_value=SimpleNamespace(returncode=1, stdout="")):
            with self.assertRaises(retention.Refused):
                retention.no_docker_mounts(self.scratch)

    def test_dependent_worktree_symlink_refused(self):
        repo = self.root / "billok-example"
        repo.mkdir()
        (repo / ".git").mkdir()
        (repo / "node_modules").symlink_to(self.build)
        with patch.object(retention.Path, "glob", return_value=[repo]):
            with self.assertRaises(retention.Refused):
                retention.dependent_worktrees(self.scratch)

    def test_active_record_never_deleted(self):
        with patch.object(retention, "state", return_value=self.record("active")), \
                patch.object(retention, "idle", side_effect=AssertionError("must not inspect active")):
            retention.clean_one(self.task, False)
        self.assertTrue(self.scratch.exists())

    def test_dry_run_and_repeat_clean(self):
        d = self.record()
        with patch.object(retention, "state", return_value=d), \
                patch.object(retention, "secure_dir"), patch.object(retention, "idle"), \
                patch.object(retention, "accepted", return_value=d["evidence"]), \
                patch.object(retention, "no_mounts"), patch.object(retention, "no_processes"), \
                patch.object(retention, "no_docker_mounts"), \
                patch.object(retention, "dependent_worktrees"), patch.object(retention, "save") as save:
            retention.clean_one(self.task, True)
            self.assertTrue(self.scratch.exists())
            save.assert_not_called()
            retention.clean_one(self.task, False)
            self.assertFalse(self.scratch.exists())
            self.assertEqual(d["status"], "cleaned")
            retention.clean_one(self.task, False)
            save.assert_called_once()

    def test_busy_or_unavailable_metadata_never_deletes(self):
        d = self.record()
        for hook in ("idle", "no_mounts", "no_processes", "dependent_worktrees", "no_docker_mounts"):
            with patch.object(retention, "state", return_value=d), \
                    patch.object(retention, "secure_dir"), patch.object(retention, "idle"), \
                patch.object(retention, "accepted", return_value=d["evidence"]), \
                    patch.object(retention, "no_mounts"), patch.object(retention, "no_processes"), \
                patch.object(retention, "no_docker_mounts"), \
                    patch.object(retention, "dependent_worktrees"), \
                    patch.object(retention, hook, side_effect=retention.Refused("blocked")):
                with self.assertRaises(retention.Refused):
                    retention.clean_one(self.task, False)
            self.assertTrue(self.scratch.exists())

    def test_modified_seal_never_deleted(self):
        d = self.record()
        (self.build / "generated.js").write_text("new material")
        with patch.object(retention, "state", return_value=d), \
                patch.object(retention, "secure_dir"), patch.object(retention, "idle"), \
                patch.object(retention, "accepted", return_value=d["evidence"]), \
                patch.object(retention, "no_mounts"), patch.object(retention, "no_processes"), \
                patch.object(retention, "no_docker_mounts"), \
                patch.object(retention, "dependent_worktrees"):
            with self.assertRaises(retention.Refused):
                retention.clean_one(self.task, False)
        self.assertTrue(self.scratch.exists())

    def evidence(self):
        sha = "a" * 40
        repo = {"full_name": retention.REPO}
        return sha, {
            "issues/71": {"state": "closed", "state_reason": "completed", "title": "TASK-BILLOK-025: test",
                          "body": "- [x] accepted"},
            "pulls/72": {"merged": True, "merge_commit_sha": sha,
                         "base": {"ref": "main", "repo": repo}, "body": "Closes #71"},
            "actions/runs/99": {"id": 99, "head_sha": sha, "head_branch": "main",
                                "workflow_id": retention.WORKFLOW_ID,
                                "path": ".github/workflows/billok-ci.yml",
                                "repository": repo, "head_repository": repo,
                                "status": "completed", "conclusion": "success", "run_attempt": 1},
            "actions/runs/99/attempts/1/jobs?per_page=100": {"total_count": 5, "jobs": [
                {"name": name, "head_sha": sha, "status": "completed", "conclusion": "success"}
                for name in retention.JOBS]},
        }

    def test_seal_moves_only_registered_disposable_tree(self):
        d = self.record("active")
        active = self.task / "scratch"
        self.scratch.rename(active)
        self.holding.rmdir()
        with patch.object(retention, "task_dir", return_value=self.task), \
                patch.object(retention, "state", return_value=d), \
                patch.object(retention, "accepted", return_value={"sha": "a" * 40}), \
                patch.object(retention, "idle"), patch.object(retention, "no_mounts"), \
                patch.object(retention, "no_processes"), patch.object(retention, "no_docker_mounts"), \
                patch.object(retention, "dependent_worktrees"), \
                patch.object(retention, "save") as save:
            retention.seal(self.task.name, 71, 72, 99, "a" * 40)
        self.assertFalse(active.exists())
        self.assertTrue(self.scratch.exists())
        self.assertEqual(self.holding.stat().st_mode & 0o777, 0o700)
        self.assertEqual(d["status"], "accepted")
        self.assertEqual(d["inventory"], retention.inventory(self.scratch, self.uid))
        save.assert_called_once()

    def test_missing_acceptance_keeps_active_scratch(self):
        d = self.record("active")
        active = self.task / "scratch"
        self.scratch.rename(active)
        self.holding.rmdir()
        with patch.object(retention, "task_dir", return_value=self.task), \
                patch.object(retention, "state", return_value=d), \
                patch.object(retention, "accepted", side_effect=retention.Refused("CI incomplete")):
            with self.assertRaises(retention.Refused):
                retention.seal(self.task.name, 71, 72, 99, "a" * 40)
        self.assertTrue(active.exists())
        self.assertFalse(self.holding.exists())

    def test_exact_five_main_jobs_and_merge_required(self):
        sha, data = self.evidence()
        with patch.object(retention, "api", side_effect=data.__getitem__):
            self.assertEqual(retention.accepted(self.task.name, 71, 72, 99, sha)["sha"], sha)
            data["actions/runs/99/attempts/1/jobs?per_page=100"]["jobs"][0]["conclusion"] = "failure"
            with self.assertRaises(retention.Refused):
                retention.accepted(self.task.name, 71, 72, 99, sha)

    def test_open_issue_and_wrong_pr_refused(self):
        sha, data = self.evidence()
        with patch.object(retention, "api", side_effect=data.__getitem__):
            data["issues/71"]["state"] = "open"
            with self.assertRaises(retention.Refused):
                retention.accepted(self.task.name, 71, 72, 99, sha)
            data["issues/71"]["state"] = "closed"
            data["pulls/72"]["body"] = "Closes #710"
            with self.assertRaises(retention.Refused):
                retention.accepted(self.task.name, 71, 72, 99, sha)

    def test_helper_trusted_path_and_lock(self):
        src = SCRIPT.read_text()
        self.assertIn("retention_helper=/usr/local/sbin/billok-retention.py", src)
        self.assertIn("sweep --inherited-lock", src)
        self.assertIn('retention_args+=(--dry-run)', src)


class BackupInventoryTests(unittest.TestCase):
    def test_metadata_only_and_link_deduplication(self):
        spec = importlib.util.spec_from_file_location(
            "billok_backup_inventory", ROOT / "scripts/ops/billok-backup-inventory.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            dump = root / "personal-data.dump"
            dump.write_text("test payload")
            os.link(dump, root / "duplicate.dump")
            (root / "outside").symlink_to("/etc")
            (root / "manifest.json").write_text("{}")
            result = module.report(root, owner=os.getuid())
            self.assertEqual(result["groups"]["database"]["count"], 1)
            self.assertEqual(result["groups"]["database"]["bytes"], 12)
            self.assertEqual(result["skipped"]["hardlink_duplicate"], 1)
            self.assertEqual(result["skipped"]["link_or_other_device"], 1)
            self.assertNotIn("personal-data", str(result))
            self.assertNotIn("test payload", str(result))
            root.chmod(0o755)
            with self.assertRaises(ValueError):
                module.report(root, owner=os.getuid())


BUILDKIT_PATH = ROOT / "ops/ci-runner/billok-buildkit.py"
buildkit_spec = importlib.util.spec_from_file_location("billok_buildkit", BUILDKIT_PATH)
buildkit = importlib.util.module_from_spec(buildkit_spec)
buildkit_spec.loader.exec_module(buildkit)


class DedicatedBuilderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.d = {"schema": 1, "identity": {"container_id": "a" * 64},
                  "status": "accepted", "task": "TASK-BILLOK-025",
                  "acceptance": {"issue": 71, "pr": 72, "run": 99, "sha": "a" * 40}}

    def shape(self):
        return [{"Name": buildkit.BUILDER, "Driver": "docker-container",
                 "Nodes": [{"Name": buildkit.NODE, "Endpoint": buildkit.ENDPOINT}]}]

    def test_driver_endpoint_and_node_must_match(self):
        buildkit.builder_shape(self.shape())
        for field, value in (("Name", "default"), ("Endpoint", "ssh://other")):
            rows = self.shape()
            rows[0]["Nodes"][0][field] = value
            with self.assertRaises(buildkit.Refused):
                buildkit.builder_shape(rows)
        rows = self.shape()
        rows[0]["Driver"] = "docker"
        with self.assertRaises(buildkit.Refused):
            buildkit.builder_shape(rows)

    def test_shared_volume_refused(self):
        c = {"Name": "/" + buildkit.CONTAINER, "Id": "a" * 64,
             "Config": {"Image": buildkit.IMAGE}, "Image": "sha256:" + "b" * 64,
             "Created": "created", "Mounts": [{"Type": "volume", "Name": buildkit.VOLUME,
                         "Destination": "/var/lib/buildkit", "RW": True}]}
        v = {"Name": buildkit.VOLUME, "Driver": "local", "Scope": "local",
             "Options": None, "CreatedAt": "created"}
        with patch.object(buildkit, "builders", return_value=self.shape()), \
                patch.object(buildkit, "inspect", side_effect=[c, v]), \
                patch.object(buildkit, "docker", return_value="a" * 64 + "\n" + "b" * 64):
            with self.assertRaises(buildkit.Refused):
                buildkit.identity()

    def test_no_default_fallback_or_prune_without_acceptance(self):
        self.d["status"] = "active"
        with patch.object(buildkit, "BASE", self.root), patch.object(buildkit, "dirs"), \
                patch.object(buildkit, "idle"), patch.object(buildkit, "load", return_value=self.d), \
                patch.object(buildkit, "clean_logs"), patch.object(buildkit, "docker") as docker:
            self.assertEqual(buildkit.sweep(False), 0)
            docker.assert_not_called()

    def test_dry_run_and_scoped_prune_only(self):
        rows = [{"ID": "abc123", "Reclaimable": True}]
        with patch.object(buildkit, "BASE", self.root), patch.object(buildkit, "dirs"), \
                patch.object(buildkit, "idle"), patch.object(buildkit, "load", return_value=self.d), \
                patch.object(buildkit, "acceptance", return_value=self.d["acceptance"]), \
                patch.object(buildkit, "cache_metadata", side_effect=[rows, rows, []]), \
                patch.object(buildkit, "clean_logs"), patch.object(buildkit, "save") as save, \
                patch.object(buildkit, "docker") as docker:
            self.assertEqual(buildkit.sweep(True), 0)
            docker.assert_not_called()
            save.assert_not_called()
            self.assertEqual(buildkit.sweep(False), 0)
            docker.assert_called_once_with("buildx", "prune", "--builder", "billok-ci",
                                           "--all", "--force", timeout=180)
            self.assertEqual(self.d["status"], "idle")

    def test_metadata_requires_reclaimable_boolean(self):
        import json
        for row in ({"ID": "abc123", "Reclaimable": False},
                    {"ID": "abc123", "Reclaimable": "true"}, {"ID": "abc123"}):
            with patch.object(buildkit, "docker", return_value=json.dumps(row)):
                with self.assertRaises(buildkit.Refused):
                    buildkit.cache_metadata()

    def test_cache_budget_uses_decimal_docker_size_units(self):
        self.assertEqual(buildkit.cache_bytes([{"Size": "2GB"}, {"Size": "100MB"}]), 2100000000)
        self.assertGreater(buildkit.cache_bytes([{"Size": "2.2GB"}]), buildkit.BUDGET)
        with self.assertRaises(buildkit.Refused):
            buildkit.cache_bytes([{"Size": "unknown"}])

    def test_name_collision_does_not_create_builder(self):
        with patch.object(buildkit, "BASE", self.root), patch.object(buildkit, "dirs"), \
                patch.object(buildkit, "idle"), patch.object(buildkit, "builders", return_value=self.shape()), \
                patch.object(buildkit, "docker") as docker:
            with self.assertRaises(buildkit.Refused):
                buildkit.provision()
            docker.assert_not_called()

    def test_workflow_playwright_project_labels(self):
        source = CI.read_text()
        for value in ("billok-ci-playwright-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT",
                      "ru.billok.project=billok", "ru.billok.component=mobile-playwright",
                      "billok.ci.run=$GITHUB_RUN_ID", "billok.ci.attempt=$GITHUB_RUN_ATTEMPT",
                      "org.opencontainers.image.revision=$GITHUB_SHA"):
            self.assertIn(value, source)
        self.assertIn("docker run --rm --network host --ipc=host", source)
        self.assertIn("buildkit_helper=/usr/local/sbin/billok-buildkit.py", SCRIPT.read_text())


if __name__ == "__main__":
    unittest.main()

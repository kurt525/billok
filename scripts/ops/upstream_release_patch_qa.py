#!/usr/bin/env python3
"""Адресная QA преобразования реально установленного deployer и Compose guard.

Только временные копии. Старый/новый исходники должны быть проверенными
деревьями GitHub с нужными pinned файлами. Не запускать функции deploy/apply.
"""
import argparse
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import tempfile

import upstream_release_patch as p


def check(old_source, new_source, controller, deployer):
    with tempfile.TemporaryDirectory(prefix="billok-release-patch-qa-") as tmp:
        root = Path(tmp)
        old = root / "old"
        new = root / "new"
        shutil.copytree(old_source, old)
        shutil.copytree(new_source, new)
        approved = "a" * 40  # QA only, never installed
        module = Path(__file__).with_name("upstream_release_migration.py").read_bytes()
        original_ctl = controller.read_bytes()
        original_deploy = deployer.read_bytes()
        ctl = p.patch_controller(original_ctl)
        code = p.patch_deployer(original_deploy, approved, p.digest(module))
        output = root / "billokctl"
        output.write_text(ctl)
        subprocess.run(["bash", "-n", str(output)], check=True, timeout=10)
        py = root / "billok-deploy.py"
        py.write_text(code)
        # Loading the module does not invoke its main() function.
        namespace = runpy.run_path(str(py))
        compare = namespace["compare_and_prepare"]
        globals_ = compare.__globals__
        globals_["APP"] = old

        # Relax owner UID only for the disposable fixture, never for the
        # generated production script. All hash and tree checks are real.
        def trusted(path):
            path = Path(path)
            s = path.lstat()
            assert path.is_relative_to(root) and stat.S_ISREG(s.st_mode)
            assert s.st_uid == os.getuid() and not s.st_mode & 0o022

        def private(path, exact_mode=None):
            path = Path(path)
            s = path.lstat()
            assert path.is_relative_to(root) and stat.S_ISDIR(s.st_mode)
            assert s.st_uid == os.getuid() and not s.st_mode & 0o022
            if exact_mode is not None:
                assert stat.S_IMODE(s.st_mode) == exact_mode

        globals_["trusted_file"] = trusted
        globals_["private_dir"] = private
        assert compare(new, approved) == "upstream"

        def denied(sha=approved):
            try:
                compare(new, sha)
            except globals_["DeployError"]:
                return
            raise AssertionError("unapproved release accepted")

        denied("b" * 40)
        for file in ("docker/Dockerfile", "prisma/schema.prisma",
                     "prisma/migrations/upstream_review_crypto.sql",
                     ".github/workflows/billok-ci.yml", "prisma/after-push/user_email_ru_su_guard.sql"):
            f = new / file
            saved = f.read_bytes()
            try:
                f.write_bytes(saved + b"\n")
                denied()
            finally:
                f.write_bytes(saved)
        extra = new / "prisma/migrations/unapproved.sql"
        extra.write_text("SELECT 1;")
        denied()
        extra.unlink()
        assert compare(new, approved) == "upstream"
        print("EXACT_RELEASE_TRANSITION=PASS")

        # Execute the generated controller's actual Python Compose guard,
        # without its root/DB/secret/operation wrappers.
        start = '/usr/bin/python3 - "$app_root" "${compose_args[@]}" <<\'PY\'\n'
        guard = ctl.split(start, 1)[1].split("\nPY\n", 1)[0]
        env = dict(os.environ, BILLOK_UPSTREAM_SNAPSHOT_UID="995",
                   BILLOK_UPSTREAM_SNAPSHOT_GID="984", BILLOK_UPSTREAM_CRYPTO_GID="983",
                   BILLOK_UPSTREAM_INBOX_GID="982")
        def verify(path, overlay, env=env, ok=True):
            cmd = ["python3", "-c", guard, str(path), "-f", str(path/"docker/docker-compose.yml")]
            if overlay:
                cmd += ["-f", str(path/"docker/docker-compose.upstream.yml")]
            result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=25)
            assert (result.returncode == 0) == ok, (result.returncode, result.stdout, result.stderr)
        verify(old, False)
        verify(new, True)
        verify(new, True, env=dict(env,BILLOK_UPSTREAM_INBOX_GID="0"), ok=False)
        overlay = new / "docker/docker-compose.upstream.yml"
        saved = overlay.read_text()
        try:
            overlay.write_text(saved.replace("read_only: true", "read_only: false", 1))
            verify(new, True, ok=False)
            overlay.write_text(saved.replace("/var/lib/billok-upstream-exchange", "/etc", 1))
            verify(new, True, ok=False)
        finally:
            overlay.write_text(saved)
        print("EXACT_CONTROLLER_COMPOSE_GUARD=PASS")

        for function, data in ((p.patch_controller, original_ctl),):
            try:
                function(data + b"\n")
            except ValueError:
                pass
            else:
                raise AssertionError("changed installed controller accepted")
        try:
            p.patch_deployer(original_deploy + b"\n", approved, p.digest(module))
        except ValueError:
            pass
        else:
            raise AssertionError("changed installed deployer accepted")
        assert "BILLOK_MAIN_CI=PASS" in code and "BILLOK_ROLLBACK=PASS" in code
        assert "BILLOK_BACKUP_TRANSIENT_DATA_EXCLUDED=PASS" in ctl
        print("INSTALLED_SOURCE_PIN_AND_EXISTING_GATES=PASS")


if __name__ == "__main__":
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument("old", type=Path)
    a.add_argument("new", type=Path)
    a.add_argument("--controller", type=Path, default=Path("/usr/local/sbin/billokctl"))
    a.add_argument("--deployer", type=Path, default=Path("/var/lib/billok-deploy/billok-deploy.py"))
    args=a.parse_args()
    check(args.old,args.new,args.controller,args.deployer)

#!/usr/bin/env python3
"""Адресная QA точного root-кандидата TASK-BILLOK-020 без root и production.

Запуск: python3 scripts/qa-public-mode-deployer.py --base REVIEWED_BASE.py
Используются только исходные байты, временная копия и mock системных действий.
"""
import argparse
import hashlib
from pathlib import Path
import subprocess
import tempfile
import types
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
BASE_SHA = "e5744205c9a84c70275c5e618c89b11d8f046668a9eb92ddc1abc73297b63385"
CANDIDATE_SHA = "9bf6c3a54838c8d23cc6756375a35ad93db30c960d433e463d0732b91ad5cc96"
SHA = "a" * 40


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load(base):
    if digest(base) != BASE_SHA:
        raise RuntimeError("Неверная контрольная сумма исходного deployer")
    with tempfile.TemporaryDirectory(prefix="billok-mode-qa-") as tmp:
        result = Path(tmp) / "candidate.py"
        result.write_bytes(base.read_bytes())
        subprocess.run(["patch", "--batch", "--forward", str(result),
                        str(ROOT / "ops/billok/deployer-public-mode.patch")],
                       check=True, capture_output=True, timeout=15)
        if digest(result) != CANDIDATE_SHA:
            raise RuntimeError("Неверная контрольная сумма кандидата")
        module = types.ModuleType("billok_qa_candidate")
        exec(compile(result.read_bytes(), str(result), "exec"), module.__dict__)
    for name, expected in module.PILOT_HASHES.items():
        assert digest(ROOT / "ops/billok/nginx" / name) == expected
    return module


class FakeLog:
    def __init__(self):
        self.timer = "active"
        self.service = "inactive"
        self.calls = []

    def say(self, value):
        self.calls.append(value)

    def run(self, args, **kwargs):
        self.calls.append(tuple(args))
        if args[1] == "show":
            return self.timer if "timer" in args[2] else self.service
        if args[1] == "stop":
            self.timer = "inactive"
        if args[1] == "start":
            self.timer = "active"


def switch(m, target, *, version="2.1.2", prerequisite_open=False,
           bad_sha=False, reload_failure=False, rollback_failure=False,
           service_active=False, pending=False):
    log = FakeLog()
    if service_active:
        log.service = "active"
    state = {"mode": "PRIVATE", "pending": pending}
    if pending:
        log.timer = "inactive"

    def reload(_, mode):
        if mode == "PUBLIC" and reload_failure:
            state["mode"] = "PUBLIC"
            raise m.DeployError("test reload failure")
        if mode == "PRIVATE" and rollback_failure:
            raise m.DeployError("test rollback failure")
        state["mode"] = mode

    with patch.object(m, "pilot_files"), \
         patch.object(m, "pilot_mode", return_value="PRIVATE"), \
         patch.object(m, "probe"), \
         patch.object(m, "verified_ci", return_value=(SHA, 1, 1)), \
         patch.object(m, "github", return_value={
             "state": "open" if prerequisite_open else "closed", "state_reason": "completed"}), \
         patch.object(m, "active_container", return_value=(SHA, "image")), \
         patch.object(m, "read_running_version", return_value=version), \
         patch.object(m, "newest_deployment", return_value="confirmed"), \
         patch.object(m, "trusted_file"), \
         patch.object(m.Path, "read_bytes", return_value=b"TRANSITION\n"), \
         patch.object(m, "pilot_reload", side_effect=reload), \
         patch.object(m, "pilot_write", side_effect=lambda *a: state.update(pending=True)), \
         patch.object(m, "pilot_clear_pending", side_effect=lambda: state.update(pending=False)), \
         patch.object(m.os.path, "lexists", side_effect=lambda path:
                      state["pending"] if path == m.PILOT_PENDING else False):
        rejected = service_active or (target == "PUBLIC" and (
            prerequisite_open or bad_sha or reload_failure or version == "2.0.1" or pending))
        try:
            m.pilot_switch(log, target, ("b" * 40 if bad_sha else SHA) if target == "PUBLIC" else None)
        except m.DeployError:
            assert rejected
        else:
            assert not rejected
    if rollback_failure:
        assert state["pending"] and log.timer == "inactive"
    elif pending and target == "PUBLIC":
        assert state["pending"] and log.timer == "inactive"
    else:
        assert not state["pending"] and log.timer == "active"
        assert state["mode"] == ("PRIVATE" if rejected else target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, type=Path)
    m = load(parser.parse_args().base)
    switch(m, "PUBLIC")
    switch(m, "PUBLIC", version="2.1.0")
    switch(m, "PUBLIC", version="2.0.1")
    switch(m, "PUBLIC", prerequisite_open=True)
    switch(m, "PUBLIC", bad_sha=True)
    switch(m, "PUBLIC", reload_failure=True)
    switch(m, "PUBLIC", reload_failure=True, rollback_failure=True)
    switch(m, "PUBLIC", service_active=True)
    switch(m, "PUBLIC", pending=True)
    switch(m, "PRIVATE", prerequisite_open=True)
    switch(m, "PRIVATE", pending=True)
    print("BILLOK_PUBLIC_MODE_DEPLOYER_QA=PASS (11 mock scenarios)")


if __name__ == "__main__":
    main()

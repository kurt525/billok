#!/usr/bin/python3
"""TASK-BILLOK-025: explicit disposable scratch lifecycle, never Git worktrees."""
import argparse
import collections
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import time
import urllib.request

BASE = Path("/srv/ci-storage/projects/billok/tasks")
LOCK = Path("/run/lock/ci-runner-cleanup.lock")
REPO = "kurt525/billok"
WORKFLOW_ID = 393891880
JOBS = {
    "Code quality and types", "Unit tests (Vitest)", "Mobile Chromium (320–720 px)",
    "BillOK mobile PWA tests", "Coverage regression (%)",
}
TASK = re.compile(r"TASK-BILLOK-[0-9]{3}")
SHA = re.compile(r"[a-f0-9]{40}")
GENERATED = {"node_modules", ".next", "build", "coverage", "test-results", "playwright-report"}
MAX_ENTRIES = 250000


class Refused(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def api(path):
    req = urllib.request.Request(
        "https://api.github.com/repos/" + REPO + "/" + path,
        headers={"User-Agent": "BillOK-retention", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(req, timeout=10) as response:
        payload = response.read(4 * 1024 * 1024 + 1)
    require(len(payload) <= 4 * 1024 * 1024, "GitHub response too large")
    return json.loads(payload)


def accepted(task, issue, pr, run, sha):
    require(TASK.fullmatch(task) and SHA.fullmatch(sha), "invalid identity")
    i = api(f"issues/{issue}")
    p = api(f"pulls/{pr}")
    r = api(f"actions/runs/{run}")
    require(i.get("state") == "closed" and i.get("state_reason") == "completed"
            and i.get("title", "").startswith(task + ":")
            and not re.search(r"(?m)^\s*[-*] \[ \]", i.get("body") or ""),
            "issue acceptance unconfirmed")
    require(p.get("merged") is True and p.get("merge_commit_sha") == sha
            and p.get("base", {}).get("ref") == "main"
            and p.get("base", {}).get("repo", {}).get("full_name") == REPO
            and re.search(r"(?im)^\s*Closes #" + str(issue) + r"\b", p.get("body") or ""),
            "merged PR unconfirmed")
    require(r.get("id") == run and r.get("head_sha") == sha and r.get("head_branch") == "main"
            and r.get("workflow_id") == WORKFLOW_ID
            and r.get("path") == ".github/workflows/billok-ci.yml"
            and r.get("repository", {}).get("full_name") == REPO
            and r.get("head_repository", {}).get("full_name") == REPO
            and r.get("status") == "completed" and r.get("conclusion") == "success",
            "main CI unconfirmed")
    attempt = r.get("run_attempt")
    require(type(attempt) is int and attempt > 0, "missing CI attempt")
    jobs = api(f"actions/runs/{run}/attempts/{attempt}/jobs?per_page=100")
    require(jobs.get("total_count") == 5 and len(jobs.get("jobs", [])) == 5
            and {j.get("name") for j in jobs["jobs"]} == JOBS
            and all(j.get("head_sha") == sha and j.get("status") == "completed"
                    and j.get("conclusion") == "success" for j in jobs["jobs"]),
            "five jobs not confirmed")
    return {"issue": issue, "pr": pr, "run": run, "attempt": attempt, "sha": sha}


def idle():
    cp = subprocess.run(["/usr/bin/pgrep", "-f", "/opt/actions-runner[^ ]*/bin/Runner.Worker"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    require(cp.returncode == 1, "runner busy or process inspection unavailable")


def under(path, root):
    return path == str(root) or path.startswith(str(root) + "/")


def no_mounts(root):
    # Decode mountinfo octal escapes; bind mounts have the same st_dev.
    with open("/proc/self/mountinfo", encoding="utf-8") as file:
        for line in file:
            fields = line.split()
            require(len(fields) >= 6, "mount metadata unavailable")
            target = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
            require(not under(target, root), "mounted or nested-mounted scratch")


def no_processes(root):
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            entries = [proc / x for x in ("cwd", "root", "exe")] + list((proc / "fd").iterdir())
            for entry in entries:
                try:
                    path = os.readlink(entry).removesuffix(" (deleted)")
                except FileNotFoundError:
                    continue
                require(not under(path, root), "open scratch path")
            with (proc / "maps").open() as maps:
                for line in maps:
                    fields = line.rstrip().split(maxsplit=5)
                    if len(fields) == 6:
                        require(not under(fields[5].removesuffix(" (deleted)"), root),
                                "mapped scratch path")
        except (FileNotFoundError, ProcessLookupError):
            continue



def no_docker_mounts(root):
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LANG": "C.UTF-8"}
    def docker(*args):
        r = subprocess.run(["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", *args],
                           env=env, capture_output=True, text=True, timeout=15)
        require(r.returncode == 0, "Docker mount verification unavailable")
        return r.stdout
    ids = docker("ps", "-aq", "--no-trunc").split()
    if not ids:
        return
    require(all(re.fullmatch(r"[a-f0-9]{64}", x) for x in ids), "invalid Docker IDs")
    rows = json.loads(docker("container", "inspect", *ids))
    require(isinstance(rows, list) and {r.get("Id") for r in rows} == set(ids),
            "Docker mount inventory incomplete")
    for row in rows:
        for mount in row["Mounts"]:
            source = mount.get("Source")
            if source:
                resolved = str(Path(source).resolve(strict=False))
                require(not under(resolved, root) and not under(str(root), resolved),
                        "Docker-mounted scratch")

def dependent_worktrees(root):
    # Existing manual worktrees may share dependency directories. Check the
    # known BillOK roots; unrelated projects are never traversed.
    candidates = list(Path("/tmp").glob("billok-*"))
    if BASE.exists():
        candidates += list(BASE.glob("TASK-BILLOK-*/repo"))
    for d in candidates:
        if not d.is_dir() or d.is_symlink() or under(str(d), root):
            continue
        if not (d / ".git").exists():
            continue
        for name in GENERATED:
            path = d / name
            if path.is_symlink():
                require(not under(str(path.resolve(strict=False)), root),
                        "dependent worktree link")


def protected(name):
    low = name.lower()
    return (low in {".git", ".env", ".ssh", ".gnupg", "backup", "backups", "secrets",
                    "recovery", "uploads", "production", "release", "releases"}
            or low.startswith(".env.")
            or low.endswith((".dump", ".sql", ".tar", ".tar.gz", ".tgz", ".tar.zst",
                             ".zip", ".pem", ".key", ".p12", ".asc", ".sqlite", ".sqlite3", ".db")))


def inventory(root, owner):
    """Metadata fingerprint of a sealed disposable tree; no file contents logged."""
    root = Path(root)
    st = root.lstat()
    require(stat.S_ISDIR(st.st_mode) and not root.is_symlink(), "invalid scratch directory")
    require(all(x.name in GENERATED and x.is_dir() and not x.is_symlink()
                for x in root.iterdir()), "unexpected top-level scratch entry")
    h = hashlib.sha256()
    links = collections.Counter()
    counts = {}
    total = st.st_blocks * 512
    entries = 0

    def fail(error):
        raise error

    for directory, dirs, files in os.walk(root, followlinks=False, onerror=fail):
        for name in sorted(dirs + files):
            path = Path(directory) / name
            s = path.lstat()
            entries += 1
            require(entries <= MAX_ENTRIES, "scratch inventory limit exceeded")
            require(s.st_dev == st.st_dev and s.st_uid == owner, "foreign device or owner")
            require(not protected(name), "protected file or directory")
            record = [str(path.relative_to(root)), s.st_dev, s.st_ino, s.st_mode,
                      s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_nlink, s.st_blocks]
            if stat.S_ISLNK(s.st_mode):
                target = os.readlink(path)
                require(not os.path.isabs(target) and under(str(path.resolve(strict=False)), root),
                        "external symlink")
                record.append(target)
                total += s.st_blocks * 512
            elif stat.S_ISREG(s.st_mode):
                key = (s.st_dev, s.st_ino)
                links[key] += 1
                if key not in counts:
                    counts[key] = s.st_nlink
                    total += s.st_blocks * 512
            elif stat.S_ISDIR(s.st_mode):
                total += s.st_blocks * 512
            else:
                raise Refused("special scratch file")
            h.update(json.dumps(record, ensure_ascii=True).encode() + b"\n")
        dirs.sort()
    require(all(links[k] == n for k, n in counts.items()), "external hardlink")
    return {"digest": h.hexdigest(), "bytes": total, "entries": entries,
            "device": st.st_dev, "inode": st.st_ino}


def secure_dir(path):
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o022,
            "untrusted registry directory")


def task_dir(task, create=False):
    require(TASK.fullmatch(task), "invalid task")
    require(subprocess.run(["/usr/bin/mountpoint", "-q", "/srv/ci-storage"]).returncode == 0,
            "CI storage mount missing")
    for parent in (Path("/srv/ci-storage"), BASE.parent.parent, BASE.parent, BASE):
        if create and not parent.exists():
            parent.mkdir(mode=0o755)
        secure_dir(parent)
    path = BASE / task
    if create:
        path.mkdir(mode=0o755)
    secure_dir(path)
    no_mounts(path)
    return path


def save(path, data):
    tmp = path / ".state-new"
    with tmp.open("x", encoding="utf-8") as f:
        os.chmod(tmp, 0o600)
        json.dump(data, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path / "state.json")
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def state(path):
    f = path / "state.json"
    s = f.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o077
            and s.st_nlink == 1 and s.st_size < 16384, "invalid lifecycle record")
    d = json.loads(f.read_text())
    require(d.get("task") == path.name and d.get("schema") == 1, "invalid lifecycle identity")
    return d


def prepare(task):
    idle()
    p = task_dir(task, create=True)
    owner = pwd.getpwnam("sentinelx")
    repo = p / "repo"
    repo.mkdir(mode=0o700)
    os.chown(repo, owner.pw_uid, owner.pw_gid)
    scratch = p / "scratch"
    scratch.mkdir(mode=0o700)
    os.chown(scratch, owner.pw_uid, owner.pw_gid)
    st = scratch.lstat()
    save(p, {"schema": 1, "task": task, "status": "active", "uid": owner.pw_uid,
             "device": st.st_dev, "inode": st.st_ino})
    print("BILLOK_SCRATCH_PREPARED=" + str(scratch))


def seal(task, issue, pr, run, sha):
    p = task_dir(task)
    d = state(p)
    require(d.get("status") == "active", "scratch not active")
    evidence = accepted(task, issue, pr, run, sha)
    scratch = p / "scratch"
    idle()
    no_mounts(scratch)
    no_docker_mounts(scratch)
    no_processes(scratch)
    dependent_worktrees(scratch)
    s = scratch.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == d["uid"] and not scratch.is_symlink()
            and (s.st_dev, s.st_ino) == (d["device"], d["inode"]), "scratch identity changed")
    # Refuse unknown contents before sealing; no deletion on a failed check.
    inventory(scratch, d["uid"])
    # Atomically move into an operator-owned inaccessible parent. A crash or
    # failed validation leaves an ACTIVE record and protected sealed data.
    holding = p / "sealed"
    holding.mkdir(mode=0o700)
    frozen = holding / "scratch"
    idle()
    no_mounts(scratch)
    no_docker_mounts(scratch)
    no_processes(scratch)
    dependent_worktrees(scratch)
    os.rename(scratch, frozen)
    require((frozen.stat().st_dev, frozen.stat().st_ino) == (d["device"], d["inode"]),
            "scratch replaced")
    no_mounts(frozen)
    no_docker_mounts(frozen)
    no_processes(frozen)
    idle()
    scratch = frozen
    d.update({"status": "accepted", "accepted_at": int(time.time()),
              "evidence": evidence, "inventory": inventory(scratch, d["uid"])})
    save(p, d)
    print("BILLOK_SCRATCH_ACCEPTED=" + task)


def clean_one(p, dry):
    d = state(p)
    require(d.get("status") in {"active", "accepted", "cleaned"}, "unknown lifecycle state")
    if d.get("status") != "accepted":
        print("BILLOK_SCRATCH_SKIP=" + p.name + " not accepted")
        return
    proof = d["evidence"]
    require(accepted(p.name, proof["issue"], proof["pr"], proof["run"], proof["sha"]) == proof,
            "acceptance changed")
    holding = p / "sealed"
    secure_dir(holding)
    require(stat.S_IMODE(holding.lstat().st_mode) == 0o700, "scratch not sealed")
    scratch = holding / "scratch"
    idle()
    no_mounts(scratch)
    no_docker_mounts(scratch)
    no_processes(scratch)
    dependent_worktrees(scratch)
    s = scratch.lstat()
    require(s.st_uid == d["uid"] and (s.st_dev, s.st_ino) == (d["device"], d["inode"]),
            "scratch identity changed")
    actual = inventory(scratch, d["uid"])
    require(actual == d["inventory"], "sealed inventory changed")
    print(("BILLOK_SCRATCH_DRY_RUN=" if dry else "BILLOK_SCRATCH_REMOVE=")
          + p.name + " bytes=" + str(actual["bytes"]))
    if not dry:
        require(shutil.rmtree.avoids_symlink_attacks, "safe rmtree unavailable")
        idle()
        no_mounts(scratch)
        no_docker_mounts(scratch)
        no_processes(scratch)
        shutil.rmtree(scratch)
        holding.rmdir()
        d["status"] = "cleaned"
        d["cleaned_at"] = int(time.time())
        save(p, d)


def sweep(dry):
    idle()
    if not os.path.lexists(BASE):
        print("BILLOK_SCRATCH_SUMMARY=no registry; nothing deleted")
        return 0
    for parent in (BASE.parent.parent, BASE.parent, BASE):
        secure_dir(parent)
    errors = 0
    for p in sorted(BASE.iterdir()):
        if not TASK.fullmatch(p.name):
            continue
        try:
            clean_one(task_dir(p.name), dry)
        except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            errors += 1
            # OSError can include a sensitive filename; report fixed reasons only.
            reason = str(exc) if isinstance(exc, Refused) else "verification unavailable"
            print("BILLOK_SCRATCH_SKIP=" + p.name + " " + reason)
    print("BILLOK_SCRATCH_SUMMARY errors=" + str(errors))
    return 1 if errors else 0



def clean_log(path, dry):
    path = Path(path)
    base = Path("/opt/actions-runner-billok/_diag")
    require(path.parent == base and path.suffix == ".log"
            and path.resolve() == path and not path.is_symlink(), "invalid log path")
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1
            and time.time() - s.st_mtime >= 7 * 86400, "log not eligible")
    idle()
    no_mounts(path)
    no_processes(path)
    require(path.lstat() == s, "log metadata changed")
    print("BILLOK_DIAG_" + ("DRY_RUN" if dry else "REMOVE") + " bytes=" + str(s.st_blocks * 512))
    if not dry:
        path.unlink()
    return 0

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("prepare").add_argument("task")
    a = sub.add_parser("accept")
    a.add_argument("task")
    for name in ("issue", "pr", "run"):
        a.add_argument("--" + name, required=True, type=int)
    a.add_argument("--sha", required=True)
    a.add_argument("--disposable-only-confirmed", action="store_true", required=True)
    a = sub.add_parser("sweep")
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--inherited-lock", action="store_true")
    a = sub.add_parser("clean-log")
    a.add_argument("path")
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--inherited-lock", action="store_true", required=True)
    args = parser.parse_args()
    require(os.geteuid() == 0, "root required")
    if args.action in {"sweep", "clean-log"} and args.inherited_lock:
        s = LOCK.stat()
        fd = os.fstat(9)
        require((fd.st_dev, fd.st_ino) == (s.st_dev, s.st_ino), "wrong inherited lock")
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return clean_log(args.path, args.dry_run) if args.action == "clean-log" else sweep(args.dry_run)
    with LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == "prepare":
            prepare(args.task)
        elif args.action == "accept":
            require(all(x > 0 for x in (args.issue, args.pr, args.run)), "invalid evidence id")
            seal(args.task, args.issue, args.pr, args.run, args.sha)
            return sweep(False)
        else:
            return sweep(args.dry_run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print("BILLOK_SCRATCH_REFUSED=" + (str(exc) if isinstance(exc, Refused)
                                             else "verification unavailable"), file=sys.stderr)
        sys.exit(2)

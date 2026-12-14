#!/usr/bin/python3
"""Root-operator wrapper for the dedicated BillOK CI BuildKit instance."""
import argparse
from decimal import Decimal
import fcntl
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tempfile
import time

BASE = Path("/srv/ci-storage/projects/billok/builds")
TASKS = BASE.parent / "tasks"
LOCK = Path("/run/lock/ci-runner-cleanup.lock")
HELPER = Path("/usr/local/sbin/billok-retention.py")
BUILDER = "billok-ci"
NODE = BUILDER + "0"
CONTAINER = "buildx_buildkit_" + NODE
VOLUME = CONTAINER + "_state"
ENDPOINT = "unix:///var/run/docker.sock"
IMAGE = "moby/buildkit:buildx-stable-1"
BUDGET = 2 * 1024**3
TASK = re.compile(r"TASK-BILLOK-[0-9]{3}")
SHA = re.compile(r"[a-f0-9]{40}")
LOG_NAME = re.compile(r"TASK-BILLOK-[0-9]{3}-[0-9]+-[a-f0-9]{12}\.log")


class Refused(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def command(*args, timeout=30, stdin=None, stdout=subprocess.PIPE, log_stderr=False):
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root",
           "LANG": "C.UTF-8", "DOCKER_CONFIG": str(BASE / "docker"),
           "BUILDX_CONFIG": str(BASE / "buildx")}
    cp = subprocess.run(args, env=env, stdin=stdin, stdout=stdout,
                        stderr=subprocess.STDOUT if log_stderr else subprocess.DEVNULL, timeout=timeout)
    require(cp.returncode == 0, "command failed")
    return cp.stdout.decode() if cp.stdout is not None else ""


def docker(*args, **kwargs):
    return command("/usr/bin/docker", "--host", ENDPOINT, *args, **kwargs)


def idle():
    cp = subprocess.run(["/usr/bin/pgrep", "-f", "/opt/actions-runner[^ ]*/bin/Runner.Worker"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    require(cp.returncode == 1, "runner busy or process inspection unavailable")


def trusted_dir(path):
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o022,
            "untrusted builder directory")


def dirs(create=False):
    require(subprocess.run(["/usr/bin/mountpoint", "-q", "/srv/ci-storage"]).returncode == 0,
            "CI storage mount missing")
    for d in (Path("/srv/ci-storage"), BASE.parent.parent, BASE.parent, BASE,
              BASE / "docker", BASE / "buildx", BASE / "logs"):
        if create and not d.exists():
            d.mkdir(mode=0o700 if d == BASE or d.parent == BASE else 0o755)
        trusted_dir(d)
    require(stat.S_IMODE(BASE.stat().st_mode) == 0o700, "builder directory not private")


def builders():
    rows = [json.loads(line) for line in docker("buildx", "ls", "--format", "{{json .}}").splitlines()]
    return [r for r in rows if r.get("Name") == BUILDER]


def builder_shape(rows):
    require(bool(rows), "dedicated builder absent")
    for row in rows:
        require(row.get("Driver") == "docker-container" and len(row.get("Nodes", [])) == 1,
                "unexpected builder driver or nodes")
        node = row["Nodes"][0]
        require(node.get("Name") == NODE and node.get("Endpoint") == ENDPOINT,
                "unexpected builder node or endpoint")


def inspect(kind, name):
    rows = json.loads(docker(kind, "inspect", name))
    require(isinstance(rows, list) and len(rows) == 1, "invalid Docker inspect metadata")
    return rows[0]


def identity():
    builder_shape(builders())
    c = inspect("container", CONTAINER)
    v = inspect("volume", VOLUME)
    mounts = c.get("Mounts", [])
    require(c.get("Name") == "/" + CONTAINER and re.fullmatch(r"[a-f0-9]{64}", c.get("Id", ""))
            and c.get("Config", {}).get("Image") == IMAGE
            and len(mounts) == 1 and mounts[0].get("Type") == "volume"
            and mounts[0].get("Name") == VOLUME
            and mounts[0].get("Destination") == "/var/lib/buildkit"
            and mounts[0].get("RW") is True
            and v.get("Name") == VOLUME and v.get("Driver") == "local"
            and v.get("Scope") == "local" and not v.get("Options")
            and c.get("Created") and v.get("CreatedAt"),
            "unexpected builder container or state volume")
    attached = docker("ps", "-aq", "--no-trunc", "--filter", "volume=" + VOLUME).splitlines()
    require(set(attached) == {c["Id"]}, "builder volume shared or unattached")
    return {"builder": BUILDER, "node": NODE, "endpoint": ENDPOINT, "driver": "docker-container",
            "container_id": c["Id"], "container_created": c["Created"],
            "image_id": c.get("Image"), "volume": VOLUME, "volume_created": v["CreatedAt"]}


def load():
    f = BASE / "state.json"
    s = f.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and s.st_nlink == 1
            and stat.S_IMODE(s.st_mode) == 0o600 and s.st_size < 32768,
            "untrusted builder receipt")
    d = json.loads(f.read_text())
    require(d.get("schema") == 1 and d.get("identity") == identity(),
            "builder identity mismatch; never use default")
    require(d.get("status") in {"idle", "active", "accepted"}, "unknown builder lifecycle")
    return d


def save(d):
    temp = BASE / ".state-new"
    with temp.open("x", encoding="utf-8") as f:
        os.chmod(temp, 0o600)
        json.dump(d, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, BASE / "state.json")
    fd = os.open(BASE, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def provision():
    idle()
    dirs(create=True)
    require(not os.path.lexists(BASE / "state.json") and not builders(),
            "builder already registered or untrusted")
    require(CONTAINER not in docker("ps", "-a", "--format", "{{.Names}}").splitlines()
            and VOLUME not in docker("volume", "ls", "-q").splitlines(),
            "builder name collision")
    # Do not silently pull a different BuildKit image or alter the default builder.
    inspect("image", IMAGE)
    docker("buildx", "create", "--name", BUILDER, "--node", NODE, "--driver",
           "docker-container", "--driver-opt", "image=" + IMAGE,
           "--driver-opt", "restart-policy=no", ENDPOINT)
    docker("buildx", "inspect", BUILDER, "--bootstrap", timeout=120)
    save({"schema": 1, "identity": identity(), "status": "idle"})
    print("BILLOK_BUILDKIT_PROVISIONED=" + BUILDER)


def git(repo, *args, stdout=subprocess.PIPE):
    return command("/usr/sbin/runuser", "-u", "sentinelx", "--", "/usr/bin/git",
                   "-C", str(repo), *args, stdout=stdout, timeout=120)



def task_receipt(task, data):
    p = TASKS / task
    trusted_dir(p)
    temp = p / ".build-receipt-new"
    with temp.open("x", encoding="utf-8") as f:
        os.chmod(temp, 0o600)
        json.dump({k: data.get(k) for k in ("task", "source_sha", "tag", "started",
                                            "finished", "result", "log")} |
                  {"builder": BUILDER}, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, p / "build-receipt.json")

def build(task, sha):
    require(TASK.fullmatch(task) and SHA.fullmatch(sha), "invalid task or SHA")
    idle()
    dirs()
    d = load()
    require(d["status"] == "idle" or (d["status"] == "active" and d.get("task") == task),
            "previous task not accepted")
    trusted_dir(TASKS)
    trusted_dir(TASKS / task)
    if d["status"] == "idle":
        require(cache_bytes(cache_metadata()) <= BUDGET, "between-task cache budget exceeded")
    repo = TASKS / task / "repo"
    require(repo.is_dir() and repo.resolve() == repo and not repo.is_symlink(),
            "project task repository missing")
    require(git(repo, "rev-parse", "HEAD").strip() == sha
            and not git(repo, "status", "--porcelain", "--untracked-files=normal").strip(),
            "source SHA or worktree mismatch")
    tag = "billok:" + task.lower() + "-" + sha[:12]
    require(tag not in docker("image", "ls", "--format", "{{.Repository}}:{{.Tag}}").splitlines(),
            "image tag already exists; preserve it")
    log_name = task + "-" + str(time.time_ns()) + "-" + sha[:12] + ".log"
    d.update({"status": "active", "task": task, "source_sha": sha, "tag": tag,
              "started": int(time.time()), "result": "not-confirmed", "log": log_name})
    d.pop("finished", None)
    save(d)
    task_receipt(task, d)
    # Only Git-tracked committed data enters the context, never ignored .env or
    # local build files. Do not print potentially sensitive build output.
    try:
        with tempfile.TemporaryFile(dir=BASE) as archive, (BASE / "logs" / log_name).open("xb") as log:
            os.chmod(log.name, 0o600)
            git(repo, "archive", "--format=tar", sha, stdout=archive)
            archive.seek(0)
            require(load()["identity"] == d["identity"], "builder changed")
            docker("buildx", "build", "--builder", BUILDER, "--load",
                   "--file", "docker/Dockerfile", "--tag", tag,
                   "--label", "ru.billok.project=billok", "--label", "ru.billok.task=" + task,
                   "--label", "ru.billok.component=ci-build", "--label", "billok.ci.ephemeral=true",
                   "--label", "org.opencontainers.image.revision=" + sha,
                   "--build-arg", "COMMIT_SHA=" + sha, "-", stdin=archive, stdout=log, log_stderr=True, timeout=3600)
        labels = inspect("image", tag).get("Config", {}).get("Labels") or {}
        require(labels.get("ru.billok.project") == "billok" and labels.get("ru.billok.task") == task
                and labels.get("org.opencontainers.image.revision") == sha, "image labels missing")
        d.update({"result": "success", "finished": int(time.time())})
        save(d)
    except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        d.update({"result": "failed-or-unconfirmed", "finished": int(time.time())})
        save(d)
        task_receipt(task, d)
        raise
    task_receipt(task, d)
    print("BILLOK_BUILD_PASS=" + tag)


def retention_namespace():
    s = HELPER.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == 0 and s.st_gid == 0
            and stat.S_IMODE(s.st_mode) == 0o755, "trusted retention helper missing")
    return runpy.run_path(str(HELPER))


def acceptance(task, issue, pr, run, sha):
    namespace = retention_namespace()
    try:
        return namespace["accepted"](task, issue, pr, run, sha)
    except namespace["Refused"] as exc:
        raise Refused("task acceptance unconfirmed") from exc


def finish(task, issue, pr, run, sha):
    dirs()
    idle()
    d = load()
    require(d["status"] == "active" and d.get("task") == task, "wrong active task")
    proof = acceptance(task, issue, pr, run, sha)
    d.update({"status": "accepted", "acceptance": proof, "accepted_at": int(time.time())})
    save(d)
    return sweep(False)


def cache_metadata():
    rows = [json.loads(line) for line in docker("buildx", "du", "--builder", BUILDER,
                                                 "--format", "{{json .}}").splitlines()]
    # The pretty format exposes exact cache identities and reclaimability;
    # reject unknown JSON schema instead of assuming that it is idle.
    require(all(isinstance(r, dict) and re.fullmatch(r"[a-z0-9]+", str(r.get("ID", "")))
                and type(r.get("Reclaimable")) is bool for r in rows),
            "unknown BuildKit metadata")
    require(all(r["Reclaimable"] is True for r in rows), "BuildKit has in-use cache")
    return rows



def cache_bytes(rows):
    # Size is rounded in Buildx JSON; the budget is an operational soft limit.
    units = {"B": 1, "kB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4}
    total = 0
    for row in rows:
        m = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(B|kB|MB|GB|TB)", row.get("Size", ""))
        require(m is not None, "unknown cache size")
        total += int(Decimal(m[1]) * units[m[2]])
    return total

def clean_logs(dry):
    threshold = time.time() - 7 * 86400
    for f in (BASE / "logs").iterdir():
        s = f.lstat()
        if (LOG_NAME.fullmatch(f.name) and stat.S_ISREG(s.st_mode) and s.st_uid == 0
                and s.st_nlink == 1 and s.st_mtime < threshold):
            idle()
            if not dry:
                # A reader may still hold an old log; retain it when unverifiable.
                try:
                    namespace = retention_namespace()
                    namespace["no_processes"](f)
                except (OSError, RuntimeError, KeyError):
                    continue
                f.unlink()


def sweep(dry):
    idle()
    if not os.path.lexists(BASE):
        print("BILLOK_BUILDKIT_SKIP=no dedicated builder")
        return 0
    dirs()
    d = load()
    if d["status"] != "accepted":
        if d["status"] == "idle":
            require(cache_bytes(cache_metadata()) <= BUDGET, "between-task cache budget exceeded")
        clean_logs(dry)
        print("BILLOK_BUILDKIT_SKIP=" + d["status"] + "; cache retained")
        return 0
    proof = d["acceptance"]
    require(acceptance(d["task"], proof["issue"], proof["pr"], proof["run"], proof["sha"]) == proof,
            "task acceptance changed")
    rows = cache_metadata()
    print("BILLOK_BUILDKIT_" + ("DRY_RUN" if dry else "PRUNE")
          + "=" + BUILDER + " records=" + str(len(rows)) + " budget_bytes=" + str(BUDGET))
    if dry:
        return 0
    idle()
    require(load()["identity"] == d["identity"], "builder changed")
    before = os.statvfs("/srv/ci-storage")
    if rows:
        docker("buildx", "prune", "--builder", BUILDER, "--all", "--force", timeout=180)
    after = os.statvfs("/srv/ci-storage")
    require(not cache_metadata(), "dedicated builder retained cache; operator review needed")
    require(load()["identity"] == d["identity"], "builder changed after cleanup")
    d["status"] = "idle"
    d["cleaned_at"] = int(time.time())
    save(d)
    clean_logs(False)
    print("BILLOK_BUILDKIT_CLEANUP_PASS delta_bytes="
          + str(after.f_bavail * after.f_frsize - before.f_bavail * before.f_frsize))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("provision")
    a = sub.add_parser("build")
    a.add_argument("task")
    a.add_argument("--sha", required=True)
    a = sub.add_parser("finish")
    a.add_argument("task")
    a.add_argument("--sha", required=True)
    for name in ("issue", "pr", "run"):
        a.add_argument("--" + name, required=True, type=int)
    a = sub.add_parser("sweep")
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--inherited-lock", action="store_true")
    args = parser.parse_args()
    require(os.geteuid() == 0, "root required")
    if args.action == "sweep" and args.inherited_lock:
        s = LOCK.stat()
        fd = os.fstat(9)
        require((fd.st_dev, fd.st_ino) == (s.st_dev, s.st_ino), "wrong inherited lock")
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return sweep(args.dry_run)
    with LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == "provision":
            provision()
        elif args.action == "build":
            build(args.task, args.sha)
        elif args.action == "finish":
            require(TASK.fullmatch(args.task) and SHA.fullmatch(args.sha)
                    and all(x > 0 for x in (args.issue, args.pr, args.run)), "invalid evidence")
            return finish(args.task, args.issue, args.pr, args.run, args.sha)
        else:
            return sweep(args.dry_run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Refused, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        print("BILLOK_BUILDKIT_REFUSED=" + (str(exc) if isinstance(exc, Refused)
                                             else "verification unavailable"), file=sys.stderr)
        sys.exit(2)

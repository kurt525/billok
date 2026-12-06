#!/usr/bin/python3
"""Read-only aggregate metadata report for approved BillOK production paths."""
import collections
import datetime as dt
import json
import os
from pathlib import Path
import stat
import re
import sys

ROOTS = (Path("/var/backups/billok"), Path("/var/lib/billok-deploy/releases"))
MAX_ENTRIES = 250000


def category(path):
    name = path.name.lower()
    if name.endswith((".dump", ".sql", ".sql.gz")):
        return "database"
    if name.endswith((".tar", ".tar.gz", ".tgz", ".tar.zst", ".zip")):
        return "archive"
    if name.endswith((".json", ".sha256", ".sha512")):
        return "metadata"
    return "other"


def report(root, owner=0):
    root = Path(root)
    st = root.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != owner or st.st_mode & 0o077:
        raise ValueError("unprotected report root")
    with open("/proc/self/mountinfo", encoding="utf-8") as mf:
        mounts = {re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4])
                  for line in mf}
    groups = collections.defaultdict(lambda: {"count": 0, "bytes": 0,
                                               "allocated_bytes": 0, "oldest": None,
                                               "newest": None})
    seen = set()
    skipped = collections.Counter()
    total = 0

    def fail(error):
        raise error

    for directory, dirs, files in os.walk(root, followlinks=False, onerror=fail):
        for name in sorted(dirs + files):
            path = Path(directory) / name
            s = path.lstat()
            total += 1
            if total > MAX_ENTRIES:
                raise ValueError("inventory limit")
            if stat.S_ISLNK(s.st_mode) or s.st_dev != st.st_dev or str(path) in mounts:
                skipped["link_or_other_device"] += 1
                if name in dirs:
                    dirs.remove(name)
                continue
            if stat.S_ISDIR(s.st_mode):
                continue
            if not stat.S_ISREG(s.st_mode):
                skipped["special"] += 1
                continue
            k = (s.st_dev, s.st_ino)
            if k in seen:
                skipped["hardlink_duplicate"] += 1
                continue
            seen.add(k)
            g = groups[category(path)]
            date = dt.datetime.fromtimestamp(s.st_mtime, dt.timezone.utc).isoformat()
            g["count"] += 1
            g["bytes"] += s.st_size
            g["allocated_bytes"] += s.st_blocks * 512
            g["oldest"] = min(g["oldest"] or date, date)
            g["newest"] = max(g["newest"] or date, date)
    return {"groups": dict(groups), "skipped": dict(skipped), "entries": total}


def main():
    if os.geteuid() != 0 or len(sys.argv) != 1:
        print("BILLOK_BACKUP_INVENTORY=REFUSED", file=sys.stderr)
        return 2
    error = False
    for root in ROOTS:
        try:
            print(json.dumps({"root": str(root), **report(root)}, sort_keys=True))
        except (OSError, ValueError):
            error = True
            print(json.dumps({"root": str(root), "error": "inventory unavailable"}))
    return 2 if error else 0


if __name__ == "__main__":
    sys.exit(main())

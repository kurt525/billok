#!/usr/bin/python3 -I
"""TASK-BILLOK-020: перезагрузка Nginx только после продления billok.ru.

Кандидат для отдельной установки root; CI/приложение его не запускают.
"""
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import time

BASE = Path("/var/lib/billok-deploy")
LINEAGE = "/etc/letsencrypt/live/billok.ru"
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}


def matches(lineage, domains):
    """Другие сертификаты не являются основанием для reload."""
    if lineage != LINEAGE:
        return False
    if domains.split() != ["billok.ru"]:
        raise RuntimeError("BillOK: неожиданный набор доменов сертификата")
    return True


def reload_nginx():
    """Под общим release lock; не вмешиваться в незавершённое переключение."""
    if os.geteuid() != 0:
        raise RuntimeError("BillOK: требуется root")
    st = BASE.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
        raise RuntimeError("BillOK: небезопасный каталог deployer")
    fd = os.open(BASE / ".release.lock", os.O_RDWR | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o077:
            raise RuntimeError("BillOK: небезопасный release lock")
        deadline = time.monotonic() + 600
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("BillOK: release lock занят; требуется проверка сертификата")
                time.sleep(2)
        for name in ("access-mode-pending", "task019-transition-pending.json", "task021-transition-pending.json"):
            if os.path.lexists(BASE / name):
                raise RuntimeError("BillOK: незавершённый переход; reload запрещён")
        subprocess.run(["/usr/sbin/nginx", "-t"], env=ENV, check=True, timeout=30)
        subprocess.run(["/usr/bin/systemctl", "reload", "nginx"], env=ENV, check=True, timeout=60)
    finally:
        os.close(fd)


def main():
    if matches(os.environ.get("RENEWED_LINEAGE", ""), os.environ.get("RENEWED_DOMAINS", "")):
        reload_nginx()
        print("BILLOK_CERTBOT_RELOAD=PASS", flush=True)


if __name__ == "__main__":
    main()

#!/usr/bin/env bash
# TASK-BILLOK-013: только локальная временная очередь. Запуск из проверенного
# root-owned архива исходников, до передачи пользовательских контейнеров.
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset LD_PRELOAD BILLOK_CRYPTO_PROTECTED
[[ "$(id -u)" == 0 && $# == 1 ]]
src=$(realpath -e -- "$1")
[[ "$src" == "$1" && -d "$src" && ! -L "$src" ]]
[[ "$(stat -c '%u:%a' "$src")" == 0:700 ]]
root=/var/lib/billok-import
unitdir=/etc/systemd/system
runtime=/opt/billok-crypto
mountunit=$(systemd-escape --path --suffix=mount "$root")
init=billok-upstream-inbox-init.service
sock=billok-upstream-inbox-cleanup.socket
sweep=billok-upstream-inbox-sweep.service
timer=billok-upstream-inbox-sweep.timer
inspect=billok-upstream-crypto@inspect.service
drop="$unitdir/billok-upstream-crypto@.service.d/20-volatile-storage.conf"
tmpconf=/etc/tmpfiles.d/billok-upstream-exchange.conf
work=$(mktemp -d /root/billok-inbox-install.XXXXXXXX)
created=0
success=0
group_created=0
changed_drop=0
cleanup() {
  local rc=$?
  trap - EXIT
  if ((success)); then rm -rf -- "$work"; exit 0; fi
  if ((!created)); then rm -rf -- "$work"; echo BILLOK_INBOX_PREFLIGHT=FAIL >&2; exit "$rc"; fi
  set +e
  echo BILLOK_INBOX_INSTALL=FAIL >&2
  systemctl disable --now "$timer" "$sock" >/dev/null 2>&1 || true
  systemctl stop "$sweep" >/dev/null 2>&1 || true
  # Do not destroy delivered data on rollback. QA has removed only its own files.
  if findmnt -rn -M "$root" >/dev/null; then
    if [[ -n "$(find "$root/incoming" "$root/quarantine" -mindepth 1 -print -quit 2>/dev/null)" ]]; then
      echo "ROLLBACK_INCOMPLETE: unexpected inbox data retained; $work" >&2
      exit 1
    fi
  fi
  for u in "$init" "$mountunit"; do
    if [[ "$(systemctl show "$u" -p LoadState --value 2>/dev/null)" == loaded ]]; then
      systemctl disable "$u" >/dev/null 2>&1 || true
      if ! systemctl stop "$u"; then echo "ROLLBACK_INCOMPLETE: $u; $work" >&2; exit 1; fi
    fi
  done
  if findmnt -rn -M "$root" >/dev/null; then echo "ROLLBACK_INCOMPLETE: mount retained; $work" >&2; exit 1; fi
  rm -f -- "$unitdir/$mountunit" "$unitdir/$init" "$unitdir/$sock" "$unitdir/$sweep" "$unitdir/$timer" "$unitdir/billok-upstream-inbox-cleanup@.service" "$tmpconf" "$runtime/upstream_inbox_cleanup.py"
  rmdir "$root" 2>/dev/null || true
  if ((changed_drop)); then install -o root -g root -m 0644 "$work/old-drop" "$drop"; fi
  systemctl daemon-reload
  if ((group_created)); then groupdel billok-import-read || true; fi
  if systemctl restart "$inspect" && systemctl is-active --quiet "$inspect"; then
    echo BILLOK_INBOX_ROLLBACK=PASS
    rm -rf -- "$work"
  else
    echo "ROLLBACK_INCOMPLETE: Inspect; $work" >&2
  fi
  exit 1
}
trap cleanup EXIT
# The bundle is extracted in a fresh root-only directory. Reject symlinks,
# nonregular objects, extra files and any digest mismatch before mutation.
python3 - "$src" <<'PY'
import hashlib,json,pathlib,stat,sys
d=pathlib.Path(sys.argv[1])
names={"upstream_inbox_cleanup.py","billok-upstream-inbox.mount.template","billok-upstream-inbox-init.service",
       "billok-upstream-inbox-cleanup.socket","billok-upstream-inbox-cleanup@.service","billok-upstream-inbox-sweep.service",
       "billok-upstream-inbox-sweep.timer","billok-upstream-exchange.tmpfiles.conf","20-volatile-storage.conf"}
m=json.loads((d/"manifest.json").read_text())
assert set(m)=={"sha","files"} and len(m["sha"])==40 and set(m["files"])==names
assert {p.name for p in d.iterdir()}==names|{"manifest.json"}
for p in d.iterdir():
    s=p.lstat()
    assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1 and not s.st_mode&0o022 and 0<s.st_size<=131072
    if p.name in names:assert hashlib.sha256(p.read_bytes()).hexdigest()==m["files"][p.name],p.name
print("BILLOK_INBOX_MANIFEST=PASS")
PY
systemctl is-active --quiet "$inspect"
test "$(systemctl show billok-upstream-rotation.timer -p ActiveState --value)" = inactive
for role in sign decrypt; do
  test "$(systemctl show "billok-upstream-crypto@$role.service" -p ActiveState --value)" = inactive
done
python3 - <<'PY'
import json,pathlib,stat
p=pathlib.Path("/var/lib/billok-crypto-control/generation.json")
s=json.loads(p.read_text())
assert p.stat().st_uid==0 and stat.S_IMODE(p.stat().st_mode)==0o644
assert s["status"]=="blocked" and s["reason"]=="disabled" and s["generation"] is None
PY
printf '%s  %s\n' 0d3745f36fb266c1e43a80311aa132c4afd9e0360fe8f9dd11be1a0b03e931c0 "$drop" | sha256sum -c -
for p in "$root" "$unitdir/$mountunit" "$unitdir/$init" "$unitdir/$sock" "$unitdir/$sweep" "$unitdir/$timer" "$unitdir/billok-upstream-inbox-cleanup@.service" "$tmpconf" "$runtime/upstream_inbox_cleanup.py"; do
  test ! -e "$p" && test ! -L "$p"
done
! getent group billok-import-read >/dev/null
test "$(getent group billok-crypto-clients | cut -d: -f3)" = 983
test "$(getent group billok-upstream-read | cut -d: -f3)" = 984
install -m 0600 "$drop" "$work/old-drop"
echo BILLOK_INBOX_PREFLIGHT=PASS
created=1
groupadd --system billok-import-read
group_created=1
gid=$(getent group billok-import-read | cut -d: -f3)
[[ "$gid" =~ ^[1-9][0-9]*$ && "$gid" != 983 && "$gid" != 984 ]]
install -d -o root -g root -m 0700 "$root"
install -o root -g root -m 0644 "$src/upstream_inbox_cleanup.py" "$runtime/upstream_inbox_cleanup.py"
install -o root -g root -m 0644 "$src/billok-upstream-inbox.mount.template" "$unitdir/$mountunit"
for u in "$init" "$sock" "$sweep" "$timer" billok-upstream-inbox-cleanup@.service; do
  install -o root -g root -m 0644 "$src/$u" "$unitdir/$u"
done
install -o root -g root -m 0644 "$src/billok-upstream-exchange.tmpfiles.conf" "$tmpconf"
install -o root -g root -m 0644 "$src/20-volatile-storage.conf" "$drop"
changed_drop=1
systemctl daemon-reload
systemd-analyze verify "$unitdir/$mountunit" "$unitdir/$init" "$unitdir/$sock" "$unitdir/$sweep" "$unitdir/$timer" "$unitdir/billok-upstream-inbox-cleanup@.service"
systemctl start "$init"
systemd-tmpfiles --create "$tmpconf"
socket_inode=$(stat -c '%d:%i' /run/billok-crypto-inspect)
systemctl restart "$inspect"
systemctl is-active --quiet "$inspect"
test "$(stat -c '%d:%i' /run/billok-crypto-inspect)" = "$socket_inode"
for role in inspect sign decrypt; do
    test "$(systemctl show "billok-upstream-crypto@$role.service" -p RuntimeDirectoryPreserve --value)" = yes
    test "$(stat -c '%a:%G' "/run/billok-crypto-$role")" = 750:billok-crypto-clients
done
echo BILLOK_STABLE_SOCKET_DIRECTORIES=PASS
systemctl start "$sock"
systemctl is-active --quiet "$sock"
# Verify true filesystem limits, not only settings. Test only 80 empty
# files; never allocate 320 MiB of real memory to demonstrate the size.
python3 - "$gid" <<'PY'
import errno,os,pathlib,stat,sys
root=pathlib.Path("/var/lib/billok-import")
d=root/"incoming";gid=int(sys.argv[1]);s=d.stat()
assert s.st_uid==0 and s.st_gid==gid and stat.S_IMODE(s.st_mode)==0o2750
assert not list(d.iterdir()) and not list((root/"quarantine").iterdir())
v=os.statvfs(root)
assert v.f_blocks*v.f_frsize==320*1024*1024 and v.f_files==84 and v.f_ffree==80
created=[]
try:
    for i in range(80):
        p=d/("qa-limit-"+str(i)+".gpg.part")
        fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o640)
        os.close(fd);created.append(p)
    try:
        extra=d/"qa-limit-extra.gpg.part"
        fd=os.open(extra,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o640)
    except OSError as e:assert e.errno==errno.ENOSPC,e
    else:
        os.close(fd);created.append(extra);raise AssertionError("inode limit missing")
finally:
    for p in created:p.unlink()
assert os.statvfs(root).f_ffree==80
print("BILLOK_INBOX_QUOTA=PASS bytes=335544320 files=80")
PY
findmnt -rn -M "$root" -o FSTYPE,OPTIONS
[[ "$(findmnt -rn -M "$root" -o FSTYPE)" == tmpfs ]]
for flag in noswap noexec nodev nosuid; do
 [[ ",$(findmnt -rn -M "$root" -o OPTIONS)," == *,"$flag",* ]]
done
# Exercise real socket activation through a non-root identity with the
# one approved supplementary group; no database or application secrets.
python3 - "$gid" <<'PY'
import hashlib,json,os,pathlib,subprocess,sys
d=pathlib.Path("/var/lib/billok-import/incoming");gid=sys.argv[1]
p=d/"qa-cleanup.gpg"
fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o640)
with os.fdopen(fd,"wb") as stream:stream.write(b"BillOK disposable inbox QA")
p.chmod(0o640)
try:
    s=p.stat()
    req={"name":p.name,"dev":s.st_dev,"ino":s.st_ino,"size":s.st_size,"hash":hashlib.sha256(p.read_bytes()).hexdigest()}
    code="""import socket,sys
with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
 s.settimeout(8);s.connect('/run/billok-inbox-cleanup/cleanup.sock')
 s.sendall(sys.stdin.buffer.read());s.shutdown(socket.SHUT_WR)
 result=b''
 while True:
  part=s.recv(64)
  if not part:break
  result+=part
  assert len(result)<=16
 print(result.decode().strip())
"""
    cmd=["setpriv","--reuid=1001","--regid=1001","--groups="+gid,"--no-new-privs","python3","-c",code]
    denied=subprocess.run(["setpriv","--reuid=1001","--regid=1001","--clear-groups","--no-new-privs","python3","-c",code],input=json.dumps(req),text=True,capture_output=True,timeout=12)
    assert denied.returncode!=0 and "PermissionError" in denied.stderr
    def ask(value):
        return subprocess.check_output(cmd,input=json.dumps(value),text=True,timeout=12).strip()
    assert ask(dict(req,hash="0"*64))=="SKIP" and p.exists()
    assert ask(req)=="OK" and not p.exists()
    assert ask(req)=="SKIP"
    print("BILLOK_INBOX_SOCKET=PASS")
finally:
    if p.exists():p.unlink()
PY
systemctl start "$sweep"
systemctl enable "$mountunit" "$init" "$sock"
systemctl enable --now "$timer"
systemctl is-active --quiet "$timer"
test "$(systemctl show billok-upstream-rotation.timer -p ActiveState --value)" = inactive
echo "BILLOK_UPSTREAM_INBOX_GID=$gid"
echo BILLOK_INBOX_INSTALL=PASS
success=1

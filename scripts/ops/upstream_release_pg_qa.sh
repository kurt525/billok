#!/usr/bin/env bash
# BillOK: psql и pg_dump/pg_restore на отдельной disposable PostgreSQL16.
# Не читает рабочую БД, не подключает её volume или сеть.
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG COMPOSE_FILE COMPOSE_PROJECT_NAME
[[ "$(id -u)" == 0 && $# == 1 ]]
src=$(realpath -e -- "$1")
[[ "$src" == "$1" && -d "$src" && ! -L "$src" && "$(stat -c '%u:%a' "$src")" == 0:700 ]]
image=$(docker image inspect postgres:16-alpine --format '{{.Id}}')
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
work=$(mktemp -d /root/billok-upstream-pg-qa.XXXXXXXX)
name="billok-upstream-pg-qa-$(basename "$work" | sed 's/.*\.//')"
cid=
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ -n "$cid" ]]; then
    if [[ "$(docker inspect -f '{{.Name}} {{index .Config.Labels "ru.billok.component"}}' "$cid" 2>/dev/null || true)" == "/$name upstream-release-qa" ]]; then
      docker rm -f "$cid" >/dev/null || rc=1
    else
      echo BILLOK_QA_CONTAINER_IDENTITY=FAIL >&2
      rc=1
    fi
  fi
  rm -rf -- "$work"
  exit "$rc"
}
trap cleanup EXIT
python3 - "$src" "$work" <<'PY'
import hashlib,json,pathlib,stat,sys
d,w=map(pathlib.Path,sys.argv[1:])
names={"upstream_release_migration.py","upstream_review.sql","upstream_review_crypto.sql"}
m=json.loads((d/"manifest.json").read_text())
assert set(m)=={"sha","files"} and len(m["sha"])==40 and set(m["files"])==names
assert {p.name for p in d.iterdir()}==names|{"manifest.json"}
for p in d.iterdir():
    s=p.lstat()
    assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1 and not s.st_mode&0o022 and 0<s.st_size<=131072
    if p.name in names:assert hashlib.sha256(p.read_bytes()).hexdigest()==m["files"][p.name],p.name
import runpy
module=runpy.run_path(str(d/"upstream_release_migration.py"))
(w/"migration.sql").write_text(module["migration_program"](d,database="billokqa",role="billokqa"))
(w/"restored-migration.sql").write_text(module["migration_program"](d,database="billokqa_restore",role="billokqa"))
PY
cid=$(docker run -d --pull=never --name "$name" --label ru.billok.project=billok --label ru.billok.component=upstream-release-qa \
  --network none --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=128m \
  -e POSTGRES_USER=billokqa -e POSTGRES_DB=billokqa -e POSTGRES_HOST_AUTH_METHOD=trust "$image")
[[ "$cid" =~ ^[a-f0-9]{64}$ ]]
# No published ports, no persistent volume or host bind.
python3 - "$cid" "$name" <<'PY'
import json,subprocess,sys
c=json.loads(subprocess.check_output(["docker","inspect",sys.argv[1]],text=True))[0]
assert c["Name"]=="/"+sys.argv[2] and c["HostConfig"]["NetworkMode"]=="none"
assert not c["HostConfig"]["PortBindings"] and not c["HostConfig"]["Privileged"]
assert all(m["Type"]=="tmpfs" for m in c["Mounts"]),c["Mounts"]
assert set(c["HostConfig"]["Tmpfs"])=={"/var/lib/postgresql/data"}
PY
ready=0
for _ in $(seq 1 60); do
  if docker exec "$cid" pg_isready -U billokqa -d billokqa >/dev/null 2>&1 &&
      docker exec "$cid" psql -X -U billokqa -d billokqa -tA -c 'SELECT 1' 2>/dev/null | grep -qx 1; then
    # Wait for the final postmaster (entrypoint temporarily starts a server).
    if docker exec "$cid" sh -c 'test "$(cat /proc/1/comm)" = postgres'; then ready=1; break; fi
  fi
  sleep 1
done
((ready))
psqlqa() { docker exec -i "$cid" psql -X -q -v ON_ERROR_STOP=1 -U billokqa -d billokqa "$@"; }
psqlqa <<'SQL'
CREATE TABLE public."User" (id text PRIMARY KEY, email text NOT NULL);
CREATE FUNCTION public.qa_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER billok_owner_user_row_guard BEFORE UPDATE ON public."User" FOR EACH ROW EXECUTE FUNCTION public.qa_guard();
CREATE UNIQUE INDEX "User_email_lower_key" ON public."User"(lower(email));
CREATE TYPE public."OwnerPasskeyActionType" AS ENUM ('QA');
INSERT INTO public."User" VALUES ('fixture','fixture@example.ru');
SQL
psqlqa < "$work/migration.sql" >/dev/null
psqlqa <<'SQL'
INSERT INTO "UpstreamRelease"(id,"startDate","endDate") VALUES ('initial','2026-11-28','2026-12-04');
INSERT INTO "UpstreamCryptoOperation"(id,"ownerId","sessionHash",kind,"keyRevision",metadata,payload,"expiresAt")
VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','fixture',repeat('b',64),'import',1,'{}',decode('5151','hex'),now()+interval '10 minutes');
SQL
psqlqa < "$work/migration.sql" >/dev/null
[[ "$(psqlqa -tA -c 'SELECT count(*) FROM "UpstreamRelease"')" == 1 ]]
[[ "$(psqlqa -tA -c 'SELECT count(*) FROM "UpstreamCryptoOperation"')" == 1 ]]
echo BILLOK_PSQL_MIGRATION=PASS
docker exec "$cid" pg_dump -U billokqa -d billokqa -Fc --no-owner --no-acl --exclude-table-data='public."UpstreamCryptoOperation"' > "$work/database.dump"
docker exec -i "$cid" pg_restore --list < "$work/database.dump" > "$work/toc"
python3 - "$work/toc" <<'PY'
import pathlib,re,sys
text=pathlib.Path(sys.argv[1]).read_text()
assert not re.search(r'\bTABLE DATA\s+.*\bUpstreamCryptoOperation\b',text)
assert re.search(r'\bTABLE DATA\s+.*\bUpstreamRelease\b',text)
assert re.search(r'\bTABLE\s+public\s+UpstreamCryptoOperation\b',text)
PY
docker exec "$cid" createdb -U billokqa billokqa_restore
docker exec -i "$cid" pg_restore -U billokqa -d billokqa_restore --exit-on-error --no-owner --no-acl < "$work/database.dump"
restore() { docker exec "$cid" psql -X -q -v ON_ERROR_STOP=1 -U billokqa -d billokqa_restore -tA -c "$1"; }
[[ "$(restore 'SELECT count(*) FROM "UpstreamCryptoOperation"')" == 0 ]]
[[ "$(restore 'SELECT count(*) FROM "UpstreamRelease"')" == 1 ]]
[[ "$(restore 'SELECT count(*) FROM "User"')" == 1 ]]
docker exec -i "$cid" psql -X -q -v ON_ERROR_STOP=1 -U billokqa -d billokqa_restore < "$work/restored-migration.sql" >/dev/null
echo BILLOK_PG_DUMP_RESTORE=PASS
# Existing source DB fixture remains unchanged by the restore.
[[ "$(psqlqa -tA -c 'SELECT count(*) FROM "UpstreamCryptoOperation"')" == 1 ]]
echo BILLOK_RELEASE_PG_QA=PASS

#!/usr/bin/env python3
"""TASK-BILLOK-019: настоящий psql/backup/restore внутри одноразового CI PostgreSQL.

Не создавать Docker-контейнеры, не использовать DATABASE_URL, не читать рабочую
БД. Проверить идентичность существующего QA-контейнера штатным guard. Создать
две дополнительные базы только внутри этого контейнера; не менять billokqa.
"""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import time

from upstream_release_migration import migration_program
from upstream_implementation_migration import implementation_migration_program

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "billokqa_upstream"
RESTORE = "billokqa_upstream_restore"
ROLE = "billokqa"
guard = runpy.run_path(str(ROOT / "ops/ci-runner/billok-qa-resources.py"))


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def qa_container():
    require(os.environ.get("GITHUB_REPOSITORY") == guard["REPO"], "wrong QA repository")
    identity = guard["Identity"](os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"],
                                 os.environ["BILLOK_QA_RESOURCE_OWNER"])
    require(os.environ.get("BILLOK_QA_DB_CONTAINER") == identity.container, "wrong QA container name")
    info = guard["inspect"]("container", identity.container)
    volume = guard["inspect"]("volume", identity.volume)
    require(info is not None and volume is not None, "QA resources unavailable")
    guard["valid_container"](info, identity)
    guard["valid_volume"](volume, identity)
    require(guard["attached"](identity.volume) == {info["Id"]}, "QA volume attachment mismatch")
    require(info["State"]["Running"] is True, "QA container not running")
    return info["Id"]


class Database:
    def __init__(self, cid):
        self.cid = cid
        self.env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": os.path.expanduser("~"),
                    "LANG": "C.UTF-8"}

    def execute(self, *args, data=None, expected=True, stdout=None, diagnostic=None):
        proc = subprocess.run(
            ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", self.cid, *args],
            input=data, stdout=subprocess.PIPE if stdout is None else stdout,
            stderr=subprocess.PIPE, env=self.env, timeout=180, check=False,
        )
        if expected:
            require(proc.returncode == 0, "QA PostgreSQL command failed: " + args[0])
        else:
            require(proc.returncode != 0, "invalid QA SQL unexpectedly succeeded")
            require(diagnostic is not None and diagnostic.encode() in proc.stderr,
                    "QA rejection did not match expected diagnostic")
        return proc.stdout or b"", proc.stderr

    def sql(self, db, source, expected=True, diagnostic=None):
        require(db in (SOURCE, RESTORE), "unexpected QA database")
        return self.execute("psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1",
                            "-U", ROLE, "-d", db, data=source.encode(), expected=expected, diagnostic=diagnostic)

    def query(self, db, sql):
        return self.sql(db, sql)[0].decode().strip()

    def ready(self):
        for _ in range(45):
            # PostgreSQL image starts a temporary postmaster during init.
            # Only the final postmaster (PID 1) may receive QA SQL.
            probe = subprocess.run(
                ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", "exec", self.cid,
                 "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U billokqa -d billokqa'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=self.env, timeout=5,
            )
            if probe.returncode == 0:
                return
            time.sleep(1)
        raise RuntimeError("QA PostgreSQL readiness timeout")

    def create(self, db):
        require(db in (SOURCE, RESTORE), "unexpected QA database")
        self.execute("createdb", "-U", ROLE, db)

    def drop(self, db):
        require(db in (SOURCE, RESTORE), "unexpected QA database")
        self.execute("dropdb", "-U", ROLE, db)

    def backup(self, db, path):
        require(db == SOURCE, "unexpected QA backup source")
        with path.open("xb") as file:
            self.execute("pg_dump", "-U", ROLE, "-d", db, "-Fc", "--no-owner", "--no-acl",
                         '--exclude-table-data=public."UpstreamCryptoOperation"', stdout=file)
        with path.open("rb") as file:
            # QA data is small and synthetic; bound the archive before reading.
            data = file.read(16 * 1024 * 1024 + 1)
        require(0 < len(data) <= 16 * 1024 * 1024, "unexpected QA dump size")
        toc = self.execute("pg_restore", "--list", data=data)[0].decode()
        require(not re.search(r"\bTABLE DATA\s+.*\bUpstreamCryptoOperation\b", toc),
                "transient crypto operation in backup")
        require(re.search(r"\bTABLE DATA\s+.*\bUpstreamDecisionEvent\b", toc),
                "decision history missing from backup")
        require(re.search(r"\bTABLE\s+public\s+UpstreamCryptoOperation\b", toc),
                "transient table definition missing")
        return data

    def restore(self, data):
        self.execute("pg_restore", "-U", ROLE, "-d", RESTORE, "--exit-on-error", "--no-owner", "--no-acl",
                     data=data)


BASE = """
CREATE TABLE public."User" (id text PRIMARY KEY, email text NOT NULL);
CREATE FUNCTION public.qa_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER billok_owner_user_row_guard BEFORE UPDATE ON public."User" FOR EACH ROW EXECUTE FUNCTION public.qa_guard();
CREATE UNIQUE INDEX "User_email_lower_key" ON public."User"(lower(email));
CREATE TYPE public."OwnerPasskeyActionType" AS ENUM ('QA');
INSERT INTO public."User" VALUES ('fixture','fixture@example.ru');
"""
HISTORY = """
INSERT INTO "UpstreamRelease"(id,"startDate","endDate") VALUES ('initial','-','-');
INSERT INTO "UpstreamCard"(id,"releaseId","analysisRevision") VALUES (repeat('a',64),'initial',1);
INSERT INTO "UpstreamDiscovery"(sha,"releaseId","upstreamSubject","discoveredAt","cardId")
VALUES(repeat('b',40),'initial','QA',now(),repeat('a',64));
INSERT INTO "UpstreamAnalysisRequest"(id,"ownerId","releaseId","releaseRevision","billokSha","upstreamShas","expiresAt")
VALUES(repeat('c',32),'fixture','initial',0,repeat('d',40),ARRAY[repeat('b',40)],now()+interval '1 day');
INSERT INTO "UpstreamAnalysisRevision"("cardId",revision,"billokSha","fileHash","requestId","titleRu","descriptionRu","billokStateRu",
"evidenceRu","benefitRu","risksRu","componentsRu","migrationRu",recommendation,"recommendationReasonRu")
VALUES(repeat('a',64),1,repeat('d',40),repeat('e',64),repeat('c',32),'QA','QA','QA','QA','QA','QA','QA','QA','candidate','QA');
INSERT INTO "UpstreamDecision"("cardId",revision,value,comment) VALUES(repeat('a',64),1,'rejected','Историческое решение');
INSERT INTO "UpstreamDecisionEvent"("cardId",revision,previous,value,"previousComment",comment,"ownerId","analysisRevision","changedAt")
VALUES(repeat('a',64),1,'pending','rejected','-','Историческое решение','fixture',1,now());
INSERT INTO "UpstreamCryptoOperation"(id,"ownerId","sessionHash",kind,"keyRevision",metadata,payload,"expiresAt")
VALUES(repeat('f',32),'fixture',repeat('a',64),'import',1,'{}',decode('5151','hex'),now()+interval '10 minutes');
"""
# The semantic validity of complete V2 scope and evidence is covered by the
# existing PostgreSQL/GnuPG/WebAuthn test. Here verify actual SQL migration and
# durable relations/constraints, including the pg_dump exclusion.
V2 = """
INSERT INTO "UpstreamAnalysisRevision"("cardId",revision,"billokSha","fileHash","requestId","titleRu","descriptionRu","billokStateRu",
"evidenceRu","benefitRu","risksRu","componentsRu","migrationRu",recommendation,"recommendationReasonRu",
"analysisSchemaVersion","changeTypes","componentsV2")
VALUES(repeat('a',64),2,repeat('d',40),repeat('e',64),repeat('c',32),'QA V2','QA','QA','QA','QA','QA','QA','QA','adopt_partial','QA',
2,ARRAY['internal_update'],'[{"qa":true}]');
UPDATE "UpstreamCard" SET "analysisRevision"=2 WHERE id=repeat('a',64);
INSERT INTO "UpstreamDecisionReviewRequest"(id,"ownerId","releaseId","releaseRevision","billokSha","keyRevision","serverGeneration","expectedCards","expiresAt")
VALUES(repeat('1',32),'fixture','initial',0,repeat('d',40),1,repeat('2',40),'[]',now()+interval '1 day');
UPDATE "UpstreamDecision" SET revision=2,value='accepted_partial',comment='QA V2',
"approvedScope"='{"analysisRevision":2,"units":[]}' WHERE "cardId"=repeat('a',64);
INSERT INTO "UpstreamDecisionEvent"("cardId",revision,previous,value,"previousComment",comment,"ownerId","analysisRevision","changedAt","approvedScope","reviewRequestId")
VALUES(repeat('a',64),2,'rejected','accepted_partial','Историческое решение','QA V2','fixture',2,now(),
'{"analysisRevision":2,"units":[]}',repeat('1',32));
INSERT INTO "UpstreamImplementationLink"(id,"cardId","analysisRevision","decisionRevision","taskId","issueNumber",scope,"scopeHash")
VALUES(repeat('3',64),repeat('a',64),2,2,'TASK-BILLOK-019',55,'{"analysisRevision":2,"units":[]}',repeat('4',64));
INSERT INTO "UpstreamImplementationEvent"("linkId",revision,state,"observedStatus",evidence,"evidenceHash","observedAt")
VALUES(repeat('3',64),1,'task_created','issue_open','{}',repeat('5',64),now());
INSERT INTO "UpstreamImplementationSyncState"(id,"checkedAt","snapshotHash","billokSha")
VALUES(1,now(),repeat('6',64),repeat('d',40));
"""
LEGACY_HISTORY = """
SELECT jsonb_build_object('analysis',(SELECT to_jsonb(a) - 'analysisSchemaVersion' - 'changeTypes' - 'componentsV2'
FROM "UpstreamAnalysisRevision" a WHERE revision=1),'event',(SELECT to_jsonb(e) - 'approvedScope' - 'previousScope' - 'reviewRequestId'
FROM "UpstreamDecisionEvent" e WHERE revision=1),'discovery',(SELECT to_jsonb(d) FROM "UpstreamDiscovery" d))::text;
"""
MARKER = """SELECT obj_description('public."UpstreamRelease"'::regclass,'pg_class');"""


def durable(db, name):
    tables = ("User", "UpstreamRelease", "UpstreamDiscovery", "UpstreamCard", "UpstreamAnalysisRequest",
              "UpstreamAnalysisRevision", "UpstreamDecision", "UpstreamDecisionEvent",
              "UpstreamDecisionReviewRequest", "UpstreamImplementationLink",
              "UpstreamImplementationEvent", "UpstreamImplementationSyncState")
    return {t: json.loads(db.query(name, f'SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),\'[]\')::text FROM "{t}" t;'))
            for t in tables}


def main():
    db = Database(qa_container())
    db.ready()
    # createdb without IF NOT EXISTS fails on a collision. Never drop a DB
    # unless this invocation successfully created it.
    created = set()
    migrations = ROOT / "prisma/migrations"
    legacy = migration_program(migrations, database=SOURCE, role=ROLE)
    upgrade = implementation_migration_program(migrations, database=SOURCE, role=ROLE)
    restored_legacy = migration_program(migrations, database=RESTORE, role=ROLE)
    restored_v2 = implementation_migration_program(migrations, database=RESTORE, role=ROLE)
    try:
        db.create(SOURCE)
        created.add(SOURCE)
        db.sql(SOURCE, BASE)
        db.sql(SOURCE, legacy)
        db.sql(SOURCE, HISTORY)
        old = db.query(SOURCE, MARKER)
        require(old.startswith("BillOK TASK-BILLOK-013 "), "legacy signature missing")
        history = db.query(SOURCE, LEGACY_HISTORY)
        with tempfile.TemporaryDirectory(prefix="billok-upstream-pg-ci-") as temp:
            path = Path(temp)
            before = db.backup(SOURCE, path / "legacy.dump")
            db.create(RESTORE)
            created.add(RESTORE)
            db.restore(before)
            db.sql(RESTORE, restored_legacy)
            require(db.query(RESTORE, LEGACY_HISTORY) == history, "legacy backup history mismatch")
            require(db.query(RESTORE, 'SELECT count(*) FROM "UpstreamCryptoOperation";') == "0",
                    "legacy transient data restored")
            db.drop(RESTORE)
            created.remove(RESTORE)
            print("BILLOK_V2_LEGACY_BACKUP_RESTORE=PASS")
            bad = upgrade.replace('CREATE TABLE "UpstreamImplementationEvent" (',
                                  'SELECT 1/0;\nCREATE TABLE "UpstreamImplementationEvent" (', 1)
            require(bad != upgrade, "migration failure anchor changed")
            db.sql(SOURCE, bad, expected=False, diagnostic="division by zero")
            require(db.query(SOURCE, MARKER) == old and db.query(SOURCE, LEGACY_HISTORY) == history,
                    "migration rollback changed history")
            db.sql(SOURCE, legacy)
            db.sql(SOURCE, upgrade)
            db.sql(SOURCE, upgrade)
            require(db.query(SOURCE, MARKER).startswith("BillOK TASK-BILLOK-019 "), "V2 signature missing")
            require(db.query(SOURCE, LEGACY_HISTORY) == history, "upgrade changed history")
            db.sql(SOURCE, legacy, expected=False, diagnostic="upstream schema signature not confirmed")
            db.sql(SOURCE, 'UPDATE "UpstreamDecision" SET value=\'accepted_partial\';', expected=False,
                   diagnostic="UpstreamDecision_scope_check")
            print("BILLOK_V2_REAL_PSQL_MIGRATION=PASS")
            db.sql(SOURCE, V2)
            expected = durable(db, SOURCE)
            print("BILLOK_V2_BACKUP_FIXTURE=PASS", flush=True)
            after = db.backup(SOURCE, path / "v2.dump")
            db.create(RESTORE)
            created.add(RESTORE)
            db.restore(after)
            print("BILLOK_V2_ARCHIVE_RESTORED=PASS", flush=True)
            db.sql(RESTORE, restored_v2)
            print("BILLOK_V2_RESTORED_SCHEMA_SIGNATURE=PASS", flush=True)
            require(durable(db, RESTORE) == expected, "restored V2 history or links differ")
            require(db.query(RESTORE, 'SELECT count(*) FROM "UpstreamCryptoOperation";') == "0", "transient data restored")
            require(db.query(SOURCE, 'SELECT count(*) FROM "UpstreamCryptoOperation";') == "1", "source fixture changed")
            print("BILLOK_V2_REAL_PG_DUMP_RESTORE=PASS")
            # Deliberate drift in restored fixture, never in the browser DB.
            db.sql(RESTORE, 'ALTER TABLE "UpstreamImplementationEvent" DROP CONSTRAINT "UpstreamImplementationEvent_deployment_check";')
            db.sql(RESTORE, restored_v2, expected=False, diagnostic="implementation schema signature not confirmed")
            print("BILLOK_V2_RESTORED_SCHEMA_DRIFT_REJECTED=PASS")
    finally:
        for name in sorted(created):
            db.drop(name)
    print("BILLOK_V2_PSQL_BACKUP_QA=PASS")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Keep credentials and arbitrary command/SQL output out of CI logs.
        print("BILLOK_V2_PSQL_BACKUP_QA=FAIL " + type(exc).__name__ +
              (": " + str(exc) if isinstance(exc, RuntimeError) else ""), file=sys.stderr)
        sys.exit(1)

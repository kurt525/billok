#!/usr/bin/env python3
"""Изолированная QA TASK-BILLOK-023. Только синтетическая схема, Docker network none."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import runpy
import secrets
import shutil
import tempfile
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
SQL = runpy.run_path(str(ROOT / "scripts/ops/billok-db-privileges.py"))
DOCKER = ["sudo", "-n", "/usr/bin/docker"]
PG = "postgres:16-alpine"


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def docker(*args, data=None, ok=True, timeout=90):
    result = subprocess.run(DOCKER + list(args), input=data, capture_output=True, timeout=timeout)
    if ok and result.returncode:
        # Only synthetic QA values, never dump SQL or archives on failure.
        raise RuntimeError("Docker QA failed: " + args[0] + ": " + result.stderr.decode(errors="replace")[-1400:])
    return result


class Cluster:
    def __init__(self, phase, role=None, browser=False):
        self.phase = phase
        self.app, self.admin, _ = SQL["names"](phase)
        self.browser = browser
        if browser:
            self.app, self.admin = "billokqa", "billokqa_admin"
        self.role = role or self.app
        self.name = "billok-task023-qa-" + secrets.token_hex(8)
        self.password = secrets.token_hex(32)
        self.started = False

    def __enter__(self):
        require(docker("inspect", self.name, ok=False).returncode != 0, "container collision")
        host_args = ["--add-host", "billok.ru:127.0.0.3"] if self.browser else []
        docker("run", "-d", "--pull=never", "--name", self.name, *host_args,
               "--label", "ru.billok.project=billok", "--label", "billok.ci.ephemeral=true",
               "--label", "ru.billok.component=task023-qa",
               "--network", "none", "--memory", "512m", "--cpus", "1",
               "--pids-limit", "128", "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,size=256m",
               "-e", "POSTGRES_USER=" + self.role, "-e", "POSTGRES_DB=" + self.app,
               "-e", "POSTGRES_PASSWORD=" + self.password, PG)
        self.started = True
        try:
            self.ready()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        if self.started:
            require(docker("inspect", "--format", '{{index .Config.Labels "ru.billok.component"}}',
                           self.name).stdout.strip() == b"task023-qa", "cleanup identity")
            docker("rm", "-f", "-v", self.name)
            self.started = False

    def ready(self):
        for _ in range(60):
            r = docker("exec", self.name, "sh", "-ec",
                       '[ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q -U "$1" -d "$2"',
                       "sh", self.role, self.app, ok=False)
            if r.returncode == 0:
                require(docker("inspect", "--format", '{{.HostConfig.NetworkMode}}', self.name).stdout.strip() == b"none",
                        "network not isolated")
                require(not docker("port", self.name).stdout.strip(), "published port")
                return
            time.sleep(0.5)
        raise RuntimeError("PG16 QA not ready")

    def psql(self, user, sql, *, tcp=False, db=None, ok=True, osuser="postgres"):
        args = ["exec", "-i", "-u", osuser]
        if tcp:
            args += ["-e", "PGPASSWORD=" + self.password]
        args += [self.name, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
                 "-U", user, "-d", db or self.app]
        if tcp:
            args += ["-h", "127.0.0.1", "-w"]
        return docker(*args, data=sql.encode(), ok=ok)

    def query(self, user, sql, **kw):
        return self.psql(user, sql, **kw).stdout.decode().strip()

    def file(self, name):
        return docker("exec", "-u", "postgres", self.name, "cat",
                      "/var/lib/postgresql/data/" + name).stdout

    def write(self, name, data):
        require(name in ("pg_hba.conf", "pg_ident.conf"), "file name")
        docker("exec", "-i", "-u", "postgres", self.name, "sh", "-ec",
               'umask 077; p="$PGDATA/$1"; t=$(mktemp "$PGDATA/.task023-XXXXXX"); cat > "$t"; mv "$t" "$p"',
               "sh", name, data=data)

    def reload(self, actor):
        require(self.query(actor, "SELECT pg_reload_conf();") == "t", "reload")
        time.sleep(0.5)

    def dump(self, user, schema=False, exclude=False):
        args = ["exec", "-u", "postgres", self.name, "pg_dump", "-U", user, "-d", self.app,
                "--no-owner", "--no-acl"]
        args += ["--schema-only"] if schema else ["-Fc"]
        if exclude:
            args += ['--exclude-table-data=public."'+t+'"' for t in
                     ("BrowserSession", "BrowserRequestProof", "UpstreamCryptoOperation")]
        data = docker(*args).stdout
        require(bool(data), "empty dump")
        if schema:
            return re.sub(rb"(?m)^\\(?:un)?restrict\s+\S+\n", b"", data)
        return data


def denied(c, user, sql, **kw):
    r = c.psql(user, sql, ok=False, **kw)
    require(r.returncode != 0, "unexpectedly permitted: " + sql[:100])


def seed(c):
    app = c.app
    c.psql(app, """
INSERT INTO public."User" (id,email,name,"emailVerified","registrationEmailVerificationRequired","updatedAt")
VALUES ('qa-owner','owner@example.ru','QA Owner',now(),true,now()),
       ('qa-member','member@example.ru','QA Member',now(),false,now());
INSERT INTO public."OwnerBootstrap"(id,"userId") VALUES (1,'qa-owner');
INSERT INTO public."PasskeyCredential"(id,"userId","credentialId","publicKey","deviceType")
VALUES ('qa-key','qa-owner','synthetic-key',decode(repeat('12',32),'hex'),'singleDevice');
UPDATE public."OwnerBootstrap" SET "completedAt"=now() WHERE id=1;
INSERT INTO public."Group"(id,name,"updatedAt") VALUES ('qa-group','QA Group',now());
INSERT INTO public."GroupMember"(id,"userId","groupId",role) VALUES
 ('qa-gm1','qa-owner','qa-group','OWNER'),('qa-gm2','qa-member','qa-group','MEMBER');
INSERT INTO public."Expense"(id,"groupId",title,amount,"paidById","addedById","updatedAt")
 VALUES ('qa-expense','qa-group','QA Expense',317,'qa-owner','qa-owner',now());
INSERT INTO public."ExpenseShare"(id,"expenseId","userId",amount) VALUES
 ('qa-es1','qa-expense','qa-owner',158),('qa-es2','qa-expense','qa-member',159);
INSERT INTO public."Settlement"(id,"groupId","fromId","toId",amount)
 VALUES ('qa-payment','qa-group','qa-member','qa-owner',159);
INSERT INTO public."GuestSplit"(id,"shareToken","shareTokenSealed","receiptData",items,people,assignments,"expiresAt","updatedAt","userId")
VALUES ('qa-split',repeat('c',64),'v1.'||repeat('A',95),
        '{"total":317,"currency":"RUB"}','[{"totalPrice":317}]',
        '[{"id":"aaaaaaaa-0000-4000-8000-000000000001","name":"Guest","tipCents":17,"paymentReceivedTransfers":[{"amountCents":317}]}]',
        '[]',now()+interval '1 day',now(),'qa-owner');
""")
    if c.phase == "prod":
        c.psql(app, """INSERT INTO public."SessionSecurityCutover"(id,"protocolVersion","migrationId","auditCounts","invariantHash")
          VALUES (1,2,'aaaaaaaa-0000-4000-8000-000000000002','{}',repeat('a',64));""")


def invariant(c, user):
    tables = c.query(user, "SELECT quote_ident(tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename").splitlines()
    h = hashlib.sha256()
    for table in tables:
        rows = c.query(user, f"SELECT to_jsonb(t)::text FROM public.{table} t ORDER BY to_jsonb(t)::text")
        h.update((table+"\0"+rows+"\0").encode())
    return h.hexdigest()


def run_phase(phase, schema):
    with Cluster(phase) as c:
        app, admin, _ = SQL["names"](phase)
        temp = SQL["TEMP"]
        require(c.query(app, "SELECT current_setting('server_version_num')")[:2] == "16", "not PG16")
        c.psql(app, schema.read_text())
        seed(c)
        initial = invariant(c, app)
        original_schema = c.dump(app, schema=True)
        old_hba = c.file("pg_hba.conf")
        old_ident = c.file("pg_ident.conf")
        require(c.query(app, "SELECT current_user", tcp=True) == app, "original SCRAM")
        # HBA is staged first: an administrative role is never exposed on TCP.
        c.write("pg_ident.conf", old_ident + SQL["ident_entries"](phase).encode())
        c.write("pg_hba.conf", SQL["hba_prefix"](phase).encode() + old_hba)
        c.reload(app)
        require(c.query(app, "SELECT current_user", tcp=True)==app, "original password SCRAM after HBA")
        original_password=c.password
        c.password="wrong-"+original_password
        denied(c, app, "SELECT 1", tcp=True)
        c.password=original_password
        c.psql(app, SQL["prepare"](phase))
        require(c.query(temp, "SELECT current_user") == temp, "temporary local peer")
        denied(c, temp, "SELECT 1", tcp=True)
        denied(c, temp, "SELECT 1", osuser="root")
        c.psql(temp, SQL["quiesce"](phase))
        denied(c, app, "SELECT 1", tcp=True)
        denied(c, app, "SELECT 1")
        # A pre-split abort can restore the original admission, without data changes.
        c.psql(temp, SQL["resume"](phase))
        require(c.query(app, "SELECT current_user", tcp=True)==app, "resume original login")
        c.psql(temp, SQL["quiesce"](phase))
        # Inject failure inside the split transaction, after grants, and prove
        # complete rollback (original OID, password, data and permissions).
        broken = SQL["split"](phase).replace("COMMIT;\n", "SELECT 1/0;\nROLLBACK;\n")
        denied(c, temp, broken)
        require(c.query(temp, f"SELECT rolsuper AND NOT rolcanlogin FROM pg_roles WHERE rolname='{app}'") == "t", "split rollback")
        denied(c, app, "SELECT 1", tcp=True)
        require(invariant(c, temp) == initial, "rollback data")
        c.psql(temp, SQL["split"](phase))
        c.psql(admin, SQL["verify"](phase))
        require(c.query(app, "SELECT current_user", tcp=True) == app, "preserved SCRAM")
        c.password="wrong-"+original_password
        denied(c, app, "SELECT 1", tcp=True)
        c.password=original_password
        require(c.query(admin, "SELECT current_user") == admin, "admin peer")
        denied(c, admin, "SELECT 1", tcp=True)
        denied(c, admin, "SELECT 1", osuser="root")
        denied(c, app, "SELECT 1", tcp=True, db="postgres")
        denied(c, app, "SELECT 1", tcp=True, db="template1")
        require(invariant(c, app) == initial, "data changed by split")
        require(c.dump(app, schema=True) == original_schema, "schema changed by split")
        # Every denial uses a fresh connection, with the original app password.
        cases = [
            'CREATE ROLE qa_forbidden', 'CREATE DATABASE qa_forbidden', 'CREATE SCHEMA qa_forbidden',
            'CREATE TABLE public.qa_forbidden(id int)', 'CREATE TEMP TABLE qa_forbidden(id int)',
            'ALTER TABLE public."User" ADD COLUMN qa_forbidden int',
            'ALTER TABLE public."User" DISABLE TRIGGER ALL',
            'DROP TABLE public."User"', 'TRUNCATE public."User" CASCADE',
            'GRANT SELECT ON public."User" TO PUBLIC', 'SET ROLE '+admin,
            'ALTER ROLE '+app+' SUPERUSER', 'ALTER ROLE '+app+' REPLICATION',
            'SELECT rolpassword FROM pg_authid', 'SET session_replication_role=replica',
        ]
        if phase == "prod":
            cases += ['DELETE FROM public."SessionSecurityCutover"',
                      'UPDATE public."SessionSecurityCutover" SET "protocolVersion"=2']
        for q in cases:
            # GRANT may only emit a warning when a role lacks grant option;
            # verify resulting ACL rather than treating a no-op as escalation.
            if q.startswith("GRANT"):
                c.psql(app, q, tcp=True)
                require(c.query(admin, """SELECT count(*) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                WHERE c.oid='public."User"'::regclass AND a.grantee=0""") == "0", "PUBLIC grant")
            else:
                denied(c, app, q, tcp=True)
        # Actual DML and row locks using the restricted login.
        c.psql(app, """BEGIN;
SELECT pg_advisory_xact_lock(260110211);
SELECT id FROM public."User" WHERE id='qa-owner' FOR UPDATE;
UPDATE public."User" SET name='QA Updated' WHERE id='qa-member';
UPDATE public."PasskeyCredential" SET "signCount"=1 WHERE id='qa-key';
UPDATE public."GuestSplit" SET people=jsonb_set(people,'{0,tipCents}','19') WHERE id='qa-split';
UPDATE public."Expense" SET amount=319 WHERE id='qa-expense';
UPDATE public."ExpenseShare" SET amount=161 WHERE id='qa-es2';
INSERT INTO public."Settlement"(id,"groupId","fromId","toId",amount) VALUES
 ('qa-payment2','qa-group','qa-member','qa-owner',2);
DELETE FROM public."Settlement" WHERE id='qa-payment2';
DO $check$
BEGIN
 IF (SELECT people->0->>'tipCents' FROM public."GuestSplit" WHERE id='qa-split')<>'19'
 OR (SELECT "signCount" FROM public."PasskeyCredential" WHERE id='qa-key')<>1
 OR (SELECT amount FROM public."Expense" WHERE id='qa-expense')<>319
 OR (SELECT sum(amount) FROM public."ExpenseShare" WHERE "expenseId"='qa-expense')<>319
 OR (SELECT amount FROM public."Settlement" WHERE id='qa-payment')<>159
 THEN RAISE EXCEPTION 'DML financial invariant'; END IF;
END
$check$;
ROLLBACK;""", tcp=True)
        denied(c, app, 'UPDATE public."User" SET "suspendedAt"=now() WHERE id=\'qa-owner\'', tcp=True)
        denied(c, app, 'UPDATE public."GuestSplit" SET people=\'[{"personToken":"plaintext"}]\' WHERE id=\'qa-split\'', tcp=True)
        c.psql(app, (ROOT/"scripts/qa-guest-person-link-postgres.sql").read_text(), tcp=True)
        require(invariant(c, app) == initial, "DML/guard invariant")
        dump = c.dump(app, exclude=phase=="prod")
        toc = docker("exec", "-i", c.name, "pg_restore", "--list", data=dump).stdout
        if phase == "prod":
            require(not re.search(rb"TABLE DATA .*\b(?:BrowserSession|BrowserRequestProof|UpstreamCryptoOperation)\b",toc), "transient dump data")
        with Cluster(phase, role="billokqa_restore") as r:
            docker("exec", "-i", r.name, "pg_restore", "-U", r.role, "-d", r.app,
                   "--no-owner", "--no-acl", "--exit-on-error", data=dump)
            require(invariant(r,r.role) == initial, "isolated backup restore invariant")
        # Verify the exact inverse before any new durable client writes.
        c.psql(temp, SQL["revert"](phase))
        require(c.query(app, "SELECT rolsuper FROM pg_roles WHERE rolname=current_user", tcp=True)=="t", "inverse role")
        require(invariant(c,app)==initial, "inverse data")
        require(c.dump(app,schema=True)==original_schema, "inverse schema")
        # Effective ACLs after inverse are restored; explicit ACL vs NULL is
        # intentionally not used as a precondition for reapplying production.
        c.psql(app, SQL["cleanup"](phase, True))
        c.write("pg_hba.conf", old_hba)
        c.write("pg_ident.conf", old_ident)
        c.reload(app)
        require(c.query(app, "SELECT count(*) FROM pg_roles WHERE rolname !~ '^pg_'")=="1", "inverse role cleanup")
        print("BILLOK_TASK023_"+phase.upper()+"_PG16=PASS",flush=True)


def browser_qa(schema, nginx):
    # The SQL is already tested with the exact production/test names.
    # This additional synthetic browser case uses the existing billokqa
    # fixture identity, preserving assertDisposableQaDatabase unchanged.
    require(nginx.is_file() and os.access(nginx, os.X_OK), "isolated Nginx binary required")
    require((ROOT/".next/standalone/server.js").is_file(), "standalone build required")
    node = Path(shutil.which("node") or "").resolve()
    require(subprocess.check_output([str(node),"--version"],text=True).strip()=="v22.23.4","Node version")
    image="mcr.microsoft.com/playwright:v1.64.1-noble"
    with Cluster("prod", browser=True) as c:
        sql=lambda action: SQL[action]("prod").replace("billok_prod","billokqa")
        c.psql(c.app,schema.read_text())
        c.psql(c.app, """INSERT INTO public."SessionSecurityCutover"(id,"protocolVersion","migrationId","auditCounts","invariantHash")
          VALUES (1,2,'aaaaaaaa-0000-4000-8000-000000000002','{"freshQaSchema":true}',repeat('a',64));""")
        c.write("pg_ident.conf",c.file("pg_ident.conf")+sql("ident_entries").encode())
        c.write("pg_hba.conf",sql("hba_prefix").encode()+c.file("pg_hba.conf"))
        c.reload(c.app)
        c.psql(c.app,sql("prepare"))
        c.psql(SQL["TEMP"],sql("quiesce"))
        c.psql(SQL["TEMP"],sql("split"))
        c.psql(c.admin,sql("verify"))
        c.psql(c.admin,sql("cleanup"))
        uid,gid=os.getuid(),os.getgid()
        with tempfile.TemporaryDirectory(prefix="billok-task023-browser-") as directory:
            tmp=Path(directory)
            for name in ("passwd","group"):
                content=docker("run","--rm","--pull=never","--network","none","--read-only",image,"cat","/etc/"+name).stdout
                if name=="passwd" and not any(l.split(b":")[2:3]==[str(uid).encode()] for l in content.splitlines()):
                    content+=f"billokqa:x:{uid}:{gid}:Disposable QA:/tmp:/bin/false\n".encode()
                if name=="group" and not any(l.split(b":")[2:3]==[str(gid).encode()] for l in content.splitlines()):
                    content+=f"billokqa:x:{gid}:\n".encode()
                (tmp/name).write_bytes(content)
            r=docker("run","--rm","--pull=never","--network","container:"+c.name,
                     "--label","billok.ci.ephemeral=true","--label","ru.billok.component=task023-browser-qa",
                     "--memory","3g","--cpus","2","--pids-limit","256","--shm-size","512m",
                     "--user",f"{uid}:{gid}","--cap-drop","ALL","--security-opt","no-new-privileges",
                     "--read-only","--tmpfs","/tmp:rw,nosuid,nodev,size=1024m,mode=1777",
                     "-e","HOME=/tmp","-e","BILLOK_QA_FIXTURES=1","-e","BILLOK_TASK023_QA_PG16=1",
                     "-e","BILLOK_TASK023_QA_PASSWORD="+c.password,"-e","BILLOK_QA_NGINX=1",
                     "-e","PATH=/qa-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                     "-v",str(node.parent.parent)+":/qa-node:ro","-v",str(nginx.resolve())+":/qa-nginx:ro",
                     "-v",str(tmp/"passwd")+":/etc/passwd:ro","-v",str(tmp/"group")+":/etc/group:ro",
                     "-v",str(ROOT)+":/work:ro","-w","/work",image,
                     "node_modules/.bin/tsx","scripts/qa-private-proxy-smoke.mts",
                     ok=False,timeout=240)
            output=(r.stdout+r.stderr).decode(errors="replace").replace(c.password,"[redacted]")
            print(output,flush=True)
            require(r.returncode==0,"restricted PG16 browser QA")
            for marker in ("QA_TASK023_RESTRICTED_PG16","QA_HTTPS_REAL_PASSKEY_AND_OWNER_QUERIES",
                           "QA_OWNER_USERS_8_WIDTHS_FONT_125","QA_HTTPS_SERVER_REVOCATION_AND_TWO_TAB_LOGOUT",
                           "QA_NGINX_GUEST_SSE_ISOLATION_8_WIDTHS","QA_PRIVATE_PROXY_SMOKE"):
                require(marker+"=PASS" in output.splitlines(),"missing "+marker)
        print("BILLOK_TASK023_BROWSER_PG16=PASS",flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schemas", type=Path, required=True)
    parser.add_argument("--browser", type=Path, help="Дополнительный isolated Nginx/Chromium PG16 test")
    args = parser.parse_args()
    require(os.environ.get("BILLOK_QA_FIXTURES")=="1" and os.geteuid()!=0,"QA only")
    if args.browser:
        browser_qa(args.schemas/"prod.sql",args.browser)
    else:
        for phase in ("prod","test"):
            run_phase(phase,args.schemas/(phase+".sql"))
        print("BILLOK_TASK023_PG16_QA=PASS",flush=True)


if __name__ == "__main__":
    main()

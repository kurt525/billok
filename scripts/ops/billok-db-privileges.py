#!/usr/bin/env python3
"""TASK-BILLOK-023. Генератор проверяемого SQL; сам не подключается к БД.

Только для отдельных BillOK PG16 кластеров с инвентаризированной исходной
схемой. Исполняется оператором через локальный сокет, после отдельного
согласования. Пароль не передаётся через CLI: существующий SCRAM verifier
копируется внутри транзакции PostgreSQL.
"""
import argparse

TEMP = "billok_role_transition"
PHASES = {"prod": 49, "test": 26}


def names(phase):
    if phase not in PHASES:
        raise ValueError("Неизвестная среда")
    app = "billok_" + phase
    return app, app + "_admin", PHASES[phase]


def hba_prefix(phase):
    app, admin, _ = names(phase)
    # PostgreSQL socket in the DB container: only the postgres OS account
    # can authenticate as either administrative role. TCP is rejected first.
    return (
        "# TASK-BILLOK-023: administrative roles local only\n"
        f"local all {admin},{TEMP} peer map=billok_task023_admin\n"
        f"local replication {admin},{TEMP} reject\n"
        f"host all {admin},{TEMP} all reject\n"
        f"host replication {admin},{TEMP} all reject\n"
        f"host {app} {app} all scram-sha-256\n"
        f"host all {app} all reject\n"
        f"host replication {app} all reject\n"
    )


def ident_entries(phase):
    _, admin, _ = names(phase)
    return (
        "\n# TASK-BILLOK-023: local administrator mapping\n"
        f"billok_task023_admin postgres {admin}\n"
        f"billok_task023_admin postgres {TEMP}\n"
    )


def begin(app, actor):
    return f"""BEGIN;
SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL idle_in_transaction_session_timeout='30s';
SET LOCAL log_statement='none';
SET LOCAL log_min_error_statement='panic';
DO $guard$
BEGIN
 IF current_database() <> '{app}' OR session_user <> '{actor}'
    OR current_setting('server_version_num')::int NOT BETWEEN 160000 AND 169999
    OR inet_server_addr() IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolsuper)
 THEN RAISE EXCEPTION 'TASK023_IDENTITY'; END IF;
END
$guard$;
"""


def prepare(phase):
    app, admin, count = names(phase)
    return begin(app, app) + f"""
DO $guard$
BEGIN
 IF (SELECT count(*) FROM pg_roles WHERE rolname !~ '^pg_') <> 1
 OR NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{app}'
   AND rolsuper AND rolcreatedb AND rolcreaterole AND rolreplication AND rolbypassrls
   AND rolcanlogin AND rolpassword LIKE 'SCRAM-SHA-256$%')
 OR EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid=10 OR member=10)
 OR (SELECT count(*) FROM pg_database) <> 4
 OR EXISTS (SELECT 1 FROM pg_database WHERE datdba<>10 OR datname NOT IN ('{app}','postgres','template0','template1'))
 OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r') <> {count}
 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND (c.relowner<>10 OR c.relacl IS NOT NULL OR c.relrowsecurity OR c.relforcerowsecurity))
 OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='public' AND (p.proowner<>10 OR p.proacl IS NOT NULL OR p.prosecdef))
 OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
     WHERE n.nspname='public' AND (t.typowner<>10 OR t.typacl IS NOT NULL))
 OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','information_schema','pg_catalog','pg_toast') AND nspname !~ '^pg_(temp|toast_temp)_')
 OR EXISTS (SELECT 1 FROM pg_default_acl)
 OR EXISTS (SELECT 1 FROM pg_database WHERE datname IN ('{app}','postgres') AND datacl IS NOT NULL)
 OR EXISTS (SELECT 1 FROM pg_database WHERE datname IN ('template0','template1')
    AND (SELECT count(*) FROM aclexplode(datacl) WHERE grantee=0 AND privilege_type='CONNECT' AND NOT is_grantable)<>1)
 OR EXISTS (SELECT 1 FROM pg_database WHERE datname IN ('template0','template1')
    AND EXISTS (SELECT 1 FROM aclexplode(datacl) WHERE grantee NOT IN (0,10)
      OR (grantee=0 AND privilege_type<>'CONNECT')))
 OR NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname='public'
    AND nspowner=(SELECT oid FROM pg_roles WHERE rolname='pg_database_owner')
    AND (SELECT count(*) FROM aclexplode(nspacl) WHERE grantee=0 AND privilege_type='USAGE' AND NOT is_grantable)=1
    AND NOT EXISTS (SELECT 1 FROM aclexplode(nspacl) WHERE grantee NOT IN (0,nspowner)
      OR (grantee=0 AND privilege_type<>'USAGE')))
 OR EXISTS (SELECT 1 FROM pg_extension WHERE extname<>'plpgsql' OR extowner<>10)
 OR EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
     JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND a.attacl IS NOT NULL)
 THEN RAISE EXCEPTION 'TASK023_BASELINE_MISMATCH'; END IF;
END
$guard$;
CREATE ROLE {TEMP} LOGIN SUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD NULL;
COMMIT;
"""


def quiesce(phase):
    app, _, _ = names(phase)
    # This separate commit closes the admission race. With the application
    # stopped and only the temporary local-peer administrator present, no
    # old bootstrap login may survive the ownership-role rename.
    return begin(app, TEMP) + f"""
DO $guard$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{app}' AND rolsuper AND rolcanlogin)
 OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='{app}' AND backend_type='client backend')
 THEN RAISE EXCEPTION 'TASK023_QUIESCE_PRECONDITION'; END IF;
END
$guard$;
ALTER ROLE {app} NOLOGIN;
COMMIT;
"""


def resume(phase):
    app, _, _ = names(phase)
    # Only for a pre-split abort: original role/OID and verifier are intact.
    return begin(app, TEMP) + f"""
DO $guard$
BEGIN
 IF (SELECT count(*) FROM pg_roles WHERE rolname !~ '^pg_')<>2
 OR NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{app}' AND rolsuper AND rolpassword LIKE 'SCRAM-SHA-256$%')
 THEN RAISE EXCEPTION 'TASK023_RESUME_PRECONDITION'; END IF;
END
$guard$;
ALTER ROLE {app} LOGIN;
COMMIT;
"""


def split(phase):
    app, admin, count = names(phase)
    marker = (f'REVOKE INSERT,UPDATE,DELETE ON public."SessionSecurityCutover" FROM {app};'
              if phase == "prod" else "")
    return begin(app, TEMP) + f"""
DO $split$
DECLARE verifier text; obj record;
BEGIN
 IF (SELECT count(*) FROM pg_roles WHERE rolname !~ '^pg_')<>2
 OR NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{app}' AND rolsuper AND NOT rolcanlogin)
 OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='{admin}')
 OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='{app}' AND backend_type='client backend')
 THEN RAISE EXCEPTION 'TASK023_SPLIT_PRECONDITION'; END IF;
 SELECT rolpassword INTO STRICT verifier FROM pg_authid WHERE oid=10;
 IF verifier NOT LIKE 'SCRAM-SHA-256$%' OR verifier IS NULL
 THEN RAISE EXCEPTION 'TASK023_SCRAM_REQUIRED'; END IF;
 -- Preserve bootstrap OID, database ownership, built-in object ownership and
 -- all existing ACL grantors. Never REASSIGN OWNED the bootstrap role.
 ALTER ROLE {app} RENAME TO {admin};
 ALTER ROLE {admin} LOGIN PASSWORD NULL;
 EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',
                '{app}',verifier);
EXCEPTION WHEN OTHERS THEN
 RAISE EXCEPTION 'TASK023_ROLE_SPLIT_FAILED' USING ERRCODE=SQLSTATE;
END
$split$;
REVOKE ALL ON DATABASE {app},postgres,template0,template1 FROM PUBLIC;
GRANT CONNECT ON DATABASE {app} TO {app};
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO {app};
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO {app};
{marker}
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO {app};
DO $types$
DECLARE obj record;
BEGIN
 FOR obj IN SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
             WHERE n.nspname='public' AND t.typtype='e'
 LOOP
   EXECUTE format('REVOKE USAGE ON TYPE public.%I FROM PUBLIC',obj.typname);
   EXECUTE format('GRANT USAGE ON TYPE public.%I TO %I',obj.typname,'{app}');
 END LOOP;
END
$types$;
COMMIT;
"""


def verify(phase):
    app, admin, count = names(phase)
    marker = (f"""OR has_table_privilege('{app}','public."SessionSecurityCutover"','INSERT,UPDATE,DELETE,TRUNCATE')
 OR NOT has_table_privilege('{app}','public."SessionSecurityCutover"','SELECT')"""
              if phase == "prod" else "")
    mutable = "AND c.relname<>'SessionSecurityCutover'" if phase == "prod" else ""
    return begin(app, admin) + f"""
DO $verify$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{admin}' AND rolsuper AND rolpassword IS NULL)
 OR NOT EXISTS (SELECT 1 FROM pg_authid WHERE rolname='{app}' AND rolcanlogin
    AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR rolinherit)
    AND rolpassword LIKE 'SCRAM-SHA-256$%')
 OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='{app}'))
 OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r')<>{count}
 OR EXISTS (SELECT 1 FROM pg_database WHERE datdba<>10)
 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relowner<>10)
 OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='public' AND p.proowner<>10)
 OR EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
     WHERE n.nspname='public' AND t.typowner<>10)
 OR NOT has_database_privilege('{app}','{app}','CONNECT')
 OR has_database_privilege('{app}','{app}','CREATE,TEMP')
 OR EXISTS (SELECT 1 FROM pg_database WHERE datname<>'{app}' AND has_database_privilege('{app}',oid,'CONNECT'))
 OR NOT has_schema_privilege('{app}','public','USAGE')
 OR has_schema_privilege('{app}','public','CREATE')
 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r'
      AND (NOT has_table_privilege('{app}',c.oid,'SELECT')
       OR has_table_privilege('{app}',c.oid,'TRUNCATE,TRIGGER,REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')))
 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind='r' {mutable}
       AND NOT (has_table_privilege('{app}',c.oid,'INSERT')
            AND has_table_privilege('{app}',c.oid,'UPDATE')
            AND has_table_privilege('{app}',c.oid,'DELETE')))
 OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
     WHERE n.nspname='public' AND (NOT has_function_privilege('{app}',p.oid,'EXECUTE')
       OR has_function_privilege('{app}',p.oid,'EXECUTE WITH GRANT OPTION') OR p.prosecdef))
 OR EXISTS (SELECT 1 FROM pg_hba_file_rules WHERE error IS NOT NULL)
 {marker}
 THEN RAISE EXCEPTION 'TASK023_PRIVILEGE_VERIFY_FAILED'; END IF;
END
$verify$;
COMMIT;
"""


def revert(phase):
    app, admin, _ = names(phase)
    # Only before reopening to clients; app cannot own any object. Restore the
    # observed default effective grants, not an arbitrary external ACL.
    return begin(app, TEMP) + f"""
DO $guard$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_authid WHERE oid=10 AND rolname='{admin}' AND rolsuper)
 OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename IN ('{app}','{admin}') AND backend_type='client backend')
 OR EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass
             AND refobjid=(SELECT oid FROM pg_roles WHERE rolname='{app}') AND deptype='o')
 THEN RAISE EXCEPTION 'TASK023_ROLLBACK_PRECONDITION'; END IF;
END
$guard$;
DROP OWNED BY {app} RESTRICT;
GRANT CONNECT,TEMP ON DATABASE {app},postgres TO PUBLIC;
GRANT CONNECT ON DATABASE template0,template1 TO PUBLIC;
GRANT USAGE ON SCHEMA public TO PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC;
DO $types$
DECLARE obj record;
BEGIN
 FOR obj IN SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
             WHERE n.nspname='public' AND t.typtype='e'
 LOOP
   EXECUTE format('GRANT USAGE ON TYPE public.%I TO PUBLIC',obj.typname);
 END LOOP;
END
$types$;
DO $reverse$
DECLARE verifier text;
BEGIN
 SELECT rolpassword INTO STRICT verifier FROM pg_authid WHERE rolname='{app}';
 IF verifier NOT LIKE 'SCRAM-SHA-256$%' OR verifier IS NULL
 THEN RAISE EXCEPTION 'TASK023_ROLLBACK_SCRAM'; END IF;
 DROP ROLE {app};
 ALTER ROLE {admin} RENAME TO {app};
 EXECUTE format('ALTER ROLE %I PASSWORD %L','{app}',verifier);
EXCEPTION WHEN OTHERS THEN
 RAISE EXCEPTION 'TASK023_ROLE_ROLLBACK_FAILED' USING ERRCODE=SQLSTATE;
END
$reverse$;
COMMIT;
"""


def cleanup(phase, reverted=False):
    app, admin, _ = names(phase)
    return begin(app, app if reverted else admin) + f"""
DROP ROLE {TEMP};
COMMIT;
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=PHASES)
    parser.add_argument("action", choices=("prepare", "quiesce", "resume", "split", "verify", "revert", "cleanup", "cleanup-reverted", "hba", "ident"))
    args = parser.parse_args()
    actions = {"prepare": prepare, "quiesce": quiesce, "resume": resume, "split": split, "verify": verify, "revert": revert,
               "cleanup": cleanup, "cleanup-reverted": lambda phase: cleanup(phase, True),
               "hba": hba_prefix, "ident": ident_entries}
    print(actions[args.action](args.phase), end="")


if __name__ == "__main__":
    main()

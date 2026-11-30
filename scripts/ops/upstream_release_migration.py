#!/usr/bin/env python3
"""TASK-BILLOK-013: точный однократный переход схемы, без DDL при запуске приложения."""
import hashlib
import re
from pathlib import Path

MIGRATIONS = {
    "upstream_review.sql": "8819c57f997a655e144dc1de5b57c087cbda31f6f6b632deb25f916f9446a7f6",
    "upstream_review_crypto.sql": "69e5293201ad4e55ace7f03d95ca93774f895bdcd3f5d9a6080b424f86964b41",
}
TABLES = (
    "UpstreamRelease", "UpstreamDiscovery", "UpstreamCard", "UpstreamAnalysisRevision",
    "UpstreamDecision", "UpstreamDecisionEvent", "UpstreamAnalysisRequest", "UpstreamNotice",
    "UpstreamCollectorState", "UpstreamCryptoKey", "UpstreamCryptoState",
    "UpstreamCryptoOperation", "UpstreamCryptoKeyEvent", "UpstreamCryptoExchangeEvent",
)
TYPES = ("UpstreamDecisionValue", "UpstreamImplementationState")
ACTIONS = ("UPSTREAM_IMPORT", "UPSTREAM_KEY_CHANGE", "UPSTREAM_EXPORT")
MARKER = "BillOK TASK-BILLOK-013 " + hashlib.sha256("".join(MIGRATIONS.values()).encode()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def quoted(values):
    # All callers pass fixed identifiers defined in this reviewed file.
    return ",".join("'" + value + "'" for value in values)


def read_ddl(path, expected):
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected, "unapproved migration bytes")
    sql = data.decode("utf-8")
    require(sql.count("BEGIN;") == sql.count("COMMIT;") == 1 and sql.rstrip().endswith("COMMIT;"),
            "unexpected transaction boundaries")
    return sql.split("BEGIN;", 1)[1].rsplit("COMMIT;", 1)[0]


def migration_program(source, *, database="billok_prod", role="billok_prod"):
    # Alternate identity only for isolated QA. Installed deployer uses defaults.
    require(re.fullmatch(r"[a-z0-9_]+", database) and re.fullmatch(r"[a-z0-9_]+", role), "invalid DB identity")
    tables, types, actions = map(quoted, (TABLES, TYPES, ACTIONS))
    ddl = "\n".join(read_ddl(Path(source) / name, digest) for name, digest in MIGRATIONS.items())
    # No new enum value is used by DDL until COMMIT. Both files are applied
    # atomically; partial prior installs and unknown same-name objects fail.
    return f"""BEGIN;
SET LOCAL lock_timeout='10s';
SET LOCAL statement_timeout='90s';
SET LOCAL search_path=public,pg_catalog;
SELECT pg_advisory_xact_lock(721013,140);
DO $guard$
DECLARE nt int; ne int; na int;
BEGIN
 IF current_database() <> '{database}' OR current_user <> '{role}' THEN
   RAISE EXCEPTION 'wrong database identity';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid='public."User"'::regclass
    AND t.tgname='billok_owner_user_row_guard' AND NOT t.tgisinternal AND t.tgenabled IN ('O','A'))
 OR NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE i.indrelid='public."User"'::regclass AND c.relname='User_email_lower_key'
      AND i.indisunique AND i.indisvalid AND i.indisready AND pg_get_expr(i.indexprs,i.indrelid)='lower(email)')
 THEN RAISE EXCEPTION 'owner/email protection not confirmed'; END IF;
 SELECT count(*) INTO nt FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN ({tables}) AND c.relkind='r';
 SELECT count(*) INTO ne FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
 WHERE n.nspname='public' AND t.typname IN ({types}) AND t.typtype='e';
 SELECT count(*) INTO na FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid
 JOIN pg_namespace n ON n.oid=t.typnamespace
 WHERE n.nspname='public' AND t.typname='OwnerPasskeyActionType' AND e.enumlabel IN ({actions});
 IF NOT ((nt=0 AND ne=0 AND na=0) OR (nt={len(TABLES)} AND ne={len(TYPES)} AND na={len(ACTIONS)}))
 THEN RAISE EXCEPTION 'partial upstream schema; administrator review required'; END IF;
END
$guard$;
SELECT (to_regclass('public."UpstreamRelease"') IS NULL) AS needs_upstream \\gset
\\if :needs_upstream
{ddl}
\\endif
CREATE TEMP VIEW billok_upstream_signature AS
SELECT encode(sha256(convert_to(jsonb_build_object(
 'tables',(SELECT jsonb_agg(jsonb_build_array(c.relname,c.relkind,pg_get_userbyid(c.relowner),c.relrowsecurity,c.relforcerowsecurity,c.relacl) ORDER BY c.relname)
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ({tables})),
 'columns',(SELECT jsonb_agg(jsonb_build_array(c.relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated) ORDER BY c.relname,a.attnum)
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
 WHERE n.nspname='public' AND c.relname IN ({tables}) AND a.attnum>0 AND NOT a.attisdropped),
 'constraints',(SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,pg_get_constraintdef(k.oid),k.convalidated) ORDER BY c.relname,k.conname)
 FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN ({tables})),
 'indexes',(SELECT jsonb_agg(jsonb_build_array(c.relname,x.relname,pg_get_indexdef(i.indexrelid),i.indisvalid,i.indisready) ORDER BY c.relname,x.relname)
 FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_class x ON x.oid=i.indexrelid
 WHERE n.nspname='public' AND c.relname IN ({tables})),
 'enums',(SELECT jsonb_agg(jsonb_build_array(t.typname,e.enumlabel,e.enumsortorder) ORDER BY t.typname,e.enumsortorder)
 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace
 WHERE n.nspname='public' AND (t.typname IN ({types}) OR t.typname='OwnerPasskeyActionType'))
 )::text,'UTF8')),'hex') AS signature;
\\if :needs_upstream
SELECT '{MARKER} '||signature AS upstream_marker FROM billok_upstream_signature \\gset
{chr(10).join('COMMENT ON TABLE public."' + t + '" IS :\'upstream_marker\';' for t in TABLES)}
\\endif
DO $verify$
DECLARE expected text; found int;
BEGIN
 SELECT '{MARKER} '||signature INTO expected FROM billok_upstream_signature;
 SELECT count(*) INTO found FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN ({tables}) AND c.relkind='r'
   AND pg_get_userbyid(c.relowner)=current_user AND obj_description(c.oid,'pg_class')=expected;
 IF expected IS NULL OR found <> {len(TABLES)}
 THEN RAISE EXCEPTION 'upstream schema signature not confirmed'; END IF;
END
$verify$;
DROP VIEW billok_upstream_signature;
COMMIT;
"""

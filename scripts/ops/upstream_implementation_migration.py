#!/usr/bin/env python3
"""TASK-BILLOK-019: candidate transition, never invoked on application startup."""
import hashlib
from pathlib import Path
from upstream_release_migration import migration_program, TABLES, MARKER, quoted, read_ddl

NAME = 'upstream_review_implementation.sql'
DIGEST = '04779b4c63ddfb7284151ff2a99f2c0991d50bdf0d51eb5092ab7d0deca27607'
NEW_TABLES = ('UpstreamDecisionReviewRequest', 'UpstreamImplementationLink',
              'UpstreamImplementationEvent', 'UpstreamImplementationSyncState')
ALL_TABLES = TABLES + NEW_TABLES
NEW_MARKER = 'BillOK TASK-BILLOK-019 ' + hashlib.sha256((MARKER + ':' + DIGEST).encode()).hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def implementation_migration_program(source, *, database='billok_prod', role='billok_prod'):
    # The existing generator verifies the original bytes and owner/email guard.
    legacy = migration_program(source, database=database, role=role)
    ddl = read_ddl(Path(source) / NAME, DIGEST)
    anchor = "SELECT (to_regclass('public.\"UpstreamRelease\"') IS NULL) AS needs_upstream"
    require(legacy.startswith('BEGIN;\n') and legacy.endswith('COMMIT;\n')
            and legacy.count(anchor) == 1, 'unexpected legacy migration program')
    prefix, core = legacy.split(anchor, 1)
    core = anchor + core.removesuffix('COMMIT;\n')
    signature_start = 'CREATE TEMP VIEW billok_upstream_signature AS\n'
    signature_end = '\\if :needs_upstream\nSELECT '
    require(core.count(signature_start) == core.count(signature_end) == 1,
            'unexpected legacy signature program')
    signature = core.split(signature_start, 1)[1].split(signature_end, 1)[0]
    require(signature.count(quoted(TABLES)) == 4, 'unexpected legacy signature table set')
    signature = signature.replace(quoted(TABLES), quoted(ALL_TABLES))
    # Same transaction and advisory lock as the previous migration. A partial
    # state either fails the old fingerprint or the new one. Never repair it.
    # New enum labels are never used as enum constants until after COMMIT.
    return prefix + f'''SELECT (to_regclass('public."UpstreamDecisionReviewRequest"') IS NULL) AS needs_implementation \\gset
\\if :needs_implementation
{core}
{ddl}
\\endif
CREATE TEMP VIEW billok_implementation_signature AS
{signature}
\\if :needs_implementation
SELECT '{NEW_MARKER} '||signature AS implementation_marker FROM billok_implementation_signature \\gset
{chr(10).join('COMMENT ON TABLE public."' + t + '" IS :\'implementation_marker\';' for t in ALL_TABLES)}
\\endif
DO $verify_v2$
DECLARE expected text; found int;
BEGIN
 SELECT '{NEW_MARKER} '||signature INTO expected FROM billok_implementation_signature;
 SELECT count(*) INTO found FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN ({quoted(ALL_TABLES)}) AND c.relkind='r'
 AND pg_get_userbyid(c.relowner)=current_user AND obj_description(c.oid,'pg_class')=expected;
 IF expected IS NULL OR found <> {len(ALL_TABLES)}
 THEN RAISE EXCEPTION 'upstream implementation schema signature not confirmed'; END IF;
END
$verify_v2$;
DROP VIEW billok_implementation_signature;
COMMIT;
'''

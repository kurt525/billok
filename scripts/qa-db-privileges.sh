#!/usr/bin/env bash
# TASK-BILLOK-023, only disposable PG16 on the dedicated ci-runner.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ "${BILLOK_QA_FIXTURES:-}" == 1 && "$(id -u)" != 0 && "$(node --version)" == v22.23.4 ]]
qa=$(mktemp -d /tmp/billok-task023-schemas.XXXXXXXX)
trap 'rm -rf -- "$qa"' EXIT
# migrate diff --from-empty --to-schema is read-only and uses no database.
env -u DATABASE_URL node_modules/.bin/prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script > "$qa/prod.sql"
# Historical 26-table shape, not an export of the actual test database.
git show 04b6fed91f2ea0e5dee481482425041bb936633c:prisma/schema.prisma > "$qa/test.prisma"
env -u DATABASE_URL node_modules/.bin/prisma migrate diff --from-empty --to-schema "$qa/test.prisma" --script > "$qa/test.sql"
[[ "$(grep -c '^CREATE TABLE' "$qa/prod.sql")" == 49 && "$(grep -c '^CREATE TABLE' "$qa/test.sql")" == 26 ]]
sed -n '/^ALTER TABLE "BrowserSession"$/,$p' prisma/migrations/session_security_v2_schema.sql >> "$qa/prod.sql"
for phase in prod test; do
  for f in prisma/after-push/*.sql; do
    cat "$f" >> "$qa/$phase.sql"
    printf '\n' >> "$qa/$phase.sql"
  done
done
python3 -B scripts/qa-db-privileges.py --schemas "$qa" "$@"

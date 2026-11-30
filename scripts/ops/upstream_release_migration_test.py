#!/usr/bin/env python3
"""Адресная QA: реальный отдельный PostgreSQL через psql, без production."""
from pathlib import Path
import tempfile
import unittest

from upstream_release_migration import migration_program

ROOT = Path(__file__).resolve().parents[2]


class MigrationTest(unittest.TestCase):
    def test_pinned_sql_and_identity(self):
        src = ROOT / "prisma/migrations"
        result = migration_program(src)
        self.assertEqual(result.count("BEGIN;"), 1)
        self.assertEqual(result.count("COMMIT;"), 1)
        self.assertIn("billok_owner_user_row_guard", result)
        self.assertIn("partial upstream schema", result)
        self.assertIn("upstream schema signature not confirmed", result)
        with tempfile.TemporaryDirectory() as tmp:
            dst = Path(tmp)
            for name in ("upstream_review.sql", "upstream_review_crypto.sql"):
                (dst/name).write_bytes((src/name).read_bytes())
            with (dst/"upstream_review_crypto.sql").open("a") as f:
                f.write("-- modified")
            with self.assertRaisesRegex(ValueError, "unapproved migration"):
                migration_program(dst)
        with self.assertRaises(ValueError):
            migration_program(src, database="bad';")


if __name__ == "__main__":
    unittest.main()

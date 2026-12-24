import { describe, expect, it } from 'vitest';
import { inspectSqlSource, scanApplicationSql } from '../../scripts/check-sql-safety';

describe('SQL safety regression guard', () => {
  it.each([
    'await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`',
    'await db.$executeRaw\n`UPDATE t SET v = ${value}`',
    'await tx.$queryRaw(Prisma.sql`SELECT * FROM t WHERE id = ${id}`)',
    'await tx.$queryRaw`SELECT * FROM t WHERE id IN (${Prisma.join(ids)})`',
    'const fragment = (v: string) => Prisma.sql`WHERE v = ${v}`; await db.$queryRaw(Prisma.sql`SELECT * FROM t ${fragment(v)}`)',
    'type DB = Pick<PrismaClient, "$queryRaw">;',
    '// db.$queryRawUnsafe("SELECT 1")\nconst s = "$queryRawUnsafe";',
  ])('allows reviewed syntax: %s', (code) => expect(inspectSqlSource(code)).toEqual([]));

  it.each([
    ['db.$queryRawUnsafe("SELECT * FROM t WHERE id=" + id)', 'unsafe-prisma-api'],
    ['tx["$executeRawUnsafe"]("DELETE FROM t")', 'unsafe-prisma-api'],
    ['db["$queryRaw" + "Unsafe"](sql)', 'unsafe-prisma-api'],
    ['const method = "$queryRawUnsafe"; db[method](sql)', 'unsafe-prisma-api'],
    ['const { $queryRawUnsafe: run } = db; run(sql)', 'destructured-raw-api'],
    ['const run = db.$queryRaw; run(sql)', 'raw-query-must-use-tag'],
    ['db.$queryRaw("SELECT * FROM t WHERE id=" + id)', 'raw-query-must-use-tag'],
    ['const sql = `SELECT * FROM t WHERE id=${id}`; db.$queryRaw(sql)', 'raw-query-must-use-tag'],
    ['const alias = tx; alias[operation](sql)', 'dynamic-sql-api-access'],
    ['import { Prisma as P } from "generated"; db.$queryRaw`SELECT ${P.raw(input)}`', 'raw-sql-fragment'],
    ['const P = Prisma; P["raw"](input)', 'raw-sql-fragment'],
    ['Prisma.sql([input])', 'sql-must-use-tag'],
    ['const { raw: fragment } = Prisma; fragment(input)', 'destructured-sql-construction'],
    ['Prisma.join(values, separator)', 'dynamic-sql-join-structure'],
    ['import { Client } from "pg"; new Client()', 'direct-sql-driver'],
    ['const pg = require("pg")', 'direct-sql-driver'],
  ])('rejects %s', (code, rule) => expect(inspectSqlSource(code).map((finding) => finding.rule)).toContain(rule));

  it('passes the current application source, not generated Prisma code or test mocks', () => {
    expect(scanApplicationSql(process.cwd())).toEqual([]);
  });
});

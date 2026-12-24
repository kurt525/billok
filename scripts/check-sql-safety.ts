import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

type Finding = { line: number; rule: string };
const unsafe = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);
const safe = new Set(['$queryRaw', '$executeRaw']);
const directDrivers =
  /^(?:pg(?:\/|$)|postgres(?:\/|$)|mysql2?(?:\/|$)|(?:better-)?sqlite3(?:\/|$)|node:sqlite$|knex(?:\/|$)|kysely(?:\/|$)|sql-template-tag(?:\/|$))/;

function literal(node: ts.Node | undefined): string | undefined {
  if (!node) return;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left);
    const right = literal(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function nameOf(node: ts.PropertyName | ts.Expression | undefined) {
  if (!node) return;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isComputedPropertyName(node)) return literal(node.expression);
  return literal(node);
}

function member(node: ts.Node): { receiver: ts.Expression; name: string | undefined } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { receiver: node.expression, name: node.name.text };
  if (ts.isElementAccessExpression(node)) return { receiver: node.expression, name: literal(node.argumentExpression) };
  return undefined;
}

/** Deliberately conservative: require direct, reviewable Prisma tags. This is
 * a regression guard, not a proof of information flow or a general SQL parser. */
export function inspectSqlSource(code: string, file = 'source.ts'): Finding[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const findings: Finding[] = [];
  const prismaNames = new Set(['Prisma']);
  const clientNames = new Set(['db', 'tx', 'prisma', 'store', 'client', 'pool']);
  const bindings: ts.VariableDeclaration[] = [];
  const constants = new Map<string, string>();
  function add(node: ts.Node, rule: string) {
    findings.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule });
  }
  function discover(node: ts.Node) {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'Prisma')
      prismaNames.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      bindings.push(node);
      const value = literal(node.initializer);
      if (value !== undefined) constants.set(node.name.text, value);
    }
    ts.forEachChild(node, discover);
  }
  discover(source);
  for (let changed = true; changed;) {
    changed = false;
    for (const binding of bindings) {
      const init = binding.initializer;
      if (!init || !ts.isIdentifier(init)) continue;
      for (const set of [prismaNames, clientNames]) {
        if (set.has(init.text) && !set.has(binding.name.getText(source))) {
          set.add(binding.name.getText(source));
          changed = true;
        }
      }
    }
  }
  function isPrisma(node: ts.Expression) {
    return ts.isIdentifier(node) && prismaNames.has(node.text);
  }
  function isSqlTag(node: ts.Node) {
    if (!ts.isTaggedTemplateExpression(node)) return false;
    const tag = member(node.tag);
    return tag?.name === 'sql' && isPrisma(tag.receiver);
  }
  function visit(node: ts.Node) {
    const access = member(node);
    if (access) {
      const { receiver } = access;
      const name =
        access.name ??
        (ts.isElementAccessExpression(node) && ts.isIdentifier(node.argumentExpression)
          ? constants.get(node.argumentExpression.text)
          : undefined);
      if (name && unsafe.has(name)) add(node, 'unsafe-prisma-api');
      if (name && safe.has(name)) {
        const parent = node.parent;
        if (
          !(ts.isTaggedTemplateExpression(parent) && parent.tag === node) &&
          !(
            ts.isCallExpression(parent) &&
            parent.expression === node &&
            parent.arguments.length === 1 &&
            isSqlTag(parent.arguments[0]!)
          )
        )
          add(node, 'raw-query-must-use-tag');
      }
      if (isPrisma(receiver)) {
        if (name === 'raw' || name === 'Sql') add(node, 'raw-sql-fragment');
        if (name === 'sql' && !(ts.isTaggedTemplateExpression(node.parent) && node.parent.tag === node))
          add(node, 'sql-must-use-tag');
        if (name === 'join') {
          const parent = node.parent;
          if (
            !ts.isCallExpression(parent) ||
            parent.expression !== node ||
            parent.arguments.slice(1).some((arg) => literal(arg) === undefined)
          )
            add(node, 'dynamic-sql-join-structure');
        }
      }
      if (!name && ts.isIdentifier(receiver) && (clientNames.has(receiver.text) || prismaNames.has(receiver.text)))
        add(node, 'dynamic-sql-api-access');
    }
    if (ts.isBindingElement(node)) {
      const name = nameOf(node.propertyName ?? (ts.isIdentifier(node.name) ? node.name : undefined));
      if (name && (unsafe.has(name) || safe.has(name))) add(node, 'destructured-raw-api');
      if (name && ['raw', 'sql', 'join', 'Sql'].includes(name)) {
        const declaration = node.parent.parent;
        if (ts.isVariableDeclaration(declaration) && declaration.initializer && isPrisma(declaration.initializer))
          add(node, 'destructured-sql-construction');
      }
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const specifier = literal(node.moduleSpecifier);
      if (specifier && directDrivers.test(specifier)) add(node, 'direct-sql-driver');
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')
    ) {
      const specifier = literal(node.arguments[0]);
      if (specifier && directDrivers.test(specifier)) add(node, 'direct-sql-driver');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return findings;
}

export function scanApplicationSql(root: string) {
  const findings: { file: string; line: number; rule: string }[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'generated' && entry.name !== '__tests__' && entry.name !== '__mocks__') walk(file);
      } else if (
        entry.isFile() &&
        /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(entry.name)
      ) {
        for (const finding of inspectSqlSource(readFileSync(file, 'utf8'), file))
          findings.push({ file: relative(root, file), ...finding });
      }
    }
  }
  walk(join(root, 'src'));
  return findings;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const findings = scanApplicationSql(process.cwd());
  for (const { file, line, rule } of findings) console.error(file + ':' + line + ': ' + rule);
  if (findings.length) process.exitCode = 1;
  else console.log('BILLOK_SQL_SAFETY=PASS');
}

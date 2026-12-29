// Finds the Postgres DDL that application code runs lazily, on first use
// (CREATE TABLE / CREATE INDEX / ALTER TABLE string literals in lib/ and app/).
//
// Used by scripts/bootstrap-empty-db.mjs to know what the code expects, and by
// tests/empty-db-bootstrap.test.ts to fail when that DDL outgrows the migrations.
//
// Usage: node scripts/runtime-ddl.mjs   (prints the DDL; draft for a NEW migration)
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** SQLite schemas (Durable Objects / D1), not Postgres. */
const SQLITE_FILES = new Set(['lib/trust/durable-object.ts', 'lib/pomi/durable-object.ts', 'lib/pomi/replay.ts'])
const DDL = /^\s*(CREATE\s+TABLE|CREATE\s+(UNIQUE\s+)?INDEX|ALTER\s+TABLE)\s/i

function* sourceFiles(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) yield* sourceFiles(path)
    else if (/\.tsx?$/.test(entry.name)) yield path
  }
}

/** Text of a string expression, resolving `${CONST}` and `'a' + 'b'`; null if not static. */
function staticText(node, constants) {
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text
  if (ts.isIdentifier(node)) return constants.get(node.text) ?? null
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticText(node.left, constants)
    const right = staticText(node.right, constants)
    return left === null || right === null ? null : left + right
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text
    for (const span of node.templateSpans) {
      const value = staticText(span.expression, constants)
      if (value === null) return null
      text += value + span.literal.text
    }
    return text
  }
  return null
}

/** @returns {{ file: string, sql: string }[]} tables first, then columns, then indexes */
export function extractRuntimeDdl() {
  const sources = ['lib', 'app']
    .flatMap((dir) => [...sourceFiles(dir)])
    .filter((file) => !SQLITE_FILES.has(file))
    .sort()
    .map((file) => ({
      file,
      ast: ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true),
    }))

  const constants = new Map()
  for (const { ast } of sources) {
    for (const statement of ast.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (!ts.isIdentifier(name) || !initializer) continue
        if (ts.isStringLiteralLike(initializer) || ts.isNumericLiteral(initializer)) constants.set(name.text, initializer.text)
      }
    }
  }

  const found = []
  for (const { file, ast } of sources) {
    const visit = (node) => {
      const isText = ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node)
      if (isText) {
        const sql = staticText(node, constants)
        if (sql !== null && DDL.test(sql)) {
          found.push({ file, sql: sql.trim().replace(/;$/, '') })
          return
        }
        // A DDL literal we cannot resolve must stop us, not be skipped quietly.
        if (sql === null && ts.isTemplateExpression(node) && DDL.test(node.head.text)) {
          throw new Error(`${file}: DDL with an interpolation that is not a top-level constant`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  const rank = ({ sql }) => (/^CREATE\s+TABLE/i.test(sql) ? 0 : /^ALTER/i.test(sql) ? 1 : 2)
  return found.sort((a, b) => rank(a) - rank(b))
}

function splitTopLevel(body) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '(') depth++
    else if (body[i] === ')') depth--
    else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  return [...parts, body.slice(start)]
}

/** Tables -> columns, and index names, that a list of DDL statements produces. */
export function describeDdl(statements) {
  const tables = new Map()
  const indexes = new Set()
  const add = (table, column) => {
    if (!tables.has(table)) tables.set(table, new Set())
    if (column) tables.get(table).add(column)
  }
  const unquote = (name) => name.replace(/"/g, '')
  for (const raw of statements) {
    const sql = raw.replace(/--.*$/gm, '').trim()
    const create = sql.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)\s*\(([\s\S]*)\)$/i)
    if (create) {
      add(unquote(create[1]))
      for (const part of splitTopLevel(create[2])) {
        const name = part.trim().match(/^"?\w+"?/)?.[0]
        if (name && !/^(PRIMARY|UNIQUE|FOREIGN|CONSTRAINT|CHECK)$/i.test(name)) add(unquote(create[1]), unquote(name))
      }
    }
    const alter = sql.match(/^ALTER\s+TABLE\s+("?\w+"?)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)/i)
    if (alter) add(unquote(alter[1]), unquote(alter[2]))
    const index = sql.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?\w+"?)/i)
    if (index) indexes.add(unquote(index[1]))
  }
  return { tables, indexes }
}

if (process.argv[1] && relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  let previous = ''
  for (const { file, sql } of extractRuntimeDdl()) {
    if (file !== previous) console.log(`\n-- ${file}`)
    console.log(`${sql};`)
    previous = file
  }
}

// Apply the whole Handsel schema to an EMPTY Postgres database, then report what is there.
// Usage: BOOTSTRAP_DATABASE_URL=... node scripts/bootstrap-empty-db.mjs
// Needs the repo's installed devDependencies (tsx, typescript).
//
// Order: scripts/migrate.mjs (base), then scripts/migrations/*.sql by file name.
// Everything, including the check at the end, runs in one transaction: a failure or a
// missing table leaves the database as it was. Safe to run again.
//
// It deliberately ignores DATABASE_URL, so a shell or .env pointing at a live database
// cannot be bootstrapped by accident, and it refuses a database that already has tables
// it did not create. The connection string is never printed. See docs/empty-db-bootstrap.md.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { is } from 'drizzle-orm'
import pg from 'pg'
import { sql as baseSql } from './migrate.mjs'
import { describeDdl, extractRuntimeDdl } from './runtime-ddl.mjs'

const LEDGER = 'schema_bootstrap_log'
const MIGRATIONS = new URL('./migrations/', import.meta.url)

class BootstrapError extends Error {}

function loadSteps() {
  const files = readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()
  const steps = [
    { name: 'scripts/migrate.mjs', sql: baseSql },
    ...files.map((name) => ({ name: `scripts/migrations/${name}`, sql: readFileSync(new URL(name, MIGRATIONS), 'utf8') })),
  ]
  for (const { name, sql } of steps) {
    // Would end our transaction early and silently void the rollback guarantee.
    if (/^\s*(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK)\s*;/im.test(sql)) {
      throw new BootstrapError(`${name} controls its own transaction; remove that before bootstrapping`)
    }
  }
  return steps
}

/** Every table the code expects: drizzle declarations plus lazily created ones. */
async function loadExpected() {
  // Load TypeScript explicitly as CommonJS. Node 22 can otherwise bypass tsx's
  // ESM hook and fail to resolve the extensionless ./schema-trust re-export.
  const require = createRequire(import.meta.url)
  const unregister = require('tsx/cjs/api').register()
  let modules
  try {
    // Both files by name: in CommonJS, schema.ts's `export *` is invisible.
    modules = [require('../lib/db/schema.ts'), require('../lib/db/schema-trust.ts')]
  } finally {
    unregister()
  }
  const tables = new Set(modules.flatMap((module) => Object.values(module)).filter((value) => is(value, PgTable)))
  const drizzle = [...tables].map(getTableConfig)
  for (const table of ['job_specs', 'signed_receipts']) {
    if (!drizzle.some(({ name }) => name === table)) throw new BootstrapError(`could not read ${table} from lib/db; the check would be blind`)
  }
  return { drizzle, runtime: describeDdl(extractRuntimeDdl().map(({ sql }) => sql)) }
}

async function publicTables(client) {
  const { rows } = await client.query(
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
      ORDER BY c.relname`,
  )
  return rows.map((row) => row.name)
}

async function compare(client, { drizzle, runtime }) {
  const { rows } = await client.query(
    `SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS notnull, a.atthasdef AS hasdefault
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
        AND a.attnum > 0 AND NOT a.attisdropped`,
  )
  const actual = new Map()
  for (const row of rows) {
    if (!actual.has(row.table)) actual.set(row.table, new Map())
    actual.get(row.table).set(row.column, row)
  }
  const missing = new Set()
  const mismatched = []
  const need = (table, column) => {
    if (!actual.has(table)) missing.add(table)
    else if (!actual.get(table).has(column)) missing.add(`${table}.${column}`)
    else return actual.get(table).get(column)
  }

  const canonical = (type) => type.replace(/\s*,\s*/g, ',').replace(/^timestamp$/, 'timestamp without time zone')
  for (const table of drizzle) {
    for (const column of table.columns) {
      const found = need(table.name, column.name)
      if (!found) continue
      const label = `${table.name}.${column.name}`
      const type = canonical(column.getSQLType())
      if (canonical(found.type) !== type) mismatched.push(`${label}: code ${type}, database ${found.type}`)
      const sqlDefault = column.default !== undefined && column.default !== null
      if (sqlDefault && !found.hasdefault) mismatched.push(`${label}: code relies on a default the database lacks`)
      if (found.notnull && !found.hasdefault && !column.notNull) mismatched.push(`${label}: nullable in code, NOT NULL in database`)
    }
  }
  for (const [table, columns] of runtime.tables) for (const column of columns) need(table, column)

  const { rows: indexRows } = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)
  const indexes = new Set(indexRows.map((row) => row.indexname))
  for (const index of runtime.indexes) if (!indexes.has(index)) missing.add(`index ${index}`)
  return { missing: [...missing].sort(), mismatched }
}

async function bootstrap(client, steps, expected) {
  await client.query('BEGIN')
  await client.query(`SET LOCAL search_path TO public`)
  await client.query(`SET LOCAL client_min_messages TO warning`)
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('handsel-schema-bootstrap'))`)

  const before = await publicTables(client)
  if (before.length > 0 && !before.includes(LEDGER)) {
    throw new BootstrapError(
      `refusing: the database already has ${before.length} table(s) and was not created by this script. Use an empty one.`,
    )
  }
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${LEDGER} (
       name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
  )
  for (const { name, sql } of steps) {
    try {
      await client.query(sql)
    } catch (error) {
      throw new BootstrapError(`${name} failed: ${error.message} (${error.code ?? 'no code'})`)
    }
    await client.query(
      `INSERT INTO ${LEDGER} (name, sha256) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET sha256 = excluded.sha256, applied_at = now()`,
      [name, createHash('sha256').update(sql).digest('hex')],
    )
    console.log(`applied  ${name}`)
  }

  const tables = await publicTables(client)
  const { missing, mismatched } = await compare(client, expected)
  console.log(`\ntables (${tables.length}, ${tables.length - before.length} new):`)
  for (const table of tables) console.log(`  ${table}`)
  console.log(`\nexpected: ${expected.drizzle.length} drizzle tables, ${expected.runtime.tables.size} tables in runtime DDL`)
  console.log(`missing (${missing.length}):${missing.map((item) => `\n  ${item}`).join('') || ' none'}`)
  console.log(`differences (${mismatched.length}):${mismatched.map((item) => `\n  ${item}`).join('') || ' none'}`)
  if (missing.length > 0) throw new BootstrapError('the schema is incomplete; nothing was committed')
  await client.query('COMMIT')
}

async function main() {
  const connectionString = process.env.BOOTSTRAP_DATABASE_URL
  if (!connectionString) throw new BootstrapError('BOOTSTRAP_DATABASE_URL is not set (DATABASE_URL is ignored on purpose)')
  const steps = loadSteps()
  const expected = await loadExpected()

  let client
  try {
    client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 })
    client.on('error', () => {}) // a dropped connection also rejects the running query
    await client.connect()
  } catch (error) {
    // The message can carry the host, user or the whole URL. The code cannot.
    throw new BootstrapError(`could not connect (${error.code ?? 'no error code'})`)
  }
  try {
    await bootstrap(client, steps, expected)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await client.end().catch(() => {})
  }
  console.log('\nBootstrap complete.')
}

// Connection errors were already reduced to their code, so a message here is safe to print.
main().catch((error) => {
  console.error(`Bootstrap failed: ${error.message}`)
  process.exitCode = 1
})

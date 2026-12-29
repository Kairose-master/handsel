import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeDdl, extractRuntimeDdl } from '../scripts/runtime-ddl.mjs'
import { sql as base } from '../scripts/migrate.mjs'

type Described = { tables: Map<string, Set<string>>; indexes: Set<string> }

/** Comments go first: they contain semicolons, which would split a statement. */
const statements = (sql: string) =>
  sql.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

const migrations = readdirSync('scripts/migrations').filter((f) => f.endsWith('.sql')).sort()
const read = (file: string) => readFileSync(`scripts/migrations/${file}`, 'utf8')
const created: Described = describeDdl([base as string, ...migrations.map(read)].flatMap(statements))
const runtime: Described = describeDdl(extractRuntimeDdl().map((d: { sql: string }) => d.sql))

describe('an empty database gets everything the code creates lazily', () => {
  it('parses both sides', () => {
    expect(runtime.tables.size).toBeGreaterThan(70)
    expect(runtime.tables.get('work_proofs')).toContain('anchor_epoch')
    expect(runtime.tables.get('notion_desk')).toContain('max_bounty_usd') // interpolated default
    expect(runtime.indexes).toContain('agent_events_requester_completed_idx') // concatenated SQL
    expect(created.tables.get('agent')).toContain('walletAddress')
  })

  it('covers every runtime table, column and index in a migration', () => {
    const missing: string[] = []
    for (const [table, columns] of runtime.tables) {
      for (const column of columns) if (!created.tables.get(table)?.has(column)) missing.push(`${table}.${column}`)
    }
    for (const index of runtime.indexes) if (!created.indexes.has(index)) missing.push(`index ${index}`)
    expect(missing, 'add a NEW file in scripts/migrations (see docs/empty-db-bootstrap.md)').toEqual([])
  })

  it('keeps the runtime migration additive', () => {
    for (const statement of statements(read('20261229_runtime_tables.sql'))) {
      expect(statement).toMatch(
        /^(CREATE TABLE IF NOT EXISTS|CREATE (UNIQUE )?INDEX IF NOT EXISTS|ALTER TABLE \S+ ADD COLUMN IF NOT EXISTS)\s/,
      )
    }
  })
})

describe('scripts/bootstrap-empty-db.mjs', () => {
  const run = (env: Record<string, string>) => {
    const clean: NodeJS.ProcessEnv = { ...process.env }
    delete clean.BOOTSTRAP_DATABASE_URL
    const result = spawnSync(process.execPath, ['scripts/bootstrap-empty-db.mjs'], {
      env: { ...clean, ...env },
      encoding: 'utf8',
    })
    return { status: result.status, output: result.stdout + result.stderr }
  }

  it('ignores DATABASE_URL', () => {
    const { status, output } = run({ DATABASE_URL: 'postgres://user:password@127.0.0.1:1/live' })
    expect(status).toBe(1)
    expect(output).toContain('BOOTSTRAP_DATABASE_URL is not set')
  })

  it('does not print any part of the connection string when it cannot connect', () => {
    const { status, output } = run({ BOOTSTRAP_DATABASE_URL: 'postgres://someuser:password@127.0.0.1:1/somedb' })
    expect(status).toBe(1)
    expect(output).toContain('could not connect')
    expect(output).not.toMatch(/someuser|password|127\.0\.0\.1|somedb/)
  })
})

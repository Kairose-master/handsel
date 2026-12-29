import { readFileSync } from 'node:fs'
import { getTableColumns, is, SQL } from 'drizzle-orm'
import { getTableConfig, PgDialect, PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import * as existing from '@/lib/db/schema'
import * as trust from '@/lib/db/schema-trust'

const raw = readFileSync('scripts/migrations/20261229_trust_stack.sql', 'utf8')
/** Statements only, so a word in a comment can neither pass nor fail a check. */
const migration = raw.replace(/--.*$/gm, '')
const statements = migration.split(';').map((s) => s.trim()).filter(Boolean)

const EXPECTED = {
  consent_mandates: {
    table: trust.consentMandate,
    columns: [
      'id', 'mandateType', 'issuerId', 'subjectId', 'parentMandateId', 'scopeTools', 'maxPerTxMicroUsdc',
      'maxDailyMicroUsdc', 'spentTodayMicroUsdc', 'currency', 'signature', 'publicKey', 'issuedAt', 'expiresAt',
      'revokedAt', 'createdAt',
    ],
    nullable: ['parentMandateId', 'revokedAt'],
  },
  signed_receipts: {
    table: trust.signedReceipt,
    columns: [
      'receiptId', 'requestId', 'target', 'action', 'reqHash', 'nonce', 'resultHash', 'status', 'mandateId',
      'callerId', 'serverSignature', 'serverPublicKey', 'issuedAt', 'createdAt',
    ],
    nullable: ['mandateId', 'callerId'],
  },
  call_graph_events: {
    table: trust.callGraphEvent,
    columns: [
      'eventHash', 'taskId', 'eventType', 'actorId', 'parentHashes', 'payloadHash', 'receiptId', 'ifcLabel',
      'metadata', 'createdAt',
    ],
    nullable: ['receiptId', 'metadata'],
  },
  escrow_hyperedges: {
    table: trust.escrowHyperedge,
    columns: [
      'edgeId', 'taskId', 'escrowAddress', 'chainId', 'mode', 'requesterId', 'workerId', 'evaluatorId',
      'bountyMicroUsdc', 'specHash', 'status', 'challengeWindowSec', 'createdAt', 'updatedAt',
    ],
    nullable: ['workerId', 'evaluatorId'],
  },
  evaluator_verdicts: {
    table: trust.evaluatorVerdict,
    columns: [
      'verdictId', 'taskId', 'evaluatorId', 'passed', 'score', 'rationaleHash', 'signature', 'targetProtocol',
      'receiptId', 'createdAt',
    ],
    nullable: ['passed', 'score', 'receiptId'],
  },
  engram_links: {
    table: trust.engramLink,
    columns: ['linkId', 'taskId', 'engramUri', 'contentHash', 'ifcLabel', 'createdAt'],
    nullable: [],
  },
}
const cases = Object.entries(EXPECTED)

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The body of a table's CREATE statement, one trimmed definition per line. */
function createLines(name: string): string[] {
  const body = statements
    .map((s) => s.match(new RegExp(`^CREATE TABLE IF NOT EXISTS ${name} \\(\\n([\\s\\S]*)\\n\\)$`)))
    .find(Boolean)?.[1]
  if (!body) throw new Error(`no CREATE TABLE for ${name}`)
  return body.split('\n').map((l) => squash(l).replace(/,$/, ''))
}

/** What a Drizzle column should look like as a line of the migration. */
function columnDdl(col: ReturnType<typeof getTableConfig>['columns'][number]): string {
  const type = col.getSQLType().replace('timestamp with time zone', 'timestamptz')
  let ddl = `${col.name} ${type}`
  if (col.primary) return `${ddl} PRIMARY KEY`
  if (col.notNull) ddl += ' NOT NULL'
  if (col.default !== undefined) {
    const value = is(col.default, SQL)
      ? new PgDialect().sqlToQuery(col.default).sql
      : typeof col.default === 'string' ? `'${col.default}'` : String(col.default)
    ddl += ` DEFAULT ${value}`
  }
  return ddl
}

describe('trust schema (Drizzle)', () => {
  it('exports exactly the six tables', () => {
    const exported = Object.values(trust).filter((v) => is(v, PgTable)).map((t) => getTableConfig(t as PgTable).name)
    expect(exported.sort()).toEqual(Object.keys(EXPECTED).sort())
  })

  it('reuses no table name from schema.ts', () => {
    // schema.ts re-exports the trust tables; only its own tables can collide.
    const reexported = new Set<unknown>(Object.values(trust))
    const names = Object.values(existing)
      .filter((v) => is(v, PgTable) && !reexported.has(v))
      .map((t) => getTableConfig(t as PgTable).name)
    expect(names.length).toBeGreaterThan(30)
    expect(names.filter((n) => n in EXPECTED)).toEqual([])
  })

  it.each(cases)('%s has the specified columns and nullability', (name, { table, columns, nullable }) => {
    expect(getTableConfig(table).name).toBe(name)
    const actual = getTableColumns(table)
    expect(Object.keys(actual)).toEqual(columns)
    expect(Object.entries(actual).filter(([, c]) => !c.notNull).map(([k]) => k)).toEqual(nullable)
  })

  it('makes the receipt nonce unique — replay protection', () => {
    expect(trust.signedReceipt.nonce.isUnique).toBe(true)
    expect(trust.signedReceipt.nonce.notNull).toBe(true)
  })

  it('lets a verdict be indeterminate, and never defaults it', () => {
    expect(trust.evaluatorVerdict.passed.notNull).toBe(false)
    expect(trust.evaluatorVerdict.passed.hasDefault).toBe(false)
  })

  it('content-addresses call graph events and requires a classification', () => {
    const { eventHash, parentHashes, ifcLabel } = trust.callGraphEvent
    expect(eventHash.primary).toBe(true)
    expect(parentHashes.getSQLType()).toBe('jsonb')
    expect(ifcLabel.enumValues).toEqual(['trusted_system', 'user_approved', 'untrusted_data'])
    expect(ifcLabel.hasDefault).toBe(false)
  })

  it('treats engram content as untrusted unless told otherwise', () => {
    expect(trust.engramLink.ifcLabel.default).toBe('untrusted_data')
  })

  it('stores every micro-USDC amount as bigint', () => {
    const amounts = cases.flatMap(([, { table }]) =>
      getTableConfig(table).columns.filter((c) => c.name.endsWith('_micro_usdc')))
    expect(amounts).toHaveLength(4)
    for (const c of amounts) expect(c.getSQLType(), c.name).toBe('bigint')
  })
})

describe('trust stack migration (SQL)', () => {
  it('contains only idempotent creates: six tables and the nonce index', () => {
    for (const s of statements) expect(s).toMatch(/^CREATE (TABLE|UNIQUE INDEX) IF NOT EXISTS /)
    const tables = statements.map((s) => s.match(/^CREATE TABLE IF NOT EXISTS (\w+)/)?.[1]).filter(Boolean)
    expect(tables.sort()).toEqual(Object.keys(EXPECTED).sort())
    expect(statements).toHaveLength(7)
  })

  it('has nothing destructive', () => {
    expect(migration).not.toMatch(/\b(DROP|ALTER|TRUNCATE|DELETE|UPDATE)\b/i)
  })

  it('backs the nonce constraint with a unique index of the same name', () => {
    expect(trust.signedReceipt.nonce.uniqueName).toBe('signed_receipts_nonce_unique')
    expect(statements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS signed_receipts_nonce_unique ON signed_receipts (nonce)',
    )
  })

  it.each(cases)('%s matches Drizzle on every column and check', (name, { table }) => {
    const config = getTableConfig(table)
    const checks = config.checks.map((c) => {
      const condition = new PgDialect().sqlToQuery(c.value).sql.replaceAll(`"${name}".`, '').replaceAll('"', '')
      return `CONSTRAINT ${c.name} CHECK (${condition})`
    })
    expect(createLines(name)).toEqual([...config.columns.map(columnDdl), ...checks])
  })
})

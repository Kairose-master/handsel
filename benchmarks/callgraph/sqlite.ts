import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { canonicalJson, signCanonical, verifyCanonical } from '@/lib/trust/envelope'
import { RuleViolation, type ApplyResult, type Attempt } from './types'
import { CHECKPOINT_KEY, type Op } from './workload'

type Value = string | number | null

/** One connection with a statement cache, set up identically for every structure. */
export class Database {
  readonly raw: DatabaseSync
  readonly #cache = new Map<string, ReturnType<DatabaseSync['prepare']>>()

  constructor(path = ':memory:') {
    this.raw = new DatabaseSync(path)
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF')
  }
  #statement(sql: string) {
    let statement = this.#cache.get(sql)
    if (!statement) this.#cache.set(sql, (statement = this.raw.prepare(sql)))
    return statement
  }
  all<T>(sql: string, ...values: Value[]) {
    return this.#statement(sql).all(...values) as T[]
  }
  get<T>(sql: string, ...values: Value[]) {
    return this.#statement(sql).get(...values) as T | undefined
  }
  run(sql: string, ...values: Value[]) {
    return this.#statement(sql).run(...values)
  }
  /** A constraint the schema declares counts as the structure's own rule. */
  transaction<T>(work: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      this.raw.exec('ROLLBACK')
      if (error instanceof Error && /constraint failed/.test(error.message)) throw new RuleViolation(error.message)
      throw error
    }
  }
  /** Bytes after the write-ahead log is folded back in. */
  bytes(): number {
    this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const { page_count } = this.raw.prepare('PRAGMA page_count').get() as { page_count: number }
    const { page_size } = this.raw.prepare('PRAGMA page_size').get() as { page_size: number }
    return page_count * page_size
  }
  tables(): string[] {
    return this.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).map((t) => t.name)
  }
  close() {
    this.#cache.clear()
    this.raw.close()
  }
}

/**
 * Shared by the four candidates. `bind` reads and checks, and returns the
 * write; a race binds both ops before running either write, so anything only
 * checked in `bind` is stale by then.
 */
export abstract class SqlAdapter {
  readonly db: Database
  constructor(schema: string, path?: string) {
    this.db = new Database(path)
    this.db.raw.exec(schema)
  }
  protected abstract bind(op: Op): () => ApplyResult

  async apply(op: Op): Promise<ApplyResult> {
    return this.db.transaction(() => this.bind(op)())
  }
  async race(a: Op, b: Op): Promise<[Attempt, Attempt]> {
    const bound = [a, b].map((op) => attemptSync(() => this.bind(op)))
    const [first, second] = bound.map((write) =>
      write === 'blocked' ? write : attemptSync(() => this.db.transaction(write)),
    )
    return [first, second]
  }
  /** Replace a word in every text column: a rewrite that leaves the rows agreeing with each other. */
  protected rewriteEverywhere(from: string, to: string) {
    for (const table of this.db.tables()) {
      for (const { name, type } of this.db.all<{ name: string; type: string }>(`SELECT name, type FROM pragma_table_info('${table}')`)) {
        if (type === 'TEXT') this.db.raw.exec(`UPDATE ${table} SET ${name} = replace(${name}, '${from}', '${to}')`)
      }
    }
  }
}

function attemptSync<T>(work: () => T): T | 'blocked' {
  try {
    return work()
  } catch (error) {
    if (error instanceof RuleViolation) return 'blocked'
    throw error
  }
}

// ── external signed checkpoint, the same for every structure ───────────────

const DOMAIN = 'handsel.benchmark-checkpoint.v1'
export interface Checkpoint { digest: string; rows: number; signature: string }

function digestOf(db: Database) {
  const hash = createHash('sha256')
  let rows = 0
  for (const table of db.tables()) {
    const lines = db.all<object>(`SELECT * FROM ${table}`).map((row) => canonicalJson(row)).sort()
    rows += lines.length
    hash.update(`${table}\n${lines.join('\n')}\n`)
  }
  return { digest: hash.digest('hex'), rows }
}

/** Held outside the database, signed by a key the database's writer does not have. */
export function takeCheckpoint(db: Database): Checkpoint {
  const body = digestOf(db)
  return { ...body, signature: signCanonical(DOMAIN, body, CHECKPOINT_KEY.privateKeyPem) }
}
export function matchesCheckpoint(db: Database, { signature, ...body }: Checkpoint): boolean {
  if (!verifyCanonical(DOMAIN, body, signature, CHECKPOINT_KEY.publicKeyPem)) return false
  const now = digestOf(db)
  return now.digest === body.digest && now.rows === body.rows
}

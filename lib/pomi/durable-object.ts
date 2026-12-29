/**
 * The SQLite side of `PomiStoreDO`: the statements that run inside the Durable
 * Object. Each method is synchronous, so nothing can interleave with it and it
 * is atomic. The approval rules stay in thread.ts, on the Worker's side.
 *
 * The base class is a parameter because `cloudflare:workers` exists only in
 * workerd. cloudflare/pages-worker.mjs supplies it; tests supply a stand-in.
 */

/** The part of Cloudflare's SqlStorage used here. */
export interface SqlStorage {
  exec(sql: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] }
}
type DurableState = { storage: { sql: SqlStorage } }

export type InboxRow = {
  slug: string
  agentId: string
  userId: string
  reachable: number
  agentName: string
  description: string | null
}
export type ThreadRow = { doc: string; version: number }

/** Newest threads first until about this many characters, so that one RPC reply stays under its 32 MiB limit. */
const MAX_LIST_CHARS = 8_000_000

const INBOX = 'slug, agent_id AS agentId, user_id AS userId, reachable, agent_name AS agentName, description'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pomi_inbox (
     slug TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
     reachable INTEGER NOT NULL DEFAULT 0, agent_name TEXT NOT NULL, description TEXT)`,
  'CREATE TABLE IF NOT EXISTS pomi_block (slug TEXT NOT NULL, caller TEXT NOT NULL, PRIMARY KEY (slug, caller))',
  `CREATE TABLE IF NOT EXISTS pomi_thread (
     id TEXT PRIMARY KEY, start_key TEXT NOT NULL UNIQUE, slug TEXT NOT NULL, user_id TEXT NOT NULL,
     caller TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, doc TEXT NOT NULL,
     updated_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS pomi_thread_owner ON pomi_thread (user_id, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS pomi_thread_open ON pomi_thread (slug, state)',
  'CREATE TABLE IF NOT EXISTS pomi_replay (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS pomi_replay_expiry ON pomi_replay (expires_at)',
  'CREATE TABLE IF NOT EXISTS pomi_ai_run (day TEXT PRIMARY KEY, runs INTEGER NOT NULL)',
]

// TypeScript requires `any[]` in a mixin's base constructor.
export function pomiStoreObject<Base extends new (...args: any[]) => object>(DurableObject: Base) {
  return class extends DurableObject {
    readonly #sql: SqlStorage

    constructor(...args: any[]) {
      super(...args)
      this.#sql = (args[0] as DurableState).storage.sql
      for (const statement of SCHEMA) this.#sql.exec(statement)
    }

    #rows<T>(sql: string, ...bindings: (string | number | null)[]) {
      return this.#sql.exec(sql, ...bindings).toArray() as T[]
    }

    inbox(slug: string): InboxRow | null {
      return this.#rows<InboxRow>(`SELECT ${INBOX} FROM pomi_inbox WHERE slug = ?`, slug)[0] ?? null
    }

    inboxesOf(userId: string): InboxRow[] {
      return this.#rows<InboxRow>(`SELECT ${INBOX} FROM pomi_inbox WHERE user_id = ?`, userId)
    }

    /**
     * Create or update an agent's inbox. Null when `slug` belongs to another
     * agent, or differs from the one this agent already has.
     */
    setInbox(input: {
      agentId: string
      userId: string
      reachable: boolean
      newSlug: string
      slug?: string
      agentName?: string
      description?: string
    }): InboxRow | null {
      const [current] = this.#rows<InboxRow>(`SELECT ${INBOX} FROM pomi_inbox WHERE agent_id = ?`, input.agentId)
      const slug = input.slug ?? current?.slug ?? input.newSlug
      if (current ? current.slug !== slug || current.userId !== input.userId : this.inbox(slug)) return null
      return this.#rows<InboxRow>(
        `INSERT INTO pomi_inbox (slug, agent_id, user_id, reachable, agent_name, description) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET
           reachable = excluded.reachable, agent_name = excluded.agent_name, description = excluded.description
         RETURNING ${INBOX}`,
        slug,
        input.agentId,
        input.userId,
        Number(input.reachable),
        input.agentName ?? current?.agentName ?? slug,
        input.description ?? current?.description ?? null,
      )[0]
    }

    isBlocked(slug: string, caller: string): boolean {
      return this.#rows('SELECT 1 FROM pomi_block WHERE slug = ? AND caller = ?', slug, caller).length > 0
    }

    block(slug: string, caller: string): void {
      this.#rows('INSERT INTO pomi_block (slug, caller) VALUES (?, ?) ON CONFLICT DO NOTHING', slug, caller)
    }

    countThreads(slug: string, states: string[], caller: string | null): number {
      const marks = states.map(() => '?').join(', ')
      return this.#rows<{ n: number }>(
        `SELECT count(*) AS n FROM pomi_thread WHERE slug = ? AND state IN (${marks}) AND caller = coalesce(?, caller)`,
        slug,
        ...states,
        caller,
      )[0].n
    }

    /** The stored document: this one, or the one the same start key created earlier. */
    createThread(input: {
      id: string
      startKey: string
      slug: string
      userId: string
      caller: string
      state: string
      doc: string
      at: number
    }): { doc: string; created: boolean } {
      const inserted = this.#rows(
        `INSERT INTO pomi_thread (id, start_key, slug, user_id, caller, state, doc, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (start_key) DO NOTHING RETURNING id`,
        input.id,
        input.startKey,
        input.slug,
        input.userId,
        input.caller,
        input.state,
        input.doc,
        input.at,
      )
      return inserted.length ? { doc: input.doc, created: true } : { doc: this.startedThread(input.startKey)!, created: false }
    }

    startedThread(startKey: string): string | null {
      return this.#rows<ThreadRow>('SELECT doc FROM pomi_thread WHERE start_key = ?', startKey)[0]?.doc ?? null
    }

    thread(id: string): ThreadRow | null {
      return this.#rows<ThreadRow>('SELECT doc, version FROM pomi_thread WHERE id = ?', id)[0] ?? null
    }

    threadsOf(userId: string): string[] {
      const ids = this.#rows<{ id: string; size: number }>(
        'SELECT id, length(doc) AS size FROM pomi_thread WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100',
        userId,
      )
      let total = 0
      return ids.filter(({ size }) => (total += size) <= MAX_LIST_CHARS).map(({ id }) => this.thread(id)!.doc)
    }

    /** Compare-and-swap. False when someone else wrote since `version`. */
    swapThread(input: { id: string; version: number; state: string; doc: string; at: number }): boolean {
      return (
        this.#rows(
          'UPDATE pomi_thread SET doc = ?, state = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ? RETURNING id',
          input.doc,
          input.state,
          input.at,
          input.id,
          input.version,
        ).length === 1
      )
    }

    /** True for the first use of a key. The insert is the check, so two concurrent uses cannot both win. */
    useOnce(key: string, expiresAtMs: number, nowMs: number): boolean {
      this.#rows('DELETE FROM pomi_replay WHERE key IN (SELECT key FROM pomi_replay WHERE expires_at <= ? LIMIT 100)', nowMs)
      return (
        this.#rows('INSERT INTO pomi_replay (key, expires_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key', key, expiresAtMs)
          .length === 1
      )
    }

    /** Count one model run on `day`. False, counting nothing, once `limit` runs are used. */
    reserveAiRun(day: string, limit: number): boolean {
      if (limit < 1) return false
      return (
        this.#rows(
          `INSERT INTO pomi_ai_run (day, runs) VALUES (?, 1)
           ON CONFLICT (day) DO UPDATE SET runs = runs + 1 WHERE runs < ? RETURNING runs`,
          day,
          limit,
        ).length === 1
      )
    }

    aiRunsOn(day: string): number {
      return this.#rows<{ runs: number }>('SELECT runs FROM pomi_ai_run WHERE day = ?', day)[0]?.runs ?? 0
    }
  }
}

export type PomiStoreObject = InstanceType<ReturnType<typeof pomiStoreObject>>

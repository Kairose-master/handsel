/**
 * Postgres storage for inboxes and held threads. Self-migrating, like
 * lib/a2a/tasks.ts. A thread is one JSON document behind a version number, so
 * the rules in thread.ts stay in one place and concurrent writers are resolved
 * by compare-and-swap.
 *
 * Opens the database on import, so it is only reached through storage.ts.
 */
import { eq } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { agent } from '@/lib/db/schema'
import { startKey, type Inbox, type PomiStore } from './store-types'
import { OPEN_STATES, type Thread } from './thread'

export type { Inbox, PomiStore } from './store-types'

// A flag, not a shared promise: a Worker may not await I/O another request began.
let migrated = false

/** The pool, once the tables exist. */
async function database() {
  if (!migrated) {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS pomi_inbox (
         slug text PRIMARY KEY,
         agent_id text NOT NULL UNIQUE,
         user_id text NOT NULL,
         reachable boolean NOT NULL DEFAULT false
       )`,
    )
    await pool.query(
      `CREATE TABLE IF NOT EXISTS pomi_block (slug text NOT NULL, caller text NOT NULL, PRIMARY KEY (slug, caller))`,
    )
    await pool.query(
      `CREATE TABLE IF NOT EXISTS pomi_thread (
         id text PRIMARY KEY,
         start_key text NOT NULL UNIQUE,
         slug text NOT NULL,
         user_id text NOT NULL,
         caller text NOT NULL,
         state text NOT NULL,
         version integer NOT NULL DEFAULT 0,
         doc jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    )
    await pool.query(`CREATE INDEX IF NOT EXISTS pomi_thread_owner ON pomi_thread (user_id, updated_at DESC)`)
    await pool.query(`CREATE INDEX IF NOT EXISTS pomi_thread_open ON pomi_thread (slug, state)`)
    migrated = true
  }
  return pool
}

const INBOX_COLUMNS = `slug, agent_id AS "agentId", user_id AS "userId", reachable`

export const postgresPomiStore: PomiStore = {
  hasAgents: true,
  async agentOf(inbox) {
    const [row] = await db.select({ name: agent.name, description: agent.description }).from(agent).where(eq(agent.id, inbox.agentId))
    return row ? { agentName: row.name, description: row.description } : null
  },
  async inbox(slug) {
    const { rows } = await (await database()).query<Inbox>(`SELECT ${INBOX_COLUMNS} FROM pomi_inbox WHERE slug = $1`, [slug])
    return rows[0] ?? null
  },
  async inboxesOf(userId) {
    const { rows } = await (await database()).query<Inbox>(`SELECT ${INBOX_COLUMNS} FROM pomi_inbox WHERE user_id = $1`, [userId])
    return rows
  },
  async setReachable({ agentId, userId, newSlug, reachable }) {
    const { rows } = await (await database()).query<Inbox>(
      `INSERT INTO pomi_inbox (slug, agent_id, user_id, reachable) VALUES ($1, $2, $3, $4)
       ON CONFLICT (agent_id) DO UPDATE SET user_id = EXCLUDED.user_id, reachable = EXCLUDED.reachable
       RETURNING ${INBOX_COLUMNS}`,
      [newSlug, agentId, userId, reachable],
    )
    return rows[0]
  },
  async isBlocked(slug, caller) {
    const { rows } = await (await database()).query(`SELECT 1 FROM pomi_block WHERE slug = $1 AND caller = $2`, [slug, caller])
    return rows.length > 0
  },
  async block(slug, caller) {
    await (await database()).query(`INSERT INTO pomi_block (slug, caller) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [slug, caller])
  },
  async openCount(slug, caller) {
    const { rows } = await (await database()).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pomi_thread WHERE slug = $1 AND state = ANY($2) AND ($3::text IS NULL OR caller = $3)`,
      [slug, [...OPEN_STATES], caller ?? null],
    )
    return rows[0].n
  },
  async create(thread) {
    const db = await database()
    const requestId = thread.turns[0].requestId ?? ''
    const { rowCount } = await db.query(
      `INSERT INTO pomi_thread (id, start_key, slug, user_id, caller, state, doc) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (start_key) DO NOTHING`,
      [thread.id, startKey(thread, requestId), thread.slug, thread.userId, thread.caller, thread.state, JSON.stringify(thread)],
    )
    if (rowCount) return { thread, created: true }
    const existing = await this.findStarted({ ...thread, requestId })
    if (!existing) throw new Error('Thread insert conflicted with nothing')
    return { thread: existing, created: false }
  },
  async findStarted({ requestId, ...thread }) {
    const { rows } = await (await database()).query<{ doc: Thread }>(`SELECT doc FROM pomi_thread WHERE start_key = $1`, [
      startKey(thread, requestId),
    ])
    return rows[0]?.doc ?? null
  },
  async get(id) {
    const { rows } = await (await database()).query<{ doc: Thread }>(`SELECT doc FROM pomi_thread WHERE id = $1`, [id])
    return rows[0]?.doc ?? null
  },
  async listFor(userId) {
    const { rows } = await (await database()).query<{ doc: Thread }>(
      `SELECT doc FROM pomi_thread WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100`,
      [userId],
    )
    return rows.map((r) => r.doc)
  },
  async update(id, step) {
    const db = await database()
    for (let attempt = 0; attempt < 8; attempt++) {
      const { rows } = await db.query<{ doc: Thread; version: number }>(`SELECT doc, version FROM pomi_thread WHERE id = $1`, [id])
      if (!rows[0]) return null
      const next = step(rows[0].doc)
      if (!next.ok || !next.changed) return next
      const { rowCount } = await db.query(
        `UPDATE pomi_thread SET doc = $3, state = $4, version = version + 1, updated_at = now() WHERE id = $1 AND version = $2`,
        [id, rows[0].version, JSON.stringify(next.thread), next.thread.state],
      )
      if (rowCount) return next
    }
    throw new Error('Thread is under too much contention')
  },
}

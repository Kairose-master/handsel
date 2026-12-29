/** `PomiStore` over the `PomiStoreDO` Durable Object (durable-object.ts). */
import type { InboxRow, PomiStoreObject } from './durable-object'
import { startKey, type Inbox, type PomiStore } from './store-types'
import { OPEN_STATES, type Thread } from './thread'

/** What a stub offers: every method of the object, asynchronously. */
export type DurablePomiStub = {
  [K in keyof PomiStoreObject]: PomiStoreObject[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never
}
/** The part of Cloudflare's DurableObjectNamespace used here. */
export interface DurablePomiNamespace {
  idFromName(name: string): unknown
  get(id: unknown): DurablePomiStub
}

/**
 * SQLite in a Durable Object refuses a value over 2 MB. Stop taking messages
 * before that, leaving room for the owner to answer or reject.
 */
const MAX_DOC_BYTES = 1_900_000

const toInbox = (row: InboxRow): Inbox => ({ ...row, reachable: row.reachable === 1 })

export function durablePomiStore(stub: DurablePomiStub): PomiStore {
  return {
    hasAgents: false,
    aiRuns: {
      reserve: async (day, limit) => stub.reserveAiRun(day, limit),
      used: async (day) => stub.aiRunsOn(day),
    },
    async agentOf({ agentName, slug, description }) {
      return { agentName: agentName ?? slug, description: description ?? null }
    },
    async inbox(slug) {
      const row = await stub.inbox(slug)
      return row && toInbox(row)
    },
    async inboxesOf(userId) {
      return (await stub.inboxesOf(userId)).map(toInbox)
    },
    async setReachable(input) {
      const row = await stub.setInbox(input)
      return row && toInbox(row)
    },
    isBlocked: async (slug, caller) => stub.isBlocked(slug, caller),
    block: async (slug, caller) => stub.block(slug, caller),
    openCount: async (slug, caller) => stub.countThreads(slug, [...OPEN_STATES], caller ?? null),
    async create(thread) {
      const { id, slug, userId, caller, state, updatedAt } = thread
      const stored = await stub.createThread({
        id, slug, userId, caller, state,
        startKey: startKey(thread, thread.turns[0].requestId ?? ''),
        doc: JSON.stringify(thread),
        at: updatedAt,
      })
      return { thread: JSON.parse(stored.doc) as Thread, created: stored.created }
    },
    async findStarted({ requestId, ...thread }) {
      const doc = await stub.startedThread(startKey(thread, requestId))
      return doc === null ? null : (JSON.parse(doc) as Thread)
    },
    async get(id) {
      const row = await stub.thread(id)
      return row && (JSON.parse(row.doc) as Thread)
    },
    async listFor(userId) {
      return (await stub.threadsOf(userId)).map((doc) => JSON.parse(doc) as Thread)
    },
    async update(id, step) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const row = await stub.thread(id)
        if (!row) return null
        const current = JSON.parse(row.doc) as Thread
        const next = step(current)
        if (!next.ok || !next.changed) return next
        const { state, updatedAt, revision } = next.thread
        const doc = JSON.stringify(next.thread)
        // Only a sender's message raises the revision.
        if (revision > current.revision && Buffer.byteLength(doc) > MAX_DOC_BYTES) return { ok: false, code: 'full' }
        if (await stub.swapThread({ id, version: row.version, state, doc, at: updatedAt })) return next
      }
      throw new Error('Thread is under too much contention')
    },
  }
}

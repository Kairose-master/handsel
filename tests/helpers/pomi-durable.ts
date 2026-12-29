/** PomiStoreDO's own statements on Node's SQLite, behind a stub that behaves like Durable Object RPC. */
import { DatabaseSync } from 'node:sqlite'
import { pomiStoreObject, type SqlStorage } from '@/lib/pomi/durable-object'
import type { DurablePomiNamespace, DurablePomiStub } from '@/lib/pomi/durable-store'

const StoreObject = pomiStoreObject(class {
  constructor(..._: unknown[]) {}
})

/** A namespace whose stubs copy values and answer later, as RPC does. */
export function durableNamespace(database = new DatabaseSync(':memory:')): DurablePomiNamespace {
  const sql: SqlStorage = {
    exec(text, ...bindings) {
      const rows = database.prepare(text).all(...bindings).map((r) => ({ ...r })) // runs now, as Cloudflare's does
      return { toArray: () => rows }
    },
  }
  const object = new StoreObject({ storage: { sql } }, {}) as unknown as Record<string, (...args: unknown[]) => unknown>
  const stub = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => structuredClone(object[method](...structuredClone(args))) })
  return { idFromName: (name) => name, get: () => stub as DurablePomiStub }
}

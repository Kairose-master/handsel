/** TrustStoreDO's own statements on in-memory SQLite, behind a stub that copies values and answers later, as RPC does. */
import { DatabaseSync } from 'node:sqlite'
import type { SqlStorage } from '@/lib/pomi/durable-object'
import { trustStoreObject } from '@/lib/trust/durable-object'
import type { DurableTrustNamespace, DurableTrustStub } from '@/lib/trust/durable-store'

const StoreObject = trustStoreObject(class {
  constructor(..._: unknown[]) {}
})

export function trustNamespace(database = new DatabaseSync(':memory:')): DurableTrustNamespace {
  const sql: SqlStorage = {
    exec(text, ...bindings) {
      const rows = database.prepare(text).all(...bindings).map((r) => ({ ...r }))
      return { toArray: () => rows }
    },
  }
  const object = new StoreObject({ storage: { sql } }, {}) as unknown as Record<string, (...args: unknown[]) => unknown>
  const stub = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => structuredClone(object[method](...structuredClone(args))) })
  return { idFromName: (name) => name, get: () => stub as DurableTrustStub }
}

const CONTEXT = Symbol.for('__cloudflare-context__')
const globals = globalThis as unknown as Record<symbol, unknown>
export const bindCloudflare = (env: Record<string, unknown>) => void (globals[CONTEXT] = { env })
export const unbindCloudflare = () => void delete globals[CONTEXT]

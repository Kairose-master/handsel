/**
 * Which storage this deployment has. Import-light on purpose: the Postgres
 * driver and the Durable Object client load only when chosen.
 *
 *   POMI_STORE bound          SQLite Durable Object (Cloudflare)
 *   else DATABASE_URL set     Postgres (Vercel, unchanged)
 *   else                      StorageUnavailable; callers answer 503
 *
 * The binding wins on purpose. The operator's inbox and held threads already
 * live in that object and nothing copies them out, so turning on DATABASE_URL
 * for accounts must not swap them for an empty Postgres. An object that fails
 * is an error, never a reason to read the other store.
 *
 * There is deliberately no in-memory fallback: a held request that vanishes
 * with its isolate, or a jti that is forgotten, is worse than a refusal.
 */
import type { DurablePomiNamespace, DurablePomiStub } from './durable-store'
import type { PomiStore } from './store-types'

export const STORE_BINDING = 'POMI_STORE'

export class StorageUnavailable extends Error {
  constructor() {
    super(`Pomi storage needs DATABASE_URL or the ${STORE_BINDING} Durable Object binding`)
  }
}

/**
 * A Cloudflare binding of the current request, or undefined elsewhere.
 *
 * Reads the global that OpenNext's `getCloudflareContext()` reads. Importing
 * that package would add to the Worker's startup cost, and its async mode
 * starts wrangler when run on plain Node.
 */
export function cloudflareBinding(name: string): unknown {
  const context = (globalThis as Record<symbol, unknown>)[Symbol.for('__cloudflare-context__')] as
    | { env?: Record<string, unknown> }
    | undefined
  return context?.env?.[name]
}

/**
 * This deployment's one object, or null without the binding. Preview and
 * production are different Workers, so the same name is a different object.
 */
export function durableStub(): DurablePomiStub | null {
  const namespace = cloudflareBinding(STORE_BINDING) as DurablePomiNamespace | undefined
  return typeof namespace?.idFromName === 'function' ? namespace.get(namespace.idFromName('pomi')) : null
}

/** Resolve per request: a Durable Object stub belongs to the request that made it. */
export async function pomiStore(): Promise<PomiStore> {
  const stub = durableStub()
  if (stub) return (await import('./durable-store')).durablePomiStore(stub)
  if (process.env.DATABASE_URL?.trim()) return (await import('./store')).postgresPomiStore
  throw new StorageUnavailable()
}

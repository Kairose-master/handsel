/**
 * Where this deployment keeps mandates, receipts and call graphs. Import-light
 * on purpose: the Postgres driver and the Durable Object client load only when
 * chosen.
 *
 *   TRUST_STORE bound         SQLite Durable Object (Cloudflare api and pages Workers)
 *   else DATABASE_URL set     Postgres (Vercel, unchanged)
 *   else                      TrustStorageUnavailable; callers answer 503
 *
 * The binding wins on purpose. Mandates, revocations, spend and used nonces
 * already live in that object and nothing copies them out, so an empty
 * Postgres must not take over when DATABASE_URL is turned on for accounts. An
 * object that fails is an error, never a reason to read the other store.
 *
 * There is deliberately no in-memory fallback: a revocation or a reserved
 * budget that vanishes with its isolate is worse than a refusal.
 */
import type { CallGraphStore } from '@/lib/callgraph/dag'
import type { HyperedgeStore } from '@/lib/callgraph/hypergraph'
import type { consentMandate, signedReceipt } from '@/lib/db/schema-trust'
import { cloudflareBinding } from '@/lib/pomi/storage'
import type { DurableTrustNamespace } from './durable-store'
import type { RequestEnvelope } from './envelope'
import type { SignedReceipt } from './receipts'

export const TRUST_BINDING = 'TRUST_STORE'

export type MandateRow = typeof consentMandate.$inferSelect
/** What a registration supplies. The store sets the rest. */
export type NewMandate = Omit<MandateRow, 'spentTodayMicroUsdc' | 'currency' | 'revokedAt' | 'createdAt'>
export type ReceiptRow = typeof signedReceipt.$inferSelect
export type Refusal = { status: number; code: string; reason: string }

export interface MandateFilter {
  issuerId?: string
  subjectId?: string
  parentMandateId?: string
  mandateType?: 'intent' | 'cart'
}

/** A mandate, then each ancestor up to the root. */
export interface MandateChain {
  chain: MandateRow[]
  /** False if a link is missing or the chain is longer than asked for. */
  complete: boolean
}

/**
 * Judges a registration from its parent chain (null if incomplete) and what
 * each member has spent today. May run more than once, so it must not have
 * side effects.
 */
export type Decide = (
  chain: MandateRow[] | null,
  spentToday: (mandate: MandateRow) => Promise<number>,
) => Promise<NewMandate | Refusal>

export interface MandateStore {
  /** Newest first. */
  list(filter: MandateFilter, limit: number): Promise<MandateRow[]>
  chain(id: string, max: number): Promise<MandateChain>
  /** Insert-if-absent. Null when the id is taken. */
  insert(mandate: NewMandate): Promise<MandateRow | null>
  /** Decide and insert as one step: nothing `decide` was shown can have changed by the time the row is written. */
  insertUnder(parentId: string, max: number, decide: Decide): Promise<MandateRow | Refusal | null>
  /** Null when absent or already revoked. */
  revoke(id: string): Promise<MandateRow | null>
}

export interface ReceiptStore {
  get(id: string): Promise<ReceiptRow | null>
  /** Insert-if-absent. False when the receipt id or the nonce is taken. */
  insert(receipt: Omit<ReceiptRow, 'createdAt'>): Promise<boolean>
}

/** What the MCP permission gate needs to know about a registered mandate. */
export interface GateMandate {
  issuerId: string
  mandateType: string
  publicKey: string
  signature: string
  revoked: boolean
  spentTodayMicroUsdc: number
}

export type ReceiptOwner = { callerId: string; mandateId?: string }

/** Durable facts a signature cannot carry, for lib/mcp/permission-gate.ts. */
export interface GateStore {
  /** Atomic check-and-record. True when the nonce had already been used. */
  claimNonce(envelope: RequestEnvelope, owner: ReceiptOwner): Promise<boolean>
  findMandate(mandateId: string): Promise<GateMandate | null>
  /** Atomically add to the mandate's spend. False if revoked meanwhile or over
   *  cap. `consent_mandates` records no date for its counter and nothing here
   *  resets it, so until something does, a "daily" cap acts as a lifetime cap:
   *  too strict, never too loose. */
  reserveSpend(mandateId: string, amountMicroUsdc: number, maxDailyMicroUsdc: number): Promise<boolean>
  /** Fills in the claimed nonce. A receipt that is already signed stays as it is. */
  saveReceipt(receipt: SignedReceipt, owner: ReceiptOwner): Promise<void>
}

export interface TrustStorage {
  mandates: MandateStore
  gate: GateStore
  receipts: ReceiptStore
  callGraph: CallGraphStore
  hyperedges: HyperedgeStore
}

export class TrustStorageUnavailable extends Error {
  constructor() {
    super(`Trust storage needs DATABASE_URL or the ${TRUST_BINDING} Durable Object binding`)
  }
}

/** Resolve per request: a Durable Object stub belongs to the request that made it. */
export async function trustStorage(): Promise<TrustStorage> {
  const namespace = cloudflareBinding(TRUST_BINDING) as DurableTrustNamespace | undefined
  if (typeof namespace?.idFromName === 'function') {
    // Preview and production are different Workers, so the same name is a different object.
    return (await import('./durable-store')).durableTrustStorage(namespace.get(namespace.idFromName('trust')))
  }
  if (process.env.DATABASE_URL?.trim()) return (await import('./postgres-store')).postgresTrustStorage
  throw new TrustStorageUnavailable()
}

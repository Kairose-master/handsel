/**
 * The SQLite side of `TrustStoreDO`: the statements that run inside the Durable
 * Object. Each method is synchronous, so nothing can interleave with it and it
 * is atomic. Signatures and mandate rules are checked on the Worker's side.
 *
 * The tables mirror lib/db/schema-trust.ts, with JSON as text and times as
 * epoch ms. The base class is a parameter because `cloudflare:workers` exists
 * only in workerd: cloudflare/api-worker.mjs supplies it, tests a stand-in.
 */
import type { SqlStorage } from '../pomi/durable-object'

type Value = string | number | null
type DurableState = { storage: { sql: SqlStorage } }

export type StoredMandate = {
  id: string
  mandateType: string
  issuerId: string
  subjectId: string
  parentMandateId: string | null
  scopeTools: string
  maxPerTxMicroUsdc: number
  maxDailyMicroUsdc: number
  spentTodayMicroUsdc: number
  currency: string
  signature: string
  publicKey: string
  issuedAt: number
  expiresAt: number
  revokedAt: number | null
  createdAt: number
}
export type StoredReceipt = {
  receiptId: string
  requestId: string
  target: string
  action: string
  reqHash: string
  nonce: string
  resultHash: string
  status: string
  mandateId: string | null
  callerId: string | null
  serverSignature: string
  serverPublicKey: string
  issuedAt: number
  createdAt: number
}
export type StoredEvent = {
  eventHash: string
  taskId: string
  eventType: string
  actorId: string
  parentHashes: string
  payloadHash: string
  receiptId: string | null
  ifcLabel: string
  metadata: string | null
  createdAt: number
}
export type StoredEdge = {
  edgeId: string
  taskId: string
  escrowAddress: string
  chainId: number
  mode: string
  requesterId: string
  workerId: string | null
  evaluatorId: string | null
  bountyMicroUsdc: number
  specHash: string
  status: string
  challengeWindowSec: number
  createdAt: number
  updatedAt: number
}
export type StoredChain = { chain: StoredMandate[]; complete: boolean }
/** `spent` is per chain member; `version` identifies everything a decision could have depended on. */
export type StoredBudget = StoredChain & { spent: number[]; version: string }
type EdgeState = Pick<StoredEdge, 'edgeId' | 'workerId' | 'evaluatorId' | 'status'>

const DAY_MS = 86_400_000

const MANDATE = `id, mandate_type AS mandateType, issuer_id AS issuerId, subject_id AS subjectId, parent_mandate_id AS parentMandateId,
  scope_tools AS scopeTools, max_per_tx_micro_usdc AS maxPerTxMicroUsdc, max_daily_micro_usdc AS maxDailyMicroUsdc,
  spent_today_micro_usdc AS spentTodayMicroUsdc, currency, signature, public_key AS publicKey, issued_at AS issuedAt,
  expires_at AS expiresAt, revoked_at AS revokedAt, created_at AS createdAt`
const RECEIPT = `receipt_id AS receiptId, request_id AS requestId, target, action, req_hash AS reqHash, nonce, result_hash AS resultHash,
  status, mandate_id AS mandateId, caller_id AS callerId, server_signature AS serverSignature, server_public_key AS serverPublicKey,
  issued_at AS issuedAt, created_at AS createdAt`
const EVENT = `event_hash AS eventHash, task_id AS taskId, event_type AS eventType, actor_id AS actorId, parent_hashes AS parentHashes,
  payload_hash AS payloadHash, receipt_id AS receiptId, ifc_label AS ifcLabel, metadata, created_at AS createdAt`
const EDGE = `edge_id AS edgeId, task_id AS taskId, escrow_address AS escrowAddress, chain_id AS chainId, mode, requester_id AS requesterId,
  worker_id AS workerId, evaluator_id AS evaluatorId, bounty_micro_usdc AS bountyMicroUsdc, spec_hash AS specHash, status,
  challenge_window_sec AS challengeWindowSec, created_at AS createdAt, updated_at AS updatedAt`

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS consent_mandates (
     id TEXT PRIMARY KEY, mandate_type TEXT NOT NULL CHECK (mandate_type IN ('intent', 'cart')),
     issuer_id TEXT NOT NULL, subject_id TEXT NOT NULL, parent_mandate_id TEXT, scope_tools TEXT NOT NULL,
     max_per_tx_micro_usdc INTEGER NOT NULL, max_daily_micro_usdc INTEGER NOT NULL,
     spent_today_micro_usdc INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USDC',
     signature TEXT NOT NULL, public_key TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
     revoked_at INTEGER, created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS consent_mandates_parent ON consent_mandates (parent_mandate_id)',
  'CREATE INDEX IF NOT EXISTS consent_mandates_created ON consent_mandates (created_at)',
  `CREATE TABLE IF NOT EXISTS signed_receipts (
     receipt_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL,
     req_hash TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, result_hash TEXT NOT NULL, status TEXT NOT NULL,
     mandate_id TEXT, caller_id TEXT, server_signature TEXT NOT NULL, server_public_key TEXT NOT NULL,
     issued_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS call_graph_events (
     event_hash TEXT PRIMARY KEY, task_id TEXT NOT NULL, event_type TEXT NOT NULL, actor_id TEXT NOT NULL,
     parent_hashes TEXT NOT NULL, payload_hash TEXT NOT NULL, receipt_id TEXT,
     ifc_label TEXT NOT NULL CHECK (ifc_label IN ('trusted_system', 'user_approved', 'untrusted_data')),
     metadata TEXT, created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS call_graph_events_task ON call_graph_events (task_id, created_at)',
  `CREATE TABLE IF NOT EXISTS escrow_hyperedges (
     edge_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, escrow_address TEXT NOT NULL, chain_id INTEGER NOT NULL,
     mode TEXT NOT NULL CHECK (mode IN ('hash_commit_reveal', 'independent_evaluator')),
     requester_id TEXT NOT NULL, worker_id TEXT, evaluator_id TEXT, bounty_micro_usdc INTEGER NOT NULL,
     spec_hash TEXT NOT NULL, status TEXT NOT NULL, challenge_window_sec INTEGER NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS escrow_hyperedges_task ON escrow_hyperedges (task_id, created_at)',
]

const FILTER_COLUMNS = {
  issuerId: 'issuer_id',
  subjectId: 'subject_id',
  parentMandateId: 'parent_mandate_id',
  mandateType: 'mandate_type',
} as const

// TypeScript requires `any[]` in a mixin's base constructor.
export function trustStoreObject<Base extends new (...args: any[]) => object>(DurableObject: Base) {
  return class extends DurableObject {
    readonly #sql: SqlStorage

    constructor(...args: any[]) {
      super(...args)
      this.#sql = (args[0] as DurableState).storage.sql
      for (const statement of SCHEMA) this.#sql.exec(statement)
    }

    #rows<T>(sql: string, ...bindings: Value[]) {
      return this.#sql.exec(sql, ...bindings).toArray() as T[]
    }

    // ── mandates ───────────────────────────────────────────────────────────

    mandates(filter: { [K in keyof typeof FILTER_COLUMNS]?: string }, limit: number): StoredMandate[] {
      const used = (Object.keys(FILTER_COLUMNS) as (keyof typeof FILTER_COLUMNS)[]).filter((k) => filter[k] !== undefined)
      const where = used.length ? `WHERE ${used.map((k) => `${FILTER_COLUMNS[k]} = ?`).join(' AND ')}` : ''
      return this.#rows<StoredMandate>(
        `SELECT ${MANDATE} FROM consent_mandates ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ...used.map((k) => filter[k]!),
        limit,
      )
    }

    mandateChain(id: string, max: number): StoredChain {
      const chain: StoredMandate[] = []
      for (let next: string | null = id; next !== null; ) {
        if (chain.length >= max) return { chain, complete: false }
        const [row]: StoredMandate[] = this.#rows<StoredMandate>(`SELECT ${MANDATE} FROM consent_mandates WHERE id = ?`, next)
        if (!row) return { chain, complete: false }
        chain.push(row)
        next = row.parentMandateId
      }
      return { chain, complete: true }
    }

    /**
     * The chain plus each member's spend: carts registered today (UTC) anywhere
     * under it, revoked ones included, and the row's own counter. Same rule as
     * `spentToday` in postgres-store.ts.
     */
    mandateBudget(id: string, max: number): StoredBudget {
      const { chain, complete } = this.mandateChain(id, max)
      const now = Date.now()
      const spent = chain.map(
        (mandate) =>
          this.#rows<{ total: number }>(
            `WITH RECURSIVE tree AS (
               SELECT id FROM consent_mandates WHERE id = ?
               UNION
               SELECT c.id FROM consent_mandates c JOIN tree t ON c.parent_mandate_id = t.id
             )
             SELECT coalesce(sum(m.max_per_tx_micro_usdc), 0) AS total
             FROM consent_mandates m JOIN tree USING (id) WHERE m.mandate_type = 'cart' AND m.created_at >= ?`,
            mandate.id,
            now - (now % DAY_MS),
          )[0].total + mandate.spentTodayMicroUsdc,
      )
      // Every other column of a registered mandate is immutable.
      return { chain, complete, spent, version: JSON.stringify([complete, chain.map((m, i) => [m.id, m.revokedAt, spent[i]])]) }
    }

    /**
     * Insert-if-absent; `row` is null when the id is taken. With `under`, only
     * while that budget still has the version the caller decided on.
     */
    insertMandate(
      mandate: Omit<StoredMandate, 'spentTodayMicroUsdc' | 'currency' | 'revokedAt' | 'createdAt'>,
      under?: { parentId: string; max: number; version: string },
    ): { changed: boolean; row: StoredMandate | null } {
      if (under && this.mandateBudget(under.parentId, under.max).version !== under.version) return { changed: true, row: null }
      const [row] = this.#rows<StoredMandate>(
        `INSERT INTO consent_mandates (id, mandate_type, issuer_id, subject_id, parent_mandate_id, scope_tools,
           max_per_tx_micro_usdc, max_daily_micro_usdc, signature, public_key, issued_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING ${MANDATE}`,
        mandate.id,
        mandate.mandateType,
        mandate.issuerId,
        mandate.subjectId,
        mandate.parentMandateId,
        mandate.scopeTools,
        mandate.maxPerTxMicroUsdc,
        mandate.maxDailyMicroUsdc,
        mandate.signature,
        mandate.publicKey,
        mandate.issuedAt,
        mandate.expiresAt,
        Date.now(),
      )
      return { changed: false, row: row ?? null }
    }

    revokeMandate(id: string): StoredMandate | null {
      return (
        this.#rows<StoredMandate>(
          `UPDATE consent_mandates SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING ${MANDATE}`,
          Date.now(),
          id,
        )[0] ?? null
      )
    }

    /** One conditional UPDATE, so neither a revocation nor another spend can slip in between. */
    reserveSpend(id: string, amount: number, maxDaily: number): boolean {
      if (!Number.isSafeInteger(amount) || amount < 0) return false
      return (
        this.#rows(
          `UPDATE consent_mandates SET spent_today_micro_usdc = spent_today_micro_usdc + ?
           WHERE id = ? AND revoked_at IS NULL AND spent_today_micro_usdc + ? <= ? RETURNING id`,
          amount,
          id,
          amount,
          maxDaily,
        ).length > 0
      )
    }

    // ── receipts ───────────────────────────────────────────────────────────

    receipt(id: string): StoredReceipt | null {
      return this.#rows<StoredReceipt>(`SELECT ${RECEIPT} FROM signed_receipts WHERE receipt_id = ?`, id)[0] ?? null
    }

    /** False when the id or the nonce is taken. */
    insertReceipt(r: Omit<StoredReceipt, 'createdAt'>): boolean {
      return (
        this.#rows(
          `INSERT INTO signed_receipts (receipt_id, request_id, target, action, req_hash, nonce, result_hash, status,
             mandate_id, caller_id, server_signature, server_public_key, issued_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING receipt_id`,
          r.receiptId,
          r.requestId,
          r.target,
          r.action,
          r.reqHash,
          r.nonce,
          r.resultHash,
          r.status,
          r.mandateId,
          r.callerId,
          r.serverSignature,
          r.serverPublicKey,
          r.issuedAt,
          Date.now(),
        ).length > 0
      )
    }

    /** Store a signed receipt, filling in its nonce's empty claim if there is one. False when that nonce already has a signed receipt. */
    saveReceipt(r: Omit<StoredReceipt, 'createdAt'>): boolean {
      return (
        this.#rows(
          `INSERT INTO signed_receipts (receipt_id, request_id, target, action, req_hash, nonce, result_hash, status,
             mandate_id, caller_id, server_signature, server_public_key, issued_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (nonce) DO UPDATE SET receipt_id = excluded.receipt_id, request_id = excluded.request_id,
             target = excluded.target, action = excluded.action, req_hash = excluded.req_hash, result_hash = excluded.result_hash,
             status = excluded.status, mandate_id = excluded.mandate_id, caller_id = excluded.caller_id,
             server_signature = excluded.server_signature, server_public_key = excluded.server_public_key, issued_at = excluded.issued_at
           WHERE signed_receipts.server_signature = '' RETURNING receipt_id`,
          r.receiptId,
          r.requestId,
          r.target,
          r.action,
          r.reqHash,
          r.nonce,
          r.resultHash,
          r.status,
          r.mandateId,
          r.callerId,
          r.serverSignature,
          r.serverPublicKey,
          r.issuedAt,
          Date.now(),
        ).length > 0
      )
    }

    // ── call graph ─────────────────────────────────────────────────────────

    event(taskId: string, eventHash: string): StoredEvent | null {
      return this.#rows<StoredEvent>(`SELECT ${EVENT} FROM call_graph_events WHERE event_hash = ? AND task_id = ?`, eventHash, taskId)[0] ?? null
    }

    /** One event per lookup: SQLite in a Durable Object allows 100 bound values per statement. */
    events(taskId: string, eventHashes: string[]): StoredEvent[] {
      return [...new Set(eventHashes)].flatMap((hash) => this.event(taskId, hash) ?? [])
    }

    eventsOf(taskId: string): StoredEvent[] {
      return this.#rows<StoredEvent>(`SELECT ${EVENT} FROM call_graph_events WHERE task_id = ? ORDER BY created_at, event_hash`, taskId)
    }

    /** Newest first. */
    recentEvents(taskId: string, limit: number): StoredEvent[] {
      return this.#rows<StoredEvent>(
        `SELECT ${EVENT} FROM call_graph_events WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        taskId,
        limit,
      )
    }

    insertEvent(e: StoredEvent): boolean {
      return (
        this.#rows(
          `INSERT INTO call_graph_events (event_hash, task_id, event_type, actor_id, parent_hashes, payload_hash,
             receipt_id, ifc_label, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_hash) DO NOTHING RETURNING event_hash`,
          e.eventHash,
          e.taskId,
          e.eventType,
          e.actorId,
          e.parentHashes,
          e.payloadHash,
          e.receiptId,
          e.ifcLabel,
          e.metadata,
          e.createdAt,
        ).length > 0
      )
    }

    // ── escrow hyperedges ──────────────────────────────────────────────────

    edge(edgeId: string): StoredEdge | null {
      return this.#rows<StoredEdge>(`SELECT ${EDGE} FROM escrow_hyperedges WHERE edge_id = ?`, edgeId)[0] ?? null
    }

    edgesOf(taskId: string): StoredEdge[] {
      return this.#rows<StoredEdge>(`SELECT ${EDGE} FROM escrow_hyperedges WHERE task_id = ? ORDER BY created_at, edge_id`, taskId)
    }

    insertEdge(e: StoredEdge): boolean {
      return (
        this.#rows(
          `INSERT INTO escrow_hyperedges (edge_id, task_id, escrow_address, chain_id, mode, requester_id, worker_id,
             evaluator_id, bounty_micro_usdc, spec_hash, status, challenge_window_sec, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (edge_id) DO NOTHING RETURNING edge_id`,
          e.edgeId,
          e.taskId,
          e.escrowAddress,
          e.chainId,
          e.mode,
          e.requesterId,
          e.workerId,
          e.evaluatorId,
          e.bountyMicroUsdc,
          e.specHash,
          e.status,
          e.challengeWindowSec,
          e.createdAt,
          e.updatedAt,
        ).length > 0
      )
    }

    /** Compare-and-swap. False when parties or status changed since `previous`. */
    replaceEdge(previous: EdgeState, next: EdgeState & { updatedAt: number }): boolean {
      return (
        this.#rows(
          `UPDATE escrow_hyperedges SET worker_id = ?, evaluator_id = ?, status = ?, updated_at = ?
           WHERE edge_id = ? AND status = ? AND worker_id IS ? AND evaluator_id IS ? RETURNING edge_id`,
          next.workerId,
          next.evaluatorId,
          next.status,
          next.updatedAt,
          previous.edgeId,
          previous.status,
          previous.workerId,
          previous.evaluatorId,
        ).length > 0
      )
    }

    removeEdge(edgeId: string): boolean {
      return this.#rows('DELETE FROM escrow_hyperedges WHERE edge_id = ? RETURNING edge_id', edgeId).length > 0
    }
  }
}

export type TrustStoreObject = InstanceType<ReturnType<typeof trustStoreObject>>

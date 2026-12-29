import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, boolean, integer, bigint, jsonb, check } from 'drizzle-orm/pg-core'

/**
 * Trust Stack tables — the durable side of stateless APP2APP trust.
 *
 * No server holds consent, replay, or verification state in memory: it lives in
 * signed artifacts and in these rows. Purely additive; nothing here references
 * or alters a table in schema.ts, and ids that point elsewhere (taskId,
 * receiptId, mandateId) are plain text, as they are throughout schema.ts.
 *
 * Created by scripts/migrations/20261229_trust_stack.sql. Keep the two in sync;
 * tests/trust-schema.test.ts compares them column by column.
 *
 * Amounts are integer micro-USDC (1 USDC = 1_000_000) in bigint columns, because
 * int4 tops out near $2,147. `mode: 'number'` is exact up to 2^53, about
 * $9 billion.
 */

/** Information-flow-control lattice, most to least trusted. */
export const IFC_LABELS = ['trusted_system', 'user_approved', 'untrusted_data'] as const
export type IfcLabel = (typeof IFC_LABELS)[number]

/** Signed AP2-style spending consent. A child mandate names its parent so a
 *  verifier can check that it only ever narrows the parent's authority. */
export const consentMandate = pgTable(
  'consent_mandates',
  {
    id: text('id').primaryKey(),
    mandateType: text('mandate_type', { enum: ['intent', 'cart'] }).notNull(),
    issuerId: text('issuer_id').notNull(),
    subjectId: text('subject_id').notNull(),
    parentMandateId: text('parent_mandate_id'), // null = root mandate
    scopeTools: jsonb('scope_tools').$type<string[]>().notNull(),
    maxPerTxMicroUsdc: bigint('max_per_tx_micro_usdc', { mode: 'number' }).notNull(),
    maxDailyMicroUsdc: bigint('max_daily_micro_usdc', { mode: 'number' }).notNull(),
    spentTodayMicroUsdc: bigint('spent_today_micro_usdc', { mode: 'number' }).notNull().default(0),
    currency: text('currency').notNull().default('USDC'),
    signature: text('signature').notNull(),
    publicKey: text('public_key').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }), // null = not revoked
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('consent_mandates_mandate_type_check', sql`${t.mandateType} IN ('intent', 'cart')`)],
)

/** Ed25519 server receipts. The unique nonce is the replay guard: a second
 *  insert fails in the database, whichever server instance receives it. */
export const signedReceipt = pgTable('signed_receipts', {
  receiptId: text('receipt_id').primaryKey(),
  requestId: text('request_id').notNull(),
  target: text('target').notNull(),
  action: text('action').notNull(),
  reqHash: text('req_hash').notNull(),
  nonce: text('nonce').notNull().unique('signed_receipts_nonce_unique'),
  resultHash: text('result_hash').notNull(),
  status: text('status').notNull(),
  mandateId: text('mandate_id'),
  callerId: text('caller_id'),
  serverSignature: text('server_signature').notNull(),
  serverPublicKey: text('server_public_key').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Causal Merkle DAG node. The key is the event's own SHA-256, so an identical
 *  event cannot be recorded twice. Append-only by convention. */
export const callGraphEvent = pgTable(
  'call_graph_events',
  {
    eventHash: text('event_hash').primaryKey(),
    taskId: text('task_id').notNull(),
    eventType: text('event_type').notNull(),
    actorId: text('actor_id').notNull(),
    parentHashes: jsonb('parent_hashes').$type<string[]>().notNull(), // [] = root event
    payloadHash: text('payload_hash').notNull(),
    receiptId: text('receipt_id'),
    ifcLabel: text('ifc_label', { enum: IFC_LABELS }).notNull(), // no default: the writer must classify
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('call_graph_events_ifc_label_check', sql`${t.ifcLabel} IN ('trusted_system', 'user_approved', 'untrusted_data')`),
  ],
)

/** Typed hyperedge joining requester, worker, and evaluator around one escrow. */
export const escrowHyperedge = pgTable(
  'escrow_hyperedges',
  {
    edgeId: text('edge_id').primaryKey(),
    taskId: text('task_id').notNull(),
    escrowAddress: text('escrow_address').notNull(),
    chainId: integer('chain_id').notNull(),
    mode: text('mode', { enum: ['hash_commit_reveal', 'independent_evaluator'] }).notNull(),
    requesterId: text('requester_id').notNull(),
    workerId: text('worker_id'),
    evaluatorId: text('evaluator_id'),
    bountyMicroUsdc: bigint('bounty_micro_usdc', { mode: 'number' }).notNull(),
    specHash: text('spec_hash').notNull(),
    status: text('status').notNull(),
    challengeWindowSec: integer('challenge_window_sec').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('escrow_hyperedges_mode_check', sql`${t.mode} IN ('hash_commit_reveal', 'independent_evaluator')`)],
)

/** Signed verdict from an independent evaluator. */
export const evaluatorVerdict = pgTable(
  'evaluator_verdicts',
  {
    verdictId: text('verdict_id').primaryKey(),
    taskId: text('task_id').notNull(),
    evaluatorId: text('evaluator_id').notNull(),
    // null = indeterminate. Release funds only on `passed === true`; null is not a pass.
    passed: boolean('passed'),
    score: integer('score'),
    rationaleHash: text('rationale_hash').notNull(),
    signature: text('signature').notNull(),
    targetProtocol: text('target_protocol', { enum: ['erc8195', 'handsel-v2'] }).notNull(),
    receiptId: text('receipt_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('evaluator_verdicts_target_protocol_check', sql`${t.targetProtocol} IN ('erc8195', 'handsel-v2')`)],
)

/** Optional link from a task to external Engram memory, untrusted by default. */
export const engramLink = pgTable(
  'engram_links',
  {
    linkId: text('link_id').primaryKey(),
    taskId: text('task_id').notNull(),
    engramUri: text('engram_uri').notNull(),
    contentHash: text('content_hash').notNull(),
    ifcLabel: text('ifc_label', { enum: IFC_LABELS }).notNull().default('untrusted_data'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('engram_links_ifc_label_check', sql`${t.ifcLabel} IN ('trusted_system', 'user_approved', 'untrusted_data')`),
  ],
)

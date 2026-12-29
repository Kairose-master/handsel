/** `TrustStorage` over Postgres. Requires scripts/migrations/20261229_trust_stack.sql. */
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { postgresCallGraphStore } from '@/lib/callgraph/dag'
import { postgresHyperedgeStore } from '@/lib/callgraph/hypergraph'
import { db } from '@/lib/db'
import { consentMandate, signedReceipt } from '@/lib/db/schema-trust'
import { postgresTrustStore } from './postgres-gate'
import type { MandateChain, MandateRow, MandateStore, NewMandate, ReceiptStore, TrustStorage } from './storage'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function readChain(id: string, max: number, read: (id: string) => PromiseLike<MandateRow[]>): Promise<MandateChain> {
  const chain: MandateRow[] = []
  for (let next: string | null = id; next !== null; ) {
    if (chain.length >= max) return { chain, complete: false }
    const [row]: MandateRow[] = await read(next)
    if (!row) return { chain, complete: false }
    chain.push(row)
    next = row.parentMandateId
  }
  return { chain, complete: true }
}

/**
 * Carts registered today (UTC) anywhere under this mandate, plus the row's own
 * counter. That counter carries no date and nothing here writes it; adding it
 * means a writer that does use it can only reduce the budget. A revoked cart
 * still counts, since it may already have been paid.
 */
async function spentToday(tx: Tx, mandate: MandateRow): Promise<number> {
  const { rows } = await tx.execute<{ total: string }>(sql`
    WITH RECURSIVE tree AS (
      SELECT id FROM consent_mandates WHERE id = ${mandate.id}
      UNION
      SELECT c.id FROM consent_mandates c JOIN tree t ON c.parent_mandate_id = t.id
    )
    SELECT COALESCE(SUM(m.max_per_tx_micro_usdc), 0)::text AS total
    FROM consent_mandates m JOIN tree USING (id)
    WHERE m.mandate_type = 'cart'
      AND m.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`)
  return Number(rows[0]?.total ?? NaN) + mandate.spentTodayMicroUsdc
}

async function insert(target: Pick<Tx, 'insert'>, values: NewMandate): Promise<MandateRow | null> {
  const [row] = await target.insert(consentMandate).values(values).onConflictDoNothing().returning()
  return row ?? null
}

const mandates: MandateStore = {
  async list(filter, limit) {
    const filters = (['issuerId', 'subjectId', 'parentMandateId', 'mandateType'] as const).flatMap((k) =>
      filter[k] === undefined ? [] : [eq(consentMandate[k], filter[k])],
    )
    return db.select().from(consentMandate).where(and(...filters)).orderBy(desc(consentMandate.createdAt)).limit(limit)
  },
  chain: (id, max) => readChain(id, max, (next) => db.select().from(consentMandate).where(eq(consentMandate.id, next))),
  insert: (mandate) => insert(db, mandate),
  insertUnder: (parentId, max, decide) =>
    db.transaction(async (tx) => {
      // Locked from the parent up to the root, until commit: concurrent carts
      // cannot both see the same remaining budget, nor race a revocation.
      const { chain, complete } = await readChain(parentId, max, (next) =>
        tx.select().from(consentMandate).where(eq(consentMandate.id, next)).for('update'),
      )
      const decision = await decide(complete ? chain : null, (mandate) => spentToday(tx, mandate))
      return 'code' in decision ? decision : insert(tx, decision)
    }),
  async revoke(id) {
    const [row] = await db
      .update(consentMandate)
      .set({ revokedAt: new Date() })
      .where(and(eq(consentMandate.id, id), isNull(consentMandate.revokedAt)))
      .returning()
    return row ?? null
  },
}

const receipts: ReceiptStore = {
  async get(id) {
    const [row] = await db.select().from(signedReceipt).where(eq(signedReceipt.receiptId, id))
    return row ?? null
  },
  async insert(receipt) {
    const rows = await db.insert(signedReceipt).values(receipt).onConflictDoNothing().returning({ id: signedReceipt.receiptId })
    return rows.length > 0
  },
}

export const postgresTrustStorage: TrustStorage = {
  mandates,
  gate: postgresTrustStore,
  receipts,
  callGraph: postgresCallGraphStore,
  hyperedges: postgresHyperedgeStore,
}

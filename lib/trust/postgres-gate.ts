/** The MCP permission gate's records in Postgres. The driver loads on first use. */
import { randomUUID } from 'node:crypto'
import type { GateStore } from './storage'

/** `signed_receipts.nonce` is unique, which makes that table the nonce ledger.
 *  A claimed nonce is a row with an empty signature until its receipt lands. */
export const postgresTrustStore: GateStore = {
  async claimNonce(e, owner) {
    const { db } = await import('@/lib/db')
    const { signedReceipt } = await import('@/lib/db/schema-trust')
    const claimed = await db
      .insert(signedReceipt)
      .values({
        receiptId: randomUUID(),
        requestId: e.requestId,
        target: e.target,
        action: e.action,
        reqHash: e.reqHash,
        nonce: e.nonce,
        resultHash: '',
        status: 'indeterminate',
        mandateId: owner.mandateId ?? null,
        callerId: owner.callerId,
        serverSignature: '',
        serverPublicKey: '',
        issuedAt: new Date(),
      })
      .onConflictDoNothing({ target: signedReceipt.nonce })
      .returning({ nonce: signedReceipt.nonce })
    return claimed.length === 0
  },

  async findMandate(mandateId) {
    const { db } = await import('@/lib/db')
    const { consentMandate } = await import('@/lib/db/schema-trust')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select().from(consentMandate).where(eq(consentMandate.id, mandateId))
    return row ? { ...row, revoked: row.revokedAt !== null } : null
  },

  async reserveSpend(mandateId, amount, maxDaily) {
    const { db } = await import('@/lib/db')
    const { consentMandate: m } = await import('@/lib/db/schema-trust')
    const { and, eq, isNull, sql } = await import('drizzle-orm')
    const reserved = await db
      .update(m)
      .set({ spentTodayMicroUsdc: sql`${m.spentTodayMicroUsdc} + ${amount}` })
      .where(and(eq(m.id, mandateId), isNull(m.revokedAt), sql`${m.spentTodayMicroUsdc} + ${amount} <= ${maxDaily}`))
      .returning({ id: m.id })
    return reserved.length === 1
  },

  async saveReceipt(r, owner) {
    const { db } = await import('@/lib/db')
    const { signedReceipt } = await import('@/lib/db/schema-trust')
    const { eq } = await import('drizzle-orm')
    const row = { ...r, issuedAt: new Date(r.issuedAt), mandateId: owner.mandateId ?? null, callerId: owner.callerId }
    // Only an empty claim can be filled in; a signed receipt is never rewritten.
    await db
      .insert(signedReceipt)
      .values(row)
      .onConflictDoUpdate({ target: signedReceipt.nonce, set: row, setWhere: eq(signedReceipt.serverSignature, '') })
  },
}

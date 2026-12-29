import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { signedReceipt } from '@/lib/db/schema-trust'
import { verifyReceipt, type ReceiptStatus, type SignedReceipt } from '@/lib/trust/receipts'

const HEADERS = { 'Cache-Control': 'no-store' }

/**
 * GET /api/receipts/:id — a stored receipt, exactly as it was signed, so the
 * caller can verify it without trusting this server. Public. A row that no
 * longer matches its signature is withheld, not served as evidence.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  let row: typeof signedReceipt.$inferSelect | undefined
  try {
    ;[row] = await db.select().from(signedReceipt).where(eq(signedReceipt.receiptId, id))
  } catch (error) {
    console.error('[receipts] read failed', error)
    return Response.json({ error: 'Receipt store unavailable' }, { status: 503, headers: HEADERS })
  }
  if (!row) return Response.json({ error: 'Receipt not found' }, { status: 404, headers: HEADERS })

  const receipt: SignedReceipt = {
    receiptId: row.receiptId,
    requestId: row.requestId,
    target: row.target,
    action: row.action,
    reqHash: row.reqHash,
    nonce: row.nonce,
    resultHash: row.resultHash,
    status: row.status as ReceiptStatus,
    issuedAt: row.issuedAt.getTime(),
    serverSignature: row.serverSignature,
    serverPublicKey: row.serverPublicKey,
  }
  const check = verifyReceipt(receipt)
  if (!check.valid) {
    console.error('[receipts] stored receipt does not verify', id, check.code)
    return Response.json({ error: 'Stored receipt does not verify', code: check.code }, { status: 500, headers: HEADERS })
  }
  return Response.json({ receipt }, { headers: HEADERS })
}

import { clientIp, rateLimited } from '@/lib/rate-limit'
import { isKeyIn, isNonEmptyString, isRecord } from '@/lib/trust/envelope'
import { receiptPublicKey, verifyReceipt, type ReceiptPublicKey, type SignedReceipt } from '@/lib/trust/receipts'

const MAX_BODY_BYTES = 64 * 1024
const HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' }
const BODY_FIELDS = ['receipt', 'expectedRequest', 'trustedServerKeys', 'maxAgeMs']
const REQUEST_FIELDS = ['requestId', 'reqHash', 'nonce']

const refuse = (status: number, code: string, reason: string) =>
  Response.json({ valid: false, code, reason }, { status, headers: HEADERS })

/**
 * POST /api/receipts/verify — check a signed receipt. Public and stateless: no
 * database, no session, nothing remembered.
 *
 * Body: `{ receipt, expectedRequest?: { requestId, reqHash, nonce },
 * trustedServerKeys?: [PEM], maxAgeMs? }`.
 *
 * 200 only when every check asked for passed; an invalid receipt is 422. Read
 * the flags: without `expectedRequest`, `correlated` is false and the receipt
 * may answer someone else's request; while `signerPinned` is false anyone may
 * have signed it.
 *
 * Without `trustedServerKeys`, a receipt signed by this deployment's published
 * key (/.well-known/receipt-keys.json) is pinned to it, and `verifiedBy` names
 * the key. Any other signer is still checked, and reported as not pinned.
 */
export async function POST(request: Request) {
  // Abuse damping only; no trust decision depends on this in-memory counter.
  if (rateLimited(clientIp(request), { bucket: 'receipt-verify', windowMs: 60_000, max: 120 })) {
    return refuse(429, 'rate_limited', 'too many requests')
  }
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return refuse(413, 'too_large', 'request body is too large')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return refuse(400, 'malformed', 'request body is not JSON')
  }

  // A misspelled option would silently skip the check it names, so refuse it.
  if (!isRecord(body)) return refuse(400, 'malformed', 'request body must be an object')
  const unknown = Object.keys(body).find((k) => !BODY_FIELDS.includes(k))
  if (unknown !== undefined) return refuse(400, 'malformed', `unknown field "${unknown}"`)
  const { receipt, expectedRequest, trustedServerKeys, maxAgeMs } = body
  if (
    expectedRequest !== undefined &&
    (!isRecord(expectedRequest) || !Object.keys(expectedRequest).length || Object.keys(expectedRequest).some((k) => !REQUEST_FIELDS.includes(k)))
  ) {
    return refuse(400, 'malformed', `expectedRequest takes ${REQUEST_FIELDS.join(', ')}`)
  }
  if (trustedServerKeys !== undefined && !(Array.isArray(trustedServerKeys) && trustedServerKeys.every(isNonEmptyString))) {
    return refuse(400, 'malformed', 'trustedServerKeys must be an array of PEM strings')
  }
  if (maxAgeMs !== undefined && !(typeof maxAgeMs === 'number' && maxAgeMs >= 0)) {
    return refuse(400, 'malformed', 'maxAgeMs must be a non-negative number')
  }

  const own = trustedServerKeys === undefined ? ownKeyBehind(receipt) : null
  const result = verifyReceipt(receipt as SignedReceipt, expectedRequest, { trustedServerKeys: own ? [own.pem] : trustedServerKeys, maxAgeMs })
  const verifiedBy = own && result.valid ? { source: 'deployment', kid: own.kid, alg: own.alg, pem: own.pem } : undefined
  return Response.json({ ...result, verifiedBy }, { status: result.valid ? 200 : 422, headers: HEADERS })
}

/** This deployment's key, if the receipt names it as its signer. */
function ownKeyBehind(receipt: unknown): ReceiptPublicKey | null {
  if (!isRecord(receipt) || !isNonEmptyString(receipt.serverPublicKey)) return null
  try {
    const own = receiptPublicKey()
    return own && isKeyIn(receipt.serverPublicKey, [own.pem]) ? own : null
  } catch (error) {
    // Pins nothing, and `signerPinned: false` says so.
    console.error('[receipts] own key unavailable:', error instanceof Error ? error.message : 'unknown')
    return null
  }
}

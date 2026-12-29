import { clientIp, rateLimited } from '@/lib/rate-limit'
import { isNonEmptyString, isRecord } from '@/lib/trust/envelope'
import { verifyReceipt, type SignedReceipt } from '@/lib/trust/receipts'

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
 * may answer someone else's request; without `trustedServerKeys`,
 * `signerPinned` is false and anyone may have signed it.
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

  const result = verifyReceipt(receipt as SignedReceipt, expectedRequest, { trustedServerKeys, maxAgeMs })
  return Response.json(result, { status: result.valid ? 200 : 422, headers: HEADERS })
}

import { describeError } from '@/lib/db/describe-error'
import { clientIp, rateLimited } from '@/lib/rate-limit'
import { isKeyIn, isRecord, verifyEnvelope, type RequestEnvelope } from '@/lib/trust/envelope'
import { emitMandateEvent } from '@/lib/trust/mandate-events'
import { trustStorage, type MandateRow as Row } from '@/lib/trust/storage'

const MAX_BODY_BYTES = 16 * 1024
const MAX_CHAIN = 9 // a cart under the deepest delegation POST accepts
const HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' }

type Context = { params: Promise<{ id: string }> }

const refuse = (status: number, code: string, error: string) => Response.json({ error, code }, { status, headers: HEADERS })

function view({ spentTodayMicroUsdc: _counter, ...row }: Row) {
  return row
}

/**
 * GET /api/mandates/:id — the registered record. Public. `status` accounts for
 * every ancestor: revoking a mandate ends everything delegated from it. It does
 * not say how much budget is left.
 */
export async function GET(_request: Request, { params }: Context) {
  const { id } = await params
  try {
    const { mandates } = await trustStorage()
    const { chain, complete } = await mandates.chain(id, MAX_CHAIN)
    if (chain.length === 0) return refuse(404, 'not_found', 'Mandate not found')
    const status = chain.some((m) => m.revokedAt)
      ? 'revoked'
      : chain.some((m) => m.expiresAt.getTime() <= Date.now())
        ? 'expired'
        : complete
          ? 'active'
          : 'indeterminate'
    return Response.json({ mandate: view(chain[0]), status }, { headers: HEADERS })
  } catch (error) {
    console.error('[mandates] read failed', describeError(error))
    return refuse(503, 'unavailable', 'Mandate store unavailable')
  }
}

/**
 * DELETE or PATCH /api/mandates/:id — revoke, permanently. The row is kept.
 *
 * Body: `{ envelope }`, a request envelope with target `mandates/<id>`, action
 * `mandate.revoke` and payload `{ mandateId: <id> }`, signed by the key that
 * signed this mandate or any mandate above it.
 *
 * Needs no nonce store: a revocation applies once, so a replay gets 409.
 */
async function revoke(request: Request, { params }: Context) {
  // Abuse damping only; no trust decision depends on this in-memory counter.
  if (rateLimited(clientIp(request), { bucket: 'mandate-revoke', windowMs: 60_000, max: 60 })) {
    return refuse(429, 'rate_limited', 'Too many requests')
  }
  const { id } = await params
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return refuse(413, 'too_large', 'Request body is too large')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return refuse(400, 'malformed', 'Request body is not JSON')
  }
  if (!isRecord(body) || !isRecord(body.envelope)) return refuse(400, 'malformed', 'Body must be { envelope }')

  try {
    const { mandates } = await trustStorage()
    const { chain } = await mandates.chain(id, MAX_CHAIN)
    if (chain.length === 0) return refuse(404, 'not_found', 'Mandate not found')
    const envelope = body.envelope as unknown as RequestEnvelope
    const check = await verifyEnvelope(envelope, { mandateId: id }, {
      trustedPublicKeys: chain.map((m) => m.publicKey),
      expectedTarget: `mandates/${id}`,
      expectedAction: 'mandate.revoke',
    })
    if (!check.valid) return refuse(check.code === 'malformed' ? 400 : check.code === 'untrusted_signer' ? 403 : 401, check.code, check.reason)

    const row = await mandates.revoke(id)
    if (!row) return refuse(409, 'already_revoked', 'Mandate is already revoked')
    // `callerId` is only a claim; the key says whose authority revoked it.
    const revoker = chain.find((m) => isKeyIn(envelope.publicKey, [m.publicKey])) ?? row
    await emitMandateEvent('mandate.revoked', row, revoker.issuerId)
    return Response.json({ mandate: view(row), status: 'revoked' }, { headers: HEADERS })
  } catch (error) {
    console.error('[mandates] revoke failed', describeError(error))
    return refuse(503, 'unavailable', 'Mandate store unavailable')
  }
}

export { revoke as DELETE, revoke as PATCH }

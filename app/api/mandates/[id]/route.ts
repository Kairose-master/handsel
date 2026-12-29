import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { consentMandate } from '@/lib/db/schema-trust'
import { clientIp, rateLimited } from '@/lib/rate-limit'
import { isRecord, verifyEnvelope, type RequestEnvelope } from '@/lib/trust/envelope'

const MAX_BODY_BYTES = 16 * 1024
const MAX_CHAIN = 9 // a cart under the deepest delegation POST accepts
const HEADERS = { 'Cache-Control': 'no-store' }

type Row = typeof consentMandate.$inferSelect
type Context = { params: Promise<{ id: string }> }

const refuse = (status: number, code: string, error: string) => Response.json({ error, code }, { status, headers: HEADERS })

function view({ spentTodayMicroUsdc: _counter, ...row }: Row) {
  return row
}

/** The mandate, then each ancestor. `complete` is false if a link is missing. */
async function readChain(id: string): Promise<{ chain: Row[]; complete: boolean }> {
  const chain: Row[] = []
  for (let next: string | null = id; next !== null; ) {
    if (chain.length >= MAX_CHAIN) return { chain, complete: false }
    const [row]: Row[] = await db.select().from(consentMandate).where(eq(consentMandate.id, next))
    if (!row) return { chain, complete: false }
    chain.push(row)
    next = row.parentMandateId
  }
  return { chain, complete: true }
}

/**
 * GET /api/mandates/:id — the registered record. Public. `status` accounts for
 * every ancestor: revoking a mandate ends everything delegated from it. It does
 * not say how much budget is left.
 */
export async function GET(_request: Request, { params }: Context) {
  const { id } = await params
  try {
    const { chain, complete } = await readChain(id)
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
    console.error('[mandates] read failed', error)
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
    const { chain } = await readChain(id)
    if (chain.length === 0) return refuse(404, 'not_found', 'Mandate not found')
    const check = await verifyEnvelope(body.envelope as unknown as RequestEnvelope, { mandateId: id }, {
      trustedPublicKeys: chain.map((m) => m.publicKey),
      expectedTarget: `mandates/${id}`,
      expectedAction: 'mandate.revoke',
    })
    if (!check.valid) return refuse(check.code === 'malformed' ? 400 : check.code === 'untrusted_signer' ? 403 : 401, check.code, check.reason)

    const [row] = await db
      .update(consentMandate)
      .set({ revokedAt: new Date() })
      .where(and(eq(consentMandate.id, id), isNull(consentMandate.revokedAt)))
      .returning()
    if (!row) return refuse(409, 'already_revoked', 'Mandate is already revoked')
    return Response.json({ mandate: view(row), status: 'revoked' }, { headers: HEADERS })
  } catch (error) {
    console.error('[mandates] revoke failed', error)
    return refuse(503, 'unavailable', 'Mandate store unavailable')
  }
}

export { revoke as DELETE, revoke as PATCH }

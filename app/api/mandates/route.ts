import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { consentMandate } from '@/lib/db/schema-trust'
import { clientIp, rateLimited } from '@/lib/rate-limit'
import { canonicalJson, isKeyIn, isNonEmptyString, isRecord } from '@/lib/trust/envelope'
import {
  verifyCartMandate,
  verifyIntentMandate,
  verifySubDelegation,
  type CartMandate,
  type IntentMandate,
  type MandateFailure,
} from '@/lib/trust/mandates'

const MAX_BODY_BYTES = 64 * 1024
const MAX_CHAIN = 8
const MAX_DATE_MS = 8.64e15
const HEADERS = { 'Cache-Control': 'no-store' }

type Row = typeof consentMandate.$inferSelect
type NewRow = typeof consentMandate.$inferInsert
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Refusal = { status: number; code: string; reason: string }

const refusal = (status: number, code: string, reason: string): Refusal => ({ status, code, reason })
const respond = (r: Refusal) => Response.json({ error: r.reason, code: r.code }, { status: r.status, headers: HEADERS })

const STATUS: Partial<Record<MandateFailure, number>> = {
  malformed: 400,
  bad_signature: 401,
  untrusted_signer: 403,
  revocation_unknown: 503,
}

/** The stored counter is left out: it is not the day's spend (see spentToday). */
function view({ spentTodayMicroUsdc: _counter, ...row }: Row) {
  return row
}

/**
 * GET /api/mandates?issuerId=&subjectId=&parentMandateId=&type=&limit= —
 * registered mandates, newest first. Public. `revokedAt` is the mandate's own;
 * GET /api/mandates/:id also accounts for its ancestors.
 */
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams
  const type = q.get('type')
  const limit = Number(q.get('limit') ?? 50)
  if (type !== null && type !== 'intent' && type !== 'cart') return respond(refusal(400, 'malformed', 'type must be intent or cart'))
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return respond(refusal(400, 'malformed', 'limit must be 1 to 100'))
  const filters = (['issuerId', 'subjectId', 'parentMandateId'] as const).flatMap((k) => {
    const value = q.get(k)
    return value === null ? [] : [eq(consentMandate[k], value)]
  })
  if (type) filters.push(eq(consentMandate.mandateType, type))
  try {
    const rows = await db.select().from(consentMandate).where(and(...filters)).orderBy(desc(consentMandate.createdAt)).limit(limit)
    return Response.json({ mandates: rows.map(view) }, { headers: HEADERS })
  } catch (error) {
    console.error('[mandates] list failed', error)
    return respond(refusal(503, 'unavailable', 'Mandate store unavailable'))
  }
}

/**
 * POST /api/mandates — register a signed mandate. The signature is the
 * authorization, so there is no session.
 *
 * Body: `{ mandate, parentMandate? }`. A sub-delegation or a cart must come
 * with the full signed intent mandate it draws on, already registered here.
 *
 * Root intents are accepted only from keys in TRUST_PRINCIPAL_KEYS, a JSON map
 * of principalId to a PEM or array of PEMs. Unset, nobody can register one.
 *
 * Registering a cart RESERVES its total against the daily cap of every
 * mandate above it, for the current UTC day, in the same transaction.
 */
export async function POST(request: Request) {
  // Abuse damping only; no trust decision depends on this in-memory counter.
  if (rateLimited(clientIp(request), { bucket: 'mandates', windowMs: 60_000, max: 60 })) {
    return respond(refusal(429, 'rate_limited', 'Too many requests'))
  }
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return respond(refusal(413, 'too_large', 'Request body is too large'))
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return respond(refusal(400, 'malformed', 'Request body is not JSON'))
  }
  if (!isRecord(body) || !isRecord(body.mandate)) return respond(refusal(400, 'malformed', 'Body must be { mandate, parentMandate? }'))
  const { mandate, parentMandate } = body as { mandate: unknown; parentMandate?: unknown }
  const { kind, parentMandateId, expiresAt } = mandate as Record<string, unknown>
  if (typeof expiresAt === 'number' && expiresAt > MAX_DATE_MS) return respond(refusal(400, 'malformed', 'expiresAt is out of range'))

  try {
    let outcome: Row | Refusal
    if (kind === 'intent' && parentMandateId === undefined) {
      outcome = await registerRoot(mandate as IntentMandate)
    } else if (kind === 'intent' || kind === 'cart') {
      if (!isRecord(parentMandate)) return respond(refusal(400, 'malformed', 'parentMandate, the signed intent mandate, is required'))
      outcome = await registerUnder(mandate as unknown as IntentMandate | CartMandate, parentMandate as unknown as IntentMandate)
    } else {
      return respond(refusal(400, 'malformed', 'mandate.kind must be intent or cart'))
    }
    if ('code' in outcome) return respond(outcome)
    return Response.json({ mandate: view(outcome) }, { status: 201, headers: HEADERS })
  } catch (error) {
    console.error('[mandates] register failed', error)
    return respond(refusal(503, 'unavailable', 'Mandate store unavailable'))
  }
}

function principalKeys(principalId: unknown): string[] {
  try {
    const map: unknown = JSON.parse(process.env.TRUST_PRINCIPAL_KEYS || '{}')
    if (!isRecord(map) || typeof principalId !== 'string' || !Object.hasOwn(map, principalId)) return []
    return [map[principalId]].flat().filter(isNonEmptyString)
  } catch {
    console.error('[mandates] TRUST_PRINCIPAL_KEYS is not valid JSON; trusting nobody')
    return []
  }
}

async function registerRoot(mandate: IntentMandate): Promise<Row | Refusal> {
  // A zero spend on its first tool exercises signature, signer, shape and time.
  const check = await verifyIntentMandate(
    mandate,
    { action: Array.isArray(mandate.scopeTools) ? mandate.scopeTools[0] : '', amountMicroUsdc: 0, spentTodayMicroUsdc: 0 },
    // Revoking requires a row, and a row makes the insert below conflict.
    { trustedPublicKeys: principalKeys(mandate.principalId), isRevoked: () => false },
  )
  if (!check.valid) return refusal(STATUS[check.code] ?? 422, check.code, check.reason)
  return insert(db, intentRow(mandate))
}

function registerUnder(mandate: IntentMandate | CartMandate, parent: IntentMandate): Promise<Row | Refusal> {
  return db.transaction(async (tx) => {
    // Locked from the parent up to the root, until commit: concurrent carts
    // cannot both see the same remaining budget, nor race a revocation.
    const chain = await lockChain(tx, parent.mandateId)
    if (!chain) return refusal(422, 'wrong_parent', 'Parent mandate is not registered, or its chain is broken')
    const root = chain[chain.length - 1]
    if (chain.some((m) => m.mandateType !== 'intent')) return refusal(422, 'wrong_parent', 'Parent must be an intent mandate')
    if (chain.some((m) => m.revokedAt)) return refusal(422, 'revoked', 'A mandate above this one has been revoked')
    if (chain.some((m) => m.expiresAt.getTime() <= Date.now())) return refusal(422, 'expired', 'A mandate above this one has expired')
    if (!isKeyIn(root.publicKey, principalKeys(root.issuerId))) return refusal(403, 'untrusted_signer', 'Root principal is not trusted')

    // The row cannot hold the delegate's key, so the signed original supplies
    // it. Verified below; here, prove it is the one that was registered.
    const ctx = { trustedPublicKeys: [chain[0].publicKey], isRevoked: () => false }

    if (mandate.kind === 'intent') {
      const check = await verifySubDelegation(parent, mandate, ctx)
      if (!check.valid) return refusal(STATUS[check.code] ?? 422, check.code, check.reason)
      if (!isRegistered(parent, chain[0])) return refusal(422, 'wrong_parent', 'parentMandate differs from the registered one')
      if (mandate.scopeTools.length === 0) return refusal(422, 'out_of_scope', 'Mandate grants no tools')
      if (!signersOf(parent, mandate.publicKey).includes(mandate.principalId)) {
        return refusal(403, 'untrusted_signer', 'principalId is not the party whose key signed')
      }
      if (chain.length >= MAX_CHAIN) return refusal(422, 'wrong_parent', `Delegation is limited to ${MAX_CHAIN} levels`)
      return insert(tx, intentRow(mandate))
    }

    const check = await verifyCartMandate(mandate, parent, await spentToday(tx, chain[0]), ctx)
    if (!check.valid) return refusal(STATUS[check.code] ?? 422, check.code, check.reason)
    if (!isRegistered(parent, chain[0])) return refusal(422, 'wrong_parent', 'parentMandate differs from the registered one')
    // Siblings share the caps above them.
    for (const ancestor of chain.slice(1)) {
      if (mandate.totalMicroUsdc > ancestor.maxPerTxMicroUsdc) return refusal(422, 'over_per_tx_limit', 'Amount exceeds an ancestor’s maxPerTxMicroUsdc')
      // Negated so that a NaN total refuses too.
      if (!(mandate.totalMicroUsdc <= ancestor.maxDailyMicroUsdc - (await spentToday(tx, ancestor)))) {
        return refusal(422, 'over_daily_limit', 'Amount would exceed an ancestor’s maxDailyMicroUsdc')
      }
    }
    return insert(tx, {
      id: mandate.mandateId,
      mandateType: 'cart',
      issuerId: signersOf(parent, mandate.publicKey)[0],
      subjectId: mandate.payeeId,
      parentMandateId: mandate.intentMandateId,
      scopeTools: [mandate.action],
      maxPerTxMicroUsdc: mandate.totalMicroUsdc,
      maxDailyMicroUsdc: mandate.totalMicroUsdc,
      signature: mandate.signature,
      publicKey: mandate.publicKey,
      issuedAt: new Date(mandate.issuedAt),
      expiresAt: new Date(mandate.expiresAt),
    })
  })
}

/** Nearest first, root last. Null if a link is missing or the chain too long. */
async function lockChain(tx: Tx, id: unknown): Promise<Row[] | null> {
  const chain: Row[] = []
  for (let next = id; next !== null; ) {
    if (!isNonEmptyString(next) || chain.length >= MAX_CHAIN) return null
    const [row] = await tx.select().from(consentMandate).where(eq(consentMandate.id, next)).for('update')
    if (!row) return null
    chain.push(row)
    next = row.parentMandateId
  }
  return chain.length > 0 ? chain : null
}

/**
 * Carts registered today (UTC) anywhere under this mandate, plus the row's own
 * counter. That counter carries no date and nothing here writes it; adding it
 * means a writer that does use it can only reduce the budget. A revoked cart
 * still counts, since it may already have been paid.
 */
async function spentToday(tx: Tx, mandate: Row): Promise<number> {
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

/** Which of the intent's two parties hold this key. */
function signersOf(intent: IntentMandate, key: string): string[] {
  return [
    ...(isKeyIn(key, [intent.publicKey]) ? [intent.principalId] : []),
    ...(isKeyIn(key, [intent.delegatePublicKey]) ? [intent.delegateId] : []),
  ]
}

function intentRow(m: IntentMandate) {
  return {
    id: m.mandateId,
    mandateType: 'intent' as const,
    issuerId: m.principalId,
    subjectId: m.delegateId,
    parentMandateId: m.parentMandateId ?? null,
    scopeTools: m.scopeTools,
    maxPerTxMicroUsdc: m.maxPerTxMicroUsdc,
    maxDailyMicroUsdc: m.maxDailyMicroUsdc,
    signature: m.signature,
    publicKey: m.publicKey,
    issuedAt: new Date(m.issuedAt),
    expiresAt: new Date(m.expiresAt),
  }
}

function isRegistered(presented: IntentMandate, row: Row): boolean {
  const wanted = intentRow(presented)
  const plain = (r: typeof wanted) => canonicalJson({ ...r, issuedAt: r.issuedAt.getTime(), expiresAt: r.expiresAt.getTime() })
  const stored = Object.fromEntries(Object.keys(wanted).map((k) => [k, row[k as keyof typeof wanted]])) as typeof wanted
  return plain(wanted) === plain(stored)
}

/** The primary key makes registration one-time: a replayed mandate conflicts. */
async function insert(target: Pick<Tx, 'insert'>, values: NewRow): Promise<Row | Refusal> {
  const [row] = await target.insert(consentMandate).values(values).onConflictDoNothing().returning()
  return row ?? refusal(409, 'duplicate', 'This mandateId is already registered')
}

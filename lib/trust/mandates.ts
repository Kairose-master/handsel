/**
 * AP2-style spending mandates — signed, bounded permission to spend.
 *
 *   • IntentMandate: "this delegate may use these tools, up to these caps,
 *     until this time". Signed by the principal, or by a parent mandate's
 *     delegate when it is a sub-delegation.
 *   • CartMandate: "this exact purchase", drawn against one intent mandate.
 *
 * A mandate cannot know whether it was revoked or what was already spent, so
 * the caller MUST supply both, along with the keys it trusts as principals:
 * without pinned keys anyone could sign themselves a budget. Missing or
 * indefinite answers refuse the spend.
 *
 * These checks decide; they do not reserve. Two concurrent spends can each
 * see the same `spentTodayMicroUsdc`, so verify and record inside one
 * transaction. A cart is likewise a one-time purchase: record its mandateId.
 *
 * Money is integer micro-USDC; timestamps are epoch ms.
 */
import { randomUUID } from 'node:crypto'
import {
  isKeyIn,
  isNonEmptyString,
  isRecord,
  isTimestamp,
  MAX_CLOCK_SKEW_MS,
  publicKeyPemOf,
  signCanonical,
  verifyCanonical,
} from './envelope'

const INTENT_DOMAIN = 'handsel.intent-mandate.v1'
const CART_DOMAIN = 'handsel.cart-mandate.v1'

export interface IntentMandate {
  kind: 'intent'
  mandateId: string
  /** Set on a sub-delegation: the mandate this one is carved out of. */
  parentMandateId?: string
  principalId: string
  delegateId: string
  /** The only key, besides the signer's own, that may issue carts or
   *  sub-delegations under this mandate. SPKI PEM. */
  delegatePublicKey: string
  /** Exact names. No wildcards: '*' matches only a tool called '*'. */
  scopeTools: string[]
  maxPerTxMicroUsdc: number
  maxDailyMicroUsdc: number
  issuedAt: number
  expiresAt: number
  publicKey: string
  signature: string
}

export interface CartItem {
  id: string
  quantity: number
  unitPriceMicroUsdc: number
}

export interface CartMandate {
  kind: 'cart'
  mandateId: string
  intentMandateId: string
  payeeId: string
  /** The tool/action this purchase runs; must be in the intent's scope. */
  action: string
  items: CartItem[]
  /** Must equal the sum of the items. */
  totalMicroUsdc: number
  issuedAt: number
  expiresAt: number
  publicKey: string
  signature: string
}

type Draft<T extends { mandateId: string; issuedAt: number }> = Omit<T, 'kind' | 'mandateId' | 'issuedAt' | 'publicKey' | 'signature'> &
  Partial<Pick<T, 'mandateId' | 'issuedAt'>>
export type IntentMandateDraft = Draft<IntentMandate>
export type CartMandateDraft = Draft<CartMandate>

export interface SpendRequest {
  action: string
  amountMicroUsdc: number
  spentTodayMicroUsdc: number
}

export interface MandateContext {
  /** Keys allowed to have signed the intent mandate. For a sub-delegation,
   *  first pass verifySubDelegation, then use the parent's delegatePublicKey. */
  trustedPublicKeys: readonly string[]
  isRevoked: (mandateId: string) => Promise<boolean> | boolean
  now?: number
}

export type MandateFailure =
  | 'malformed'
  | 'bad_signature'
  | 'untrusted_signer'
  | 'not_yet_valid'
  | 'expired'
  | 'revoked'
  | 'revocation_unknown'
  | 'out_of_scope'
  | 'over_per_tx_limit'
  | 'over_daily_limit'
  | 'invalid_spend'
  | 'wrong_parent'
  | 'scope_widened'
  | 'limit_widened'
  | 'expiry_widened'

export type MandateVerification = { valid: true } | { valid: false; code: MandateFailure; reason: string }

const OK: MandateVerification = { valid: true }
const fail = (code: MandateFailure, reason: string): MandateVerification => ({ valid: false, code, reason })
const isAmount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

// ── signing ────────────────────────────────────────────────────────────────

export function signIntentMandate(draft: IntentMandateDraft, privateKeyPem: string): IntentMandate {
  const unsigned = {
    ...draft,
    kind: 'intent' as const,
    mandateId: draft.mandateId ?? randomUUID(),
    issuedAt: draft.issuedAt ?? Date.now(),
    publicKey: publicKeyPemOf(privateKeyPem),
  }
  if (!isIntent(unsigned)) throw new TypeError('signIntentMandate: missing or invalid mandate field')
  return { ...unsigned, signature: signCanonical(INTENT_DOMAIN, unsigned, privateKeyPem) }
}

export function signCartMandate(draft: CartMandateDraft, privateKeyPem: string): CartMandate {
  const unsigned = {
    ...draft,
    kind: 'cart' as const,
    mandateId: draft.mandateId ?? randomUUID(),
    issuedAt: draft.issuedAt ?? Date.now(),
    publicKey: publicKeyPemOf(privateKeyPem),
  }
  if (!isCart(unsigned)) throw new TypeError('signCartMandate: missing or invalid field, or total does not equal the items')
  return { ...unsigned, signature: signCanonical(CART_DOMAIN, unsigned, privateKeyPem) }
}

// ── shape and shared checks ────────────────────────────────────────────────

function hasValidPeriod(m: Record<string, unknown>): boolean {
  return isTimestamp(m.issuedAt) && isTimestamp(m.expiresAt) && m.expiresAt > m.issuedAt
}

function isIntent(m: unknown): boolean {
  return (
    isRecord(m) &&
    m.kind === 'intent' &&
    [m.mandateId, m.principalId, m.delegateId, m.delegatePublicKey, m.publicKey].every(isNonEmptyString) &&
    (m.parentMandateId === undefined || isNonEmptyString(m.parentMandateId)) &&
    Array.isArray(m.scopeTools) &&
    m.scopeTools.every(isNonEmptyString) &&
    isAmount(m.maxPerTxMicroUsdc) &&
    isAmount(m.maxDailyMicroUsdc) &&
    hasValidPeriod(m)
  )
}

function isCart(m: unknown): boolean {
  if (
    !isRecord(m) ||
    m.kind !== 'cart' ||
    ![m.mandateId, m.intentMandateId, m.payeeId, m.action, m.publicKey].every(isNonEmptyString) ||
    !Array.isArray(m.items) ||
    m.items.length === 0 ||
    !isAmount(m.totalMicroUsdc) ||
    !hasValidPeriod(m)
  ) {
    return false
  }
  // BigInt: quantity × price can pass 2^53, where a rounded sum could "match".
  let sum = BigInt(0)
  for (const item of m.items as unknown[]) {
    if (!isRecord(item) || !isNonEmptyString(item.id) || !isAmount(item.quantity) || item.quantity === 0 || !isAmount(item.unitPriceMicroUsdc)) {
      return false
    }
    sum += BigInt(item.quantity) * BigInt(item.unitPriceMicroUsdc)
  }
  return sum === BigInt(m.totalMicroUsdc)
}

function authenticityProblem(m: IntentMandate | CartMandate, label: string): MandateVerification | null {
  if (m?.kind === 'intent' ? !isIntent(m) : !isCart(m)) return fail('malformed', `${label} is missing or has invalid fields`)
  const { signature, ...unsigned } = m
  const domain = m.kind === 'intent' ? INTENT_DOMAIN : CART_DOMAIN
  return verifyCanonical(domain, unsigned, signature, m.publicKey) ? null : fail('bad_signature', `${label} signature does not verify`)
}

function timeProblem(m: IntentMandate | CartMandate, now: number, label: string): MandateVerification | null {
  if (!isTimestamp(now)) return fail('malformed', 'verifier clock is invalid')
  if (m.issuedAt - now > MAX_CLOCK_SKEW_MS) return fail('not_yet_valid', `${label} is issued more than 300s in the future`)
  if (now >= m.expiresAt) return fail('expired', `${label} has expired`)
  return null
}

async function revocationProblem(id: string, isRevoked: MandateContext['isRevoked'], label: string): Promise<MandateVerification | null> {
  let revoked: unknown
  try {
    revoked = await isRevoked(id)
  } catch {
    return fail('revocation_unknown', `${label} revocation status could not be read`)
  }
  if (revoked === false) return null
  return revoked === true ? fail('revoked', `${label} has been revoked`) : fail('revocation_unknown', `${label} revocation status is indefinite`)
}

// ── verification ───────────────────────────────────────────────────────────

/** May this mandate pay for this spend, right now? */
export async function verifyIntentMandate(mandate: IntentMandate, spend: SpendRequest, ctx: MandateContext): Promise<MandateVerification> {
  if (mandate?.kind !== 'intent') return fail('malformed', 'not an intent mandate')
  const problem = authenticityProblem(mandate, 'intent mandate') ?? timeProblem(mandate, ctx.now ?? Date.now(), 'intent mandate')
  if (problem) return problem
  if (!Array.isArray(ctx.trustedPublicKeys) || !isKeyIn(mandate.publicKey, ctx.trustedPublicKeys)) {
    return fail('untrusted_signer', 'intent mandate was not signed by a trusted principal')
  }

  const { action, amountMicroUsdc: amount, spentTodayMicroUsdc: spent } = spend
  if (!isAmount(amount) || !isAmount(spent)) return fail('invalid_spend', 'amounts must be non-negative integer micro-USDC')
  if (!mandate.scopeTools.includes(action)) return fail('out_of_scope', `"${action}" is not in the mandate's scopeTools`)
  if (amount > mandate.maxPerTxMicroUsdc) return fail('over_per_tx_limit', 'amount exceeds maxPerTxMicroUsdc')
  // Subtracting keeps the comparison exact; spent + amount could pass 2^53.
  if (amount > mandate.maxDailyMicroUsdc - spent) return fail('over_daily_limit', 'amount would exceed maxDailyMicroUsdc')

  return (await revocationProblem(mandate.mandateId, ctx.isRevoked, 'intent mandate')) ?? OK
}

/** Is this exact purchase authentic, and does its intent mandate cover it? */
export async function verifyCartMandate(
  cart: CartMandate,
  intent: IntentMandate,
  spentTodayMicroUsdc: number,
  ctx: MandateContext,
): Promise<MandateVerification> {
  if (cart?.kind !== 'cart') return fail('malformed', 'not a cart mandate')
  const problem = authenticityProblem(cart, 'cart mandate') ?? timeProblem(cart, ctx.now ?? Date.now(), 'cart mandate')
  if (problem) return problem

  const covered = await verifyIntentMandate(intent, { action: cart.action, amountMicroUsdc: cart.totalMicroUsdc, spentTodayMicroUsdc }, ctx)
  if (!covered.valid) return covered
  if (cart.intentMandateId !== intent.mandateId) return fail('wrong_parent', 'cart names a different intent mandate')
  if (!isKeyIn(cart.publicKey, [intent.publicKey, intent.delegatePublicKey])) {
    return fail('untrusted_signer', 'cart was not signed by the intent mandate’s principal or delegate')
  }
  return (await revocationProblem(cart.mandateId, ctx.isRevoked, 'cart mandate')) ?? OK
}

/**
 * Monotonic attenuation: a child may only narrow what its parent granted, and
 * only the parent's principal or delegate may issue it.
 *
 * This judges one link; it does not authorize a spend. Pass `ctx` to also pin
 * the parent's signer and check revocation. The parent's daily cap covers all
 * its children TOGETHER: siblings can each be within limits and jointly
 * overspend, so charge every child spend against the parent as well.
 */
export async function verifySubDelegation(
  parentMandate: IntentMandate,
  childMandate: IntentMandate,
  ctx: Partial<MandateContext> = {},
): Promise<MandateVerification> {
  if (parentMandate?.kind !== 'intent' || childMandate?.kind !== 'intent') return fail('malformed', 'both mandates must be intent mandates')
  const now = ctx.now ?? Date.now()
  const problem =
    authenticityProblem(parentMandate, 'parent mandate') ??
    authenticityProblem(childMandate, 'child mandate') ??
    timeProblem(parentMandate, now, 'parent mandate') ??
    timeProblem(childMandate, now, 'child mandate')
  if (problem) return problem

  if (ctx.trustedPublicKeys && !isKeyIn(parentMandate.publicKey, ctx.trustedPublicKeys)) {
    return fail('untrusted_signer', 'parent mandate was not signed by a trusted principal')
  }
  if (childMandate.parentMandateId !== parentMandate.mandateId) return fail('wrong_parent', 'child does not name this parent mandate')
  if (!isKeyIn(childMandate.publicKey, [parentMandate.publicKey, parentMandate.delegatePublicKey])) {
    return fail('untrusted_signer', 'child was not signed by the parent’s principal or delegate')
  }

  const widened = childMandate.scopeTools.filter((tool) => !parentMandate.scopeTools.includes(tool))
  if (widened.length > 0) return fail('scope_widened', `child adds tools the parent lacks: ${widened.join(', ')}`)
  if (childMandate.maxPerTxMicroUsdc > parentMandate.maxPerTxMicroUsdc) return fail('limit_widened', 'child maxPerTxMicroUsdc exceeds the parent’s')
  if (childMandate.maxDailyMicroUsdc > parentMandate.maxDailyMicroUsdc) return fail('limit_widened', 'child maxDailyMicroUsdc exceeds the parent’s')
  if (childMandate.expiresAt > parentMandate.expiresAt) return fail('expiry_widened', 'child outlives the parent')

  if (ctx.isRevoked) {
    return (
      (await revocationProblem(parentMandate.mandateId, ctx.isRevoked, 'parent mandate')) ??
      (await revocationProblem(childMandate.mandateId, ctx.isRevoked, 'child mandate')) ??
      OK
    )
  }
  return OK
}

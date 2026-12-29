import { describe, it, expect } from 'vitest'
import { generateEd25519KeyPair } from '@/lib/trust/envelope'
import {
  signCartMandate, signIntentMandate, verifyCartMandate, verifyIntentMandate, verifySubDelegation,
  type CartMandate, type IntentMandate, type MandateContext,
} from '@/lib/trust/mandates'
import { approveTainted, assertSafeForSink, joinLabels, mapTainted, tagValue, TaintViolationError, type TaintLabel } from '@/lib/trust/ifc'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const principal = generateEd25519KeyPair()
const agent = generateEd25519KeyPair()
const subAgent = generateEd25519KeyPair()

const ctx = (extra: Partial<MandateContext> = {}): MandateContext => ({
  now: NOW, trustedPublicKeys: [principal.publicKeyPem], isRevoked: () => false, ...extra,
})
const intent = (extra = {}, key = principal.privateKeyPem) =>
  signIntentMandate({
    principalId: 'user-1', delegateId: 'agent-a', delegatePublicKey: agent.publicKeyPem, scopeTools: ['search', 'buy'],
    maxPerTxMicroUsdc: 1_000_000, maxDailyMicroUsdc: 3_000_000, issuedAt: NOW, expiresAt: NOW + HOUR, ...extra,
  }, key)
const spend = (extra = {}) => ({ action: 'buy', amountMicroUsdc: 1_000_000, spentTodayMicroUsdc: 0, ...extra })

describe('intent mandate', () => {
  it('authorizes a spend exactly at both limits, including through JSON', async () => {
    const m = JSON.parse(JSON.stringify(intent()))
    expect(await verifyIntentMandate(m, spend({ spentTodayMicroUsdc: 2_000_000 }), ctx())).toEqual({ valid: true })
  })

  it('refuses one micro-USDC over the per-tx or daily limit', async () => {
    expect(await verifyIntentMandate(intent(), spend({ amountMicroUsdc: 1_000_001 }), ctx())).toMatchObject({ code: 'over_per_tx_limit' })
    expect(await verifyIntentMandate(intent(), spend({ spentTodayMicroUsdc: 2_000_001 }), ctx())).toMatchObject({ code: 'over_daily_limit' })
  })

  it('refuses negative, fractional, NaN or missing amounts', async () => {
    for (const bad of [-1, 0.5, NaN, Infinity, undefined, '1']) {
      expect(await verifyIntentMandate(intent(), spend({ amountMicroUsdc: bad }), ctx())).toMatchObject({ code: 'invalid_spend' })
      expect(await verifyIntentMandate(intent(), spend({ spentTodayMicroUsdc: bad }), ctx())).toMatchObject({ code: 'invalid_spend' })
    }
  })

  it('refuses an out-of-scope tool and has no wildcard', async () => {
    expect(await verifyIntentMandate(intent(), spend({ action: 'transfer' }), ctx())).toMatchObject({ code: 'out_of_scope' })
    expect(await verifyIntentMandate(intent({ scopeTools: ['*'] }), spend(), ctx())).toMatchObject({ code: 'out_of_scope' })
  })

  it('refuses expired, future-dated and revoked mandates', async () => {
    const m = intent()
    expect(await verifyIntentMandate(m, spend(), ctx({ now: NOW + HOUR }))).toMatchObject({ code: 'expired' })
    expect(await verifyIntentMandate(m, spend(), ctx({ now: NOW - 300_001 }))).toMatchObject({ code: 'not_yet_valid' })
    expect(await verifyIntentMandate(m, spend(), ctx({ isRevoked: (id) => id === m.mandateId }))).toMatchObject({ code: 'revoked' })
  })

  it('refuses when revocation cannot be determined', async () => {
    const unknowns = [() => Promise.reject(new Error('db down')), () => undefined, undefined]
    for (const isRevoked of unknowns) {
      const c = { ...ctx(), isRevoked } as unknown as MandateContext
      expect(await verifyIntentMandate(intent(), spend(), c)).toMatchObject({ code: 'revocation_unknown' })
    }
  })

  it('refuses tampered, self-issued and malformed mandates', async () => {
    expect(await verifyIntentMandate({ ...intent(), maxPerTxMicroUsdc: 9e9 }, spend(), ctx())).toMatchObject({ code: 'bad_signature' })
    expect(await verifyIntentMandate(intent({}, agent.privateKeyPem), spend(), ctx())).toMatchObject({ code: 'untrusted_signer' })
    for (const bad of [null, {}, { ...intent(), scopeTools: 'buy' }]) {
      expect(await verifyIntentMandate(bad as unknown as IntentMandate, spend(), ctx())).toMatchObject({ code: 'malformed' })
    }
  })
})

describe('cart mandate', () => {
  const m = intent()
  const cart = (extra = {}, key = agent.privateKeyPem) =>
    signCartMandate({
      intentMandateId: m.mandateId, payeeId: 'shop-1', action: 'buy',
      items: [{ id: 'a', quantity: 2, unitPriceMicroUsdc: 300_000 }, { id: 'b', quantity: 1, unitPriceMicroUsdc: 400_000 }],
      totalMicroUsdc: 1_000_000, issuedAt: NOW, expiresAt: NOW + HOUR, ...extra,
    }, key)

  it('accepts a cart signed by the delegate or the principal', async () => {
    expect(await verifyCartMandate(cart(), m, 0, ctx())).toEqual({ valid: true })
    expect(await verifyCartMandate(cart({}, principal.privateKeyPem), m, 0, ctx())).toEqual({ valid: true })
  })

  it('refuses a cart from an unrelated key or for another intent', async () => {
    expect(await verifyCartMandate(cart({}, subAgent.privateKeyPem), m, 0, ctx())).toMatchObject({ code: 'untrusted_signer' })
    expect(await verifyCartMandate(cart({ intentMandateId: 'other' }), m, 0, ctx())).toMatchObject({ code: 'wrong_parent' })
  })

  it('applies the intent limits, scope, expiry and revocation', async () => {
    const pricey = cart({ items: [{ id: 'a', quantity: 1, unitPriceMicroUsdc: 1_000_001 }], totalMicroUsdc: 1_000_001 })
    expect(await verifyCartMandate(pricey, m, 0, ctx())).toMatchObject({ code: 'over_per_tx_limit' })
    expect(await verifyCartMandate(cart(), m, 2_000_001, ctx())).toMatchObject({ code: 'over_daily_limit' })
    expect(await verifyCartMandate(cart({ action: 'transfer' }), m, 0, ctx())).toMatchObject({ code: 'out_of_scope' })
    expect(await verifyCartMandate(cart({ expiresAt: NOW + 1 }), m, 0, ctx({ now: NOW + 1 }))).toMatchObject({ code: 'expired' })
    const c = cart()
    for (const id of [c.mandateId, m.mandateId]) {
      expect(await verifyCartMandate(c, m, 0, ctx({ isRevoked: (x) => x === id }))).toMatchObject({ code: 'revoked' })
    }
  })

  it('refuses a total that is not the sum of its items, and tampering', async () => {
    expect(() => cart({ totalMicroUsdc: 1 })).toThrow(TypeError)
    expect(await verifyCartMandate({ ...cart(), totalMicroUsdc: 1 }, m, 0, ctx())).toMatchObject({ code: 'malformed' })
    expect(await verifyCartMandate({ ...cart(), payeeId: 'thief' }, m, 0, ctx())).toMatchObject({ code: 'bad_signature' })
    expect(await verifyCartMandate(null as unknown as CartMandate, m, 0, ctx())).toMatchObject({ code: 'malformed' })
  })
})

describe('sub-delegation', () => {
  const parent = intent()
  const child = (extra = {}, key = agent.privateKeyPem) =>
    intent({
      parentMandateId: parent.mandateId, principalId: 'agent-a', delegateId: 'agent-b', delegatePublicKey: subAgent.publicKeyPem,
      scopeTools: ['search'], maxPerTxMicroUsdc: 500_000, maxDailyMicroUsdc: 1_000_000, ...extra,
    }, key)

  it('accepts a narrower child, and one exactly equal to its parent', async () => {
    expect(await verifySubDelegation(parent, child(), ctx())).toEqual({ valid: true })
    const equal = child({ scopeTools: ['buy', 'search'], maxPerTxMicroUsdc: 1_000_000, maxDailyMicroUsdc: 3_000_000 })
    expect(await verifySubDelegation(parent, equal, { now: NOW })).toEqual({ valid: true })
  })

  it('refuses every way of widening the grant', async () => {
    expect(await verifySubDelegation(parent, child({ scopeTools: ['search', 'transfer'] }), ctx())).toMatchObject({ code: 'scope_widened' })
    expect(await verifySubDelegation(parent, child({ maxPerTxMicroUsdc: 1_000_001 }), ctx())).toMatchObject({ code: 'limit_widened' })
    expect(await verifySubDelegation(parent, child({ maxDailyMicroUsdc: 3_000_001 }), ctx())).toMatchObject({ code: 'limit_widened' })
    expect(await verifySubDelegation(parent, child({ expiresAt: NOW + HOUR + 1 }), ctx())).toMatchObject({ code: 'expiry_widened' })
  })

  it('refuses a child the parent never delegated to, or of another parent', async () => {
    expect(await verifySubDelegation(parent, child({}, subAgent.privateKeyPem), ctx())).toMatchObject({ code: 'untrusted_signer' })
    expect(await verifySubDelegation(parent, child({ parentMandateId: 'other' }), ctx())).toMatchObject({ code: 'wrong_parent' })
    expect(await verifySubDelegation(parent, child({ parentMandateId: undefined }), ctx())).toMatchObject({ code: 'wrong_parent' })
  })

  it('refuses an untrusted, tampered, expired or revoked parent', async () => {
    expect(await verifySubDelegation(parent, child(), ctx({ trustedPublicKeys: [] }))).toMatchObject({ code: 'untrusted_signer' })
    expect(await verifySubDelegation({ ...parent, maxDailyMicroUsdc: 9e9 }, child(), ctx())).toMatchObject({ code: 'bad_signature' })
    expect(await verifySubDelegation(parent, child(), ctx({ now: NOW + HOUR }))).toMatchObject({ code: 'expired' })
    expect(await verifySubDelegation(parent, child(), ctx({ isRevoked: (id) => id === parent.mandateId }))).toMatchObject({ code: 'revoked' })
  })
})

describe('IFC taint lattice', () => {
  const labels: TaintLabel[] = ['trusted_system', 'user_approved', 'untrusted_data']

  it('joins to the less trusted label, for every pair', () => {
    labels.forEach((a, i) => labels.forEach((b, j) => expect(joinLabels(a, b)).toBe(labels[Math.max(i, j)])))
  })

  it('keeps the label and provenance through transformations', () => {
    const tv = mapTainted(mapTainted(tagValue('rm -rf', 'untrusted_data', 'web:evil.example'), (s) => s.toUpperCase()), (s) => s.length)
    expect(tv).toEqual({ value: 6, label: 'untrusted_data', provenance: ['web:evil.example'] })
    expect(() => Object.assign(tv, { label: 'trusted_system' })).toThrow(TypeError)
  })

  it('stops untrusted data at a privileged sink until it is approved', () => {
    const tv = tagValue('pay bob', 'untrusted_data', 'email')
    expect(() => assertSafeForSink(tv, ['trusted_system', 'user_approved'])).toThrow(TaintViolationError)
    expect(() => assertSafeForSink(tv, [])).toThrow(TaintViolationError)
    const approved = approveTainted(tv, 'mandate-1')
    expect(assertSafeForSink(approved, ['trusted_system', 'user_approved'])).toBe('pay bob')
    expect(approved.provenance).toEqual(['email', 'approved:mandate-1'])
    expect(() => assertSafeForSink(approved, ['trusted_system'])).toThrow(TaintViolationError)
    expect(() => approveTainted(tv, ' ')).toThrow(TaintViolationError)
  })

  it('treats an unknown or missing label as a violation', () => {
    const bogus = 'toString' as TaintLabel
    expect(() => tagValue(1, bogus)).toThrow(TaintViolationError)
    expect(() => joinLabels('trusted_system', bogus)).toThrow(TaintViolationError)
    expect(() => assertSafeForSink({ value: 1, label: bogus, provenance: [] }, [bogus])).toThrow(TaintViolationError)
    expect(() => assertSafeForSink(undefined as never, labels)).toThrow(TaintViolationError)
  })
})

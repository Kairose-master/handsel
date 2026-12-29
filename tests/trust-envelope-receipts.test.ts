import { describe, it, expect, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { canonicalJson as attestationCanonicalJson } from '@/lib/attestation'
import { canonicalJson, generateEd25519KeyPair, hashCanonical, signEnvelope, verifyEnvelope, type RequestEnvelope } from '@/lib/trust/envelope'
import { issueSignedReceipt, receiptStatusOf, verifyReceipt, type SignedReceipt } from '@/lib/trust/receipts'

const NOW = 1_800_000_000_000
const caller = generateEd25519KeyPair()
const server = generateEd25519KeyPair()
const stranger = generateEd25519KeyPair()
const body = { task: 'summarize', args: { url: 'https://example.com', depth: 2 } }

const envelope = (meta = {}) =>
  signEnvelope(body, caller.privateKeyPem, { callerId: 'agent-a', target: 'agent-b', action: 'summarize', issuedAt: NOW, ...meta })

describe('canonicalJson', () => {
  it('ignores key order and matches the attestation serializer for plain JSON', () => {
    const value = { b: [1, { z: null, y: 'é"\n' }], a: true, skip: undefined, '10': 1, '9': 2 }
    expect(canonicalJson({ y: 1, x: { b: 2, a: 1 } })).toBe('{"x":{"a":1,"b":2},"y":1}')
    expect(canonicalJson(value)).toBe(attestationCanonicalJson(value))
  })

  it('throws on values JSON would silently flatten', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    for (const bad of [undefined, NaN, Infinity, BigInt(1), new Date(), new Map(), [undefined], new Array(1), () => 1, cyclic]) {
      expect(() => canonicalJson(bad)).toThrow(TypeError)
    }
    const shared = { a: 1 }
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]')
  })
})

describe('request envelope', () => {
  it('round-trips, including through JSON, and reports which checks ran', async () => {
    const wire = JSON.parse(JSON.stringify(envelope({ mandateId: 'm-1' })))
    expect(await verifyEnvelope(wire, body, { now: NOW })).toEqual({ valid: true, signerPinned: false, replayChecked: false })
    expect(
      await verifyEnvelope(wire, body, {
        now: NOW,
        trustedPublicKeys: [caller.publicKeyPem],
        expectedTarget: 'agent-b',
        expectedAction: 'summarize',
        hasUsedNonce: () => false,
      }),
    ).toEqual({ valid: true, signerPinned: true, replayChecked: true })
  })

  it('rejects a tampered or unserializable body', async () => {
    expect(await verifyEnvelope(envelope(), { ...body, task: 'delete' }, { now: NOW })).toMatchObject({ valid: false, code: 'hash_mismatch' })
    expect(await verifyEnvelope(envelope(), undefined, { now: NOW })).toMatchObject({ valid: false, code: 'malformed' })
  })

  it('rejects any altered, added or removed signed field', async () => {
    const e = envelope({ mandateId: 'm-1' })
    const { mandateId: _dropped, ...withoutMandate } = e
    const forged = [
      { ...e, callerId: 'x' }, { ...e, target: 'x' }, { ...e, action: 'x' }, { ...e, requestId: 'x' }, { ...e, nonce: 'x' },
      { ...e, mandateId: 'x' }, { ...e, expiresAt: e.expiresAt + 1 }, { ...e, issuedAt: e.issuedAt + 1 },
      { ...e, reqHash: hashCanonical('x') }, { ...e, publicKey: stranger.publicKeyPem }, { ...e, admin: true }, withoutMandate,
    ]
    for (const f of forged) expect(await verifyEnvelope(f, body, { now: NOW })).toMatchObject({ valid: false, code: 'bad_signature' })
  })

  it('fails closed, without throwing, on malformed signatures, keys and envelopes', async () => {
    const e = envelope()
    for (const signature of [undefined, '', 'nope', `${e.signature}=`, 'A'.repeat(86)]) {
      expect(await verifyEnvelope({ ...e, signature } as RequestEnvelope, body, { now: NOW })).toMatchObject({ code: 'bad_signature' })
    }
    // A private PEM would otherwise be accepted and quietly derived from.
    for (const publicKey of ['garbage', caller.privateKeyPem]) {
      expect(await verifyEnvelope({ ...e, publicKey }, body, { now: NOW })).toMatchObject({ code: 'bad_signature' })
    }
    for (const bad of [null, undefined, 'str', [], {}, { ...e, nonce: '' }, { ...e, issuedAt: String(NOW) }]) {
      expect(await verifyEnvelope(bad as unknown as RequestEnvelope, body, { now: NOW })).toMatchObject({ code: 'malformed' })
    }
  })

  it('rejects an unpinned signer, and the wrong target or action', async () => {
    expect(await verifyEnvelope(envelope(), body, { now: NOW, trustedPublicKeys: [stranger.publicKeyPem] })).toMatchObject({ code: 'untrusted_signer' })
    expect(await verifyEnvelope(envelope(), body, { now: NOW, trustedPublicKeys: [] })).toMatchObject({ code: 'untrusted_signer' })
    expect(await verifyEnvelope(envelope(), body, { now: NOW, expectedTarget: 'agent-c' })).toMatchObject({ code: 'wrong_target' })
    expect(await verifyEnvelope(envelope(), body, { now: NOW, expectedAction: 'delete' })).toMatchObject({ code: 'wrong_action' })
  })

  it('accepts exactly 300s of skew and rejects more, either way', async () => {
    const e = envelope({ expiresAt: NOW + 3_600_000 })
    expect(await verifyEnvelope(e, body, { now: NOW + 300_000 })).toMatchObject({ valid: true })
    expect(await verifyEnvelope(e, body, { now: NOW - 300_000 })).toMatchObject({ valid: true })
    expect(await verifyEnvelope(e, body, { now: NOW + 300_001 })).toMatchObject({ code: 'expired' })
    expect(await verifyEnvelope(e, body, { now: NOW - 300_001 })).toMatchObject({ code: 'not_yet_valid' })
    expect(await verifyEnvelope(envelope({ expiresAt: NOW + 1000 }), body, { now: NOW + 1000 })).toMatchObject({ code: 'expired' })
    expect(await verifyEnvelope(e, body, { now: NaN })).toMatchObject({ valid: false })
  })

  it('rejects a replayed nonce, using only the external store', async () => {
    const seen = new Set<string>()
    const hasUsedNonce = async (nonce: string) => seen.has(nonce) || !seen.add(nonce)
    const e = envelope()
    expect(await verifyEnvelope(e, body, { now: NOW, hasUsedNonce })).toMatchObject({ valid: true })
    expect(await verifyEnvelope(e, body, { now: NOW, hasUsedNonce })).toMatchObject({ code: 'replayed' })
  })

  it('fails closed when the nonce store errors or shrugs, and never asks it about a forgery', async () => {
    const down = () => Promise.reject(new Error('db down'))
    expect(await verifyEnvelope(envelope(), body, { now: NOW, hasUsedNonce: down })).toMatchObject({ code: 'replay_check_failed' })
    const shrug = (() => undefined) as unknown as () => boolean
    expect(await verifyEnvelope(envelope(), body, { now: NOW, hasUsedNonce: shrug })).toMatchObject({ code: 'replay_check_failed' })
    const spy = vi.fn(() => false)
    await verifyEnvelope(envelope(), { tampered: true }, { now: NOW, hasUsedNonce: spy })
    expect(spy).not.toHaveBeenCalled()
  })

  it('refuses to sign with a non-Ed25519 key or an incomplete envelope', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => signEnvelope(body, ec, { callerId: 'a', target: 'b', action: 'c' })).toThrow(/Ed25519/)
    expect(() => envelope({ callerId: '' })).toThrow(TypeError)
  })
})

describe('signed receipt', () => {
  const request = envelope()
  const expected = { requestId: request.requestId, reqHash: request.reqHash, nonce: request.nonce }
  const receipt = (extra = {}) =>
    issueSignedReceipt({ ...expected, target: 'agent-b', action: 'summarize', result: { text: 'done' }, status: 'completed', issuedAt: NOW, ...extra }, server.privateKeyPem)

  it('verifies signature and full correlation, including through JSON', () => {
    const r = JSON.parse(JSON.stringify(receipt()))
    expect(verifyReceipt(r, expected, { now: NOW, trustedServerKeys: [server.publicKeyPem] })).toEqual({
      valid: true, correlated: true, signerPinned: true, accepted: true,
    })
    expect(r.resultHash).toBe(hashCanonical({ text: 'done' }))
  })

  it('says so when correlation was not, or only partly, checked', () => {
    expect(verifyReceipt(receipt(), undefined, { now: NOW })).toMatchObject({ valid: true, correlated: false })
    expect(verifyReceipt(receipt(), { requestId: request.requestId }, { now: NOW })).toMatchObject({ valid: true, correlated: false })
  })

  it('rejects a genuine receipt for a different request, on each field', () => {
    for (const wrong of [{ requestId: 'other' }, { reqHash: hashCanonical('other') }, { nonce: 'other' }, { nonce: undefined }]) {
      expect(verifyReceipt(receipt(), { ...expected, ...wrong }, { now: NOW })).toMatchObject({ valid: false, code: 'correlation_mismatch' })
    }
  })

  it('rejects tampering, untrusted servers and malformed receipts', () => {
    const r = receipt()
    expect(verifyReceipt({ ...r, resultHash: hashCanonical('x') }, expected, { now: NOW })).toMatchObject({ code: 'bad_signature' })
    expect(verifyReceipt({ ...receipt({ status: 'failed' }), status: 'completed' }, expected, { now: NOW })).toMatchObject({ code: 'bad_signature' })
    expect(verifyReceipt({ ...r, serverSignature: '' }, expected, { now: NOW })).toMatchObject({ code: 'bad_signature' })
    expect(verifyReceipt(r, expected, { now: NOW, trustedServerKeys: [stranger.publicKeyPem] })).toMatchObject({ code: 'untrusted_signer' })
    expect(verifyReceipt(null as unknown as SignedReceipt, expected)).toMatchObject({ code: 'malformed' })
    expect(verifyReceipt({ ...r, status: 'ok' } as unknown as SignedReceipt, expected)).toMatchObject({ code: 'malformed' })
  })

  it('never accepts an indeterminate or failed outcome', () => {
    expect([true, false, null, undefined].map(receiptStatusOf)).toEqual(['completed', 'failed', 'indeterminate', 'indeterminate'])
    for (const passed of [null, false]) {
      expect(verifyReceipt(receipt({ status: receiptStatusOf(passed) }), expected, { now: NOW })).toMatchObject({ valid: true, accepted: false })
    }
  })

  it('stays verifiable for years, but not from the future or past maxAgeMs', () => {
    expect(verifyReceipt(receipt(), expected, { now: NOW + 5 * 365 * 86_400_000 })).toMatchObject({ valid: true })
    expect(verifyReceipt(receipt(), expected, { now: NOW - 300_001 })).toMatchObject({ code: 'not_yet_valid' })
    expect(verifyReceipt(receipt(), expected, { now: NOW + 1001, maxAgeMs: 1000 })).toMatchObject({ code: 'expired' })
  })
})

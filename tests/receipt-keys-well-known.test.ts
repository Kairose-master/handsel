import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { GET } from '@/app/.well-known/receipt-keys.json/route'
import { POST } from '@/app/api/receipts/verify/route'
import { generateEd25519KeyPair, hashCanonical } from '@/lib/trust/envelope'
import { issueSignedReceipt, receiptPublicKey, verifyReceipt } from '@/lib/trust/receipts'

const server = generateEd25519KeyPair()
const other = generateEd25519KeyPair()
const secretBody = server.privateKeyPem.split('\n')[1]
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const configure = (value: string) => vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', value)

beforeEach(() => {
  configure(server.privateKeyPem)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const receiptBy = (key: string) =>
  issueSignedReceipt({ requestId: 'q', target: 't', action: 'a', reqHash: hashCanonical(1), nonce: 'n', status: 'completed', result: 'ok' }, key)

describe('GET /.well-known/receipt-keys.json', () => {
  it('publishes the public key in both forms and nothing else', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    const text = await res.text()
    expect(text).not.toContain('PRIVATE')
    expect(text).not.toContain(secretBody)
    const { keys } = JSON.parse(text)
    expect(keys).toHaveLength(1)
    const [key] = keys
    expect(Object.keys(key).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'pem', 'use', 'x'])
    expect(key).toMatchObject({ alg: 'EdDSA', kty: 'OKP', crv: 'Ed25519', use: 'sig', pem: server.publicKeyPem })
    expect(createPublicKey({ key: { kty: key.kty, crv: key.crv, x: key.x }, format: 'jwk' }).export({ type: 'spki', format: 'pem' })).toBe(key.pem)
    expect(verifyReceipt(receiptBy(server.privateKeyPem), undefined, { trustedServerKeys: [key.pem] }).valid).toBe(true)
  })

  it('uses the RFC 7638 thumbprint as kid', () => {
    // The Ed25519 key and thumbprint published in RFC 8037, appendix A.
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from('nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A', 'base64url')])
    const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', pkcs8.toString('base64'), '-----END ' + 'PRIVATE KEY-----', ''].join('\n')
    expect(receiptPublicKey(pem)).toMatchObject({ x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', kid: 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k' })
  })

  it('reads a key stored with escaped newlines', () => {
    expect(receiptPublicKey(server.privateKeyPem.replace(/\n/g, '\\n'))).toEqual(receiptPublicKey(server.privateKeyPem))
  })

  it.each(['', '  '])('is empty when unset (%j)', async (value) => {
    configure(value)
    const res = await GET()
    expect([res.status, await res.json()]).toEqual([200, { keys: [] }])
  })

  it.each([
    ['garbage', 'garbage-secret'],
    ['a truncated key', server.privateKeyPem.slice(0, 60)],
    ['a public key', server.publicKeyPem],
    ['an RSA key', rsa],
  ])('answers 503 for %s, uncached and without quoting it', async (_name, value) => {
    configure(value)
    const res = await GET()
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ error: 'misconfigured' })
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(value.slice(0, 40))
  })
})

describe('POST /api/receipts/verify with the published key', () => {
  const verify = async (body: unknown) => {
    const res = await POST(new Request('https://x', { method: 'POST', body: JSON.stringify(body) }))
    return { status: res.status, body: await res.json() }
  }
  const mine = receiptBy(server.privateKeyPem)

  it('pins our own receipt and names the key', async () => {
    const { kid, alg, pem } = receiptPublicKey()!
    expect(await verify({ receipt: mine })).toEqual({
      status: 200,
      body: { valid: true, correlated: false, signerPinned: true, accepted: true, verifiedBy: { source: 'deployment', kid, alg, pem } },
    })
  })

  it('does not vouch for a forged or foreign receipt', async () => {
    const forged = await verify({ receipt: { ...mine, status: 'failed' } })
    expect(forged).toMatchObject({ status: 422, body: { valid: false, code: 'bad_signature' } })
    expect(forged.body).not.toHaveProperty('verifiedBy')
    expect(await verify({ receipt: { ...receiptBy(other.privateKeyPem), serverPublicKey: server.publicKeyPem } })).toMatchObject({ body: { code: 'bad_signature' } })
    expect(await verify({ receipt: receiptBy(other.privateKeyPem) })).toEqual({
      status: 200,
      body: { valid: true, correlated: false, signerPinned: false, accepted: true },
    })
  })

  it('leaves explicit trustedServerKeys alone', async () => {
    expect(await verify({ receipt: mine, trustedServerKeys: [server.publicKeyPem] })).toEqual({
      status: 200,
      body: { valid: true, correlated: false, signerPinned: true, accepted: true },
    })
    for (const trustedServerKeys of [[], [other.publicKeyPem]]) {
      expect(await verify({ receipt: mine, trustedServerKeys })).toMatchObject({ status: 422, body: { code: 'untrusted_signer' } })
    }
  })

  it.each(['', 'garbage'])('pins nothing when our key is %j', async (value) => {
    configure(value)
    expect(await verify({ receipt: mine })).toEqual({ status: 200, body: { valid: true, correlated: false, signerPinned: false, accepted: true } })
  })
})

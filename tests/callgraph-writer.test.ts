import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ postgres: 0 }))
vi.mock('@/lib/db', () => {
  const refuse = () => {
    mocks.postgres++
    throw new Error('Postgres was used')
  }
  return { db: { select: refuse, insert: refuse, update: refuse, transaction: refuse } }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { GET as graphRoute } from '@/app/api/callgraph/[taskId]/route'
import { PATCH as revokeRoute } from '@/app/api/mandates/[id]/route'
import { POST as registerRoute } from '@/app/api/mandates/route'
import { createMemoryCallGraphStore, verifyDagIntegrity, type CallGraphEvent } from '@/lib/callgraph/dag'
import { emitCallGraphEvent, merkleDagWriter } from '@/lib/callgraph/writer'
import { generateEd25519KeyPair, signEnvelope } from '@/lib/trust/envelope'
import { signCartMandate, signIntentMandate, type IntentMandateDraft } from '@/lib/trust/mandates'
import { bindCloudflare, trustNamespace, unbindCloudflare } from './helpers/trust-durable'

const HOUR = 3_600_000
const [principal, delegate, subDelegate] = Array.from({ length: 3 }, generateEd25519KeyPair)
const base = { taskId: 't-1', actorId: 'a-1', ifcLabel: 'trusted_system' as const }

beforeEach(() => {
  mocks.postgres = 0
  bindCloudflare({ TRUST_STORE: trustNamespace() })
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('TRUST_PRINCIPAL_KEYS', JSON.stringify({ alice: principal.publicKeyPem }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  unbindCloudflare()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('the Merkle DAG writer', () => {
  it('chains each event to the one before it', async () => {
    const store = createMemoryCallGraphStore()
    const writer = merkleDagWriter(store)
    const first = await writer.appendEvent({ ...base, eventType: 'a', payload: 1 })
    const second = await writer.appendEvent({ ...base, eventType: 'b', payload: 2 })
    const other = await writer.appendEvent({ ...base, taskId: 't-2', eventType: 'b', payload: 2 })
    await writer.flush()
    expect(first.parentHashes).toEqual([])
    expect(second.parentHashes).toEqual([first.eventHash])
    expect(other.parentHashes).toEqual([])
    expect(verifyDagIntegrity(await store.listByTask('t-1')).valid).toBe(true)
  })

  it('names the same history the same way on any store', async () => {
    const run = async () => {
      const writer = merkleDagWriter(createMemoryCallGraphStore())
      await writer.appendEvent({ ...base, eventType: 'a', payload: 1 })
      return (await writer.appendEvent({ ...base, eventType: 'b', payload: 2 })).eventHash
    }
    expect(await run()).toBe(await run())
  })

  it('joins branches, keeps explicit parents and carries taint', async () => {
    const writer = merkleDagWriter(createMemoryCallGraphStore())
    const root = await writer.appendEvent({ ...base, eventType: 'root', payload: 0 })
    const left = await writer.appendEvent({ ...base, eventType: 'l', payload: 1, parentHashes: [root.eventHash], ifcLabel: 'untrusted_data' })
    const right = await writer.appendEvent({ ...base, eventType: 'r', payload: 2, parentHashes: [root.eventHash] })
    expect(right.ifcLabel).toBe('trusted_system')
    const merge = await writer.appendEvent({ ...base, eventType: 'm', payload: 3 })
    expect(merge.parentHashes).toEqual([left.eventHash, right.eventHash].sort())
    expect(merge.ifcLabel).toBe('untrusted_data')
  })
})

describe('emitCallGraphEvent', () => {
  it('writes to the Durable Object, also when appends race and history is long', async () => {
    for (let i = 0; i < 40; i++) expect(await emitCallGraphEvent({ ...base, eventType: 'e', payload: i })).not.toBeNull()
    await Promise.all(Array.from({ length: 8 }, (_, i) => emitCallGraphEvent({ ...base, eventType: 'race', payload: i })))
    const { body } = await graph('t-1')
    expect(body.events).toHaveLength(48)
    expect(body.integrity).toEqual({ valid: true, errors: [] })
    expect(body.events.filter((e: CallGraphEvent) => e.parentHashes.length === 0)).toHaveLength(1)
    expect(mocks.postgres).toBe(0)
  })

  it('keeps writing to the Durable Object when DATABASE_URL is turned on', async () => {
    const first = await emitCallGraphEvent({ ...base, eventType: 'before', payload: 1 })
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    const next = await emitCallGraphEvent({ ...base, eventType: 'after', payload: 2 })
    expect(next!.parentHashes).toEqual([first!.eventHash])
    expect(mocks.postgres).toBe(0)
  })

  it('uses Postgres when DATABASE_URL is set and there is no binding', async () => {
    bindCloudflare({})
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    expect(await emitCallGraphEvent({ ...base, eventType: 'e', payload: 1 })).toBeNull() // the mocked database refuses
    expect(mocks.postgres).toBe(1)
  })

  it.each<[string, () => void]>([
    ['there is no store', () => bindCloudflare({})],
    ['the store fails', () => bindCloudflare({ TRUST_STORE: { idFromName: () => 'id', get: () => { throw new Error('down') } } })],
  ])('logs and returns null when %s', async (_name, arrange) => {
    arrange()
    expect(await emitCallGraphEvent({ ...base, eventType: 'e', payload: 1 })).toBeNull()
    expect(console.error).toHaveBeenCalledOnce()
  })
})

const graph = async (taskId: string) => {
  const res = await graphRoute(new Request('https://x'), { params: Promise.resolve({ taskId }) })
  return { status: res.status, body: await res.json() }
}
const register = async (body: unknown) => (await registerRoute(new Request('https://x', { method: 'POST', body: JSON.stringify(body) }))).status
const revoke = async (id: string, key = principal.privateKeyPem) => {
  const envelope = signEnvelope({ mandateId: id }, key, { callerId: 'whoever', target: `mandates/${id}`, action: 'mandate.revoke' })
  return (await revokeRoute(new Request('https://x', { method: 'PATCH', body: JSON.stringify({ envelope }) }), { params: Promise.resolve({ id }) })).status
}
const intent = (over: Partial<IntentMandateDraft> = {}, key = principal.privateKeyPem) =>
  signIntentMandate(
    {
      mandateId: 'm-1', principalId: 'alice', delegateId: 'bob', delegatePublicKey: delegate.publicKeyPem, scopeTools: ['pay'],
      maxPerTxMicroUsdc: 60, maxDailyMicroUsdc: 100, issuedAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over,
    },
    key,
  )

describe('mandate events', () => {
  const summary = async (id: string) => (await graph(id)).body.events.map((e: CallGraphEvent) => [e.eventType, e.actorId])

  it('makes registration, delegation, carts and revocation readable by mandate id', async () => {
    const root = intent()
    const child = intent(
      { mandateId: 'm-2', parentMandateId: 'm-1', principalId: 'bob', delegateId: 'carol', delegatePublicKey: subDelegate.publicKeyPem, expiresAt: Date.now() + HOUR / 2 },
      delegate.privateKeyPem,
    )
    const cart = signCartMandate(
      { mandateId: 'c-1', intentMandateId: 'm-1', payeeId: 'shop', action: 'pay', totalMicroUsdc: 5, items: [{ id: 'i', quantity: 1, unitPriceMicroUsdc: 5 }], expiresAt: Date.now() + HOUR / 4 },
      delegate.privateKeyPem,
    )
    expect(await register({ mandate: root })).toBe(201)
    expect(await register({ mandate: child, parentMandate: root })).toBe(201)
    expect(await register({ mandate: cart, parentMandate: root })).toBe(201)
    expect(await revoke('m-2')).toBe(200) // by the root's key, whatever callerId says

    expect((await summary('m-1')).sort()).toEqual([
      ['mandate.registered', 'alice'], ['mandate.registered', 'bob'], ['mandate.registered', 'bob'], ['mandate.revoked', 'alice'],
    ])
    expect((await summary('m-2')).sort()).toEqual([['mandate.registered', 'bob'], ['mandate.revoked', 'alice']])
    expect(await summary('c-1')).toEqual([['mandate.registered', 'bob']])
    for (const id of ['m-1', 'm-2', 'c-1']) expect((await graph(id)).body.integrity).toEqual({ valid: true, errors: [] })
  })

  it('records nothing for a refused registration or a repeated one', async () => {
    expect(await register({ mandate: intent({}, delegate.privateKeyPem) })).toBe(403)
    expect((await graph('m-1')).status).toBe(404)
    const mandate = intent()
    await register({ mandate })
    expect(await register({ mandate })).toBe(409)
    expect(await revoke('m-1')).toBe(200)
    expect(await revoke('m-1')).toBe(409)
    expect(await summary('m-1')).toHaveLength(2)
  })

  it('registers and revokes even when events cannot be written', async () => {
    const working = trustNamespace()
    const stub = working.get('x')
    const broken = new Proxy(stub, { get: (t, k) => (k === 'recentEvents' ? async () => { throw new Error('down') } : t[k as keyof typeof t]) })
    bindCloudflare({ TRUST_STORE: { ...working, get: () => broken } })
    expect(await register({ mandate: intent() })).toBe(201)
    expect(await revoke('m-1')).toBe(200)
    expect((await graph('m-1')).status).toBe(404)
  })
})

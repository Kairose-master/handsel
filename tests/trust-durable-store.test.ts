/**
 * The trust routes with no Postgres: TrustStoreDO's own statements on SQLite,
 * reached through the binding. Any database use fails.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ postgres: 0 }))
vi.mock('@/lib/db', () => {
  const refuse = () => {
    mocks.postgres++
    throw new Error('Postgres was used')
  }
  return { pool: { query: refuse }, db: { select: refuse, insert: refuse, update: refuse, transaction: refuse } }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { GET as callgraphRoute } from '@/app/api/callgraph/[taskId]/route'
import { GET as mandateRoute, PATCH as revokeRoute } from '@/app/api/mandates/[id]/route'
import { GET as listRoute, POST as registerRoute } from '@/app/api/mandates/route'
import { GET as receiptRoute } from '@/app/api/receipts/[id]/route'
import { appendCallGraphEvent, verifyDagIntegrity } from '@/lib/callgraph/dag'
import { createHyperedge, deleteHyperedge, updateHyperedge } from '@/lib/callgraph/hypergraph'
import type { SqlStorage } from '@/lib/pomi/durable-object'
import { trustStoreObject } from '@/lib/trust/durable-object'
import type { DurableTrustNamespace, DurableTrustStub } from '@/lib/trust/durable-store'
import { generateEd25519KeyPair, hashCanonical, signEnvelope } from '@/lib/trust/envelope'
import { signCartMandate, signIntentMandate, type IntentMandate } from '@/lib/trust/mandates'
import { issueSignedReceipt } from '@/lib/trust/receipts'
import { trustStorage, TrustStorageUnavailable } from '@/lib/trust/storage'

const HOUR = 3_600_000
const globals = globalThis as unknown as Record<symbol, unknown>
const CONTEXT = Symbol.for('__cloudflare-context__')
const [principal, delegate, subDelegate, server] = Array.from({ length: 4 }, generateEd25519KeyPair)

const StoreObject = trustStoreObject(class {
  constructor(..._: unknown[]) {}
})

/** A namespace whose stubs copy values and answer later, as RPC does. */
function namespace(database = new DatabaseSync(':memory:')): DurableTrustNamespace {
  const sql: SqlStorage = {
    exec(text, ...bindings) {
      const rows = database.prepare(text).all(...bindings).map((r) => ({ ...r }))
      return { toArray: () => rows }
    },
  }
  const object = new StoreObject({ storage: { sql } }, {}) as unknown as Record<string, (...args: unknown[]) => unknown>
  const stub = new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => structuredClone(object[method](...structuredClone(args))) })
  return { idFromName: (name) => name, get: () => stub as DurableTrustStub }
}
const bind = (env: Record<string, unknown>) => void (globals[CONTEXT] = { env })

beforeEach(() => {
  mocks.postgres = 0
  bind({ TRUST_STORE: namespace() })
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('TRUST_PRINCIPAL_KEYS', JSON.stringify({ alice: principal.publicKeyPem }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  delete globals[CONTEXT]
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const URL_BASE = 'https://handsel.example/api/mandates'
const read = async (response: Response) => ({ status: response.status, body: await response.json() })
const at = (id: string) => ({ params: Promise.resolve({ id }) })
const post = async (body: unknown) => read(await registerRoute(new Request(URL_BASE, { method: 'POST', body: JSON.stringify(body) })))
const get = async (id: string) => read(await mandateRoute(new Request(`${URL_BASE}/${id}`), at(id)))
const list = async (query = '') => read(await listRoute(new Request(`${URL_BASE}${query}`)))
const graph = async (taskId: string) => read(await callgraphRoute(new Request('https://handsel.example'), { params: Promise.resolve({ taskId }) }))
const receiptAt = async (id: string) => read(await receiptRoute(new Request('https://handsel.example'), at(id)))
const revokeRequest = (id: string, key: string) =>
  new Request(`${URL_BASE}/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ envelope: signEnvelope({ mandateId: id }, key, { callerId: 'alice', target: `mandates/${id}`, action: 'mandate.revoke' }) }),
  })
const revoke = async (id: string, key = principal.privateKeyPem) => read(await revokeRoute(revokeRequest(id, key), at(id)))

const intent = (over: Partial<IntentMandate> = {}, key = principal.privateKeyPem) =>
  signIntentMandate(
    {
      mandateId: 'm-1', principalId: 'alice', delegateId: 'bob', delegatePublicKey: delegate.publicKeyPem, scopeTools: ['pay'],
      maxPerTxMicroUsdc: 60, maxDailyMicroUsdc: 100, issuedAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over,
    },
    key,
  )
const child = (over: Partial<IntentMandate> = {}) =>
  intent(
    {
      mandateId: 'm-2', parentMandateId: 'm-1', principalId: 'bob', delegateId: 'carol', delegatePublicKey: subDelegate.publicKeyPem,
      expiresAt: Date.now() + HOUR / 2, ...over,
    },
    delegate.privateKeyPem,
  )
const cart = (mandateId: string, total: number, intentMandateId = 'm-1', key = delegate.privateKeyPem) =>
  signCartMandate(
    {
      mandateId, intentMandateId, payeeId: 'shop', action: 'pay', totalMicroUsdc: total,
      items: [{ id: 'i', quantity: 1, unitPriceMicroUsdc: total }], expiresAt: Date.now() + HOUR / 4,
    },
    key,
  )

describe('choosing the storage', () => {
  it('keeps the Durable Object and its data when DATABASE_URL is turned on', async () => {
    const mandate = intent()
    expect((await post({ mandate })).status).toBe(201)
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    expect((await list()).body.mandates).toMatchObject([{ id: mandate.mandateId }])
    expect(mocks.postgres).toBe(0)
  })

  it('uses Postgres when DATABASE_URL is set and there is no binding', async () => {
    bind({})
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    expect((await list()).status).toBe(503) // the mocked database refuses
    expect(mocks.postgres).toBe(1)
  })

  it('uses the Durable Object without DATABASE_URL', async () => {
    expect(await list()).toEqual({ status: 200, body: { mandates: [] } })
    expect(mocks.postgres).toBe(0)
  })

  it.each<[string, () => void]>([
    ['no binding', () => bind({})],
    ['no Cloudflare context', () => void delete globals[CONTEXT]],
    ['a binding that is not a namespace', () => bind({ TRUST_STORE: 'x' })],
    ['an object that fails', () => bind({ TRUST_STORE: { idFromName: () => 'id', get: () => new Proxy({}, { get: () => async () => { throw new Error('down') } }) } })],
  ])('answers 503 in UTF-8 JSON on every stored route with %s', async (_name, arrange) => {
    arrange()
    const parentMandate = intent()
    const responses = await Promise.all([
      listRoute(new Request(URL_BASE)),
      registerRoute(new Request(URL_BASE, { method: 'POST', body: JSON.stringify({ mandate: parentMandate }) })),
      registerRoute(new Request(URL_BASE, { method: 'POST', body: JSON.stringify({ mandate: cart('c-1', 1), parentMandate }) })),
      mandateRoute(new Request(URL_BASE), at('m-1')),
      revokeRoute(revokeRequest('m-1', principal.privateKeyPem), at('m-1')),
      receiptRoute(new Request(URL_BASE), at('r-1')),
      callgraphRoute(new Request(URL_BASE), { params: Promise.resolve({ taskId: 't-1' }) }),
    ])
    for (const response of responses) {
      expect(response.status).toBe(503)
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
      expect((await response.json()).error).toMatch(/store unavailable/)
    }
    expect(mocks.postgres).toBe(0)
  })

  it('names what is missing', async () => {
    bind({})
    await expect(trustStorage()).rejects.toThrow(TrustStorageUnavailable)
  })
})

describe('mandates on the Durable Object', () => {
  it('registers a root once and reads it back, across object restarts', async () => {
    const database = new DatabaseSync(':memory:')
    bind({ TRUST_STORE: namespace(database) })
    const mandate = intent()
    const created = await post({ mandate })
    expect(created).toMatchObject({
      status: 201,
      body: { mandate: { id: 'm-1', mandateType: 'intent', issuerId: 'alice', parentMandateId: null, scopeTools: ['pay'], currency: 'USDC', revokedAt: null } },
    })
    expect(created.body.mandate.expiresAt).toBe(new Date(mandate.expiresAt).toISOString())
    expect(created.body.mandate).not.toHaveProperty('spentTodayMicroUsdc')

    bind({ TRUST_STORE: namespace(database) })
    expect(await post({ mandate })).toMatchObject({ status: 409, body: { code: 'duplicate' } })
    expect(await get('m-1')).toEqual({ status: 200, body: { mandate: created.body.mandate, status: 'active' } })
    expect((await get('nope')).status).toBe(404)
  })

  it('keeps the signature and signer checks', async () => {
    expect(await post({ mandate: { ...intent(), maxDailyMicroUsdc: 9999 } })).toMatchObject({ status: 401, body: { code: 'bad_signature' } })
    expect(await post({ mandate: intent({}, delegate.privateKeyPem) })).toMatchObject({ status: 403, body: { code: 'untrusted_signer' } })
    expect((await list()).body.mandates).toEqual([])
  })

  it('lists newest first and filters', async () => {
    const parentMandate = intent()
    await post({ mandate: parentMandate })
    await post({ mandate: child(), parentMandate })
    await post({ mandate: cart('c-1', 5), parentMandate })
    const ids = async (query?: string) => (await list(query)).body.mandates.map((m: { id: string }) => m.id)
    expect(await ids()).toEqual(['c-1', 'm-2', 'm-1'])
    expect(await ids('?limit=1')).toEqual(['c-1'])
    expect(await ids('?type=intent')).toEqual(['m-2', 'm-1'])
    expect(await ids('?parentMandateId=m-1&issuerId=bob&type=cart')).toEqual(['c-1'])
    expect(await ids("?subjectId=' OR 1=1 --")).toEqual([])
    expect((await list('?type=other')).status).toBe(400)
  })

  it('charges a cart to every mandate above it', async () => {
    const root = intent({ maxPerTxMicroUsdc: 100 })
    const sub = child({ maxPerTxMicroUsdc: 100 })
    await post({ mandate: root })
    expect((await post({ mandate: sub, parentMandate: root })).status).toBe(201)
    expect((await post({ mandate: cart('c-1', 70), parentMandate: root })).status).toBe(201)
    const under = (id: string, total: number) => post({ mandate: cart(id, total, 'm-2', subDelegate.privateKeyPem), parentMandate: sub })
    expect((await under('c-2', 31)).body.code).toBe('over_daily_limit')
    expect((await under('c-2', 30)).status).toBe(201)
    expect((await post({ mandate: cart('c-3', 1), parentMandate: root })).body.code).toBe('over_daily_limit')
  })

  it('starts a new budget at UTC midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 29, 23, 59) })
    const parentMandate = intent()
    await post({ mandate: parentMandate })
    for (const id of ['c-1', 'c-2']) expect((await post({ mandate: cart(id, 50), parentMandate })).status).toBe(201)
    expect((await post({ mandate: cart('c-3', 1), parentMandate })).body.code).toBe('over_daily_limit')
    vi.setSystemTime(Date.UTC(2026, 11, 30, 0, 0))
    expect((await post({ mandate: cart('c-3', 50), parentMandate })).status).toBe(201)
  })

  it('never lets concurrent carts overspend together', async () => {
    const parentMandate = intent()
    await post({ mandate: parentMandate })
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => post({ mandate: cart(`c-${i}`, 30), parentMandate })))
    expect(results.filter((r) => r.status === 201)).toHaveLength(3)
    for (const r of results.filter((r) => r.status !== 201)) expect(r.body.code).toBe('over_daily_limit')
  })

  it('refuses a cart whose parent was revoked between the check and the write', async () => {
    const parentMandate = intent()
    await post({ mandate: parentMandate })
    const { mandates } = await trustStorage()
    const seen: boolean[] = []
    const outcome = await mandates.insertUnder('m-1', 8, async (chain) => {
      const revoked = chain![0].revokedAt !== null
      seen.push(revoked)
      if (revoked) return { status: 422, code: 'revoked', reason: 'revoked' }
      await mandates.revoke('m-1')
      const { spentTodayMicroUsdc: _s, currency: _c, revokedAt: _r, createdAt: _a, ...row } = chain![0]
      return { ...row, id: 'c-1', mandateType: 'cart', parentMandateId: 'm-1' }
    })
    expect(seen).toEqual([false, true])
    expect(outcome).toMatchObject({ code: 'revoked' })
    expect((await get('c-1')).status).toBe(404)
  })

  it('revokes once, for a key in the chain, and ends what was delegated', async () => {
    const parentMandate = intent()
    await post({ mandate: parentMandate })
    await post({ mandate: child(), parentMandate })
    expect((await revoke('m-1', server.privateKeyPem)).status).toBe(403)
    expect(await revoke('m-1')).toMatchObject({ status: 200, body: { status: 'revoked' } })
    expect((await revoke('m-1')).status).toBe(409)
    expect((await get('m-2')).body).toMatchObject({ status: 'revoked', mandate: { revokedAt: null } })
    expect((await post({ mandate: cart('c-1', 1), parentMandate })).body.code).toBe('revoked')
    expect((await post({ mandate: child({ mandateId: 'm-3', parentMandateId: 'gone' }), parentMandate: intent({ mandateId: 'gone' }) })).body.code).toBe('wrong_parent')
  })
})

describe('the call graph on the Durable Object', () => {
  const edge = {
    taskId: 'task-1', escrowAddress: `0x${'1'.repeat(40)}`, chainId: 84532, mode: 'independent_evaluator' as const,
    requesterId: 'req', evaluatorId: 'eval', bountyMicroUsdc: 5_000_000, specHash: 'a'.repeat(64), challengeWindowSec: 60,
  }

  it('returns a verifiable graph with its escrow and without metadata', async () => {
    const { callGraph, hyperedges } = await trustStorage()
    const base = { taskId: 'task-1', actorId: 'agent-1', ifcLabel: 'trusted_system' as const }
    const root = await appendCallGraphEvent(callGraph, { ...base, eventType: 'posted', payload: 1, metadata: { secret: 1 } })
    const next = await appendCallGraphEvent(callGraph, { ...base, eventType: 'fetched', payload: 2, parentHashes: [root.eventHash], ifcLabel: 'untrusted_data' })
    expect(await appendCallGraphEvent(callGraph, { ...base, eventType: 'posted', payload: 1 })).toEqual(root)
    expect(await callGraph.find('other', [root.eventHash])).toEqual([])
    await createHyperedge(hyperedges, edge)

    const { status, body } = await graph('task-1')
    expect(status).toBe(200)
    expect(body.integrity).toEqual({ valid: true, errors: [] })
    expect(body.events.map((e: { eventHash: string }) => e.eventHash).sort()).toEqual([root.eventHash, next.eventHash].sort())
    expect(verifyDagIntegrity(body.events).valid).toBe(true)
    expect(body.hyperedge).toMatchObject({ evaluatorId: 'eval', workerId: null, status: 'open' })
    expect(JSON.stringify(body)).not.toContain('secret')
    expect((await graph('task-2')).status).toBe(404)
  })

  it('keeps one escrow per task and refuses a stale update', async () => {
    const { hyperedges } = await trustStorage()
    const created = await createHyperedge(hyperedges, edge)
    await expect(createHyperedge(hyperedges, edge)).rejects.toThrow('already has an escrow')
    const accepted = await updateHyperedge(hyperedges, created.edgeId, { workerId: 'worker', status: 'accepted' })
    expect(await hyperedges.get(created.edgeId)).toEqual(accepted)
    expect(await hyperedges.replace(created, { ...created, status: 'cancelled' })).toBe(false)
    expect(await deleteHyperedge(hyperedges, created.edgeId)).toBe(true)
    expect(await hyperedges.get(created.edgeId)).toBeNull()
  })
})

describe('receipts on the Durable Object', () => {
  const receipt = issueSignedReceipt(
    { receiptId: 'r-1', requestId: 'q-1', target: 't', action: 'a', reqHash: hashCanonical(1), nonce: 'n-1', status: 'completed', result: 'ok' },
    server.privateKeyPem,
  )
  const row = { ...receipt, issuedAt: new Date(receipt.issuedAt), mandateId: null, callerId: null }

  it('returns the receipt exactly as signed, once per nonce', async () => {
    const { receipts } = await trustStorage()
    expect(await receipts.insert(row)).toBe(true)
    expect(await receipts.insert({ ...row, receiptId: 'r-2' })).toBe(false)
    expect(await receiptAt('r-1')).toEqual({ status: 200, body: { receipt } })
    expect((await receiptAt('r-2')).status).toBe(404)
  })

  it('withholds a receipt that does not verify', async () => {
    await (await trustStorage()).receipts.insert({ ...row, status: 'failed' })
    expect(await receiptAt('r-1')).toMatchObject({ status: 500, body: { code: 'bad_signature' } })
  })
})

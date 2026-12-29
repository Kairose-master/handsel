import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Each awaited query takes the next queued result; an Error is thrown. An
 *  empty queue throws too, so a test must account for every query. */
const mocks = vi.hoisted(() => ({ results: [] as unknown[], loaded: 0 }))

vi.mock('@/lib/db', () => {
  mocks.loaded++
  const query = (): unknown =>
    new Proxy(() => {}, {
      get: (_t, prop) =>
        prop === 'then'
          ? (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
              const next = mocks.results.length ? mocks.results.shift() : new Error('unexpected query')
              return next instanceof Error ? reject(next) : resolve(next)
            }
          : query(),
      apply: () => query(),
    })
  const db = { select: query(), insert: query(), update: query(), execute: query(), transaction: (fn: (tx: unknown) => unknown) => fn(db) }
  return { db }
})
vi.mock('@/lib/rate-limit', () => ({ clientIp: () => 'test', rateLimited: () => false }))

import { POST as verifyPost } from '@/app/api/receipts/verify/route'
import {
  appendCallGraphEvent,
  computeEventHash,
  createMemoryCallGraphStore,
  verifyDagIntegrity,
  type CallGraphEvent,
  type CallGraphStore,
} from '@/lib/callgraph/dag'
import {
  createHyperedge,
  createMemoryHyperedgeStore,
  deleteHyperedge,
  getHyperedge,
  listHyperedgesByTask,
  updateHyperedge,
  type CreateHyperedgeInput,
} from '@/lib/callgraph/hypergraph'
import { generateEd25519KeyPair, hashCanonical, signEnvelope } from '@/lib/trust/envelope'
import { signCartMandate, signIntentMandate, type IntentMandate } from '@/lib/trust/mandates'
import { issueSignedReceipt } from '@/lib/trust/receipts'

const principal = generateEd25519KeyPair()
const delegate = generateEd25519KeyPair()
const server = generateEd25519KeyPair()
const HOUR = 3_600_000

beforeEach(() => {
  mocks.results = []
  vi.stubEnv('DATABASE_URL', 'postgres://mocked')
  vi.stubEnv('TRUST_PRINCIPAL_KEYS', JSON.stringify({ alice: principal.publicKeyPem }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const jsonRequest = (body: unknown, method = 'POST') =>
  new Request('https://handsel.example/api', { method, body: typeof body === 'string' ? body : JSON.stringify(body) })

// ── Merkle DAG ─────────────────────────────────────────────────────────────

const base = { taskId: 'task-1', actorId: 'agent-1', ifcLabel: 'trusted_system' as const }

/** root → (left: untrusted, right: trusted) → merge */
async function diamond(store: CallGraphStore = createMemoryCallGraphStore()) {
  const root = await appendCallGraphEvent(store, { ...base, eventType: 'posted', payload: { bounty: 5 } })
  const left = await appendCallGraphEvent(store, {
    ...base, eventType: 'fetched', payload: 'web page', parentHashes: [root.eventHash], ifcLabel: 'untrusted_data',
  })
  const right = await appendCallGraphEvent(store, { ...base, eventType: 'planned', payload: null, parentHashes: [root.eventHash] })
  const merge = await appendCallGraphEvent(store, {
    ...base, eventType: 'submitted', payload: { ok: true }, parentHashes: [left.eventHash, right.eventHash], receiptId: 'r-1',
  })
  return { store, root, left, right, merge, events: await store.listByTask('task-1') }
}

describe('call-graph DAG', () => {
  it('builds a hash chain that verifies in any order', async () => {
    const { events, root, merge } = await diamond()
    expect(events).toHaveLength(4)
    expect(root.eventHash).toBe(computeEventHash(root))
    expect(merge.parentHashes).toHaveLength(2)
    expect(verifyDagIntegrity(events)).toEqual({ valid: true, errors: [] })
    expect(verifyDagIntegrity([...events].reverse()).valid).toBe(true)
  })

  it('propagates taint to children and grandchildren, and only along edges', async () => {
    const { store, right, merge } = await diamond()
    expect(right.ifcLabel).toBe('trusted_system')
    expect(merge.ifcLabel).toBe('untrusted_data')
    const later = await appendCallGraphEvent(store, {
      ...base, eventType: 'graded', payload: 1, parentHashes: [merge.eventHash], ifcLabel: 'user_approved',
    })
    expect(later.ifcLabel).toBe('untrusted_data')
  })

  it.each<[string, Partial<CallGraphEvent>]>([
    ['payloadHash', { payloadHash: hashCanonical('forged') }],
    ['parentHashes', { parentHashes: [] }],
    ['ifcLabel', { ifcLabel: 'trusted_system' }],
    ['actorId', { actorId: 'mallory' }],
    ['eventType', { eventType: 'refunded' }],
    ['receiptId', { receiptId: null }],
    ['taskId', { taskId: 'task-2' }],
  ])('catches a tampered %s', async (_field, change) => {
    const { events, merge } = await diamond()
    const tampered = events.map((e) => (e.eventHash === merge.eventHash ? { ...e, ...change } : e))
    expect(verifyDagIntegrity(tampered).errors).toContain(`${merge.eventHash}: content does not match eventHash`)
  })

  it('catches a rewritten ancestor even when its own hash is recomputed', async () => {
    const { events, root } = await diamond()
    const forged = { ...root, payloadHash: hashCanonical({ bounty: 500 }) }
    forged.eventHash = computeEventHash(forged)
    const result = verifyDagIntegrity(events.map((e) => (e.eventHash === root.eventHash ? forged : e)))
    expect(result.valid).toBe(false)
    expect(result.errors.join()).toContain(`parent ${root.eventHash} is missing`)
  })

  it('catches a laundered label even when the hash is recomputed', async () => {
    const { events, merge } = await diamond()
    const forged: CallGraphEvent = { ...merge, ifcLabel: 'user_approved' }
    forged.eventHash = computeEventHash(forged)
    const { errors } = verifyDagIntegrity(events.map((e) => (e.eventHash === merge.eventHash ? forged : e)))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('more trusted than parent')
  })

  it('reports cycles, duplicates, mixed tasks, garbage and an empty set', async () => {
    const { events, root, merge } = await diamond()
    const loop = events.map((e) => (e.eventHash === root.eventHash ? { ...e, parentHashes: [merge.eventHash] } : e))
    expect(verifyDagIntegrity(loop).errors).toContain('parent links form a cycle')
    expect(verifyDagIntegrity([...events, root]).errors).toEqual([`${root.eventHash}: duplicate event`])
    const other = await appendCallGraphEvent(createMemoryCallGraphStore(), { ...base, taskId: 'task-2', eventType: 'x', payload: 1 })
    expect(verifyDagIntegrity([...events, other]).errors).toEqual(['events belong to more than one task'])
    expect(verifyDagIntegrity([null, { ...root, ifcLabel: 'toString' }] as never).errors).toHaveLength(2)
    expect(verifyDagIntegrity([]).valid).toBe(false)
  })

  it('refuses unknown, foreign or corrupted parents, and is idempotent', async () => {
    const { store, root, left } = await diamond()
    const child = { ...base, eventType: 'x', payload: 1 }
    await expect(appendCallGraphEvent(store, { ...child, parentHashes: ['a'.repeat(64)] })).rejects.toThrow('not recorded')
    await expect(appendCallGraphEvent(store, { ...child, taskId: 'task-2', parentHashes: [root.eventHash] })).rejects.toThrow('not recorded')
    const lying: CallGraphStore = { ...store, find: async () => [{ ...left, ifcLabel: 'trusted_system' }] }
    await expect(appendCallGraphEvent(lying, { ...child, parentHashes: [left.eventHash] })).rejects.toThrow('fails its own hash')

    const again = await appendCallGraphEvent(store, { ...base, eventType: 'posted', payload: { bounty: 5 } })
    expect(again.eventHash).toBe(root.eventHash)
    expect(await store.listByTask('task-1')).toHaveLength(4)
  })
})

// ── hypergraph ─────────────────────────────────────────────────────────────

const edge: CreateHyperedgeInput = {
  taskId: 'task-1',
  escrowAddress: `0x${'1'.repeat(40)}`,
  chainId: 84532,
  mode: 'independent_evaluator',
  requesterId: 'req',
  evaluatorId: 'eval',
  bountyMicroUsdc: 5_000_000,
  specHash: 'a'.repeat(64),
  challengeWindowSec: 3600,
}

describe('escrow hypergraph', () => {
  it.each<[string, Partial<CreateHyperedgeInput>, string]>([
    ['evaluator = requester', { evaluatorId: 'req' }, 'evaluator must not be the requester'],
    ['evaluator = worker', { workerId: 'eval' }, 'evaluator must not be the worker'],
    ['worker = requester', { workerId: 'req' }, 'worker must not be the requester'],
    ['a case variant', { evaluatorId: ' REQ ' }, 'evaluator must not be the requester'],
    ['no evaluator', { evaluatorId: null }, 'requires an evaluator'],
    ['work without a worker', { status: 'submitted' }, 'requires a worker'],
    ['an unknown mode', { mode: 'trust_me' as never }, 'unknown mode'],
  ])('refuses %s', async (_name, change, message) => {
    const store = createMemoryHyperedgeStore()
    await expect(createHyperedge(store, { ...edge, ...change })).rejects.toThrow(message)
    expect(await listHyperedgesByTask(store, 'task-1')).toEqual([])
  })

  it('creates, assigns, advances, queries and deletes', async () => {
    const store = createMemoryHyperedgeStore()
    const { edgeId } = await createHyperedge(store, edge)
    await expect(createHyperedge(store, edge)).rejects.toThrow('already has an escrow')
    await expect(updateHyperedge(store, edgeId, { workerId: 'eval' })).rejects.toThrow('evaluator must not be the worker')
    await updateHyperedge(store, edgeId, { workerId: 'work', status: 'accepted' })
    await expect(updateHyperedge(store, edgeId, { evaluatorId: 'friend' })).rejects.toThrow('cannot change')
    await updateHyperedge(store, edgeId, { status: 'completed' })
    await expect(updateHyperedge(store, edgeId, { status: 'refunded' })).rejects.toThrow('already completed')
    expect(await listHyperedgesByTask(store, 'task-1')).toMatchObject([{ workerId: 'work', status: 'completed' }])
    expect(await deleteHyperedge(store, edgeId)).toBe(true)
    expect(await getHyperedge(store, edgeId)).toBeNull()
  })

  it('refuses the loser of a concurrent assignment', async () => {
    const store = createMemoryHyperedgeStore()
    const { edgeId } = await createHyperedge(store, edge)
    const results = await Promise.allSettled(['w1', 'w2'].map((workerId) => updateHyperedge(store, edgeId, { workerId, status: 'accepted' })))
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
  })
})

// ── receipts ───────────────────────────────────────────────────────────────

const answered = { requestId: 'req-1', reqHash: hashCanonical({ q: 1 }), nonce: 'n-1' }
const receipt = issueSignedReceipt(
  { ...answered, receiptId: 'r-1', target: 'agent-1', action: 'grade', status: 'completed', result: { ok: true } },
  server.privateKeyPem,
)

describe('POST /api/receipts/verify', () => {
  const verify = async (body: unknown) => {
    const res = await verifyPost(jsonRequest(body))
    return { status: res.status, body: await res.json() }
  }

  it('verifies without ever loading the database', async () => {
    const res = await verify({ receipt, expectedRequest: answered, trustedServerKeys: [server.publicKeyPem] })
    expect(res).toEqual({ status: 200, body: { valid: true, correlated: true, signerPinned: true, accepted: true } })
    expect(mocks.loaded).toBe(0)
  })

  it('says so when correlation and signer were not checked', async () => {
    expect((await verify({ receipt })).body).toMatchObject({ valid: true, correlated: false, signerPinned: false })
  })

  it.each<[string, unknown, string]>([
    ['a tampered result', { receipt: { ...receipt, resultHash: hashCanonical('forged') } }, 'bad_signature'],
    ['a tampered status', { receipt: { ...receipt, status: 'failed' } }, 'bad_signature'],
    ['a missing signature', { receipt: { ...receipt, serverSignature: undefined } }, 'bad_signature'],
    ['a different request', { receipt, expectedRequest: { ...answered, requestId: 'req-2' } }, 'correlation_mismatch'],
    ['a different body', { receipt, expectedRequest: { ...answered, reqHash: hashCanonical({ q: 2 }) } }, 'correlation_mismatch'],
    ['an untrusted signer', { receipt, trustedServerKeys: [principal.publicKeyPem] }, 'untrusted_signer'],
    ['no receipt', {}, 'malformed'],
  ])('rejects %s', async (_name, body, code) => {
    const res = await verify(body)
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ valid: false, code })
  })

  it.each<[string, unknown]>([
    ['non-JSON', '{'],
    ['a misspelled check', { receipt, expected: answered }],
    ['a misspelled correlation field', { receipt, expectedRequest: { requestID: 'req-1' } }],
    ['an empty expectation', { receipt, expectedRequest: {} }],
    ['a non-object expectation', { receipt, expectedRequest: 'req-1' }],
    ['a null key list', { receipt, trustedServerKeys: null }],
  ])('refuses %s instead of skipping it', async (_name, body) => {
    expect((await verify(body)).status).toBe(400)
  })
})

// ── database-backed routes (imported late: the check above needs no db) ────

describe('GET /api/receipts/:id', () => {
  const get = async () => (await import('@/app/api/receipts/[id]/route')).GET(new Request('https://x'), { params: Promise.resolve({ id: 'r-1' }) })
  const row = { ...receipt, issuedAt: new Date(receipt.issuedAt), mandateId: null, callerId: null, createdAt: new Date() }

  it('returns the receipt byte-for-byte verifiable, and withholds a corrupted one', async () => {
    mocks.results = [[row]]
    expect((await (await get()).json()).receipt).toEqual(receipt)
    mocks.results = [[{ ...row, status: 'failed' }]]
    expect((await get()).status).toBe(500)
    mocks.results = [[]]
    expect((await get()).status).toBe(404)
    mocks.results = [new Error('down')]
    expect((await get()).status).toBe(503)
  })
})

describe('GET /api/callgraph/:taskId', () => {
  const get = async () => (await import('@/app/api/callgraph/[taskId]/route')).GET(new Request('https://x'), { params: Promise.resolve({ taskId: 'task-1' }) })

  it('reports both layers and never publishes metadata', async () => {
    const { events } = await diamond()
    const good = await createHyperedge(createMemoryHyperedgeStore(), edge)
    mocks.results = [events.map((e) => ({ ...e, metadata: { secret: 1 } })), [good]]
    const body = await (await get()).json()
    expect(body.integrity).toEqual({ valid: true, errors: [] })
    expect(body.hyperedge.evaluatorId).toBe('eval')
    expect(JSON.stringify(body)).not.toContain('secret')
    expect(verifyDagIntegrity(body.events).valid).toBe(true)

    mocks.results = [events, [{ ...good, evaluatorId: 'req' }]]
    expect((await (await get()).json()).integrity).toEqual({ valid: false, errors: ['hyperedge: evaluator must not be the requester'] })
    mocks.results = [[], []]
    expect((await get()).status).toBe(404)
  })
})

describe('mandate routes', () => {
  const intent = (over: Partial<IntentMandate> = {}, key = principal.privateKeyPem) =>
    signIntentMandate(
      {
        mandateId: 'm-1', principalId: 'alice', delegateId: 'bob', delegatePublicKey: delegate.publicKeyPem, scopeTools: ['pay'],
        maxPerTxMicroUsdc: 60, maxDailyMicroUsdc: 100, issuedAt: Date.now() - 1000, expiresAt: Date.now() + HOUR, ...over,
      },
      key,
    )
  const cart = (total: number) =>
    signCartMandate(
      {
        mandateId: 'c-1', intentMandateId: 'm-1', payeeId: 'shop', action: 'pay', totalMicroUsdc: total,
        items: [{ id: 'i', quantity: 1, unitPriceMicroUsdc: total }], expiresAt: Date.now() + HOUR,
      },
      delegate.privateKeyPem,
    )
  const rowOf = (m: IntentMandate, over = {}) => ({
    id: m.mandateId, mandateType: 'intent', issuerId: m.principalId, subjectId: m.delegateId, parentMandateId: m.parentMandateId ?? null,
    scopeTools: m.scopeTools, maxPerTxMicroUsdc: m.maxPerTxMicroUsdc, maxDailyMicroUsdc: m.maxDailyMicroUsdc, spentTodayMicroUsdc: 0,
    signature: m.signature, publicKey: m.publicKey, issuedAt: new Date(m.issuedAt), expiresAt: new Date(m.expiresAt), revokedAt: null, ...over,
  })
  const post = async (body: unknown) => {
    const res = await (await import('@/app/api/mandates/route')).POST(jsonRequest(body))
    return { status: res.status, code: (await res.json()).code }
  }

  it('registers a trusted root once', async () => {
    const mandate = intent()
    mocks.results = [[rowOf(mandate)]]
    expect(await post({ mandate })).toEqual({ status: 201, code: undefined })
    mocks.results = [[]]
    expect(await post({ mandate })).toEqual({ status: 409, code: 'duplicate' })
  })

  it('refuses forged, untrusted and expired roots before touching the database', async () => {
    expect(await post({ mandate: { ...intent(), maxDailyMicroUsdc: 10_000 } })).toEqual({ status: 401, code: 'bad_signature' })
    expect(await post({ mandate: intent({}, delegate.privateKeyPem) })).toEqual({ status: 403, code: 'untrusted_signer' })
    expect(await post({ mandate: intent({ expiresAt: Date.now() - 1 }) })).toEqual({ status: 422, code: 'expired' })
    vi.stubEnv('TRUST_PRINCIPAL_KEYS', '')
    expect(await post({ mandate: intent() })).toEqual({ status: 403, code: 'untrusted_signer' })
  })

  it('refuses a cart that would overspend, and one under a revoked or altered intent', async () => {
    const parentMandate = intent()
    const row = rowOf(parentMandate)
    mocks.results = [[row], { rows: [{ total: '50' }] }, [{ id: 'c-1' }]]
    expect((await post({ mandate: cart(50), parentMandate })).status).toBe(201)
    mocks.results = [[row], { rows: [{ total: '51' }] }]
    expect((await post({ mandate: cart(50), parentMandate })).code).toBe('over_daily_limit')
    mocks.results = [[row], { rows: [{ total: '0' }] }]
    expect((await post({ mandate: cart(61), parentMandate })).code).toBe('over_per_tx_limit')
    mocks.results = [[row], { rows: [] }]
    expect((await post({ mandate: cart(1), parentMandate })).code).toBe('invalid_spend')
    mocks.results = [[{ ...row, revokedAt: new Date() }]]
    expect((await post({ mandate: cart(1), parentMandate })).code).toBe('revoked')
    mocks.results = [[row], { rows: [{ total: '0' }] }]
    expect((await post({ mandate: cart(50), parentMandate: intent({ maxDailyMicroUsdc: 9999 }) })).code).toBe('wrong_parent')
  })

  it('revokes only for a key in the chain, and only once', async () => {
    const { DELETE } = await import('@/app/api/mandates/[id]/route')
    const revoke = async (key: string, action = 'mandate.revoke') => {
      const envelope = signEnvelope({ mandateId: 'm-1' }, key, { callerId: 'alice', target: 'mandates/m-1', action })
      const res = await DELETE(jsonRequest({ envelope }, 'DELETE'), { params: Promise.resolve({ id: 'm-1' }) })
      return res.status
    }
    const row = rowOf(intent())
    mocks.results = [[row], [{ ...row, revokedAt: new Date() }]]
    expect(await revoke(principal.privateKeyPem)).toBe(200)
    mocks.results = [[row], []]
    expect(await revoke(principal.privateKeyPem)).toBe(409)
    mocks.results = [[row]]
    expect(await revoke(delegate.privateKeyPem)).toBe(403)
    mocks.results = [[row]]
    expect(await revoke(principal.privateKeyPem, 'mandate.read')).toBe(401)
  })
})

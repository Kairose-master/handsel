/** The MCP gate on the same store /api/mandates writes to, with no Postgres. */
import { DatabaseSync } from 'node:sqlite'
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
import { GET as receiptRoute } from '@/app/api/receipts/[id]/route'
import type { CallGraphEvent } from '@/lib/callgraph/dag'
import { gateToolCall, postgresTrustStore, type GateOptions } from '@/lib/mcp/permission-gate'
import { toolText } from '@/lib/mcp/rpc'
import { TOOLS } from '@/lib/mcp/tools-manifest'
import { generateEd25519KeyPair, signEnvelope } from '@/lib/trust/envelope'
import { signIntentMandate, type IntentMandateDraft } from '@/lib/trust/mandates'
import { issueSignedReceipt } from '@/lib/trust/receipts'
import { trustStorage } from '@/lib/trust/storage'
import { bindCloudflare, trustNamespace, unbindCloudflare } from './helpers/trust-durable'

const [principal, delegate, server, stranger] = Array.from({ length: 4 }, generateEd25519KeyPair)
const USER = 'user-1'
const TARGET = 'https://handsel.test/api/mcp'
const args = { to_agent_id: 'a2', amount_usdc: '0.25' }
let database: DatabaseSync

beforeEach(() => {
  mocks.postgres = 0
  database = new DatabaseSync(':memory:')
  bindCloudflare({ TRUST_STORE: trustNamespace(database) })
  vi.stubEnv('DATABASE_URL', '')
  vi.stubEnv('MCP_STRICT_ENVELOPE', 'true')
  vi.stubEnv('HANDSEL_RECEIPT_SIGNING_KEY', server.privateKeyPem)
  vi.stubEnv('TRUST_PRINCIPAL_KEYS', JSON.stringify({ [USER]: principal.publicKeyPem }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  unbindCloudflare()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const mandateOf = (over: Partial<IntentMandateDraft> = {}) =>
  signIntentMandate(
    {
      mandateId: 'm-1', principalId: USER, delegateId: 'bot-1', delegatePublicKey: delegate.publicKeyPem, scopeTools: ['fund_agent_usdc'],
      maxPerTxMicroUsdc: 1_000_000, maxDailyMicroUsdc: 600_000, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 3_600_000, ...over,
    },
    principal.privateKeyPem,
  )
const envelopeOf = (key = delegate.privateKeyPem) =>
  signEnvelope(args, key, { callerId: 'bot-1', target: TARGET, action: 'fund_agent_usdc', mandateId: 'm-1' })
const register = async (mandate = mandateOf()) => {
  const res = await registerRoute(new Request('https://x', { method: 'POST', body: JSON.stringify({ mandate }) }))
  expect(res.status).toBe(201)
  return mandate
}
const revoke = () => {
  const envelope = signEnvelope({ mandateId: 'm-1' }, principal.privateKeyPem, { callerId: USER, target: 'mandates/m-1', action: 'mandate.revoke' })
  return revokeRoute(new Request('https://x', { method: 'PATCH', body: JSON.stringify({ envelope }) }), { params: Promise.resolve({ id: 'm-1' }) })
}
const events = async (taskId: string): Promise<CallGraphEvent[]> => {
  const res = await graphRoute(new Request('https://x'), { params: Promise.resolve({ taskId }) })
  if (res.status === 404) return []
  const body = await res.json()
  expect(body.integrity).toEqual({ valid: true, errors: [] })
  return body.events
}
const allEvents = () =>
  database.prepare('SELECT task_id, event_type, metadata FROM call_graph_events').all() as { task_id: string; event_type: string; metadata: string }[]

async function call(meta: unknown, options: GateOptions = {}, userId = USER, tool = 'fund_agent_usdc', toolArgs: Record<string, unknown> = args) {
  const run = vi.fn(async () => toolText(7, 'done'))
  const res = await gateToolCall(7, { tool: TOOLS.find((t) => t.name === tool)!, args: toolArgs, userId, target: TARGET, meta }, run, options)
  const { result } = await res.json()
  return { ran: run.mock.calls.length, refused: result._meta.refused as string | undefined, receipt: result._meta.receipt }
}

describe('the gate on the Durable Object', () => {
  it('honours a mandate registered through the API and stores a readable receipt', async () => {
    const mandate = await register()
    const { ran, receipt } = await call({ envelope: envelopeOf(), mandate })
    expect(ran).toBe(1)
    const stored = await receiptRoute(new Request('https://x'), { params: Promise.resolve({ id: receipt.receiptId }) })
    expect((await stored.json()).receipt).toEqual(receipt)
    expect(mocks.postgres).toBe(0)
  })

  it('runs a replayed or racing envelope once', async () => {
    const mandate = await register()
    const meta = { envelope: envelopeOf(), mandate }
    const both = await Promise.all([call(meta), call(meta)])
    expect(both.map((r) => r.ran).sort()).toEqual([0, 1])
    bindCloudflare({ TRUST_STORE: trustNamespace(database) }) // the object restarts
    expect(await call(meta)).toMatchObject({ ran: 0, refused: 'replayed' })
  })

  it('never lets racing calls overspend together', async () => {
    const mandate = await register()
    const all = await Promise.all(Array.from({ length: 8 }, () => call({ envelope: envelopeOf(), mandate })))
    expect(all.filter((r) => r.ran)).toHaveLength(2) // 0.25 each under a cap of 0.60
    for (const r of all.filter((r) => !r.ran)) expect(r.refused).toBe('over_daily_limit')
  })

  it('refuses a revoked mandate, also when revoked after it was read', async () => {
    const mandate = await register()
    const { gate } = await trustStorage()
    const store = { ...gate, claimNonce: async (...a: Parameters<typeof gate.claimNonce>) => {
      const used = await gate.claimNonce(...a)
      await revoke()
      return used
    } }
    expect(await call({ envelope: envelopeOf(), mandate }, { store })).toMatchObject({ ran: 0, refused: 'over_daily_limit' })
    expect(await call({ envelope: envelopeOf(), mandate })).toMatchObject({ ran: 0, refused: 'revoked' })
  })

  it('refuses an unregistered mandate', async () => {
    expect(await call({ envelope: envelopeOf(), mandate: mandateOf() })).toMatchObject({ ran: 0, refused: 'mandate_unregistered' })
  })

  it('reserves only whole, non-negative amounts within the cap', async () => {
    await register()
    const { gate } = await trustStorage()
    for (const bad of [-1, 0.5, NaN, 101]) expect(await gate.reserveSpend('m-1', bad, 100)).toBe(false)
    expect(await gate.reserveSpend('nope', 1, 100)).toBe(false)
    expect(await gate.reserveSpend('m-1', 100, 100)).toBe(true)
    expect((await gate.findMandate('m-1'))!.spentTodayMicroUsdc).toBe(100)
  })

  it('fills in a claim once and never rewrites a signed receipt', async () => {
    const { gate, receipts } = await trustStorage()
    const envelope = envelopeOf()
    const issue = (receiptId: string) =>
      issueSignedReceipt({ receiptId, requestId: envelope.requestId, target: TARGET, action: 'x', reqHash: envelope.reqHash, nonce: envelope.nonce, status: 'completed', result: receiptId }, server.privateKeyPem)
    expect(await gate.claimNonce(envelope, { callerId: USER })).toBe(false)
    expect(await gate.claimNonce(envelope, { callerId: 'other' })).toBe(true)
    await gate.saveReceipt(issue('r-1'), { callerId: USER, mandateId: 'm-1' })
    await gate.saveReceipt(issue('r-2'), { callerId: 'other' })
    expect(await receipts.get('r-1')).toMatchObject({ callerId: USER, mandateId: 'm-1', action: 'x', status: 'completed' })
    expect(await receipts.get('r-2')).toBeNull()
    expect(database.prepare('SELECT count(*) AS n FROM signed_receipts').get()).toEqual({ n: 1 })
  })
})

describe('choosing the store', () => {
  it('still knows a registered and a revoked mandate when DATABASE_URL is turned on', async () => {
    const mandate = await register()
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    expect(await call({ envelope: envelopeOf(), mandate })).toMatchObject({ ran: 1 })
    await revoke()
    expect(await call({ envelope: envelopeOf(), mandate })).toMatchObject({ ran: 0, refused: 'revoked' })
    expect(mocks.postgres).toBe(0)
  })

  it('keeps postgresTrustStore when DATABASE_URL is set and there is no binding', async () => {
    bindCloudflare({})
    vi.stubEnv('DATABASE_URL', 'postgres://example')
    expect((await trustStorage()).gate).toBe(postgresTrustStore)
    expect(await call({ envelope: envelopeOf(), mandate: mandateOf() })).toMatchObject({ ran: 0, refused: 'mandate_unknown' })
    expect(mocks.postgres).toBeGreaterThan(0)
  })

  it.each([true, false])('refuses signed calls with neither store (strict: %s)', async (strict) => {
    bindCloudflare({})
    expect(await call({ envelope: envelopeOf(), mandate: mandateOf() }, { strict })).toMatchObject({ ran: 0, refused: 'trust_store_unavailable' })
    expect(mocks.postgres).toBe(0)
  })

  it('refuses when the object is down', async () => {
    bindCloudflare({ TRUST_STORE: { idFromName: () => 'id', get: () => new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => { throw new Error('down') }) }) } })
    expect(await call({ envelope: envelopeOf(), mandate: mandateOf() })).toMatchObject({ ran: 0, refused: 'mandate_unknown' })
  })
})

describe('gate events', () => {
  it('extends the mandate graph with the decision and its receipt', async () => {
    const mandate = await register()
    const { receipt } = await call({ envelope: envelopeOf(), mandate })
    await call({ envelope: envelopeOf(stranger.privateKeyPem), mandate })
    const graph = await events('m-1')
    const of = (type: string) => graph.find((e) => e.eventType === type)!
    expect(graph.map((e) => e.eventType).sort()).toEqual(['mandate.registered', 'mcp.receipt_issued', 'mcp.tool_allowed', 'mcp.tool_denied'])
    expect(of('mcp.tool_allowed').parentHashes).toEqual([of('mandate.registered').eventHash])
    expect(of('mcp.receipt_issued')).toMatchObject({ receiptId: receipt.receiptId, parentHashes: [of('mcp.tool_allowed').eventHash] })
    expect(of('mcp.tool_denied').parentHashes).toEqual([of('mcp.receipt_issued').eventHash])
  })

  it('does not let another account write into a mandate graph', async () => {
    const mandate = await register()
    expect(await call({ envelope: envelopeOf(), mandate }, {}, 'user-2')).toMatchObject({ refused: 'mandate_unregistered' })
    const own = signEnvelope(args, stranger.privateKeyPem, { callerId: 'user-2', target: TARGET, action: 'fund_agent_usdc', requestId: 'm-1' } as never)
    expect((await call({ envelope: own }, { strict: false }, 'user-2')).ran).toBe(1)
    expect((await events('m-1')).map((e) => e.eventType)).toEqual(['mandate.registered'])
    const written = allEvents().filter((e) => e.task_id !== 'm-1')
    expect(written.map((e) => e.event_type).sort()).toEqual(['mcp.receipt_issued', 'mcp.tool_allowed', 'mcp.tool_denied'])
    for (const e of written) expect(e.task_id).toMatch(/^mcp:/)
  })

  it('finds an unsigned call by the nonce in its receipt', async () => {
    const { receipt } = await call(undefined, { strict: false })
    expect((await events(`mcp:${receipt.nonce}`)).map((e) => e.eventType).sort()).toEqual(['mcp.receipt_issued', 'mcp.tool_allowed'])
  })

  it('stores neither arguments nor results', async () => {
    await call(undefined, { strict: false })
    expect(allEvents().map((e) => e.metadata).join()).not.toMatch(/"a2"|to_agent_id|amount_usdc|"done"|content/)
  })

  it('answers the same when the call graph cannot be written', async () => {
    const { gate } = await trustStorage()
    const mandate = await register()
    bindCloudflare({})
    expect(await call({ envelope: envelopeOf(), mandate }, { store: gate })).toMatchObject({ ran: 1, refused: undefined })
    expect(await call(undefined, { store: gate })).toMatchObject({ ran: 0, refused: 'envelope_required' })
  })
})

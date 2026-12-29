/**
 * The seams between the trust-stack work packages: each piece has its own
 * tests, and these check that they are actually connected and that each
 * connection fails closed.
 */
import { existsSync, readFileSync } from 'fs'
import { getTableName } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { hashTypedData, keccak256, toBytes, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  grade: vi.fn(),
  issue: vi.fn(),
  writeContract: vi.fn(),
  agentRow: { id: 'agent-1', erc8004Id: 7 as number | null },
}))
vi.mock('@/lib/oauth', () => ({ resolveMcpAuth: mocks.auth }))
vi.mock('@/lib/text-grading', () => ({ gradeTextSubmission: mocks.grade }))
vi.mock('@/lib/work-proof-store', () => ({ issueWorkProof: mocks.issue }))
vi.mock('@/lib/rate-limit', () => ({ rateLimited: () => false }))
vi.mock('@/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [mocks.agentRow] }) }) },
}))
vi.mock('@/lib/onchain/account', () => ({ sendAgentCall: vi.fn() }))
vi.mock('@/lib/onchain/clients', () => ({
  publicClient: vi.fn(),
  oracleAccount: vi.fn(),
  oracleWallet: () => ({ writeContract: mocks.writeContract }),
}))

import { POST } from '@/app/api/evaluator/verdict/route'
import { canonicalJson } from '@/lib/attestation'
import * as schema from '@/lib/db/schema'
import * as trust from '@/lib/db/schema-trust'
import { retrieveEngram } from '@/lib/engram/adapter'
import { encodeSubmitVerdict, verifyVerdictSignature } from '@/lib/onchain/verified-task-v2'
import { isPublicPath } from '@/lib/public-routes'
import { X402_RESOURCES } from '@/lib/x402-catalog'
import nextConfig from '../next.config.mjs'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('schema and routing', () => {
  it('re-exports the six trust tables from lib/db/schema', () => {
    const tables = ['consentMandate', 'signedReceipt', 'callGraphEvent', 'escrowHyperedge', 'evaluatorVerdict', 'engramLink'] as const
    for (const name of tables) expect(schema[name], name).toBe(trust[name])
    expect(tables.map((name) => getTableName(schema[name])).sort()).toEqual([
      'call_graph_events',
      'consent_mandates',
      'engram_links',
      'escrow_hyperedges',
      'evaluator_verdicts',
      'signed_receipts',
    ])
  })

  it('type-checks the build and serves the A2A card at both well-known paths', async () => {
    expect(readFileSync('next.config.mjs', 'utf8')).not.toContain('ignoreBuildErrors')
    const rewrites = await nextConfig.rewrites!()
    for (const source of ['/.well-known/agent.json', '/.well-known/agent-card.json']) {
      expect(rewrites).toContainEqual({ source, destination: '/api/a2a/agent-card' })
    }
    expect(existsSync('app/api/a2a/agent-card/route.ts')).toBe(true)
  })

  it('treats /trust as public', () => {
    expect(isPublicPath('/trust')).toBe(true)
  })
})

describe('the x402 paywall without X402_PAY_TO', () => {
  const PRODUCTION = [
    ['VERCEL_ENV', 'production'],
    ['CLOUDFLARE_ENV', 'production'],
    ['CF_PAGES', '1'],
  ] as const

  async function call(route: string, env: Record<string, string> = {}) {
    for (const name of ['X402_PAY_TO', 'VERCEL_ENV', 'CLOUDFLARE_ENV', 'CF_PAGES']) vi.stubEnv(name, env[name] ?? '')
    vi.resetModules() // middleware reads its env once, at load
    const { default: middleware } = await import('@/middleware')
    const [method, path] = route.split(' ')
    return middleware(new NextRequest(`https://handsel.example${path.replace('*', 'agent-1')}`, { method }))
  }

  it.each(PRODUCTION)('answers 503 on every priced route when %s=%s', async (name, value) => {
    for (const { route } of X402_RESOURCES) {
      const res = await call(route, { [name]: value })
      expect(res.status, route).toBe(503)
      expect(await res.json()).toEqual({ error: 'x402_paywall_unconfigured' })
    }
  })

  it('leaves production pages reachable', async () => {
    expect((await call('GET /', { VERCEL_ENV: 'production' })).status).toBe(200)
  })

  it('stays open in development and previews', async () => {
    expect((await call('GET /api/market/index')).headers.get('x-middleware-next')).toBe('1')
    expect((await call('GET /api/market/index', { VERCEL_ENV: 'preview' })).status).toBe(200)
  })

  it('charges instead of refusing once configured', async () => {
    const res = await call('GET /api/market/index', { VERCEL_ENV: 'production', X402_PAY_TO: `0x${'1'.repeat(40)}` })
    expect(res.status).toBe(402)
  })
})

describe('POST /api/evaluator/verdict', () => {
  const evaluator = privateKeyToAccount(`0x${'11'.repeat(32)}`)
  const escrow = { chainId: 84532, address: `0x${'2'.repeat(40)}` as const }
  const solver = `0x${'3'.repeat(40)}` as const
  const deliverable = 'the finished work ✓'
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
  const PROOF = { id: 'proof-1', proof: { contentHash: `0x${'a'.repeat(64)}` }, attester: `0x${'4'.repeat(40)}` }

  const v2Body = {
    target: 'handsel-v2',
    chainId: escrow.chainId,
    escrowAddress: escrow.address,
    taskId: '7',
    solver,
    submissionHash: keccak256(toBytes(deliverable)),
    deadline: String(deadline),
    spec: 'must be finished',
    deliverable,
  }
  const erc8195Body = {
    spec: 'must be finished',
    deliverable,
    taskId: '0x01',
    rewardBaseUnits: '5000000',
    awards: [{ worker: solver, amount: '5000000', rank: 0 }],
  }

  const graded = (passed: boolean | null) =>
    mocks.grade.mockResolvedValue({ passed, output: 'because', gradedAt: '2026-12-29T00:00:00.000Z' })
  const post = async (body: object) => {
    const res = await POST(new Request('https://handsel.example/api/evaluator/verdict', { method: 'POST', body: JSON.stringify(body) }))
    return { status: res.status, body: await res.json() }
  }

  beforeEach(() => {
    mocks.auth.mockResolvedValue({ userId: 'u1', email: 'evaluator@example.com' })
    mocks.issue.mockResolvedValue(PROOF)
  })

  it.each([true, false])('returns a V2 verdict the evaluator can sign when passed is %s', async (passed) => {
    graded(passed)
    const { status, body } = await post(v2Body)
    expect(status).toBe(200)
    expect(body).toMatchObject({ target: 'handsel-v2', taskId: '7', passed, decision: { submit: true } })

    const { typedData, digest, rationale } = body.decision
    const verdict = {
      ...typedData.message,
      taskId: BigInt(typedData.message.taskId),
      deadline: BigInt(typedData.message.deadline),
    }
    expect(verdict).toMatchObject({ taskId: 7n, solver, passed, deadline, submissionHash: v2Body.submissionHash })
    expect(verdict.rationaleHash).toBe(keccak256(toBytes(canonicalJson(rationale))))
    expect(hashTypedData({ ...typedData, message: verdict })).toBe(digest)

    const signature: Hex = await evaluator.signTypedData({ ...typedData, message: verdict })
    const nowSeconds = deadline - 1n
    expect(await verifyVerdictSignature({ escrow, verdict, evaluator: evaluator.address, signature, nowSeconds })).toBe(true)
    expect(encodeSubmitVerdict(verdict, signature)).toMatch(/^0x/)
  })

  it.each([
    ['handsel-v2', v2Body],
    ['erc8195', erc8195Body],
  ])('submits nothing for an indeterminate grade (%s)', async (target, request) => {
    graded(null)
    const { status, body } = await post(request)
    expect(status).toBe(200)
    expect(body).toMatchObject({ target, passed: null, decision: { submit: false, fallback: 'evaluatorTimeout' } })
    for (const field of ['args', 'typedData', 'digest']) expect(body.decision).not.toHaveProperty(field)
    expect(body).not.toHaveProperty('proof')
    expect(mocks.issue).not.toHaveBeenCalled()
  })

  it('submits nothing for a pass whose proof could not be issued', async () => {
    graded(true)
    mocks.issue.mockRejectedValue(new Error('storage down'))
    expect((await post(v2Body)).body.decision).toMatchObject({ submit: false })
  })

  it.each([
    ['another deliverable', { submissionHash: `0x${'b'.repeat(64)}` }, /submissionHash/],
    ['a mainnet chain', { chainId: 8453 }, /testnet-only/],
    ['a passed deadline', { deadline: '1' }, /deadline/],
    ['a bad solver', { solver: 'worker-1' }, /solver/],
    ['a bad task id', { taskId: '0x07' }, /taskId/],
    ['an unknown target', { target: 'handsel-v3' }, /target/],
  ])('refuses %s before grading', async (_name, change, message) => {
    const { status, body } = await post({ ...v2Body, ...change })
    expect(status).toBe(400)
    expect(body.error).toMatch(message)
    expect(mocks.grade).not.toHaveBeenCalled()
  })

  it('still defaults to the ERC-8195 output', async () => {
    graded(true)
    const { body } = await post(erc8195Body)
    expect(body.target).toBe('erc8195')
    expect(body.decision).toMatchObject({ submit: true, args: { verdictType: 0, evidenceHash: PROOF.proof.contentHash } })
  })
})

describe('ERC-8004 task feedback', () => {
  const input = { value: 95, tag1: 'quality', taskId: 'task-1', receiptId: 'rcpt-1', paymentProof: `0x${'c'.repeat(64)}` }

  async function load(configured: boolean) {
    for (const name of ['ERC8004_IDENTITY_ADDRESS', 'ERC8004_REPUTATION_ADDRESS', 'ERC8004_VALIDATION_ADDRESS']) {
      vi.stubEnv(name, configured ? `0x${'5'.repeat(40)}` : '')
    }
    vi.stubEnv('ORACLE_PRIVATE_KEY', configured ? `0x${'11'.repeat(32)}` : '')
    vi.resetModules()
    return import('@/lib/onchain/erc8004')
  }

  it.each(['taskId', 'receiptId', 'paymentProof'])('refuses without %s, even with no registry configured', async (field) => {
    const { publishTaskFeedback } = await load(false)
    await expect(publishTaskFeedback('agent-1', { ...input, [field]: ' ' })).rejects.toThrow(field)
  })

  it('publishes a document whose bytes match the on-chain hash', async () => {
    mocks.writeContract.mockResolvedValue('0xabc')
    const { publishTaskFeedback } = await load(true)
    expect(await publishTaskFeedback('agent-1', input)).toBe('0xabc')

    const { functionName, args } = mocks.writeContract.mock.calls[0][0]
    expect(functionName).toBe('giveFeedback')
    expect(args.slice(0, 5)).toEqual([7n, 95n, 0, 'quality', ''])
    const bytes = Buffer.from(args[6].split(',')[1], 'base64')
    expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({
      taskId: 'task-1',
      receiptId: 'rcpt-1',
      paymentProof: input.paymentProof,
    })
    expect(keccak256(new Uint8Array(bytes))).toBe(args[7])
  })

  it('does nothing when unconfigured', async () => {
    const { publishTaskFeedback } = await load(false)
    expect(await publishTaskFeedback('agent-1', input)).toBeNull()
    expect(mocks.writeContract).not.toHaveBeenCalled()
  })
})

describe('the Engram adapter', () => {
  const reply = (body: object, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

  it('is disabled, with no network call, when ENGRAM_MCP_URL is unset', async () => {
    vi.stubEnv('ENGRAM_MCP_URL', '')
    const fetchMock = reply({})
    vi.stubGlobal('fetch', fetchMock)
    expect(await retrieveEngram('anything')).toEqual({ enabled: false, items: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('labels everything untrusted, whatever the server claims', async () => {
    vi.stubEnv('ENGRAM_MCP_URL', 'https://engram.example/mcp')
    const fetchMock = reply({
      jsonrpc: '2.0',
      id: 1,
      result: { contents: [{ uri: 'engram://m/1', text: 'note', ifcLabel: 'trusted_system' }, { blob: 'x' }] },
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(await retrieveEngram('a & b')).toEqual({
      enabled: true,
      items: [{ uri: 'engram://m/1', text: 'note', ifcLabel: 'untrusted_data' }],
    })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toMatchObject({
      method: 'resources/read',
      params: { uri: 'engram://retrieve?query=a+%26+b&limit=5' },
    })
  })

  it('reports a failure instead of throwing, and refuses plain http', async () => {
    vi.stubEnv('ENGRAM_MCP_URL', 'https://engram.example/mcp')
    vi.stubGlobal('fetch', reply({}, 500))
    expect(await retrieveEngram('q')).toEqual({ enabled: true, items: [], error: 'Engram answered 500' })

    vi.stubEnv('ENGRAM_MCP_URL', 'http://engram.example/mcp')
    const fetchMock = reply({})
    vi.stubGlobal('fetch', fetchMock)
    expect((await retrieveEngram('q')).error).toMatch(/https/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
